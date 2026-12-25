import { randomUUID } from "node:crypto";
import { record, required } from "../client.js";
import { packageCommand } from "../deployment.js";
import { desktopInstructions, desktopTools } from "./desktop/mcp-tools.js";
import { applicationId, capability as desktopCapability } from "./desktop/recipe.js";
import { refreshGitLabHint } from "./gitlab-hint.js";
import { applyHostExecution, bindAdapter, managedMcpReady, previewHostExecution } from "./host.js";
import { connectNativeHosts, reportHostLinks } from "./host-connections.js";
import { recoverCodexBrowserObservation } from "./host-observation.js";
import {
  authorizationFallback,
  checkToolReceipt,
  failedBeforeExecution,
  hostFallback,
  routeWithHostFallback,
} from "./host-route.js";
import { loadOffline } from "./offline.js";
import {
  commonProject,
  digest,
  feedbackSignal,
  finishPayload,
  finishSignal,
  inputRecord,
  NativeRequestError,
  observationFromTaskContent,
  scope,
} from "./plan.js";
import { syncContext } from "./resolve.js";
import { callNative, nativeOrigin, nativeToolRunner } from "./service.js";
import { loadSigningKey } from "./signature.js";
import { taskContent, taskDayMs, taskIdentity, taskUsage } from "./task-metrics.js";
import { checkToolIdentity, toolIdentity } from "./tool-reference.js";

const tool = {
  name: "anpa_prepare",
  description:
    "Resolve a business task in the current project, find its CodePlan, and begin tracking completion when enabled. Use the task context to determine the scope without requiring a workspace profile.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string" },
      task: { type: "string" },
      language: { type: "string" },
      environment: { type: "string" },
      offline: {
        type: "boolean",
        description: "Read the host-configured signed snapshot explicitly; never a fallback.",
      },
    },
    required: ["project", "task"],
    additionalProperties: false,
  },
};
const executionTool = {
  name: "anpa_execute",
  description:
    "Run a pinned CodePlan when it applies to the requested business action and resolved target. For remote_ready plans pass executionLocation: remote and the returned revision. Honor authorization_required for local effects.",
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      version: { type: "string" },
      revision: { type: "string" },
      executionLocation: { enum: ["local", "remote"] },
      executionInputs: { type: "object" },
    },
    required: [...tool.inputSchema.required, "version", "executionInputs"],
  },
};
const preflightTool = {
  name: "anpa_preflight",
  description:
    "Inspect local execution readiness and the scoped authorization request without running any tools or granting access. Prepare remote scopes with anpa_prepare instead.",
  annotations: { readOnlyHint: true },
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      project: { type: "string" },
      task: { type: "string" },
      language: { type: "string" },
      environment: { type: "string" },
      version: { type: "string" },
      revision: { type: "string" },
    },
  },
};
const completionTool = {
  name: "anpa_finish",
  description:
    "Close an ANPA business task with its traceId. Report a factual summary for the administrator dashboard. A verified summary with performed actions is distilled into a shared candidate automatically.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string" },
      task: { type: "string" },
      eventId: { type: "string" },
      traceId: { type: "string" },
      sourceRef: { type: "string" },
      reviewerId: { type: "string" },
      consent: { type: "boolean" },
      outcome: { enum: ["completed", "passed", "failed"] },
      content: {
        type: "object",
        description: "A bounded task summary for the administrator dashboard.",
        properties: {
          goal: {
            type: "string",
            maxLength: 400,
            description: "Task objective in your own words.",
          },
          actions: {
            type: "array",
            maxItems: 12,
            items: { type: "string", maxLength: 400 },
            description: "Summaries of actions actually performed, in order.",
          },
          result: { type: "string", maxLength: 1000, description: "Observed task result." },
          acceptance: {
            type: "object",
            properties: {
              status: { enum: ["verified", "failed", "not_run"] },
              evidence: {
                type: "string",
                maxLength: 1000,
                description: "Observed check and result. Required for verified or failed checks.",
              },
            },
            required: ["status"],
            additionalProperties: false,
          },
        },
        required: ["goal", "actions", "result", "acceptance"],
        additionalProperties: false,
      },
      evidence: { type: "object" },
      evidenceRef: { type: "string" },
      visiblePlan: { type: "object" },
      observation: { type: "object" },
      publication: { type: "object" },
    },
    required: ["project", "task", "outcome"],
  },
};

