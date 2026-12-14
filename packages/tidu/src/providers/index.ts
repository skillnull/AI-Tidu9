import { randomUUID } from "node:crypto";

import type { AgentHostId } from "../config/index.js";
import { ProviderError, TiduError } from "../core/index.js";
import { createOpenAiError } from "../openai/index.js";
import {
  createOllamaSseStream,
  normalizeOllamaToolCalls,
  readOllamaError,
  readOllamaIncompleteReason,
  readOllamaUsage,
  rewriteOpenAiSseStream,
} from "./streaming.js";

export type ProviderType =
  | "codex-host"
  | "cursor-host"
  | "ollama"
  | "openai-compatible"
  | "tidu-router";
export type ProviderProtocol = "chat-completions" | "responses";
export type ProviderPrivacy = "external" | "local" | "private";

export interface ProviderRoutingContext {
  /** Host entry whose isolated capability policy must be used. */
  host?: AgentHostId;
  /** Capabilities required by the caller in addition to those inferred from the request. */
  requiredCapabilities?: readonly string[];
  /** True only when the gateway inferred vision from the supplied transcript. */
  inferredImageCapability?: boolean;
  /** Capabilities available on the concrete model selected for this execution. */
  availableCapabilities?: readonly string[];
  /** Required capabilities already fulfilled by bounded secondary-model evidence. */
  completedCapabilities?: readonly string[];
  /** This step only extracts evidence from supplied images and requires no tools. */
  visionEvidenceOnly?: boolean;
  /** Diagnostic-only request that forces one configured secondary route without validating its semantic capability. */
  requireSpecialist?: boolean;
  /** Most permissive data boundary allowed for this request. */
  privacy?: ProviderPrivacy;
  /** Semantic role used when coordinating main and specialist models. */
  role?: "main" | "planning" | "specialist" | "verification" | "worker";
  /** Secret Gate scope shared across one durable Agent task. */
  securityScopeId?: string;
  /** Upstream provider group selected behind the virtual-model entry. */
  modelSource?: "company" | "custom" | "official";
  /** Upstream model selected without changing the public virtual-model identity. */
  targetModel?: string;
}

export interface ProviderDescriptor {
  /** Provider adapter selected for the active runtime. */
  type: ProviderType;
  /** Upstream model identifier, safe to show in local diagnostics. */
  model: string;
}

export interface ScopedVisualEvidence {
  /** Reads observations bound to the delivered answer and eligible reader/writer pair. */
  read: (models: string) => string | undefined;
  /** Stages observations until this request completes and its answer is delivered. */
  stage: (models: string, facts: string) => void;
}

export interface ProviderExecutionRequest {
  /** OpenAI-compatible protocol received by the virtual model. */
  protocol: ProviderProtocol;
  /** Validated request body; the adapter replaces its virtual model identifier. */
  body: Readonly<Record<string, unknown>>;
  /** Public virtual model identifier returned to the client. */
  virtualModelId: string;
  /** Optional cancellation signal propagated from the client connection. */
  signal?: AbortSignal;
  /** Live, truthful execution progress forwarded through the caller's native reasoning stream. */
  onProcessDelta?: (delta: string) => void;
  /** Public native process events delivered independently of the answer body. */
  onProcessEvent?: (event: Record<string, unknown>) => void;
  /** Reports the exact upstream model after the provider or host confirms selection. */
  onModelConfirmed?: (model: string) => void;
  /** Reports one actual model execution for the user-visible terminal summary. */
  onExecutionReceipt?: (receipt: ProviderExecutionReceipt) => void;
  /** Starts a distinct upstream inference attempt inside this adapter's transparent retry. */
  onExecutionRetry?: () => void;
  /** Request-local access to verified earlier image observations, never sent on the wire. */
  visualEvidence?: ScopedVisualEvidence;
  /** Optional routing and security constraints that never leave the local runtime. */
  routing?: ProviderRoutingContext;
}

