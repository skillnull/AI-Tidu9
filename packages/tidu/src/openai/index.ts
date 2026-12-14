import type { TiduConfiguration } from "../config/index.js";

export interface OpenAiModel {
  /** Stable model identifier selected by compatible clients. */
  id: string;
  /** Unix timestamp for the active virtual-model snapshot. */
  created: number;
  /** OpenAI-compatible object discriminator. */
  object: "model";
  /** Provider attribution retained under custom display names. */
  owned_by: string;
  /** Human-readable virtual-model name shown by compatible client catalogs. */
  display_name: string;
}

export interface OpenAiModelList {
  /** Currently available virtual models. */
  data: readonly OpenAiModel[];
  /** OpenAI-compatible list discriminator. */
  object: "list";
}

export interface OpenAiErrorBody {
  /** OpenAI-compatible error details. */
  error: {
    /** Stable machine-readable error code. */
    code: string;
    /** Human-readable error without request content or secrets. */
    message: string;
    /** Component responsible for a routed inference failure. */
    failure_source?: "ai-tidu9" | "official-codex";
    /** Concise underlying failure reason without recovery instructions. */
    reason?: string;
    /** Ordered recovery actions safe to show to the user. */
    next_steps?: readonly string[];
    /** Request field responsible for the failure when applicable. */
    param: string | null;
    /** Broad category, preserving upstream types such as service_unavailable_error. */
    type: string;
  };
}

export interface OpenAiRequestValidation {
  /** Whether the request can proceed to provider routing. */
  valid: boolean;
  /** Error returned when valid is false. */
  error?: OpenAiErrorBody;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ResponsesTerminalFailure {
  /** Authoritative status of the unsuccessful response. */
  status: "failed" | "incomplete" | "cancelled";
  /** Protocol reason when generation reached an output limit or content filter. */
  incompleteReason?: string;
  /** Upstream error details, before the caller applies public diagnostic rules. */
  error: { code?: unknown; message?: unknown; type?: unknown };
}

export const readResponsesTerminalFailure = (
  body: unknown,
  streaming = false,
): ResponsesTerminalFailure | undefined => {
  if (!isRecord(body)) return undefined;
  const response = isRecord(body.response) ? body.response : body;
  const event = typeof body.type === "string" ? body.type : "";
  const eventStatus =
    event === "response.failed" || event === "response.incomplete" || event === "response.cancelled"
      ? event.slice("response.".length)
      : undefined;
  const declaredStatus = eventStatus ?? response.status;
  const hasError = response.error !== null && response.error !== undefined;
  const nonTerminalJson =
    !streaming && event === "" && (declaredStatus === "queued" || declaredStatus === "in_progress");
  const status =
    eventStatus ?? (hasError ? "failed" : nonTerminalJson ? "incomplete" : declaredStatus);
  if (status !== "failed" && status !== "incomplete" && status !== "cancelled") return undefined;
  const details = isRecord(response.incomplete_details) ? response.incomplete_details : undefined;
  const diagnosticReason =
    status === "incomplete" && typeof details?.reason === "string" && details.reason.trim() !== ""
      ? details.reason
      : undefined;
  const incompleteReason =
    status === "incomplete" && nonTerminalJson
      ? "upstream_response_not_terminal"
      : status === "incomplete" &&
          typeof details?.reason === "string" &&
          /^[a-z][a-z0-9_]{0,63}$/u.test(details.reason)
        ? details.reason
        : undefined;
  const error = isRecord(response.error) ? response.error : {};
  return {
    status,
    ...(incompleteReason === undefined ? {} : { incompleteReason }),
    error: {
      code: error.code ?? `agent_model_stream_${status}`,
      message:
        error.message ??
        (typeof response.error === "string" && response.error.trim() !== ""
          ? response.error
          : undefined) ??
        diagnosticReason ??
        incompleteReason ??
        (event === "response.completed"
          ? "Provider response did not complete successfully."
          : status === "failed"
            ? "Agent model stream failed."
            : `Agent model response was ${status}.`),
      type: error.type,
    },
  };
};

export interface ChatFunctionCall {
  /** Opaque identifier used by the client when returning the function result. */
  id: string;
  /** Chat Completions function tool discriminator. */
  type: "function";
  /** Caller-registered function and its serialized arguments. */
  function: { name: string; arguments: string };
}

export interface ChatCompletionChoice {
  /** Choice index from the model response. */
  index: number;
  /** Stable assistant fields supported by the Chat Completions endpoint. */
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: readonly ChatFunctionCall[];
    refusal?: string;
  };
  /** Exact reason the provider stopped producing this choice. */
  finish_reason: string | null;
}

