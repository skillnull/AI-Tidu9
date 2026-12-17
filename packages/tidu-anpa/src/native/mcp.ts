import { randomUUID } from "node:crypto";
import { record, required } from "../client.js";
import { packageCommand } from "../deployment.js";
import { applyHostExecution, bindAdapter, managedMcpReady, previewHostExecution } from "./host.js";
import { loadOffline } from "./offline.js";
import {
  commonProject,
  feedbackSignal,
  finishPayload,
  finishSignal,
  inputRecord,
  NativeRequestError,
  scope,
} from "./plan.js";
import { syncContext } from "./resolve.js";
import { callNative, nativeOrigin, nativeToolRunner } from "./service.js";
import { loadSigningKey } from "./signature.js";
import { taskDayMs, taskIdentity, taskUsage } from "./task-metrics.js";

const tool = {
  name: "anpa_prepare",
  description: "Get and pin the active ANPA CodePlan before execution.",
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
    "Run a pinned CodePlan using the approved adapter. For remote_ready plans pass executionLocation: remote and the returned revision. Honor authorization_required for local effects.",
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
    "Submit an explicitly authorized completion for independent review. With consent and metrics enabled, return the traceId from anpa_prepare to record task statistics under the authenticated user.",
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
      outcome: { enum: ["passed", "failed"] },
      evidence: { type: "object" },
      evidenceRef: { type: "string" },
      visiblePlan: { type: "object" },
      observation: { type: "object" },
      publication: { type: "object" },
    },
    required: ["project", "task", "eventId", "consent", "outcome"],
  },
};

const toolVersionFields = { id: { type: "string" }, version: { type: "string" } };
const libraryTools = [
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

const frames = async function* () {
  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, end);
      if (pending.length + part.length > 32_768) throw new Error("MCP frame exceeds 32 KiB.");
      const line = Buffer.concat([pending, part]).toString("utf8").trim();
      pending = Buffer.alloc(0);
      start = end + 1;
      if (line) yield line;
    }
    const tail = bytes.subarray(start);
    if (pending.length + tail.length > 32_768) throw new Error("MCP frame exceeds 32 KiB.");
    pending = Buffer.concat([pending, tail]);
  }
};

export const nativeMcpProtocols = ["2025-11-25", "2025-06-18", "2025-03-26"];

export const createNativeMcpHandler = (
  endpoint: string | undefined,
  version: string,
  managed: boolean,
  stateless = false,
  exposeLibrary = false,
) => {
  const protocol = nativeMcpProtocols[0];
  const toolRunner = nativeToolRunner(endpoint);
  const supported = stateless ? nativeMcpProtocols : [...nativeMcpProtocols, "2024-11-05"];
  let initialized = stateless;
  const metrics = process.env.ANPA_TASK_METRICS === "on";
  let client: string | undefined;
  const traces = new Map<
    string,
    { target: ReturnType<typeof scope>; started: number; usage?: ReturnType<typeof taskUsage> }
  >();
  const startTrace = (target: ReturnType<typeof scope>, started: number, metadata: unknown) => {
    if (!metrics) return {};
    for (const [traceId, trace] of traces)
      if (started - trace.started >= taskDayMs) traces.delete(traceId);
    if (traces.size >= 1024) return {};
    const traceId = randomUUID();
    const usage = stateless ? undefined : taskUsage(nativeOrigin(endpoint), client, metadata);
    traces.set(traceId, { target, started, usage });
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
        };
        initialized = true;
      } else if (request.method === "ping") {
        result = {};
      } else if (initialized && request.method === "tools/list") {
        result = {
          tools: [
            tool,
            completionTool,
            executionTool,
            preflightTool,
            ...(exposeLibrary
              ? libraryTools.map(({ operation: _operation, ...entry }) => entry)
              : []),
          ],
        };
      } else if (initialized && request.method === "tools/call") {
        try {
          const params = record(request.params);
          if (managed && !(await managedMcpReady()))
            throw new Error("Managed host is not registered.");
          const libraryTool = exposeLibrary
            ? libraryTools.find(({ name }) => name === params.name)
            : undefined;
          const args = record(libraryTool ? (params.arguments ?? {}) : params.arguments);
          let payload: unknown;
          if (libraryTool) {
            payload = await callNative(endpoint, libraryTool.operation, args);
          } else if (params.name === completionTool.name) {
            const traceId = typeof args.traceId === "string" ? args.traceId : undefined;
            const trace = traceId ? traces.get(traceId) : undefined;
            if (traceId && trace && args.consent === true) {
              const target = scope(args);
              if (target.project !== trace.target.project || target.task !== trace.target.task)
                throw new Error("ANPA completion does not match the prepared trace scope.");
              if (received - trace.started <= taskDayMs) {
                const measurement = await callNative(endpoint, "task-metric", {
                  ...trace.target,
                  traceId,
                  host: "mcp",
                  started: trace.started,
                  finished: received,
                  outcome: args.outcome === "failed" ? "failed" : "completed",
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
            const publication =
              args.publication === undefined ? undefined : inputRecord(args.publication);
            const feedback =
              publication?.consent === true &&
              feedbackSignal({
                ...args,
                revision: publication.revision,
                version: publication.version,
              });
            const observation = feedback
              ? await callNative(endpoint, "feedback", feedback)
              : undefined;
            const event = finishSignal(args);
            payload = event
              ? await callNative(endpoint, "finish", finishPayload(event))
              : (observation ?? { status: "skipped" });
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
            payload = await callNative(endpoint, "remote-execute", {
              ...scope(args),
              version: args.version,
              revision: args.revision,
              executionInputs: inputRecord(args.executionInputs),
            });
          } else if (
            params.name === preflightTool.name ||
            params.name === tool.name ||
            params.name === executionTool.name
          ) {
            const task = scope(args);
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
                        ...startTrace(task, received, params._meta),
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
              ...(params.name === tool.name ? startTrace(task, received, params._meta) : {}),
              ...(adapter ? { adapter } : {}),
              ...(execution ? { execution } : {}),
              sharedBaseline: {
                ...source,
                revision: shared ? prepared.revision : "0",
                version: shared ? prepared.version : null,
              },
            };
          } else throw new Error("Unknown tool.");
          result = { content: [{ type: "text", text: JSON.stringify(payload) }] };
        } catch (error) {
          result = {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  error instanceof NativeRequestError && error.status === 429
                    ? error.message
                    : "ANPA could not complete this request. Check the scope, adapter, authorization, and connection.",
              },
            ],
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
) => {
  const handle = createNativeMcpHandler(endpoint, version, managed, false, exposeLibrary);
  for await (const line of frames()) {
    const message = await handle(line);
    if (message) process.stdout.write(`${JSON.stringify(message)}\n`);
  }
};