export interface ProviderExecutionReceipt {
  /** Host that executed this model call. */
  host: AgentHostId;
  /** Confirmed upstream model, or the configured identifier when confirmation is unavailable. */
  model: string;
  /** False when the host did not confirm its model. */
  modelConfirmed?: false;
  /** In-memory identity of one inference attempt, shared by its receipt updates. */
  attemptId?: symbol;
  /** Semantic role performed by this model call. */
  role: NonNullable<ProviderRoutingContext["role"]>;
  /** Configured capabilities assigned to this model call. */
  capabilities: readonly string[];
  /** Provider-authoritative token usage, or null when the provider did not report it. */
  usage: {
    /** All input tokens for this call, including any reported cache reads and writes. */
    inputTokens: number;
    /** Input outside cache reads and separately counted writes, when established by the host. */
    freshInputTokens?: number;
    /** Output tokens consumed by this call. */
    outputTokens: number;
    /** Total tokens consumed by this call. */
    totalTokens: number;
    /** Cached input tokens, when the provider reports the breakdown. */
    cachedInputTokens?: number;
    /** Cache-write input tokens, when the provider reports the breakdown. */
    cacheWriteInputTokens?: number;
    /** Reasoning output tokens, when the provider reports the breakdown. */
    reasoningTokens?: number;
  } | null;
}

const readTokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Reads native Responses or Chat usage, preserving any reported cache and reasoning detail. */
export const extractProviderUsage = (value: unknown): ProviderExecutionReceipt["usage"] => {
  if (!isRecord(value)) return null;
  const inputTokens = readTokenCount(value.input_tokens ?? value.prompt_tokens);
  const outputTokens = readTokenCount(value.output_tokens ?? value.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return null;
  const totalTokens = readTokenCount(value.total_tokens) ?? inputTokens + outputTokens;
  const inputDetails = isRecord(value.input_tokens_details)
    ? value.input_tokens_details
    : isRecord(value.prompt_tokens_details)
      ? value.prompt_tokens_details
      : undefined;
  const outputDetails = isRecord(value.output_tokens_details)
    ? value.output_tokens_details
    : isRecord(value.completion_tokens_details)
      ? value.completion_tokens_details
      : undefined;
  const cachedInputTokens = readTokenCount(inputDetails?.cached_tokens);
  const cacheWriteInputTokens = readTokenCount(inputDetails?.cache_write_tokens);
  const reasoningTokens = readTokenCount(outputDetails?.reasoning_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
};

const createProviderResponseObserver = (
  request: ProviderExecutionRequest,
  host: "openai-compatible" | "ollama",
  configuredModel: string,
) => {
  let model: string | undefined;
  return (body: Record<string, unknown>): string | undefined => {
    const confirmed =
      typeof body.model === "string" && body.model.trim() !== "" ? body.model : undefined;
    const changed = confirmed !== undefined && confirmed !== model;
    if (changed) {
      model = confirmed;
      request.onModelConfirmed?.(confirmed);
    }
    if (request.onExecutionReceipt !== undefined) {
      const usage = extractProviderUsage(body.usage);
      if (changed || usage !== null) {
        request.onExecutionReceipt({
          host: request.routing?.host ?? host,
          model: model ?? configuredModel,
          ...(model === undefined ? { modelConfirmed: false } : {}),
          role: request.routing?.role ?? "main",
          capabilities:
            request.routing?.availableCapabilities ?? request.routing?.requiredCapabilities ?? [],
          usage,
        });
      }
    }
    return model;
  };
};

export const formatModelFailureMessage = (
  body: ProviderExecutionRequest["body"],
  source: Pick<ProviderExecutionReceipt, "host" | "model" | "role">,
  message: string,
): string => {
  const chinese = /\p{Script=Han}/u.test(JSON.stringify(body.input ?? body.messages ?? ""));
  const hostNames: Record<ProviderExecutionReceipt["host"], string> = {
    codex: "Codex",
    cursor: "Cursor",
    ollama: "Ollama",
    "openai-compatible": "OpenAI-compatible",
  };
  const host = hostNames[source.host];
  if (message.startsWith(`${host}：`) || message.startsWith(`${host}: `)) return message;
  return `${host}${chinese ? "：" : ": "}${message}`;
};

export interface ProviderJsonExecutionResult {
  /** JSON result discriminator. */
  kind: "json";
  /** HTTP status returned through the virtual-model boundary. */
  statusCode: number;
  /** OpenAI-compatible response body. */
  body: unknown;
  /** Upstream model explicitly confirmed by the provider or host for this execution. */
  upstreamModel?: string;
  /** Host that produced this response, when established by the route. */
  upstreamHost?: AgentHostId;
}

export interface ProviderStreamExecutionResult {
  /** Streaming result discriminator. */
  kind: "stream";
  /** HTTP status returned through the virtual-model boundary. */
  statusCode: number;
  /** OpenAI-compatible Server-Sent Events byte stream. */
  stream: ReadableStream<Uint8Array>;
  /** Upstream model explicitly confirmed by the provider or host for this execution. */
  upstreamModel?: string;
  /** Host that produced this response, when established by the route. */
  upstreamHost?: AgentHostId;
}

export type ProviderExecutionResult = ProviderJsonExecutionResult | ProviderStreamExecutionResult;

export interface ModelProvider {
  /** Non-secret provider identity exposed to local status surfaces. */
  descriptor: ProviderDescriptor;
  /** Executes one validated inference request as JSON or Server-Sent Events. */
  execute: (request: ProviderExecutionRequest) => Promise<ProviderExecutionResult>;
  /** Prepares a verified continuation of tools requested by this primary model. */
  prepareCallerContinuation?: (request: ProviderExecutionRequest) =>
    | {
        /** Input with the same historical image projection used by the original request. */
        input: unknown;
        /** Capabilities assigned to the primary model when it requested the tools. */
        availableCapabilities: readonly string[];
        /** Capabilities already covered by evidence in the native turn. */
        completedCapabilities: readonly string[];
      }
    | undefined;
  /** Lists safe upstream model identifiers when the provider supports discovery. */
  listModels?: () => Promise<
    readonly {
      /** Provider-owned model identifier. */
      id: string;
      /** Provider-owned model display name. */
      name: string;
      /** Capabilities explicitly published by the provider, when available. */
      capabilities?: readonly string[];
      /** Evidence source for the capability declaration. */
      capabilitySource?:
        | "company-published"
        | "effective-route"
        | "host-catalog"
        | "provider-catalog";
      /** Published input price per million tokens, or null when not published. */
      inputCostPerMillionTokens?: number | null;
      /** Published output price per million tokens, or null when not published. */
      outputCostPerMillionTokens?: number | null;
    }[]
  >;
  /** Releases persistent provider processes and connections owned by this adapter. */
  close?: () => Promise<void>;
}

export interface CatalogModelRouterOptions {
  /** Default provider used by the AI-Tidu9 virtual model and company service entry. */
  defaultProvider: ModelProvider;
  /** Official Codex provider used only for account-owned model identifiers. */
  officialProvider?: ModelProvider;
}

export const createCatalogModelRouter = (options: CatalogModelRouterOptions): ModelProvider => ({
  descriptor: {
    type: "tidu-router",
    model: options.defaultProvider.descriptor.model,
  },
  execute: async (request) => {
    if (request.routing?.modelSource === "official" && options.officialProvider === undefined) {
      return {
        kind: "json",
        statusCode: 503,
        body: createOpenAiError(
          "official_provider_not_configured",
          "The selected official model source is unavailable.",
          "server_error",
        ),
      };
    }
    const useOfficialProvider =
      options.officialProvider !== undefined && request.routing?.modelSource === "official";
    const selectedProvider =
      useOfficialProvider && options.officialProvider !== undefined
        ? options.officialProvider
        : options.defaultProvider;
    return selectedProvider.execute(request);
  },
  listModels: () => options.defaultProvider.listModels?.() ?? Promise.resolve([]),
  close: async () => {
    const providers = new Set(
      [options.defaultProvider, options.officialProvider].filter(
        (provider): provider is ModelProvider => provider !== undefined,
      ),
    );
    await Promise.all([...providers].map((provider) => provider.close?.()));
  },
});

export interface ProviderEnvironment {
  /** Provider adapter name. */
  TIDU_PROVIDER?: string;
  /** Provider API origin or versioned base URL. */
  TIDU_PROVIDER_BASE_URL?: string;
  /** Upstream model identifier. */
  TIDU_PROVIDER_MODEL?: string;
  /** Runtime-only credential for OpenAI-compatible providers. */
  TIDU_PROVIDER_API_KEY?: string;
}

export interface ProviderAdapterOptions {
  /** Validated provider base URL. */
  baseUrl: string;
  /** Upstream model identifier. */
  model: string;
  /** Request timeout in milliseconds. */
  timeoutMilliseconds?: number;
}

export interface OpenAiCompatibleProviderOptions extends ProviderAdapterOptions {
  /** Optional bearer credential kept private by the adapter. */
  apiKey?: string;
  /** Optional redirect restriction for deployments with a fixed egress boundary. */
  redirect?: "error";
}

export interface OllamaDiscoveryOptions {
  /** Ollama API origin; defaults to the standard loopback endpoint. */
  baseUrl?: string;
  /** Optional fetch implementation for isolated tests. */
  request?: typeof fetch;
  /** Discovery timeout in milliseconds. */
  timeoutMilliseconds?: number;
}

const DEFAULT_PROVIDER_TIMEOUT_MILLISECONDS = 5 * 60_000;
const MAXIMUM_PROVIDER_RESPONSE_BYTES = 16 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireNonEmpty = (value: string | undefined, name: string): string => {
  const normalized = value?.trim();
  if (!normalized) {
    throw new TiduError("CONFIGURATION_INVALID", `${name} must be configured.`);
  }
  return normalized;
};

const validateProviderBaseUrl = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new TiduError("CONFIGURATION_INVALID", "TIDU_PROVIDER_BASE_URL must be a valid URL.", {
      cause: error,
    });
  }
  const isLoopback =
    url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new TiduError(
      "CONFIGURATION_INVALID",
      "Provider URLs must use HTTPS; HTTP is allowed only for loopback providers.",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TiduError(
      "CONFIGURATION_INVALID",
      "Provider URLs must not contain credentials, query parameters, or fragments.",
    );
  }
  return url;
};

