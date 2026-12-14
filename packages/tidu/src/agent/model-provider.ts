import { type AgentHostId, MODEL_ROUTING_CAPABILITIES } from "../config/index.js";
import {
  type ChatCompletionChoice,
  type ResponsesTerminalFailure,
  readChatCompletionChoices,
  readChatCompletionTerminalFailure,
  readResponsesTerminalFailure,
} from "../openai/index.js";
import type {
  ModelProvider,
  ProviderExecutionReceipt,
  ProviderExecutionRequest,
  ProviderExecutionResult,
} from "../providers/index.js";
import { extractProviderUsage, formatModelFailureMessage } from "../providers/index.js";
import {
  AgentExecutionError,
  type AgentModelPreferences,
  type AgentModelRequest,
  type AgentPlan,
  type AgentStepOutput,
  type AgentWorker,
  type TaskPlanner,
  type TaskUnderstanding,
  type TaskVerificationResult,
  type TaskVerifier,
} from "./index.js";

/*
 * Upstream diagnostics cross a public API boundary, so only explicit bounded
 * fields are retained. Full provider bodies are never included in an error.
 */
const PROVIDER_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/u;
const MAXIMUM_PROVIDER_ERROR_MESSAGE_CHARACTERS = 240;
const REDACTED_PROVIDER_VALUE = "[REDACTED]";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sanitizeProviderErrorMessage = (value: unknown, fallback: string): string => {
  if (typeof value !== "string") return fallback;
  const sanitized = Array.from(value, (character) => {
    const characterCode = character.charCodeAt(0);
    return characterCode <= 31 || characterCode === 127 ? " " : character;
  })
    .join("")
    .replace(/\bBearer\s+[^\s,;]+/giu, `Bearer ${REDACTED_PROVIDER_VALUE}`)
    .replace(
      /\b(api[_-]?key|authorization|token|secret|password)\s*[:=]\s*[^\s,;]+/giu,
      `$1=${REDACTED_PROVIDER_VALUE}`,
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu, `$1${REDACTED_PROVIDER_VALUE}@`)
    .replace(/\s+/gu, " ")
    .trim();
  return (sanitized === "" ? fallback : sanitized).slice(
    0,
    MAXIMUM_PROVIDER_ERROR_MESSAGE_CHARACTERS,
  );
};

const createProviderExecutionError = (
  body: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): AgentExecutionError => {
  const error = isRecord(body)
    ? isRecord(body.error)
      ? body.error
      : typeof body.error === "string"
        ? { message: body.error }
        : undefined
    : undefined;
  const code =
    typeof error?.code === "string" && PROVIDER_ERROR_CODE_PATTERN.test(error.code)
      ? error.code
      : fallbackCode;
  return new AgentExecutionError(
    code,
    sanitizeProviderErrorMessage(error?.message, fallbackMessage),
    typeof error?.type === "string" ? error.type : "server_error",
  );
};

const createProviderResultError = (
  result: ProviderExecutionResult,
  fallbackCode: string,
  fallbackMessage: string,
): AgentExecutionError =>
  createProviderExecutionError(
    result.kind === "json" ? result.body : undefined,
    fallbackCode,
    fallbackMessage,
  );

export interface ModelProviderAgentAdapters {
  /** Model-driven goal understanding, planning, and replanning. */
  planner: TaskPlanner;
  /** Model-driven execution for non-tool plan steps. */
  worker: AgentWorker;
  /** Independent model pass that evaluates explicit acceptance criteria. */
  verifier: TaskVerifier;
}

const MAXIMUM_MODEL_JSON_CHARACTERS = 64 * 1024;
const MAXIMUM_MODEL_STREAM_EVENT_BYTES = 4 * 1024 * 1024;
const modelRoutingCapabilities = new Set<string>(MODEL_ROUTING_CAPABILITIES);

const filterModelRoutingCapabilities = (capabilities: readonly string[]): readonly string[] =>
  capabilities.filter((capability) => modelRoutingCapabilities.has(capability));

const compactResponseOnlyPlan = (plan: AgentPlan): AgentPlan => {
  if (plan.steps.length <= 1 || plan.steps.some((step) => step.kind === "tool")) return plan;
  return {
    revision: plan.revision,
    steps: [
      {
        id: "deliver",
        title: "Deliver the requested outcome",
        kind: "reason",
      },
    ],
  };
};