export const readChatCompletionChoices = (body: unknown): ChatCompletionChoice[] => {
  if (!isRecord(body) || !Array.isArray(body.choices)) return [];
  return body.choices.flatMap((item, position): ChatCompletionChoice[] => {
    if (!isRecord(item) || !isRecord(item.message)) return [];
    const message = item.message;
    const content =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .flatMap((part) =>
                isRecord(part) && typeof part.text === "string" ? [part.text] : [],
              )
              .join("")
          : null;
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.filter(isChatToolCall)
      : [];
    const refusal = typeof message.refusal === "string" ? message.refusal : undefined;
    if (message.content != null && content === null && toolCalls.length === 0 && !refusal)
      return [];
    return [
      {
        index:
          typeof item.index === "number" && Number.isSafeInteger(item.index) && item.index >= 0
            ? item.index
            : position,
        message: {
          role: "assistant",
          content,
          ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          ...(refusal === undefined ? {} : { refusal }),
        },
        finish_reason: typeof item.finish_reason === "string" ? item.finish_reason : null,
      },
    ];
  });
};

export const readChatCompletionTerminalFailure = (
  body: unknown,
  streaming = false,
): string | undefined => {
  if (!isRecord(body) || !Array.isArray(body.choices)) return undefined;
  for (const choice of body.choices) {
    if (!isRecord(choice)) continue;
    const reason = choice.finish_reason;
    if (
      (reason != null && (typeof reason !== "string" || reason.trim() === "")) ||
      (!streaming && body.object === "chat.completion" && reason === null)
    )
      return "The model reported an invalid chat finish reason.";
    if (!streaming && reason === "tool_calls") {
      const calls = isRecord(choice.message) ? choice.message.tool_calls : undefined;
      if (!Array.isArray(calls) || calls.length === 0 || !calls.every(isChatToolCall))
        return "The model finished with tool_calls but did not return valid tool calls.";
    }
  }
  return undefined;
};

export const requestRequiresToolExecution = (body: Readonly<Record<string, unknown>>): boolean =>
  Array.isArray(body.tools) &&
  body.tools.length > 0 &&
  (body.tool_choice === "required" || isRecord(body.tool_choice));

export const createOpenAiError = (
  code: string,
  message: string,
  type: OpenAiErrorBody["error"]["type"],
  param: string | null = null,
  diagnostic?: Pick<OpenAiErrorBody["error"], "failure_source" | "next_steps" | "reason">,
): OpenAiErrorBody => ({ error: { code, message, param, type, ...diagnostic } });

export const createOpenAiModel = (
  configuration: TiduConfiguration,
  activatedAt: string,
): OpenAiModel => ({
  id: configuration.activeProfileId,
  created: Math.floor(Date.parse(activatedAt) / 1_000),
  object: "model",
  owned_by: "AI-Tidu9",
  display_name: configuration.virtualModelName,
});

export const createCompanyModelId = (model: string): string | undefined => {
  const normalizedModel = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return normalizedModel === "" ? undefined : `company-${normalizedModel}`;
};

export const createProviderOpenAiModel = (
  provider: { model: string; type: string },
  activatedAt: string,
): OpenAiModel | undefined => {
  if (provider.type === "codex-host" || provider.type === "cursor-host") return undefined;
  const modelId = createCompanyModelId(provider.model);
  if (modelId === undefined) return undefined;
  return {
    id: modelId,
    created: Math.floor(Date.parse(activatedAt) / 1_000),
    object: "model",
    owned_by: "AI-Tidu9 company service",
    display_name: provider.model,
  };
};