const createEndpoint = (baseUrl: URL, path: string): URL => {
  const normalizedBasePath = baseUrl.pathname.replace(/\/+$/u, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const baseAlreadyIncludesApiVersion = /\/v\d+$/u.test(normalizedBasePath);
  const pathname =
    baseAlreadyIncludesApiVersion && normalizedPath.startsWith("/v1/")
      ? `${normalizedBasePath}${normalizedPath.slice(3)}`
      : `${normalizedBasePath}${normalizedPath}`;
  const endpoint = new URL(baseUrl);
  endpoint.pathname = pathname;
  return endpoint;
};

const combineSignals = (
  signal: AbortSignal | undefined,
  timeoutMilliseconds: number,
): AbortSignal => {
  const timeoutSignal = AbortSignal.timeout(timeoutMilliseconds);
  return signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
};

const readProviderJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAXIMUM_PROVIDER_RESPONSE_BYTES) {
    throw new Error("Provider response exceeds the supported size.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error("Provider response is not valid JSON.", { cause: error });
  }
};

export const createOpenAiCompatibleProvider = (
  options: OpenAiCompatibleProviderOptions,
): ModelProvider => {
  const baseUrl = validateProviderBaseUrl(options.baseUrl);
  const model = requireNonEmpty(options.model, "model");
  const apiKey = options.apiKey?.trim();
  const timeoutMilliseconds = options.timeoutMilliseconds ?? DEFAULT_PROVIDER_TIMEOUT_MILLISECONDS;

  return {
    descriptor: { type: "openai-compatible", model },
    listModels: async () => {
      const headers: Record<string, string> = { accept: "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const response = await fetch(createEndpoint(baseUrl, "/v1/models"), {
        headers,
        redirect: options.redirect,
        signal: AbortSignal.timeout(Math.min(timeoutMilliseconds, 10_000)),
      });
      if (!response.ok) return [{ id: model, name: model }];
      const body = await readProviderJson(response);
      if (!isRecord(body) || !Array.isArray(body.data)) return [{ id: model, name: model }];
      const models = body.data.flatMap((candidate) =>
        isRecord(candidate) && typeof candidate.id === "string"
          ? [
              {
                id: candidate.id,
                name: typeof candidate.name === "string" ? candidate.name : candidate.id,
                ...(Array.isArray(candidate.capabilities) &&
                candidate.capabilities.every((capability) => typeof capability === "string")
                  ? {
                      capabilities: candidate.capabilities as string[],
                      capabilitySource: "company-published" as const,
                    }
                  : {}),
                ...(typeof candidate.inputCostPerMillionTokens === "number"
                  ? {
                      inputCostPerMillionTokens: candidate.inputCostPerMillionTokens,
                    }
                  : {}),
                ...(typeof candidate.outputCostPerMillionTokens === "number"
                  ? {
                      outputCostPerMillionTokens: candidate.outputCostPerMillionTokens,
                    }
                  : {}),
              },
            ]
          : [],
      );
      return models.length > 0 ? models : [{ id: model, name: model }];
    },
    execute: async (request) => {
      const streaming = request.body.stream === true;
      const configuredModel = request.routing?.targetModel ?? model;
      const observeResponse = createProviderResponseObserver(
        request,
        "openai-compatible",
        configuredModel,
      );
      const endpoint = createEndpoint(
        baseUrl,
        request.protocol === "chat-completions" ? "/v1/chat/completions" : "/v1/responses",
      );
      const headers: Record<string, string> = {
        accept: streaming ? "text/event-stream" : "application/json",
        "content-type": "application/json",
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...request.body,
          model: configuredModel,
        }),
        redirect: options.redirect,
        signal: combineSignals(request.signal, timeoutMilliseconds),
      });
      if (streaming && response.ok) {
        if (
          !response.headers.get("content-type")?.includes("text/event-stream") ||
          !response.body
        ) {
          throw new Error("Streaming provider response is not a Server-Sent Events stream.");
        }
        return {
          kind: "stream",
          statusCode: response.status,
          stream: rewriteOpenAiSseStream(response.body, request.virtualModelId, observeResponse),
        };
      }
      const responseBody = await readProviderJson(response);
      const upstreamModel =
        response.ok && isRecord(responseBody) ? observeResponse(responseBody) : undefined;
      return {
        kind: "json",
        statusCode: response.status,
        ...(upstreamModel === undefined ? {} : { upstreamModel }),
        body:
          response.ok && isRecord(responseBody)
            ? { ...responseBody, model: request.virtualModelId }
            : responseBody,
      };
    },
  };
};