const extractTextContent = (body: unknown): string => {
  if (!isRecord(body)) {
    throw new Error("Agent model returned an unsupported response envelope.");
  }
  if (Array.isArray(body.choices)) {
    const firstChoice = body.choices[0];
    if (isRecord(firstChoice) && isRecord(firstChoice.message)) {
      const content = firstChoice.message.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        const choiceText = content
          .filter(
            (part): part is Record<string, unknown> & { text: string } =>
              isRecord(part) && typeof part.text === "string",
          )
          .map((part) => part.text)
          .join("");
        if (choiceText !== "") return choiceText;
      }
    }
  }
  if (typeof body.output_text === "string" && body.output_text !== "") return body.output_text;
  if (Array.isArray(body.output)) {
    const outputText = body.output
      .flatMap((item) => (isRecord(item) && Array.isArray(item.content) ? item.content : []))
      .flatMap((content) =>
        isRecord(content) && typeof content.text === "string" ? [content.text] : [],
      )
      .join("");
    if (outputText !== "") return outputText;
  }
  throw new Error("Agent model response does not contain text content.");
};

type ProviderTokenUsage = NonNullable<ProviderExecutionReceipt["usage"]>;

const extractStreamUsage = (body: unknown): ProviderTokenUsage | null => {
  if (!isRecord(body)) return null;
  if (isRecord(body.response)) {
    return extractProviderUsage(body.response.usage);
  }
  return extractProviderUsage(body.usage);
};

const extractStreamTextDelta = (
  body: unknown,
  messagePhases: ReadonlyMap<string, string>,
): string => {
  if (!isRecord(body)) return "";
  if (body.type === "response.output_text.delta" && typeof body.delta === "string") {
    const itemId = typeof body.item_id === "string" ? body.item_id : undefined;
    if (itemId !== undefined && messagePhases.get(itemId) === "commentary") return "";
    return body.delta;
  }
  if (!Array.isArray(body.choices)) return "";
  const firstChoice = body.choices.find((choice) => isRecord(choice) && (choice.index ?? 0) === 0);
  if (!isRecord(firstChoice) || !isRecord(firstChoice.delta)) return "";
  return typeof firstChoice.delta.content === "string" ? firstChoice.delta.content : "";
};

const collectChatStreamChoices = () => {
  type ToolParts = { id: string; name: string; arguments: string };
  type ChoiceParts = {
    content: string | null;
    refusal?: string;
    finishReason: string | null;
    tools: Map<number, ToolParts>;
  };
  const choices = new Map<number, ChoiceParts>();
  return {
    capture(frame: Record<string, unknown>): void {
      if (!Array.isArray(frame.choices)) return;
      requireValidChatTerminal(frame, true);
      for (const [position, choice] of frame.choices.entries()) {
        if (!isRecord(choice)) continue;
        const choiceIndex =
          typeof choice.index === "number" &&
          Number.isSafeInteger(choice.index) &&
          choice.index >= 0
            ? choice.index
            : position;
        const fields: ChoiceParts = choices.get(choiceIndex) ?? {
          content: null,
          finishReason: null,
          tools: new Map<number, ToolParts>(),
        };
        choices.set(choiceIndex, fields);
        if (typeof choice.finish_reason === "string") fields.finishReason = choice.finish_reason;
        if (!isRecord(choice.delta)) continue;
        const delta = choice.delta;
        if (typeof delta.content === "string")
          fields.content = (fields.content ?? "") + delta.content;
        if (typeof delta.refusal === "string")
          fields.refusal = (fields.refusal ?? "") + delta.refusal;
        if (!Array.isArray(delta.tool_calls)) continue;
        for (const [toolPosition, part] of delta.tool_calls.entries()) {
          if (!isRecord(part)) continue;
          const toolIndex =
            typeof part.index === "number" && Number.isSafeInteger(part.index) && part.index >= 0
              ? part.index
              : toolPosition;
          const tool = fields.tools.get(toolIndex) ?? { id: "", name: "", arguments: "" };
          if (typeof part.id === "string") tool.id += part.id;
          if (isRecord(part.function)) {
            if (typeof part.function.name === "string") tool.name += part.function.name;
            if (typeof part.function.arguments === "string")
              tool.arguments += part.function.arguments;
          }
          fields.tools.set(toolIndex, tool);
        }
      }
    },
    complete(): ChatCompletionChoice[] {
      const body = {
        choices: [...choices.entries()]
          .sort(([left], [right]) => left - right)
          .map(([index, choice]) => ({
            index,
            finish_reason: choice.finishReason,
            message: {
              role: "assistant",
              content: choice.content,
              refusal: choice.refusal,
              tool_calls: [...choice.tools.entries()]
                .sort(([left], [right]) => left - right)
                .map(([, tool]) => ({
                  id: tool.id,
                  type: "function",
                  function: { name: tool.name, arguments: tool.arguments },
                })),
            },
          })),
      };
      requireValidChatTerminal(body);
      return readChatCompletionChoices(body);
    },
  };
};