const validateModel = (
  body: Record<string, unknown>,
  activeModelId: string,
): OpenAiRequestValidation => {
  if (typeof body.model !== "string" || body.model.trim() === "") {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_model",
        "model must be a non-empty string.",
        "invalid_request_error",
        "model",
      ),
    };
  }
  if (body.model !== activeModelId) {
    return {
      valid: false,
      error: createOpenAiError(
        "model_not_found",
        `The model '${body.model}' is not available.`,
        "invalid_request_error",
        "model",
      ),
    };
  }
  return { valid: true };
};

const isFunctionName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/u.test(value);

const REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const validateReasoningEffort = (
  body: Record<string, unknown>,
  protocol: "chat-completions" | "responses",
): OpenAiRequestValidation => {
  if (protocol === "responses" && body.reasoning !== undefined && !isRecord(body.reasoning)) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_reasoning",
        "reasoning must be an object when provided.",
        "invalid_request_error",
        "reasoning",
      ),
    };
  }
  const nestedEffort = isRecord(body.reasoning) ? body.reasoning.effort : undefined;
  const effort = nestedEffort ?? body.reasoning_effort;
  if (effort !== undefined && (typeof effort !== "string" || !REASONING_EFFORTS.has(effort))) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_reasoning_effort",
        "reasoning effort is not supported.",
        "invalid_request_error",
        nestedEffort === undefined ? "reasoning_effort" : "reasoning.effort",
      ),
    };
  }
  return { valid: true };
};

const isChatFunctionTool = (value: unknown): boolean =>
  isRecord(value) &&
  value.type === "function" &&
  isRecord(value.function) &&
  isFunctionName(value.function.name) &&
  (value.function.parameters === undefined || isRecord(value.function.parameters));

const isResponsesTool = (value: unknown, depth = 0): boolean => {
  if (!isRecord(value) || depth > 4) {
    return false;
  }
  if (value.type === "web_search" || value.type === "web_search_preview") {
    return (
      (value.search_context_size === undefined ||
        value.search_context_size === "low" ||
        value.search_context_size === "medium" ||
        value.search_context_size === "high") &&
      (value.user_location === undefined || isRecord(value.user_location))
    );
  }
  if (value.type === "tool_search") {
    return true;
  }
  if (!isFunctionName(value.name)) {
    return false;
  }
  if (value.type === "function") {
    return value.parameters === undefined || isRecord(value.parameters);
  }
  if (value.type === "custom") {
    return (
      (value.description === undefined || typeof value.description === "string") &&
      (value.format === undefined || isRecord(value.format))
    );
  }
  if (value.type === "namespace") {
    return (
      (value.description === undefined || typeof value.description === "string") &&
      Array.isArray(value.tools) &&
      value.tools.length > 0 &&
      value.tools.every((tool) => isResponsesTool(tool, depth + 1))
    );
  }
  return false;
};

const validateTools = (
  body: Record<string, unknown>,
  protocol: "chat-completions" | "responses",
): OpenAiRequestValidation => {
  if (body.tools !== undefined) {
    const toolIsValid = protocol === "chat-completions" ? isChatFunctionTool : isResponsesTool;
    if (!Array.isArray(body.tools) || !body.tools.every((tool) => toolIsValid(tool))) {
      const unsupportedTypes = Array.isArray(body.tools)
        ? [
            ...new Set(
              body.tools
                .filter((tool) => !toolIsValid(tool))
                .map((tool) => {
                  if (!isRecord(tool)) {
                    return "invalid";
                  }
                  if (typeof tool.type === "string" && tool.type !== "") {
                    return tool.type;
                  }
                  return `missing-type(${Object.keys(tool).sort().join("|")})`;
                }),
            ),
          ].join(", ")
        : "invalid";
      return {
        valid: false,
        error: createOpenAiError(
          "invalid_tools",
          `tools contains unsupported definitions: ${unsupportedTypes}.`,
          "invalid_request_error",
          "tools",
        ),
      };
    }
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    const validStringChoice = choice === "auto" || choice === "none" || choice === "required";
    const validObjectChoice =
      isRecord(choice) &&
      choice.type === "function" &&
      (protocol === "chat-completions"
        ? isRecord(choice.function) && isFunctionName(choice.function.name)
        : isFunctionName(choice.name));
    if (!validStringChoice && !validObjectChoice) {
      return {
        valid: false,
        error: createOpenAiError(
          "invalid_tool_choice",
          "tool_choice must select a valid function behavior.",
          "invalid_request_error",
          "tool_choice",
        ),
      };
    }
    const selectedName =
      validObjectChoice && isRecord(choice)
        ? protocol === "chat-completions" && isRecord(choice.function)
          ? choice.function.name
          : choice.name
        : undefined;
    const configuredNames = Array.isArray(body.tools)
      ? body.tools.flatMap((tool) => {
          if (!isRecord(tool)) {
            return [];
          }
          const name =
            protocol === "chat-completions" && isRecord(tool.function)
              ? tool.function.name
              : tool.name;
          return typeof name === "string" ? [name] : [];
        })
      : [];
    const requiresConfiguredTool = choice === "required" || typeof selectedName === "string";
    if (
      (requiresConfiguredTool && configuredNames.length === 0) ||
      (typeof selectedName === "string" && !configuredNames.includes(selectedName))
    ) {
      return {
        valid: false,
        error: createOpenAiError(
          "invalid_tool_choice",
          "tool_choice must reference a configured function.",
          "invalid_request_error",
          "tool_choice",
        ),
      };
    }
  }
  return { valid: true };
};