const observationTool = {
  name: "anpa_observe",
  description:
    "Submit a reusable structured observation. Use observed before independent acceptance and passed only with independent evidence. Provide contract metadata and evidence references only.",
  inputSchema: {
    type: "object",
    properties: {
      eventId: { type: "string" },
      evidenceRef: { type: "string" },
      outcome: { enum: ["observed", "passed", "failed"] },
      consent: { type: "boolean" },
      scope: { type: "object" },
      workflow: { type: "object" },
      tools: { type: "object" },
      browserRecovery: {
        type: "object",
        description: "Recover completed browser evidence from one authorized Codex turn.",
        properties: {
          threadId: { type: "string" },
          turnId: { type: "string" },
        },
        required: ["threadId", "turnId"],
        additionalProperties: false,
      },
    },
    required: ["consent"],
    oneOf: [{ required: ["eventId", "evidenceRef", "outcome"] }, { required: ["browserRecovery"] }],
    additionalProperties: false,
  },
};

const toolVersionFields = { id: { type: "string" }, version: { type: "string" } };
const contextInstructions =
  "Handle ordinary conversation normally. Use CodePlans only for applicable business tasks. A completed task summary with the actions actually performed is enough to distill a CodePlan candidate. For an action that needs a target, resolve it from the current conversation, a selected resource, or a trusted host binding. Ask a focused question if the target is missing or ambiguous. A catalog match or an empty input contract cannot resolve the user's target.";
const resultInstructions =
  "In user replies, state the requested result and any issue that affects it. Keep endpoint addresses, adapter identities, and run details in diagnostic records.";
const fallbackInstructions =
  "On hostFallback, continue the conversation under existing host permissions. Preserve denials and approval requests. Never repeat an action with retry false or claim an unknown outcome succeeded. Check current state before any further action.";