const chatChoiceSummary = (choices: readonly ChatCompletionChoice[]): string | undefined =>
  choices.find((choice) => choice.message.content?.trim())?.message.content ??
  (choices.some((choice) => choice.message.tool_calls?.length)
    ? "Tool requests forwarded to the calling client."
    : undefined) ??
  choices.find((choice) => choice.message.refusal)?.message.refusal ??
  (choices.some(
    (choice) => choice.finish_reason === "content_filter" || choice.finish_reason === "length",
  )
    ? "Model ended before producing text."
    : undefined);

const requireValidChatTerminal = (body: unknown, streaming = false): void => {
  const message = readChatCompletionTerminalFailure(body, streaming);
  if (message !== undefined)
    throw new AgentExecutionError("agent_model_invalid_chat_terminal", message);
};

const publishResponsesFailure = (
  failure: ResponsesTerminalFailure,
  payload: unknown,
  onOutputItem?: (item: Record<string, unknown>) => void,
): AgentExecutionError => {
  let partialText: string | undefined;
  if (payload !== undefined) {
    try {
      partialText = extractTextContent(payload);
    } catch {
      // An unsuccessful response may legitimately carry no assistant text.
    }
  }
  onOutputItem?.({
    type: "response.terminal",
    status: failure.status,
    ...(failure.incompleteReason === undefined ? {} : { reason: failure.incompleteReason }),
    ...(partialText === undefined ? {} : { partialText }),
  });
  return createProviderExecutionError(
    { error: failure.error },
    "agent_model_request_failed",
    "Agent model response did not complete successfully.",
  );
};

const extractStreamProcessDelta = (
  body: unknown,
  messagePhases: ReadonlyMap<string, string>,
): string => {
  if (!isRecord(body) || typeof body.type !== "string" || typeof body.delta !== "string") {
    return "";
  }
  if (body.type === "response.output_text.delta" && typeof body.item_id === "string") {
    return messagePhases.get(body.item_id) === "commentary" ? body.delta : "";
  }
  const eventSegments = body.type.toLowerCase().split(/[./_-]+/u);
  const isDelta = eventSegments.at(-1) === "delta";
  const isPublicProcess = ["reasoning", "summary", "thought"].some((segment) =>
    eventSegments.includes(segment),
  );
  return isDelta && isPublicProcess ? body.delta : "";
};

const extractCompletedStreamText = (body: unknown): string => {
  if (!isRecord(body) || body.type !== "response.completed" || !isRecord(body.response)) {
    return "";
  }
  const output = Array.isArray(body.response.output) ? body.response.output : [];
  const messages = output.filter(
    (item): item is Record<string, unknown> =>
      isRecord(item) &&
      item.type === "message" &&
      (item.role === undefined || item.role === "assistant") &&
      item.phase !== "commentary",
  );
  const finalMessages = messages.filter((item) => item.phase === "final_answer");
  const candidates = finalMessages.length > 0 ? finalMessages : messages;
  const outputText = candidates
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .flatMap((content) =>
      isRecord(content) && typeof content.text === "string" ? [content.text] : [],
    )
    .join("");
  return (
    outputText || (typeof body.response.output_text === "string" ? body.response.output_text : "")
  );
};

const createPublicProgressItem = (item: Record<string, unknown>): Record<string, unknown> => {
  const publicItem = Object.fromEntries(
    Object.entries(item).filter(
      ([field]) =>
        field !== "encrypted_content" &&
        field !== "internal_chat_message_metadata_passthrough" &&
        (item.type !== "reasoning" || field !== "content"),
    ),
  );
  if (item.type !== "reasoning") return publicItem;
  return {
    ...publicItem,
    summary: Array.isArray(item.summary)
      ? item.summary.filter(
          (part) => isRecord(part) && part.type === "summary_text" && typeof part.text === "string",
        )
      : [],
    encrypted_content: null,
  };
};

