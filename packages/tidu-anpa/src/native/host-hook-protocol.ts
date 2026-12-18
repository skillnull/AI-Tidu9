import { packageCommand } from "../deployment.js";
import { routeResources, routeTarget } from "./host-route.js";
import { inputRecord, scope } from "./plan.js";

const protocols = {
  codex: { start: "UserPromptSubmit", finish: "Stop", discard: [], files: ["hooks.json"] },
  claude: {
    start: "UserPromptSubmit",
    finish: "Stop",
    discard: ["StopFailure", "SessionEnd"],
    files: ["settings.local.json", "settings.json"],
  },
  gemini: { start: "BeforeAgent", finish: "AfterAgent", discard: [], files: ["settings.json"] },
  cursor: {
    start: "beforeSubmitPrompt",
    finish: "stop",
    discard: [],
    files: ["hooks.json"],
  },
};

const cursorSessionEvents = ["sessionStart", "sessionEnd"];

export type NativeHookHost = keyof typeof protocols;

export const nativeHookHost = (value: string | undefined): NativeHookHost => {
  if (value === "codex" || value === "claude" || value === "gemini" || value === "cursor")
    return value;
  throw new Error("Choose a native hook host: codex, claude, gemini, or cursor.");
};

export const hookFileNames = (host: NativeHookHost) => protocols[host].files;

export const nativeHookConfiguration = (host: NativeHookHost, command: string) => {
  const { start, finish, discard } = protocols[host];
  const handler = { type: "command", command, timeout: 150 };
  return {
    ...(host === "cursor" ? { version: 1 } : {}),
    hooks: Object.fromEntries(
      [start, finish, ...discard, ...(host === "cursor" ? cursorSessionEvents : [])].map(
        (event) => [
          event,
          host === "cursor"
            ? [{ command, timeout: 150 }]
            : [
                {
                  hooks: [
                    host === "gemini"
                      ? { ...handler, name: packageCommand, timeout: 150_000 }
                      : handler,
                  ],
                },
              ],
        ],
      ),
    ),
  };
};

const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

const taskActivation = (value: unknown) => {
  try {
    const activation = inputRecord(value);
    if (
      Object.keys(activation).some(
        (name) => !["project", "task", "target", "resources"].includes(name),
      )
    )
      return;
    const target = routeTarget(activation.target);
    const resources = routeResources(activation.resources);
    const selected = new Set(
      resources.flatMap(({ role, ref }) => (role === "target" ? [ref] : [])),
    );
    if (target !== undefined) selected.add(target);
    if (selected.size > 1 || (selected.size === 0 && resources.length === 0)) return;
    return { ...scope(activation), target: selected.values().next().value, resources };
  } catch {
    // A missing or malformed activation is an ordinary host event.
  }
};

const cursorChatControls = new Map([
  ["anpa status", { retry: false, chinese: false }],
  ["anpa retry", { retry: true, chinese: false }],
  ["anpa 状态", { retry: false, chinese: true }],
  ["anpa 补验", { retry: true, chinese: true }],
]);

export const cursorChatReceipt = (chinese: boolean, status: unknown, reason?: unknown) => {
  const messages = new Map([
    ["passed", ["Verification passed.", "验收通过。"]],
    ["failed", ["Verification failed.", "验收未通过。"]],
    [
      "retry_exhausted",
      ["Verification failed: the retry limit was reached.", "验收失败：已达到补验次数上限。"],
    ],
    ["retry_expired", ["Verification failed: the receipt expired.", "验收失败：补验回执已过期。"]],
    [
      "retry_pending",
      [
        "Verification interrupted. Send ANPA retry to resume without rerunning the task.",
        "验收中断。发送 ANPA 补验可继续验收，无需重跑任务。",
      ],
    ],
    [
      "no_receipt",
      ["No verification receipt for this workspace and task.", "当前工作区和任务还没有验收回执。"],
    ],
    ["no_pending_receipt", ["No verification is waiting to be retried.", "没有待补验的任务。"]],
  ]);
  const selected = status === "failed" && typeof reason === "string" ? reason : status;
  const message =
    typeof selected === "string" ? messages.get(selected)?.[chinese ? 1 : 0] : undefined;
  return {
    continue: false,
    user_message: `ANPA · ${message ?? (chinese ? "无法读取或补验回执，请检查本地 ANPA 配置。" : "Receipt unavailable. Check the local ANPA configuration.")}`,
  };
};

export const translateNativeHook = (
  host: NativeHookHost,
  input: ReturnType<typeof inputRecord>,
) => {
  const event = input.hook_event_name;
  const { start, finish, discard } = protocols[host];
  const cursor = host === "cursor";
  const sessionStart = cursor && event === "sessionStart";
  const sessionEnd = cursor && event === "sessionEnd";
  if (
    event !== start &&
    event !== finish &&
    !sessionStart &&
    !sessionEnd &&
    !discard.some((candidate) => candidate === event)
  )
    return;
  if (input.agent_id !== undefined || input.stop_hook_active === true) return;
  const roots = input.workspace_roots;
  const cwd = cursor
    ? Array.isArray(roots) && roots.length === 1
      ? roots[0]
      : undefined
    : input.cwd;
  const session = cursor ? input.conversation_id : input.session_id;
  const chatAction =
    cursor && event === start && typeof input.prompt === "string"
      ? cursorChatControls.get(input.prompt.trim().toLowerCase())
      : undefined;
  const cursorTurn = cursor && !sessionStart && !sessionEnd && !chatAction;
  const turn = host === "codex" ? input.turn_id : cursorTurn ? input.generation_id : null;
  if (cursorTurn && turn === null) return;
  if (typeof cwd !== "string" || !identifier(session) || (turn !== null && !identifier(turn)))
    return;
  if (cursor && input.is_background_agent === true) return;
  if (
    cursor &&
    event === finish &&
    (typeof input.status !== "string" || !["completed", "aborted", "error"].includes(input.status))
  )
    return;
  const prompt = host === "gemini" ? input.prompt : undefined;
  if (host === "gemini" && typeof prompt !== "string") return;
  const completed = cursor ? input.status === "completed" : true;
  const phase =
    sessionStart && input.generation_id !== undefined
      ? "context"
      : event === start || sessionStart
        ? "start"
        : (event === finish && completed) || (sessionEnd && input.reason === "completed")
          ? "finish"
          : "discard";
  return {
    cwd,
    session,
    turn,
    prompt,
    chatAction,
    phase,
    activation: input.anpaTask === undefined ? undefined : (taskActivation(input.anpaTask) ?? null),
  } as const;
};

export const nativeHookOutput = (host: NativeHookHost, status: string, context?: string) => {
  if (host === "cursor") {
    if (context) return { additional_context: `${status}\n${context}` };
    process.stderr.write(`${status}\n`);
    return {};
  }
  return {
    systemMessage: status,
    ...(context && {
      hookSpecificOutput: {
        ...(host !== "gemini" && { hookEventName: protocols[host].start }),
        additionalContext: context,
      },
    }),
  };
};
