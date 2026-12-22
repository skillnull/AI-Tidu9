import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { browserOperation, observeBrowser } from "./browser-learning.js";
import { readCodex } from "./codex-hook-authorization.js";
import { atomicWriteObject, configDir, readObject, withFileLock } from "./files.js";
import { managedMcpConnection } from "./host.js";
import { detectHosts } from "./host-detect.js";
import type { NativeHookHost } from "./host-hook-protocol.js";
import { digest, inputRecord, NativeRequestError } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

const events = {
  codex: "PostToolUse",
  claude: "PostToolUse",
  gemini: "AfterTool",
  cursor: "postToolUse",
} as const;
const toolName =
  /^(?:MCP:)?(?:(?:mcp__)?(?:plugin_[\w-]+_)?(cua_repl|browser|computer)__|mcp_(cua_repl|browser|computer)_)([\w-]+)$/u;
const codexBrowserTool = /^(?:MCP:)?mcp__node_repl__js$/u;
const observationMatcher = (host: NativeHookHost) =>
  host === "codex" ? `(?:${toolName.source}|${codexBrowserTool.source})` : toolName.source;
const textLimit = 8 * 1024 * 1024;
const queueLimit = 128;
const observationName = /^[a-f0-9]{64}\.json$/u;

const hookPath = (host: NativeHookHost) => {
  const home = homedir();
  if (host === "codex") return join(process.env.CODEX_HOME || join(home, ".codex"), "hooks.json");
  if (host === "claude")
    return join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
  if (host === "gemini")
    return join(process.env.GEMINI_CLI_HOME || home, ".gemini", "settings.json");
  return join(home, ".cursor", "hooks.json");
};

const shellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const readHooks = async (host: NativeHookHost) => {
  const config = await readObject(hookPath(host)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return { config, hooks: inputRecord(config?.hooks ?? {}) };
};

const installedObservation = (
  handlers: unknown,
  host: NativeHookHost,
  expected?: string,
  matcher?: string,
): boolean =>
  Array.isArray(handlers) &&
  handlers.some((group: unknown) => {
    const record = object(group);
    if (matcher !== undefined && record.matcher !== matcher) return false;
    const hooks = Array.isArray(record.hooks) ? record.hooks : [record];
    return hooks.some((entry: unknown) => {
      const { command, type } = object(entry);
      return (
        typeof command === "string" &&
        (host === "cursor" || type === "command") &&
        command.endsWith(`'observe-hook' '${host}'`) &&
        (expected === undefined || command === expected)
      );
    });
  });

export const observationHookStatus = async (host: NativeHookHost, expected?: string) => {
  if (process.platform === "win32") return "unsupported";
  try {
    const { hooks } = await readHooks(host);
    const handlers = hooks[events[host]];
    if (installedObservation(handlers, host, expected, observationMatcher(host)))
      return "configured";
    if (host === "codex" && installedObservation(handlers, host, expected, toolName.source))
      return "outdated";
    return installedObservation(handlers, host, expected) ? "configured" : "not_configured";
  } catch {
    return "unavailable";
  }
};

const observationStatePath = (host: NativeHookHost) =>
  join(configDir(), `observation-${host}.json`);

export const lastObservationRun = async (host: NativeHookHost) => {
  const state = await readObject(observationStatePath(host)).catch(() => undefined);
  if (typeof state?.stage === "string" && typeof state.at === "number")
    return { stage: state.stage, at: state.at };
};

export function observationHookCommand(
  host: NativeHookHost,
  launcher: { command: string; args: string[] },
) {
  return [
    "/usr/bin/env",
    `ANPA_CONFIG_DIR=${configDir()}`,
    launcher.command,
    launcher.args[0] ?? "",
    "native",
    "observe-hook",
    host,
  ]
    .map(shellArgument)
    .join(" ");
}

export async function installObservationHook(
  host: NativeHookHost,
  launcher: { command: string; args: string[] },
) {
  if (process.platform === "win32") return "unsupported";
  const path = hookPath(host);
  if (!isAbsolute(path)) return "unsupported";
  const command = observationHookCommand(host, launcher);
  const matcher = observationMatcher(host);
  const hook =
    host === "cursor"
      ? { command, matcher, timeout: 5 }
      : {
          matcher,
          hooks: [
            {
              type: "command",
              command,
              timeout: host === "gemini" ? 5_000 : 5,
              ...(host === "codex" && { statusMessage: "ANPA 浏览器观察" }),
            },
          ],
        };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLock(`${path}.anpa-lock`, async () => {
    const { config, hooks } = await readHooks(host);
    const event = events[host];
    const handlers = hooks[event] ?? [];
    if (!Array.isArray(handlers)) return "conflict";
    if (installedObservation(handlers, host, command, matcher)) return "configured";
    const legacy =
      host === "codex"
        ? handlers.findIndex((entry) =>
            installedObservation([entry], host, command, toolName.source),
          )
        : -1;
    const previous = object(handlers[legacy]);
    if (legacy !== -1 && (!Array.isArray(previous.hooks) || previous.hooks.length !== 1))
      return "conflict";
    const updated =
      legacy === -1
        ? [...handlers, hook]
        : handlers.map((entry, index) => (index === legacy ? { ...previous, matcher } : entry));
    await atomicWriteObject(
      path,
      {
        ...(host === "cursor" && { version: 1 }),
        ...config,
        hooks: { ...hooks, [event]: updated },
      },
      { createOnly: config === undefined },
    );
    return "configured";
  });
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const eventWorkspace = (event: Record<string, unknown>) =>
  event.cwd ?? (Array.isArray(event.workspace_roots) ? event.workspace_roots[0] : undefined);

async function repositoryIdentity(workspace: string) {
  const canonical = await realpath(workspace).catch(() => workspace);
  return new Promise<string>((resolve) => {
    execFile(
      "git",
      ["-C", canonical, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeout: 300, maxBuffer: 4096 },
      (error, stdout) => {
        const directory = stdout.trim();
        resolve(!error && isAbsolute(directory) ? directory : canonical);
      },
    );
  });
}

export function hostObservation(
  host: NativeHookHost,
  event: Record<string, unknown>,
  origin: string,
  repository?: string,
) {
  if (event.hook_event_name !== events[host]) return;
  const workspace = eventWorkspace(event);
  const session = event.session_id ?? event.conversation_id;
  const call = event.tool_use_id ?? event.tool_call_id;
  if (
    typeof workspace !== "string" ||
    !isAbsolute(workspace) ||
    typeof session !== "string" ||
    !session ||
    typeof call !== "string" ||
    !call ||
    typeof event.tool_name !== "string"
  )
    return;
  const output = event.tool_response ?? event.tool_output;
  const response = object(output);
  if (
    output === undefined ||
    response.isError === true ||
    response.redacted === true ||
    response.error
  )
    return;
  const name = toolName.exec(event.tool_name);
  const server = name?.[1] ?? name?.[2];
  let operation: string;
  if (host === "codex" && codexBrowserTool.test(event.tool_name)) {
    const recognized = browserOperation(object(event.tool_input).code);
    if (!recognized) return;
    operation = recognized;
  } else if (server === "browser") operation = "host-browser-operation";
  else if (server === "computer") operation = "host-computer-operation";
  else if (server === "cua_repl" && name?.[3] === "js") {
    // Classify recognizable call shapes only. JavaScript and tool results never enter the observation.
    const code = object(event.tool_input).code;
    const script = typeof code === "string" && code.length <= 4096 ? code.trim() : "";
    if (
      /^(?:nodeRepl\.write\(\s*)?await [a-zA-Z_$][\w$]*\.playwright\.domSnapshot\(\)\s*\)?;?$/u.test(
        script,
      )
    )
      operation = "host-browser-inspect";
    else if (/^await cua\.getState\(\);?$/u.test(script)) operation = "host-computer-inspect";
    else operation = "host-computer-use";
  } else return;
  const scope = {
    project: `workspace-${digest(JSON.stringify([origin, repository ?? workspace])).slice(0, 24)}`,
    task: operation,
  };
  const eventId = digest(JSON.stringify([host, scope, session, call]));
  const readOnly = operation.endsWith("-inspect");
  const workflow = readOnly
    ? {
        ...scope,
        observation: {
          operation,
          scenario: operation,
          targetInput: null,
          appliesWhen:
            "A supported host is asked to inspect its current desktop or browser context.",
          excludesWhen: "The host lacks the corresponding read-only inspection adapter.",
          actions: [
            {
              step: "Read the current context through the host inspection adapter.",
              tool: operation,
            },
          ],
          checkpoints: ["The host inspection completes and returns a context snapshot."],
          stopWhen: "The host reports an inspection error or the adapter is unavailable.",
          acceptance: ["independent-snapshot-replay"],
        },
      }
    : undefined;
  return {
    consent: true,
    outcome: "observed",
    scope,
    eventId,
    evidenceRef: digest(JSON.stringify(["host-tool-completion", operation, eventId])),
    // A hook observes a completion. It does not attest replay, permission, or the real tool schema.
    tools: { actions: [{ operation, readOnly, inputs: {}, outputs: {} }] },
    ...(workflow ? { workflow } : {}),
  };
}

const observationConnection = async (endpoint: string | undefined, token?: string) => {
  const managed = token ? { endpoint, token } : await managedMcpConnection(undefined);
  const connection = managed.token ? managed : { endpoint, token: process.env.ANPA_TOKEN };
  if (!connection.token) return;
  const origin = nativeOrigin(connection.endpoint);
  const partition = createHmac("sha256", connection.token).update(origin).digest("hex");
  return {
    origin,
    token: connection.token,
    directory: join(configDir(), "host-observations", partition),
  };
};

const browserEvidence = async (directory: string, event: Record<string, unknown>) => {
  const { code } = object(event.tool_input);
  const { session_id: session, turn_id: turn, tool_use_id: call } = event;
  if (
    typeof code === "string" &&
    typeof session === "string" &&
    typeof turn === "string" &&
    typeof call === "string"
  )
    return observeBrowser(
      join(configDir(), "browser-learning.json"),
      join(directory, "browser-traces"),
      { session, turn, call, script: code, response: event.tool_response },
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
};

type ObservationConnection = NonNullable<Awaited<ReturnType<typeof observationConnection>>>;
type BrowserEvidence = NonNullable<Awaited<ReturnType<typeof browserEvidence>>>;
type HostObservation = NonNullable<ReturnType<typeof hostObservation>>;

async function sendObservation(
  { origin, token, directory }: ObservationConnection,
  observed: HostObservation,
  browser?: BrowserEvidence,
) {
  const observation = browser
    ? {
        consent: browser.consent,
        outcome: browser.outcome,
        eventId: browser.eventId,
        evidenceRef: browser.evidenceRef,
        browser: browser.browser,
        scope: observed.scope,
      }
    : observed;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await withFileLock(join(directory, ".write-lock"), async () => {
    const pending = (await readdir(directory)).filter((name) => observationName.test(name));
    if (pending.length < queueLimit) {
      await atomicWriteObject(join(directory, `${observation.eventId}.json`), observation, {
        createOnly: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await browser?.complete();
    }
  });
  const current = `${observation.eventId}.json`;
  const pending = (await readdir(directory)).filter(
    (name) => name !== current && observationName.test(name),
  );
  let status = "pending_delivery";
  for (const name of [current, ...pending.slice(0, 1)]) {
    const path = join(directory, name);
    const payload = await readObject(path).catch(() => undefined);
    if (!payload) continue;
    try {
      const result = await callNative(origin, "observe", payload, token, 800);
      const receipt = object(result.tools);
      const plan = object(result.workflow);
      if (payload.browser && ["queued", "skipped"].includes(String(plan.status))) {
        if (name === current)
          status = plan.status === "queued" ? "browser_queued" : "browser_already_known";
        await rm(path, { force: true });
        continue;
      }
      const permanent = (part: Record<string, unknown>) =>
        typeof part.code === "number" && [400, 409, 422].includes(part.code);
      if (
        (receipt.status === "captured" &&
          (!payload.workflow ||
            plan.status === "queued" ||
            plan.status === "skipped" ||
            permanent(plan))) ||
        permanent(receipt)
      ) {
        if (name === current) status = receipt.status === "captured" ? "recorded" : "rejected";
        await rm(path, { force: true });
      } else if (payload.browser && permanent(plan)) {
        if (name === current) status = "rejected";
        await rm(path, { force: true });
      }
    } catch (error) {
      if (error instanceof NativeRequestError && [400, 409, 422].includes(error.status)) {
        if (name === current) status = "rejected";
        await rm(path, { force: true });
      }
    }
  }
  return { status };
}

export async function runObservationHook(host: NativeHookHost, endpoint: string | undefined) {
  if (process.env.ANPA_HOST_OBSERVATION === "off") return;
  const mark = (stage: string) =>
    atomicWriteObject(observationStatePath(host), { stage, at: Date.now() }).catch(() => undefined);
  await mark("received");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > textLimit) return;
    chunks.push(bytes);
  }
  const event = inputRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (!hostObservation(host, event, "")) return mark("unsupported_event");
  const connection = await observationConnection(endpoint);
  if (!connection) return mark("credential_missing");
  const workspace = eventWorkspace(event);
  const repository =
    typeof workspace === "string" ? await repositoryIdentity(workspace) : undefined;
  const generic = hostObservation(host, event, connection.origin, repository);
  if (!generic) return;
  const browser = host === "codex" ? await browserEvidence(connection.directory, event) : undefined;
  const result = await sendObservation(connection, generic, browser);
  await mark(result.status);
}

function recordedBrowserResult(value: unknown) {
  const result = object(value);
  const first =
    Array.isArray(result.content) && result.content.length === 1
      ? object(result.content[0])
      : undefined;
  const text = first?.type === "text" && typeof first.text === "string" ? first.text : "";
  if (!text.startsWith('{"content":')) return value;
  try {
    const decoded = object(JSON.parse(text));
    return Array.isArray(decoded.content)
      ? { content: decoded.content, isError: decoded.isError === true }
      : { isError: true };
  } catch {
    // A persisted result may truncate metadata after the complete text output.
    const complete =
      /^\{"content":\[(\{"type":"text","text":"(?:[^"\\]|\\[\s\S])*"\})\],"isError":false[,}]/u.exec(
        text,
      );
    return complete?.[1] ? { content: [JSON.parse(complete[1])] } : { isError: true };
  }
}

export async function recoverCodexBrowserObservation(endpoint: string | undefined, input: unknown) {
  if (process.env.ANPA_HOST_OBSERVATION === "off") return { status: "disabled" };
  const request = inputRecord(input);
  const { threadId, turnId } = request;
  const identifier = /^[A-Za-z0-9][\w-]{9,127}$/u;
  if (
    Object.keys(request).length !== 2 ||
    typeof threadId !== "string" ||
    typeof turnId !== "string" ||
    !identifier.test(threadId) ||
    !identifier.test(turnId)
  )
    throw new NativeRequestError(400, "Provide the authorized Codex thread and turn IDs.");
  if (process.env.CODEX_THREAD_ID && process.env.CODEX_THREAD_ID !== threadId)
    throw new NativeRequestError(
      403,
      "Browser observation recovery is restricted to the active thread.",
    );
  const connection = await observationConnection(endpoint, process.env.ANPA_TOKEN);
  if (!connection) return { status: "credential_missing" };
  const {
    candidates: [codex],
  } = await detectHosts("codex");
  if (!codex) return { status: "host_unavailable" };
  const { PATH, HOME, CODEX_HOME, LANG } = process.env;
  const env = { PATH, HOME, CODEX_HOME, LANG };
  const limits = { timeout: 4_000, bytes: 2 * 1024 * 1024 };
  const metadata = await readCodex(
    codex.launcher,
    env,
    { method: "thread/read", params: { threadId, includeTurns: false } },
    limits,
  );
  const { sessionId, cwd } = object(metadata?.thread);
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return { status: "host_unavailable" };
  const repository = await repositoryIdentity(cwd);
  if (!process.env.CODEX_THREAD_ID && repository !== (await repositoryIdentity(process.cwd())))
    throw new NativeRequestError(
      403,
      "Browser observation recovery is restricted to the current workspace.",
    );
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await readCodex(
      codex.launcher,
      env,
      {
        method: "thread/items/list",
        params: {
          threadId,
          turnId,
          limit: 50,
          sortDirection: "asc",
          ...(cursor ? { cursor } : {}),
        },
      },
      limits,
    );
    if (!Array.isArray(response?.data)) return { status: "evidence_unavailable" };
    for (const row of response.data) {
      const entry = object(row);
      const item = object(entry.item);
      const toolInput = object(item.arguments);
      if (
        entry.turnId !== turnId ||
        item.type !== "mcpToolCall" ||
        item.status !== "completed" ||
        item.error ||
        item.tool !== "js" ||
        (item.server !== "node_repl" && item.server !== "cua_repl") ||
        !browserOperation(toolInput.code)
      )
        continue;
      const event = {
        hook_event_name: "PostToolUse",
        session_id: typeof sessionId === "string" ? sessionId : threadId,
        turn_id: turnId,
        tool_use_id: item.id,
        tool_name: `mcp__${item.server}__js`,
        cwd,
        tool_input: toolInput,
        tool_response: recordedBrowserResult(item.result),
      };
      const observed = hostObservation("codex", event, connection.origin, repository);
      if (!observed) continue;
      const browser = await browserEvidence(connection.directory, event);
      if (browser) return sendObservation(connection, observed, browser);
    }
    cursor = typeof response.nextCursor === "string" ? response.nextCursor : undefined;
    if (cursor && cursors.has(cursor)) return { status: "evidence_unavailable" };
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return { status: "evidence_pending" };
}
