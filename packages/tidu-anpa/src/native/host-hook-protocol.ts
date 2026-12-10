import type { inputRecord } from "./plan.js";

const protocols = {
  codex: { start: "UserPromptSubmit", finish: "Stop", discard: [], files: ["hooks.json"] },
  claude: {
    start: "UserPromptSubmit",
    finish: "Stop",
    discard: ["StopFailure", "SessionEnd"],
    files: ["settings.local.json", "settings.json"],
  },
  gemini: { start: "BeforeAgent", finish: "AfterAgent", discard: [], files: ["settings.json"] },
  cursor: { start: "sessionStart", finish: "sessionEnd", discard: [], files: ["hooks.json"] },
};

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
      [start, finish, ...discard].map((event) => [
        event,
        host === "cursor"
          ? [{ command, timeout: 150 }]
          : [
              {
                hooks: [
                  host === "gemini" ? { ...handler, name: "tidu-anpa", timeout: 150_000 } : handler,
                ],
              },
            ],
      ]),
    ),
  };
};

const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

export const translateNativeHook = (
  host: NativeHookHost,
  input: ReturnType<typeof inputRecord>,
) => {
  const event = input.hook_event_name;
  const { start, finish, discard } = protocols[host];
  if (event !== start && event !== finish && !discard.some((candidate) => candidate === event))
    return;
  if (input.agent_id !== undefined || input.stop_hook_active === true) return;
  const cursor = host === "cursor";
  const roots = input.workspace_roots;
  const cwd = cursor
    ? Array.isArray(roots) && roots.length === 1
      ? roots[0]
      : undefined
    : input.cwd;
  const session = cursor ? input.conversation_id : input.session_id;
  const turn = host === "codex" ? input.turn_id : null;
  if (typeof cwd !== "string" || !identifier(session) || (turn !== null && !identifier(turn)))
    return;
  if (cursor && input.is_background_agent === true) return;
  const prompt = host === "gemini" ? input.prompt : undefined;
  if (host === "gemini" && typeof prompt !== "string") return;
  return {
    cwd,
    session,
    turn,
    prompt,
    phase:
      event === start
        ? "start"
        : event === finish && (!cursor || input.reason === "completed")
          ? "finish"
          : "discard",
  } as const;
};

export const nativeHookOutput = (host: NativeHookHost, status: string, context?: string) => {
  if (host === "cursor") return context ? { additional_context: `${status}\n${context}` } : {};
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