const consumeProviderTextStream = async (
  source: ReadableStream<Uint8Array>,
  protocol: ProviderExecutionRequest["protocol"],
  onOutputDelta: (delta: string) => void,
  onProcessDelta?: (delta: string) => void,
  onTerminalUsage?: (usage: ProviderTokenUsage) => void,
  onOutputItem?: (item: Record<string, unknown>) => void,
  onProcessEvent?: AgentModelRequest["onProcessEvent"],
): Promise<string> => {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamedText = "";
  let completedText = "";
  let sawSuccessfulTerminal = false;
  const chatStream = protocol === "chat-completions" ? collectChatStreamChoices() : undefined;
  const messagePhases = new Map<string, string>();
  const publicProcessItemIds = new Set<string>();
  const pendingToolCalls = new Map<string, Record<string, unknown>>();
  const forwardedProgressItems = new Set<string>();
  const streamedProgressItems = new Set<string>();
  const nativeProgressItems = new Set<string>();
  const forwardNativeStart = (item: Record<string, unknown>): void => {
    if (
      onProcessEvent === undefined ||
      typeof item.id !== "string" ||
      nativeProgressItems.has(item.id)
    )
      return;
    nativeProgressItems.add(item.id);
    publicProcessItemIds.add(item.id);
    onProcessEvent({ type: "response.output_item.added", item: createPublicProgressItem(item) });
  };
  const forwardProgressItem = (item: unknown): void => {
    if (
      (onOutputItem === undefined && onProcessEvent === undefined) ||
      !isRecord(item) ||
      typeof item.id !== "string" ||
      (item.type !== "reasoning" &&
        item.type !== "web_search_call" &&
        !(item.type === "message" && item.phase === "commentary")) ||
      forwardedProgressItems.has(item.id) ||
      (onProcessEvent === undefined && streamedProgressItems.has(item.id))
    )
      return;
    forwardedProgressItems.add(item.id);
    if (onProcessEvent !== undefined) {
      forwardNativeStart(item);
      onProcessEvent({ type: "response.output_item.done", item: createPublicProgressItem(item) });
    } else onOutputItem?.(createPublicProgressItem(item));
  };
  const captureToolItem = (item: unknown): void => {
    if (
      !isRecord(item) ||
      (item.type !== "function_call" &&
        item.type !== "custom_tool_call" &&
        item.type !== "tool_search_call") ||
      typeof item.call_id !== "string" ||
      pendingToolCalls.has(item.call_id)
    )
      return;
    pendingToolCalls.set(item.call_id, item);
  };

  const consumeEvent = (event: string): void => {
    const data = event
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (data === "") return;
    if (data === "[DONE]") {
      if (protocol === "chat-completions") sawSuccessfulTerminal = true;
      return;
    }
    const body = JSON.parse(data) as unknown;
    // Failed or incomplete terminals can still carry authoritative usage.
    const usage = extractStreamUsage(body);
    if (usage !== null) onTerminalUsage?.(usage);
    const responseFailure =
      protocol === "responses" ? readResponsesTerminalFailure(body, true) : undefined;
    if (responseFailure !== undefined)
      throw publishResponsesFailure(
        responseFailure,
        isRecord(body) ? body.response : undefined,
        onOutputItem,
      );
    if (isRecord(body) && body.type === "response.output_item.done") {
      captureToolItem(body.item);
      forwardProgressItem(body.item);
    }
    if (
      isRecord(body) &&
      body.type === "response.completed" &&
      isRecord(body.response) &&
      Array.isArray(body.response.output)
    ) {
      body.response.output.forEach(captureToolItem);
      body.response.output.forEach(forwardProgressItem);
    }
    if (
      isRecord(body) &&
      body.type === "response.output_item.added" &&
      isRecord(body.item) &&
      typeof body.item.id === "string"
    ) {
      if (body.item.type === "message" && typeof body.item.phase === "string") {
        messagePhases.set(body.item.id, body.item.phase);
        if (body.item.phase === "commentary") publicProcessItemIds.add(body.item.id);
      } else if (body.item.type === "reasoning") {
        publicProcessItemIds.add(body.item.id);
      }
      if (publicProcessItemIds.has(body.item.id) || body.item.type === "web_search_call")
        forwardNativeStart(body.item);
      else if (body.item.type === "message")
        onProcessEvent?.({
          type: "response.output_item.added",
          item: createPublicProgressItem(body.item),
        });
    }
    if (isRecord(body) && body.error != null) {
      throw createProviderExecutionError(
        body,
        "agent_model_stream_failed",
        "Agent model stream failed.",
      );
    }
    if (isRecord(body) && body.type === "error") {
      throw createProviderExecutionError(
        {
          error: {
            code: body.code,
            message: body.message,
          },
        },
        "agent_model_stream_failed",
        "Agent model stream failed.",
      );
    }
    if (isRecord(body) && body.type === "response.completed" && isRecord(body.response)) {
      if (body.response.status === "completed") sawSuccessfulTerminal = true;
    }
    if (isRecord(body)) chatStream?.capture(body);
    if (isRecord(body) && Array.isArray(body.choices)) {
      const hasFinishReason = body.choices.some(
        (choice) =>
          isRecord(choice) &&
          typeof choice.finish_reason === "string" &&
          choice.finish_reason !== "",
      );
      if (protocol === "chat-completions" && hasFinishReason) sawSuccessfulTerminal = true;
    }
    const delta = extractStreamTextDelta(body, messagePhases);
    if (delta !== "") {
      streamedText += delta;
      onOutputDelta(delta);
    }
    const nativeProcessEvent =
      onProcessEvent !== undefined &&
      isRecord(body) &&
      typeof body.item_id === "string" &&
      nativeProgressItems.has(body.item_id) &&
      typeof body.type === "string" &&
      /^(?:response\.reasoning_summary_(?:part|text)\.(?:added|delta|done)|response\.(?:content_part|output_text)\.(?:added|delta|done))$/u.test(
        body.type,
      );
    if (nativeProcessEvent && isRecord(body)) {
      onProcessEvent?.(
        Object.fromEntries(
          Object.entries(body).filter(([field]) =>
            [
              "type",
              "item_id",
              "output_index",
              "summary_index",
              "content_index",
              "delta",
              "text",
              "part",
            ].includes(field),
          ),
        ),
      );
    }
    const processDelta = nativeProcessEvent ? "" : extractStreamProcessDelta(body, messagePhases);
    if (processDelta !== "" && isRecord(body) && typeof body.item_id === "string")
      streamedProgressItems.add(body.item_id);
    if (processDelta !== "") onProcessDelta?.(processDelta);
    if (
      isRecord(body) &&
      body.type === "response.output_item.done" &&
      isRecord(body.item) &&
      typeof body.item.id === "string" &&
      publicProcessItemIds.delete(body.item.id) &&
      onProcessEvent === undefined
    ) {
      onProcessDelta?.("\n\n");
    }
    const terminalText = extractCompletedStreamText(body);
    if (terminalText !== "") completedText = terminalText;
  };

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      if (Buffer.byteLength(buffer, "utf8") > MAXIMUM_MODEL_STREAM_EVENT_BYTES) {
        throw new Error("Agent model stream event exceeds the configured boundary.");
      }
      while (true) {
        const delimiter = /\r?\n\r?\n/u.exec(buffer);
        if (delimiter?.index === undefined) break;
        consumeEvent(buffer.slice(0, delimiter.index));
        buffer = buffer.slice(delimiter.index + delimiter[0].length);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== "") consumeEvent(buffer);
  } catch (error) {
    void reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!sawSuccessfulTerminal) {
    throw new AgentExecutionError(
      "agent_model_stream_incomplete",
      "Agent model stream ended without a successful terminal event.",
    );
  }
  const chatChoices = chatStream?.complete() ?? [];
  if (chatChoices.length > 0) {
    onOutputItem?.({ type: "chat.completion.result", choices: chatChoices });
    const summary = chatChoiceSummary(chatChoices);
    if (summary !== undefined) return summary;
  }
  if (pendingToolCalls.size > 0) {
    if (onOutputItem === undefined)
      throw new Error("The caller cannot receive native tool requests.");
    pendingToolCalls.forEach(onOutputItem);
  }
  if (streamedText !== "") return streamedText;
  if (pendingToolCalls.size > 0) return "Tool requests forwarded to the calling client.";
  if (completedText !== "") {
    onOutputDelta(completedText);
    return completedText;
  }
  throw new Error("Agent model stream did not contain assistant text.");
};