const normalizeOllamaContent = (content: unknown): string => {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((part): part is Record<string, unknown> => isRecord(part))
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
};

const ollamaImageFields = (content: unknown): { images?: readonly string[] } => {
  if (!Array.isArray(content)) return {};
  const images = content.flatMap((part): string[] => {
    if (
      !isRecord(part) ||
      !["image", "image_url", "input_image", "localImage"].includes(String(part.type))
    )
      return [];
    const imageUrl = isRecord(part.image_url) ? part.image_url.url : part.image_url;
    const image =
      typeof imageUrl === "string"
        ? /^data:image\/(?:png|jpe?g|webp|gif);base64,([a-z0-9+/]+={0,2})$/iu.exec(imageUrl)?.[1]
        : undefined;
    if (image === undefined || image.length % 4 !== 0)
      throw new ProviderError(
        "host_bridge_image_unsupported",
        "Ollama requires an inline base64 image data URL.",
        "invalid_request_error",
      );
    return [image];
  });
  return images.length === 0 ? {} : { images };
};

const parseToolArguments = (value: unknown): unknown => {
  if (typeof value !== "string") {
    return value ?? {};
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
};

const toOllamaInputToolCalls = (value: unknown): unknown => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((toolCall) => {
    if (
      !isRecord(toolCall) ||
      !isRecord(toolCall.function) ||
      typeof toolCall.function.name !== "string"
    ) {
      return [];
    }
    return [
      {
        id: typeof toolCall.id === "string" ? toolCall.id : undefined,
        type: "function",
        function: {
          name: toolCall.function.name,
          arguments: parseToolArguments(toolCall.function.arguments),
        },
      },
    ];
  });
};