const isChatToolCall = (value: unknown): value is ChatFunctionCall =>
  isRecord(value) &&
  value.type === "function" &&
  typeof value.id === "string" &&
  value.id !== "" &&
  isRecord(value.function) &&
  isFunctionName(value.function.name) &&
  typeof value.function.arguments === "string";

export const validateChatCompletionRequest = (
  body: unknown,
  activeModelId: string,
): OpenAiRequestValidation => {
  if (!isRecord(body)) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_request_body",
        "Request body must be a JSON object.",
        "invalid_request_error",
      ),
    };
  }
  const modelValidation = validateModel(body, activeModelId);
  if (!modelValidation.valid) {
    return modelValidation;
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_messages",
        "messages must be a non-empty array.",
        "invalid_request_error",
        "messages",
      ),
    };
  }
  const messagesAreValid = body.messages.every((message) => {
    if (!isRecord(message) || typeof message.role !== "string") {
      return false;
    }
    const validContent =
      typeof message.content === "string" ||
      Array.isArray(message.content) ||
      ((message.content === null || message.content === undefined) &&
        message.role === "assistant" &&
        Array.isArray(message.tool_calls));
    const validToolCalls =
      message.tool_calls === undefined ||
      (Array.isArray(message.tool_calls) && message.tool_calls.every(isChatToolCall));
    const validToolResult = message.role !== "tool" || typeof message.tool_call_id === "string";
    return validContent && validToolCalls && validToolResult;
  });
  if (!messagesAreValid) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_messages",
        "Each message must contain a role and string or array content.",
        "invalid_request_error",
        "messages",
      ),
    };
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_stream",
        "stream must be a boolean when provided.",
        "invalid_request_error",
        "stream",
      ),
    };
  }
  const reasoningValidation = validateReasoningEffort(body, "chat-completions");
  if (!reasoningValidation.valid) return reasoningValidation;
  return validateTools(body, "chat-completions");
};

export const validateResponsesRequest = (
  body: unknown,
  activeModelId: string,
): OpenAiRequestValidation => {
  if (!isRecord(body)) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_request_body",
        "Request body must be a JSON object.",
        "invalid_request_error",
      ),
    };
  }
  const modelValidation = validateModel(body, activeModelId);
  if (!modelValidation.valid) {
    return modelValidation;
  }
  if (
    !(
      (typeof body.input === "string" && body.input.trim() !== "") ||
      (Array.isArray(body.input) && body.input.length > 0)
    )
  ) {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_input",
        "input must be a non-empty string or array.",
        "invalid_request_error",
        "input",
      ),
    };
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return {
      valid: false,
      error: createOpenAiError(
        "invalid_stream",
        "stream must be a boolean when provided.",
        "invalid_request_error",
        "stream",
      ),
    };
  }
  const reasoningValidation = validateReasoningEffort(body, "responses");
  if (!reasoningValidation.valid) return reasoningValidation;
  return validateTools(body, "responses");
};