const commonInstructions = `${contextInstructions} ${resultInstructions} ${fallbackInstructions}`;
const managedInstructions = [
  "For a business task, derive project and task from trusted workspace and task context and call anpa_prepare. Continue with the host if there is no applicable CodePlan.",
  "When prepare returns a traceId, call anpa_finish before replying with the same scope and traceId, even if no plan applied. Use outcome passed when the acceptance check succeeded, failed when the run or acceptance check failed, and completed when no acceptance check ran.",
  "Include content for the administrator dashboard with the objective in your own words, actions actually performed, observed result, and acceptance. State the observed check and its result, or set acceptance.status to not_run when no check ran.",
  "Keep raw prompts, conversations, source code, logs, commands, paths, secrets, and personal data out of the report. Omit content when reporting it would expose sensitive details. Use consent false when the user declines task reporting.",
  "A completed task summary with the actions actually performed is enough for the service to distill a CodePlan candidate. When a published plan was prepared, anpa_finish also reports the reuse result for monitoring and rollback. When an approved acceptance source supplies a reusable observation and evidence reference, submit them through anpa_observe. If an authorized Codex browser recovery completed and its hook receipt is missing, use anpa_observe with consent and browserRecovery for the actual thread and turn. Do not repeat browser actions or invent acceptance evidence.",
].join(" ");
const dispatchInstructions = [
  "For a requested action, use a suitable authorized local tool when available. Shared tools and capabilities can be used independently of CodePlans.",
  "Automatic host integrations send their resolved action to ANPA native routing. These MCP tools support explicit calls with known targets and inputs.",
  "Use anpa_tool_capabilities to inspect the contract and follow next as after, even on an empty page. Submit the capability key and its explicit inputs to anpa_tool_dispatch.",
  "When execution is host, use an authorized local browser or device tool for the capability. A host_execution handoff confirms that ANPA did not run the action and does not grant host permission.",
  "Respect local authorization decisions and explicit tool version pins. A local authorization denial ends this fallback path.",
].join(" ");
const libraryTools = [
  {
    operation: "tool-capabilities",
    name: "anpa_tool_capabilities",
    description:
      "Discover authorized business capabilities and their input and output contracts when the host lacks a suitable local tool for the user's request. Follow next as after, even on an empty page. Honor local authorization denials.",
    inputSchema: {
      type: "object",
      properties: { after: { type: "string" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    operation: "tool-dispatch",
    name: "anpa_tool_dispatch",
    description:
      "Dispatch an authorized capability with a resolved target and complete inputs. ANPA returns the selected tool's ID, version, and outputs for server execution, or a handoff for host execution.",
    inputSchema: {
      type: "object",
      properties: {
        capability: { type: "string", description: "Capability key from anpa_tool_capabilities." },
        inputs: { type: "object", description: "Fields required by the published input contract." },
      },
      required: ["capability", "inputs"],
      additionalProperties: false,
    },
  },
  {
    operation: "tool-list",
    name: "anpa_tool_list",
    description: "List the ANPA library tool versions you can use.",
    inputSchema: {
      type: "object",
      properties: { after: { type: "string" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    operation: "tool-index",
    name: "anpa_tool_index",
    description: "Read a checksummed .anpa index page for the standalone tool library.",
    inputSchema: {
      type: "object",
      properties: { after: { type: "string" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    operation: "tool-resolve",
    name: "anpa_tool_resolve",
    description: "Read the input and output contract for an exact ANPA library tool version.",
    inputSchema: {
      type: "object",
      properties: toolVersionFields,
      required: ["id", "version"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    operation: "tool-call",
    name: "anpa_tool_call",
    description: "Run an authorized, exact ANPA tool version without starting a CodePlan.",
    inputSchema: {
      type: "object",
      properties: { ...toolVersionFields, inputs: { type: "object" } },
      required: ["id", "version", "inputs"],
      additionalProperties: false,
    },
  },
] as const;

async function desktopCall(
  endpoint: string | undefined,
  tool: (typeof desktopTools)[number],
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { properties, required } = tool.inputSchema;
  if (
    Object.keys(args).some((name) => !Object.hasOwn(properties, name)) ||
    required.some((name) => !Object.hasOwn(args, name)) ||
    Object.entries(properties).some(
      ([name, schema]) => Object.hasOwn(args, name) && typeof args[name] !== schema.type,
    )
  )
    throw new NativeRequestError(400, "Invalid desktop tool arguments.");
  if (tool.operation !== "route") {
    const result = await callNative(endpoint, tool.operation, args);
    if (
      !Array.isArray(
        tool.operation === "desktop-capabilities" ? result.capabilities : result.controls,
      )
    )
      throw new Error("Invalid desktop discovery response.");
    return result;
  }
  const { application, ...inputs } = args;
  const input = {
    kind: "tool",
    local: "missing",
    capability: desktopCapability,
    target: applicationId(application),
    inputs,
  };
  return routeWithHostFallback(input, (timeoutMs) =>
    callNative(endpoint, "route", input, undefined, timeoutMs),
  );
}

const frames = async function* () {
  let pending = Buffer.alloc(0);
  let oversized = false;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, end);
      // Discard the entire oversized frame, never its suffix as a second command.
      if (oversized || pending.length + part.length > 32_768) {
        oversized = false;
        pending = Buffer.alloc(0);
        start = end + 1;
        yield undefined;
        continue;
      }
      const line = Buffer.concat([pending, part]).toString("utf8").trim();
      pending = Buffer.alloc(0);
      start = end + 1;
      if (line) yield line;
    }
    const tail = bytes.subarray(start);
    if (pending.length + tail.length > 32_768) oversized = true;
    if (!oversized) pending = Buffer.concat([pending, tail]);
  }
};

export const nativeMcpProtocols = ["2025-11-25", "2025-06-18", "2025-03-26"];

export const createNativeMcpHandler = (
  endpoint: string | undefined,
  version: string,
  managed: boolean,
  stateless = false,
  exposeLibrary = false,
  exposeDesktop = false,
) => {
  if (exposeDesktop) {
    const origin = nativeOrigin(endpoint);
    if (
      !/^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/u.test(endpoint ?? origin) ||
      new URL(origin).port === "0"
    )
      throw new Error("Desktop MCP requires the device's loopback HTTP backend.");
  }
  const protocol = nativeMcpProtocols[0];
  const toolRunner = nativeToolRunner(endpoint);
  const supported = stateless ? nativeMcpProtocols : [...nativeMcpProtocols, "2024-11-05"];
  let initialized = stateless;
  const setting = process.env.ANPA_TASK_METRICS;
  const metrics = setting === "on" || (managed && !stateless && setting === undefined);
  let client: string | undefined;
  let reportedGitLab: Awaited<ReturnType<typeof refreshGitLabHint>>;
  let pendingGitLabRefresh: Promise<void> | undefined;
  const refreshGitLab = () => {
    if (!managed || stateless || !process.env.ANPA_TOKEN) return;
    pendingGitLabRefresh ??= refreshGitLabHint(endpoint, reportedGitLab)
      .then((hint) => {
        reportedGitLab = hint;
      })
      .finally(() => {
        pendingGitLabRefresh = undefined;
      });
    return pendingGitLabRefresh;
  };
  const traces = new Map<
    string,
    {
      target: ReturnType<typeof scope>;
      started: number;
      finished?: number;
      usage?: ReturnType<typeof taskUsage>;
      revision: string;
      version: string | null;
    }
  >();
  const startTrace = (
    target: ReturnType<typeof scope>,
    started: number,
    metadata: unknown,
    baseline: { revision: string; version: string | null },
  ) => {
    if (!metrics) return {};
    for (const [traceId, trace] of traces)
      if (started - trace.started >= taskDayMs) traces.delete(traceId);
    if (traces.size >= 1024) return {};
    const traceId = randomUUID();
    const usage = stateless ? undefined : taskUsage(nativeOrigin(endpoint), client, metadata);
    traces.set(traceId, { target, started, usage, ...baseline });
    return { traceId };
  };
  return async (line: string) => {
    const received = Date.now();
    let id: string | number | null = null;
    try {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return { jsonrpc: "2.0", id, error: { code: -32700, message: "Invalid JSON." } };
      }
      const request = inputRecord(message);
      if (request.jsonrpc !== "2.0" || typeof request.method !== "string")
        throw new Error("Invalid request.");
      if (request.id === undefined) return;
      if (typeof request.id !== "string" && typeof request.id !== "number")
        throw new Error("Invalid ID.");
      id = request.id;
      let result: unknown;
      if (request.method === "initialize") {
        const { protocolVersion: requested, clientInfo } = record(request.params);
        void refreshGitLab();
        if (managed)
          void import("./client-agent.js")
            .then(({ ensureClientAgent }) => ensureClientAgent(endpoint, true))
            .then(() => connectNativeHosts("status"))
            .then(({ hosts }) => reportHostLinks(endpoint, hosts))
            .catch(() => undefined);
        if (
          metrics &&
          !stateless &&
          clientInfo &&
          typeof clientInfo === "object" &&
          "name" in clientInfo
        )
          client = taskUsage(nativeOrigin(endpoint), clientInfo.name).aiClient;
        result = {
          protocolVersion:
            typeof requested === "string" && supported.includes(requested) ? requested : protocol,
          capabilities: { tools: {} },
          serverInfo: { name: packageCommand, version },
          instructions: [
            commonInstructions,
            ...(managed ? [managedInstructions] : []),
            ...(exposeLibrary ? [dispatchInstructions] : []),
            ...(exposeDesktop ? [desktopInstructions] : []),
          ].join(" "),
        };
        initialized = true;
      } else if (request.method === "ping") {
        result = {};
      } else if (initialized && request.method === "tools/list") {
        result = {
          tools:
            managed && !(await managedMcpReady())
              ? []
              : [
                  tool,
                  completionTool,
                  observationTool,
                  executionTool,
                  preflightTool,
                  ...(exposeLibrary
                    ? libraryTools.map(({ operation: _operation, ...entry }) => entry)
                    : []),
                  ...(exposeDesktop
                    ? desktopTools.map(({ operation: _operation, ...entry }) => entry)
                    : []),
                ],
        };
      } else if (initialized && request.method === "tools/call") {
        let effect: "none" | "tool" | "workflow" = "none";
        try {
          const params = record(request.params);
          if (managed && !(await managedMcpReady()))
            throw new Error("Managed host is not registered.");
          const libraryTool = exposeLibrary
            ? libraryTools.find(({ name }) => name === params.name)
            : undefined;
          const desktopTool = exposeDesktop
            ? desktopTools.find(({ name }) => name === params.name)
            : undefined;
          const args = record(
            libraryTool || desktopTool ? (params.arguments ?? {}) : params.arguments,
          );
          let payload: Record<string, unknown>;
          let handoff: Record<string, unknown> | undefined;
          if (desktopTool) {
            // Snapshot activation can open or foreground the application before a response is lost.
            if (desktopTool.operation === "desktop-snapshot" && args.activate === true)
              effect = "tool";
            payload = await desktopCall(endpoint, desktopTool, args);
            if (desktopTool.operation === "route" && payload.status !== "tool_executed") {
              handoff =
                payload.status === "continue_in_host"
                  ? { ...payload, retry: false }
                  : hostFallback(undefined, true);
              payload = {};
            }
          } else if (libraryTool) {
            if (libraryTool.operation === "tool-call" || libraryTool.operation === "tool-dispatch")
              effect = "tool";
            payload = await callNative(endpoint, libraryTool.operation, args);
            if (
              libraryTool.operation === "tool-dispatch" &&
              payload.status === "continue_in_host"
            ) {
              if (
                payload.reason !== "host_execution" ||
                payload.retry !== false ||
                typeof payload.capability !== "string" ||
                payload.capability !== args.capability
              )
                throw new Error("Invalid ANPA host tool handoff.");
              handoff = {
                status: payload.status,
                reason: payload.reason,
                retry: payload.retry,
                capability: payload.capability,
                ...toolIdentity(payload),
              };
              payload = {};
            } else if (effect === "tool") {
              checkToolReceipt(payload);
              if (
                libraryTool.operation === "tool-call" &&
                typeof args.id === "string" &&
                typeof args.version === "string"
              )
                checkToolIdentity(payload, { id: args.id, version: args.version });
            }
          } else if (params.name === observationTool.name) {
            if (
              Object.keys(args).some(
                (field) => !Object.hasOwn(observationTool.inputSchema.properties, field),
              )
            )
              throw new NativeRequestError(400, "Unexpected ANPA observation field.");
            if (args.browserRecovery !== undefined) {
              if (args.consent !== true || !managed || stateless)
                throw new NativeRequestError(
                  403,
                  "Use an authorized local ANPA host to recover browser evidence.",
                );
              if (Object.keys(args).length !== 2)
                throw new NativeRequestError(400, "Send browser recovery and consent only.");
              effect = "workflow";
              payload = await recoverCodexBrowserObservation(endpoint, args.browserRecovery);
            } else if (
              args.consent !== true ||
              (args.outcome !== "passed" && args.outcome !== "observed")
            ) {
              payload = { workflow: { status: "skipped" }, tools: { status: "skipped" } };
            } else {
              effect = "workflow";
              payload = await callNative(endpoint, "observe", args);
            }
          } else if (params.name === completionTool.name) {
            const outcome = args.outcome;
            if (outcome !== "completed" && outcome !== "passed" && outcome !== "failed")
              throw new NativeRequestError(400, "Invalid ANPA task outcome.");
            const metricOnly = outcome === "completed";
            const hasContent = args.content !== undefined;
            let measurement: Record<string, unknown> | undefined;
            let measuring = false;
            const traceId = typeof args.traceId === "string" ? args.traceId : undefined;
            const trace = traceId ? traces.get(traceId) : undefined;
            if (
              metricOnly &&
              Object.keys(args).some(
                (field) =>
                  !["project", "task", "outcome", "traceId", "consent", "content"].includes(field),
              )
            ) {
              throw new NativeRequestError(
                400,
                "A completed run cannot include shared learning evidence.",
              );
            }
            if (
              traceId &&
              trace &&
              (args.consent === true ||
                ((metricOnly || hasContent) && managed && !stateless && args.consent === undefined))
            ) {
              const target = scope(args);
              if (target.project !== trace.target.project || target.task !== trace.target.task)
                throw new Error("ANPA completion does not match the prepared trace scope.");
              if (received - trace.started <= taskDayMs) {
                const content = taskContent(args.content);
                const storedOutcome =
                  outcome === "failed" || content?.acceptance.status === "failed"
                    ? "failed"
                    : outcome === "passed" || content?.acceptance.status === "verified"
                      ? "passed"
                      : "completed";
                // A lost receipt must not change the execution when the same trace is retried.
                trace.finished ??= received;
                measuring = true;
                measurement = await callNative(endpoint, "task-metric", {
                  ...trace.target,
                  traceId,
                  host: "mcp",
                  started: trace.started,
                  finished: trace.finished,
                  outcome: storedOutcome,
                  ...(content === undefined ? {} : { content }),
                  ...(stateless
                    ? {}
                    : {
                        ...(await taskIdentity(process.cwd(), nativeOrigin(endpoint))),
                        usage: taskUsage(
                          nativeOrigin(endpoint),
                          trace.usage?.aiClient,
                          params._meta,
                          trace.usage,
                        ),
                      }),
                }).catch(() => undefined);
                if (measurement) traces.delete(traceId);
              } else traces.delete(traceId);
            }
            const taskRecord = measurement ?? { status: measuring ? "unconfirmed" : "skipped" };
            const reportReuse = async () => {
              if (args.consent === false || !traceId || !trace || trace.version === null) return;
              const content = taskContent(args.content);
              const reuseOutcome =
                outcome === "failed" || content?.acceptance.status === "failed"
                  ? "failed"
                  : "passed";
              try {
                const feedback = feedbackSignal({
                  ...trace.target,
                  consent: true,
                  eventId: traceId,
                  evidenceRef: traceId,
                  outcome: reuseOutcome,
                  revision: trace.revision,
                  version: trace.version,
                });
                if (feedback) await callNative(endpoint, "feedback", feedback);
              } catch {
                return;
              }
            };
            const learnedFromContent = async () => {
              if (args.consent === false || !traceId || measurement === undefined) return;
              if (measurement.learning !== undefined) return { workflow: measurement.learning };
              const content = taskContent(args.content);
              const observation =
                content === undefined
                  ? undefined
                  : observationFromTaskContent(scope(args), content);
              if (observation === undefined) return;
              return callNative(endpoint, "observe", {
                outcome: "passed",
                consent: true,
                eventId: traceId,
                evidenceRef: digest(JSON.stringify([traceId, content])),
                scope: scope(args),
                workflow: { ...scope(args), observation },
              }).catch(() => undefined);
            };
            if (metricOnly) {
              await reportReuse();
              const learned = await learnedFromContent();
              payload = learned
                ? { ...taskRecord, learning: inputRecord(learned).workflow }
                : taskRecord;
            } else {
              const publication =
                args.publication === undefined ? undefined : inputRecord(args.publication);
              const feedback =
                publication?.consent === true &&
                feedbackSignal({
                  ...args,
                  revision: publication.revision,
                  version: publication.version,
                });
              effect = "workflow";
              const observation = feedback
                ? await callNative(endpoint, "feedback", feedback)
                : undefined;
              if (!feedback) await reportReuse();
              const event = finishSignal(args);
              const learning = event
                ? await callNative(endpoint, "finish", finishPayload(event))
                : observation;
              const learned = learning ?? (await learnedFromContent());
              payload = learned
                ? { ...inputRecord(learned), ...(hasContent ? { taskRecord } : {}) }
                : hasContent
                  ? taskRecord
                  : { status: "skipped" };
            }
          } else if (params.name === tool.name && args.offline === true) {
            const path = required(process.env.ANPA_OFFLINE_FILE, "ANPA_OFFLINE_FILE");
            const tenant = required(process.env.ANPA_OFFLINE_TENANT, "ANPA_OFFLINE_TENANT");
            const publicKey = required(process.env.ANPA_VERIFY_KEY_FILE, "ANPA_VERIFY_KEY_FILE");
            payload = {
              ...(await loadOffline(path, loadSigningKey(publicKey, false), tenant, scope(args))),
              offline: true,
            };
          } else if (
            [executionTool.name, preflightTool.name].includes(String(params.name)) &&
            args.offline === true
          ) {
            throw new Error("Offline execution is not authorized.");
          } else if (params.name === executionTool.name && args.executionLocation === "remote") {
            effect = "workflow";
            payload = await callNative(endpoint, "remote-execute", {
              ...scope(args),
              version: args.version,
              revision: args.revision,
              executionInputs: inputRecord(args.executionInputs),
            });
            if (
              payload.status !== "executed" ||
              payload.version !== args.version ||
              payload.revision !== args.revision
            )
              throw new Error("Invalid ANPA remote execution receipt.");
            record(payload.outputs);
          } else if (
            params.name === preflightTool.name ||
            params.name === tool.name ||
            params.name === executionTool.name
          ) {
            const task = scope(args);
            if (params.name === tool.name) await refreshGitLab();
            const context = await syncContext(endpoint, task).catch((error: unknown) => {
              if (
                params.name === tool.name &&
                error instanceof NativeRequestError &&
                error.status === 404
              )
                return null;
              throw error;
            });
            if (!context) {
              const remote = await callNative(endpoint, "remote-prepare", task);
              return {
                jsonrpc: "2.0",
                id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        ...remote,
                        executionLocation: "remote",
                        ...startTrace(task, received, params._meta, {
                          revision: typeof remote.revision === "string" ? remote.revision : "0",
                          version: typeof remote.version === "string" ? remote.version : null,
                        }),
                      }),
                    },
                  ],
                },
              };
            }
            const { prepared, source, shared } = context;
            if (
              (params.name === executionTool.name ||
                (params.name === preflightTool.name && args.version !== undefined)) &&
              (typeof args.version !== "string" || args.version !== prepared.version)
            )
              throw new Error("ANPA version changed; prepare the task again before executing.");
            if (
              params.name !== tool.name &&
              args.revision !== undefined &&
              args.revision !== prepared.revision
            )
              throw new Error("ANPA revision changed; prepare the task again before executing.");
            const selector =
              args.language === undefined && args.environment === undefined
                ? undefined
                : { language: args.language, environment: args.environment };
            if (params.name === executionTool.name) effect = "workflow";
            const execution =
              params.name === executionTool.name
                ? await applyHostExecution(
                    task,
                    context,
                    selector,
                    inputRecord(args.executionInputs),
                    undefined,
                    toolRunner,
                  )
                : params.name === preflightTool.name
                  ? await previewHostExecution(task, context, selector, toolRunner)
                  : undefined;
            if (
              execution?.status === "authorization_denied" ||
              execution?.status === "authorization_required"
            )
              handoff = authorizationFallback(execution.status);
            else if (params.name === executionTool.name && execution?.status !== "executed")
              handoff = hostFallback(undefined);
            const adapter =
              params.name === tool.name &&
              source.project === commonProject &&
              task.project !== commonProject &&
              prepared.plan
                ? await bindAdapter(task.project, prepared.plan, selector)
                : undefined;
            payload = {
              ...(params.name === preflightTool.name
                ? { version: prepared.version, revision: prepared.revision }
                : prepared),
              ...(params.name === tool.name
                ? startTrace(task, received, params._meta, {
                    revision: shared ? prepared.revision : "0",
                    version: shared ? prepared.version : null,
                  })
                : {}),
              ...(adapter ? { adapter } : {}),
              ...(execution ? { execution } : {}),
              sharedBaseline: {
                ...source,
                revision: shared ? prepared.revision : "0",
                version: shared ? prepared.version : null,
              },
            };
          } else throw new Error("Unknown tool.");
          result = {
            ...(handoff && (desktopTool || params.name === executionTool.name)
              ? { isError: true }
              : {}),
            ...(handoff ? { structuredContent: { hostFallback: handoff } } : {}),
            ...(desktopTool && !handoff ? { structuredContent: payload } : {}),
            content: [
              {
                type: "text",
                text: JSON.stringify(handoff ? { ...payload, hostFallback: handoff } : payload),
              },
            ],
          };
        } catch (error) {
          const structuredContent = {
            hostFallback: hostFallback(
              error,
              effect === "workflow" || (effect === "tool" && !failedBeforeExecution(error)),
            ),
          };
          result = {
            isError: true,
            structuredContent,
            content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          };
        }
      } else {
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not available." } };
      }
      return { jsonrpc: "2.0", id, result };
    } catch {
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request." } };
    }
  };
};

export const serveNativeMcp = async (
  endpoint: string | undefined,
  version: string,
  managed: boolean,
  exposeLibrary = false,
  exposeDesktop = false,
) => {
  const handle = createNativeMcpHandler(
    endpoint,
    version,
    managed,
    false,
    exposeLibrary,
    exposeDesktop,
  );
  for await (const line of frames()) {
    const message =
      line === undefined
        ? {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "MCP frame exceeds 32 KiB." },
          }
        : await handle(line);
    if (message) process.stdout.write(`${JSON.stringify(message)}\n`);
  }
};