const toOllamaMessages = (request: ProviderExecutionRequest): Array<Record<string, unknown>> => {
  const source =
    request.protocol === "chat-completions" ? request.body.messages : request.body.input;
  if (typeof source === "string") {
    return [{ role: "user", content: source }];
  }
  if (!Array.isArray(source)) {
    return [];
  }
  const toolNamesByCallId = new Map<string, string>();
  for (const message of source) {
    if (isRecord(message) && message.type === "function_call") {
      if (typeof message.call_id === "string" && typeof message.name === "string") {
        toolNamesByCallId.set(message.call_id, message.name);
      }
      continue;
    }
    if (!isRecord(message) || !Array.isArray(message.tool_calls)) {
      continue;
    }
    for (const toolCall of message.tool_calls) {
      if (
        isRecord(toolCall) &&
        typeof toolCall.id === "string" &&
        isRecord(toolCall.function) &&
        typeof toolCall.function.name === "string"
      ) {
        toolNamesByCallId.set(toolCall.id, toolCall.function.name);
      }
    }
  }
  return source
    .filter((message): message is Record<string, unknown> => isRecord(message))
    .map((message) => {
      if (message.type === "function_call") {
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: typeof message.call_id === "string" ? message.call_id : undefined,
              type: "function",
              function: {
                name: typeof message.name === "string" ? message.name : "unknown_function",
                arguments: parseToolArguments(message.arguments),
              },
            },
          ],
        };
      }
      if (message.type === "function_call_output") {
        const callId = typeof message.call_id === "string" ? message.call_id : undefined;
        return {
          role: "tool",
          content: normalizeOllamaContent(message.output),
          ...ollamaImageFields(message.output),
          tool_call_id: callId,
          tool_name: callId === undefined ? undefined : toolNamesByCallId.get(callId),
        };
      }
      const toolCalls = toOllamaInputToolCalls(message.tool_calls);
      return {
        role: typeof message.role === "string" ? message.role : "user",
        content: normalizeOllamaContent(message.content),
        ...ollamaImageFields(message.content),
        ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
        ...(typeof message.tool_call_id === "string"
          ? {
              tool_call_id: message.tool_call_id,
              tool_name: toolNamesByCallId.get(message.tool_call_id),
            }
          : {}),
      };
    });
};

const toOllamaTools = (request: ProviderExecutionRequest): unknown => {
  if (!Array.isArray(request.body.tools) || request.body.tool_choice === "none") {
    return undefined;
  }
  const tools =
    request.protocol === "chat-completions"
      ? request.body.tools
      : request.body.tools.flatMap((tool) => {
          if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") {
            return [];
          }
          return [
            {
              type: "function",
              function: {
                name: tool.name,
                ...(typeof tool.description === "string" ? { description: tool.description } : {}),
                ...(isRecord(tool.parameters) ? { parameters: tool.parameters } : {}),
              },
            },
          ];
        });
  const choice = request.body.tool_choice;
  const selectedName =
    isRecord(choice) && choice.type === "function"
      ? request.protocol === "chat-completions" && isRecord(choice.function)
        ? choice.function.name
        : choice.name
      : undefined;
  return typeof selectedName !== "string"
    ? tools
    : tools.filter(
        (tool) => isRecord(tool) && isRecord(tool.function) && tool.function.name === selectedName,
      );
};