const parseJsonContent = <TValue>(content: string): TValue => {
  if (content.length > MAXIMUM_MODEL_JSON_CHARACTERS) {
    throw new Error("Agent model JSON response exceeds the configured boundary.");
  }
  const normalized = content
    .trim()
    .replace(/^```(?:json)?\s*/u, "")
    .replace(/\s*```$/u, "");
  return JSON.parse(normalized) as TValue;
};

export const createModelProviderAgentAdapters = (
  provider: ModelProvider,
  virtualModelId: string | (() => Promise<string> | string),
): ModelProviderAgentAdapters => {
  const executeJson = async <TValue>(
    role: string,
    payload: unknown,
    signal: AbortSignal,
    securityScopeId: string,
    routingRole: "planning" | "verification" | "worker",
    requiredCapabilities: readonly string[] = [],
    host?: AgentHostId,
    modelPreferences?: AgentModelPreferences,
  ): Promise<TValue> => {
    const resolvedVirtualModelId =
      typeof virtualModelId === "string" ? virtualModelId : await virtualModelId();
    const result = await provider.execute({
      protocol: "chat-completions",
      virtualModelId: resolvedVirtualModelId,
      signal,
      routing: {
        role: routingRole,
        securityScopeId,
        requiredCapabilities,
        host,
      },
      body: {
        model: resolvedVirtualModelId,
        stream: false,
        temperature: 0,
        ...(modelPreferences?.reasoningEffort === undefined
          ? {}
          : { reasoning_effort: modelPreferences.reasoningEffort }),
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are the ${role} inside AI-Tidu9. Return one JSON object only. Never include credentials, full conversations, or unbounded tool output.`,
          },
          { role: "user", content: JSON.stringify(payload) },
        ],
      },
    });
    if (result.kind !== "json" || result.statusCode < 200 || result.statusCode >= 300) {
      throw createProviderResultError(
        result,
        "agent_model_json_request_failed",
        "Agent model request did not return a successful JSON response.",
      );
    }
    return parseJsonContent<TValue>(extractTextContent(result.body));
  };

  const planner: TaskPlanner = {
    understand: async (task, signal) =>
      executeJson<TaskUnderstanding>(
        "goal-understanding adapter",
        {
          instruction:
            "Normalize the goal. Return objective, acceptanceCriteria, constraints, assumptions, and requiredCapabilities as string arrays where applicable.",
          goal: task.goal,
        },
        signal,
        task.taskId,
        "planning",
        [],
        task.originHost,
      ),
    plan: async (input, signal) =>
      compactResponseOnlyPlan(
        await executeJson<AgentPlan>(
          "planning adapter",
          {
            instruction:
              "Return revision 1 and dependency-ordered steps. Each step needs id, title, and kind reason, tool, or verify. Use a tool only when its exact name is available. For a response-only goal with no usable tool, return exactly one reason step; independent verification runs separately.",
            goal: input.task.goal,
            understanding: input.understanding,
            tools: input.tools,
            assets: input.assets,
          },
          signal,
          input.task.taskId,
          "planning",
          filterModelRoutingCapabilities(input.understanding.requiredCapabilities),
          input.task.originHost,
        ),
      ),
    replan: async (input, signal) =>
      compactResponseOnlyPlan(
        await executeJson<AgentPlan>(
          "replanning adapter",
          {
            instruction:
              "Return a higher revision plan that preserves completed work and avoids repeating the failed approach. For a response-only goal with no usable tool, return exactly one reason step.",
            goal: input.task.goal,
            understanding: input.understanding,
            tools: input.tools,
            assets: input.assets,
            previousPlan: input.previousPlan,
            failedStep: input.failedStep,
            failure: input.failure,
            completedStepIds: input.completedStepIds,
          },
          signal,
          input.task.taskId,
          "planning",
          filterModelRoutingCapabilities(input.understanding.requiredCapabilities),
          input.task.originHost,
        ),
      ),
  };

  const worker: AgentWorker = {
    nativeProcessEvents: true,
    execute: async (input) => {
      if (input.modelRequest !== undefined) {
        const shouldStream = input.modelRequest.onOutputDelta !== undefined;
        const executionCapabilities = filterModelRoutingCapabilities(
          input.understanding.requiredCapabilities,
        );
        const executionHost: AgentHostId =
          input.task.originHost ??
          (provider.descriptor.type === "codex-host"
            ? "codex"
            : provider.descriptor.type === "cursor-host"
              ? "cursor"
              : provider.descriptor.type === "ollama"
                ? "ollama"
                : "openai-compatible");
        const reportedUsage = new Set<string>();
        let executedModel = provider.descriptor.model;
        let confirmedOutputModel: string | undefined;
        let executionSource: Pick<
          ProviderExecutionReceipt,
          "host" | "model" | "modelConfirmed" | "role" | "capabilities"
        > = {
          host: executionHost,
          model: executedModel,
          role: "worker",
          capabilities: executionCapabilities,
        };
        const failureBody = input.modelRequest.body;
        const failModel = (error: unknown): never => {
          if (!(error instanceof Error) || error.name === "AbortError") throw error;
          error.message = formatModelFailureMessage(
            failureBody,
            {
              host: executionSource.host,
              model: executedModel,
              role: executionSource.role,
            },
            sanitizeProviderErrorMessage(error.message, "Model execution failed."),
          );
          throw error;
        };
        const forwardExecutionReceipt = (receipt: ProviderExecutionReceipt): void => {
          executionSource = receipt;
          executedModel = receipt.model;
          if (receipt.usage !== null)
            reportedUsage.add(JSON.stringify([receipt.host, receipt.model]));
          input.modelRequest?.onExecutionReceipt?.(receipt);
        };
        let providerProcessStarted = false;
        const onProcessEvent = input.modelRequest.onProcessEvent;
        const forwardProcessEvent =
          onProcessEvent === undefined
            ? undefined
            : (event: Record<string, unknown>): void => {
                const item = event.item;
                onProcessEvent(
                  isRecord(item) ? { ...event, item: createPublicProgressItem(item) } : event,
                );
              };
        const forwardProcessDelta =
          input.modelRequest.onProcessDelta === undefined
            ? undefined
            : (delta: string): void => {
                if (!providerProcessStarted) {
                  input.modelRequest?.onProcessDelta?.("\n\n");
                  providerProcessStarted = true;
                }
                input.modelRequest?.onProcessDelta?.(delta);
              };
        const directResult = await provider
          .execute({
            protocol: input.modelRequest.protocol,
            virtualModelId: input.modelRequest.virtualModelId,
            signal: input.signal,
            onProcessDelta: forwardProcessDelta,
            onProcessEvent: forwardProcessEvent,
            onExecutionReceipt: forwardExecutionReceipt,
            ...(input.modelRequest.visualEvidence
              ? { visualEvidence: input.modelRequest.visualEvidence }
              : {}),
            onModelConfirmed: (model) => {
              executedModel = model;
              confirmedOutputModel = model;
            },
            routing: {
              role: "worker",
              securityScopeId: input.task.taskId,
              requiredCapabilities: executionCapabilities,
              inferredImageCapability: input.modelRequest.inferredImageCapability,
              host: input.task.originHost,
            },
            body: {
              ...input.modelRequest.body,
              stream: shouldStream,
              ...(input.modelPreferences?.reasoningEffort === undefined
                ? {}
                : input.modelRequest.protocol === "responses"
                  ? {
                      reasoning: {
                        ...(isRecord(input.modelRequest.body.reasoning)
                          ? input.modelRequest.body.reasoning
                          : {}),
                        effort: input.modelPreferences.reasoningEffort,
                      },
                    }
                  : { reasoning_effort: input.modelPreferences.reasoningEffort }),
            },
          })
          .catch(failModel);
        executedModel = directResult.upstreamModel ?? executedModel;
        const outputSource = () => {
          const upstreamHost = directResult.upstreamHost;
          const confirmedModel = directResult.upstreamModel ?? confirmedOutputModel;
          const model =
            confirmedModel ??
            (upstreamHost === executionSource.host
              ? executionSource.model
              : provider.descriptor.model);
          if (
            executionSource.model === model &&
            (upstreamHost === undefined || upstreamHost === executionSource.host)
          ) {
            return executionSource;
          }
          return {
            host: upstreamHost ?? executionHost,
            model,
            ...(confirmedModel === undefined ? { modelConfirmed: false as const } : {}),
            role: "worker" as const,
            capabilities: executionCapabilities,
          };
        };
        const hasReportedOutputUsage = (): boolean => {
          const { host, model } = outputSource();
          return reportedUsage.has(JSON.stringify([host, model]));
        };
        const recordOutputUsage = (usage: ProviderTokenUsage): void => {
          forwardExecutionReceipt({ ...outputSource(), usage });
        };
        if (directResult.statusCode < 200 || directResult.statusCode >= 300) {
          failModel(
            createProviderResultError(
              directResult,
              "agent_model_request_failed",
              "Agent execution model did not return a successful response.",
            ),
          );
        }
        if (directResult.kind === "stream") {
          if (input.modelRequest.onOutputDelta === undefined) {
            throw new Error("Agent execution model unexpectedly returned a stream.");
          }
          const summary = await consumeProviderTextStream(
            directResult.stream,
            input.modelRequest.protocol,
            input.modelRequest.onOutputDelta,
            forwardProcessDelta,
            (usage) => {
              if (!hasReportedOutputUsage()) {
                recordOutputUsage(usage);
              }
            },
            input.modelRequest.onOutputItem,
            input.modelRequest.onProcessEvent,
          ).catch(failModel);
          return { summary };
        }
        if (directResult.kind !== "json") {
          throw createProviderResultError(
            directResult,
            "agent_model_request_failed",
            "Agent execution model did not return a successful JSON response.",
          );
        }
        const body = directResult.body;
        const responseUsage =
          isRecord(body) && !hasReportedOutputUsage() ? extractProviderUsage(body.usage) : null;
        if (responseUsage !== null) recordOutputUsage(responseUsage);
        if (input.modelRequest.protocol === "responses") {
          const terminalFailure = readResponsesTerminalFailure(body);
          if (terminalFailure !== undefined)
            failModel(
              publishResponsesFailure(terminalFailure, body, input.modelRequest.onOutputItem),
            );
        }
        if (isRecord(body) && body.error != null)
          failModel(
            createProviderExecutionError(
              body,
              "agent_model_request_failed",
              "Agent execution model did not return a successful response.",
            ),
          );
        if (input.modelRequest.protocol === "chat-completions") {
          try {
            requireValidChatTerminal(body);
          } catch (error) {
            failModel(error);
          }
          const choices = readChatCompletionChoices(body);
          const summary = chatChoiceSummary(choices);
          if (summary !== undefined) {
            input.modelRequest.onOutputItem?.({ type: "chat.completion.result", choices });
            return { summary };
          }
        }
        const toolItems =
          isRecord(body) && Array.isArray(body.output)
            ? body.output.filter(
                (item) =>
                  isRecord(item) &&
                  (item.type === "function_call" ||
                    item.type === "custom_tool_call" ||
                    item.type === "tool_search_call"),
              )
            : [];
        if (isRecord(body) && Array.isArray(body.output)) {
          for (const item of body.output) {
            if (
              isRecord(item) &&
              (item.type === "reasoning" ||
                item.type === "web_search_call" ||
                (item.type === "message" && item.phase === "commentary"))
            ) {
              if (forwardProcessEvent !== undefined && typeof item.id === "string") {
                forwardProcessEvent({ type: "response.output_item.added", item });
                forwardProcessEvent({ type: "response.output_item.done", item });
              } else {
                input.modelRequest.onOutputItem?.(createPublicProgressItem(item));
              }
            }
          }
        }
        if (toolItems.length > 0 && input.modelRequest.onOutputItem === undefined)
          throw new Error("The caller cannot receive native tool requests.");
        toolItems.forEach((item) => {
          input.modelRequest?.onOutputItem?.(item);
        });
        const summary =
          toolItems.length > 0
            ? "Tool requests forwarded to the calling client."
            : extractTextContent(body);
        if (toolItems.length === 0) input.modelRequest.onOutputDelta?.(summary);
        return { summary };
      }
      return executeJson<AgentStepOutput>(
        "bounded execution adapter",
        {
          instruction:
            "Execute only this non-tool step. Return a substantive result in summary, not a progress label. Include optional minimal evidence records with kind, integrity, summary, and supportsCriteria.",
          goal: input.task.goal,
          understanding: input.understanding,
          step: input.step,
          previousResults: input.previousResults,
        },
        input.signal,
        input.task.taskId,
        "worker",
        filterModelRoutingCapabilities(input.understanding.requiredCapabilities),
        input.task.originHost,
        input.modelPreferences,
      );
    },
  };

  const verifier: TaskVerifier = {
    verify: async (input, signal) =>
      executeJson<TaskVerificationResult>(
        "independent acceptance verifier",
        {
          instruction:
            "Return a self-contained final answer in summary by synthesizing the completed step results. Also return exactly one criteria item for every acceptance criterion. Each item needs criterionIndex, accepted, reason, and evidenceIds chosen only from supplied evidence. Do not accept unsupported claims.",
          goal: input.task.goal,
          stepResults: input.stepResults,
          evidence: input.evidence,
        },
        signal,
        input.task.taskId,
        "verification",
        [],
        input.task.originHost,
      ),
  };

  return { planner, verifier, worker };
};