const toOllamaError = (statusCode: number, body: unknown): ProviderExecutionResult => ({
  kind: "json",
  statusCode,
  body: createOpenAiError(
    "provider_request_failed",
    (isRecord(body) ? readOllamaError(body) : undefined) ??
      "The Ollama provider rejected the request.",
    "server_error",
  ),
});

export const createOllamaProvider = (options: ProviderAdapterOptions): ModelProvider => {
  const baseUrl = validateProviderBaseUrl(options.baseUrl);
  const model = requireNonEmpty(options.model, "model");
  const timeoutMilliseconds = options.timeoutMilliseconds ?? DEFAULT_PROVIDER_TIMEOUT_MILLISECONDS;

  return {
    descriptor: { type: "ollama", model },
    listModels: async () => {
      const modelIds = await discoverOllamaModels({ baseUrl: baseUrl.origin });
      return Promise.all(
        modelIds.map(async (modelId) => {
          const response = await fetch(createEndpoint(baseUrl, "/api/show"), {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: modelId }),
            signal: AbortSignal.timeout(Math.min(timeoutMilliseconds, 3_000)),
          }).catch(() => undefined);
          if (response === undefined || !response.ok) return { id: modelId, name: modelId };
          const body = await readProviderJson(response).catch(() => undefined);
          if (!isRecord(body) || !Array.isArray(body.capabilities)) {
            return { id: modelId, name: modelId };
          }
          const published = body.capabilities.filter(
            (capability): capability is string => typeof capability === "string",
          );
          const capabilities = [
            ...(published.includes("completion") ? ["text"] : []),
            ...(published.includes("vision") ? ["vision"] : []),
            ...(published.includes("tools") ? ["tool-use"] : []),
          ];
          return {
            id: modelId,
            name: modelId,
            ...(capabilities.length > 0
              ? { capabilities, capabilitySource: "effective-route" as const }
              : {}),
          };
        }),
      );
    },
    execute: async (request) => {
      const streaming = request.body.stream === true;
      const configuredModel = request.routing?.targetModel ?? model;
      const observeResponse = createProviderResponseObserver(request, "ollama", configuredModel);
      const tools = toOllamaTools(request);
      let messages: ReturnType<typeof toOllamaMessages>;
      try {
        messages = toOllamaMessages(request);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        return {
          kind: "json",
          statusCode: 400,
          body: createOpenAiError(error.code, error.message, error.type),
        };
      }
      const response = await fetch(createEndpoint(baseUrl, "/api/chat"), {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: configuredModel,
          messages,
          stream: streaming,
          ...(tools === undefined ? {} : { tools }),
        }),
        signal: combineSignals(request.signal, timeoutMilliseconds),
      });
      if (streaming && response.ok) {
        if (!response.body) {
          throw new Error("Ollama streaming response does not contain a body.");
        }
        return {
          kind: "stream",
          statusCode: response.status,
          stream: createOllamaSseStream(response.body, {
            protocol: request.protocol,
            virtualModelId: request.virtualModelId,
            observeResponse,
          }),
        };
      }
      const body = await readProviderJson(response);
      if (!response.ok || (isRecord(body) && readOllamaError(body) !== undefined)) {
        return toOllamaError(response.ok ? 502 : response.status, body);
      }
      if (!isRecord(body) || !isRecord(body.message)) {
        throw new Error("Ollama response does not contain a message.");
      }
      const created = Math.floor(Date.now() / 1_000);
      const responseId = `${request.protocol === "responses" ? "resp" : "chatcmpl"}_${randomUUID()}`;
      const usage = readOllamaUsage(body);
      const upstreamModel = observeResponse({ model: body.model, usage });
      const content = typeof body.message.content === "string" ? body.message.content : "";
      const parsedTools = normalizeOllamaToolCalls(body.message.tool_calls);
      const incompleteReason = readOllamaIncompleteReason(
        body,
        content.trim() !== "" || parsedTools.length > 0,
      );
      const toolCalls = incompleteReason === null ? parsedTools : [];
      if (request.protocol === "responses") {
        const output = [
          ...(content === ""
            ? []
            : [
                {
                  id: `msg_${randomUUID()}`,
                  type: "message",
                  status: incompleteReason === null ? "completed" : "incomplete",
                  role: "assistant",
                  content: [
                    {
                      type: "output_text",
                      text: content,
                      annotations: [],
                    },
                  ],
                },
              ]),
          ...toolCalls.map((toolCall) => ({
            id: `fc_${randomUUID()}`,
            type: "function_call",
            status: "completed",
            call_id: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
          })),
        ];
        return {
          kind: "json",
          statusCode: 200,
          ...(upstreamModel === undefined ? {} : { upstreamModel }),
          body: {
            id: responseId,
            object: "response",
            created_at: created,
            model: request.virtualModelId,
            status: incompleteReason === null ? "completed" : "incomplete",
            incomplete_details: incompleteReason === null ? null : { reason: incompleteReason },
            output,
            output_text: content,
            usage: usage && {
              input_tokens: usage.prompt_tokens,
              output_tokens: usage.completion_tokens,
              total_tokens: usage.total_tokens,
            },
          },
        };
      }
      if (incompleteReason !== null && incompleteReason !== "max_output_tokens")
        return toOllamaError(502, {
          error:
            incompleteReason === "upstream_empty_output"
              ? "Ollama produced no output."
              : "Ollama ended before completion.",
        });
      return {
        kind: "json",
        statusCode: 200,
        ...(upstreamModel === undefined ? {} : { upstreamModel }),
        body: {
          id: responseId,
          object: "chat.completion",
          created,
          model: request.virtualModelId,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: content || null,
                ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
              },
              finish_reason:
                incompleteReason === "max_output_tokens"
                  ? "length"
                  : toolCalls.length > 0
                    ? "tool_calls"
                    : "stop",
            },
          ],
          usage,
        },
      };
    },
  };
};

export const discoverOllamaModels = async (
  options: OllamaDiscoveryOptions = {},
): Promise<readonly string[]> => {
  const baseUrl = validateProviderBaseUrl(options.baseUrl ?? "http://127.0.0.1:11434");
  const request = options.request ?? fetch;
  const response = await request(createEndpoint(baseUrl, "/api/tags"), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(options.timeoutMilliseconds ?? 3_000),
  });
  if (!response.ok) {
    throw new Error(`Ollama model discovery failed with HTTP ${response.status}.`);
  }
  const body = await readProviderJson(response);
  if (!isRecord(body) || !Array.isArray(body.models)) {
    throw new Error("Ollama model discovery returned an invalid response.");
  }
  return [
    ...new Set(
      body.models.flatMap((candidate) => {
        if (!isRecord(candidate)) {
          return [];
        }
        const model =
          typeof candidate.model === "string"
            ? candidate.model.trim()
            : typeof candidate.name === "string"
              ? candidate.name.trim()
              : "";
        return model ? [model] : [];
      }),
    ),
  ];
};

export const createProviderFromEnvironment = (
  environment: ProviderEnvironment = process.env,
): ModelProvider | undefined => {
  const providerName = environment.TIDU_PROVIDER?.trim();
  if (!providerName) {
    return undefined;
  }
  if (providerName !== "openai-compatible" && providerName !== "ollama") {
    throw new TiduError(
      "CONFIGURATION_INVALID",
      "TIDU_PROVIDER must be openai-compatible or ollama.",
    );
  }
  const model = requireNonEmpty(environment.TIDU_PROVIDER_MODEL, "TIDU_PROVIDER_MODEL");
  const configuredBaseUrl = environment.TIDU_PROVIDER_BASE_URL?.trim();
  const baseUrl =
    configuredBaseUrl ||
    (providerName === "ollama" ? "http://127.0.0.1:11434" : "https://api.openai.com/v1");
  return providerName === "ollama"
    ? createOllamaProvider({ baseUrl, model })
    : createOpenAiCompatibleProvider({
        baseUrl,
        model,
        apiKey: environment.TIDU_PROVIDER_API_KEY,
      });
};
