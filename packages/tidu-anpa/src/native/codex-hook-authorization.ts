import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { atomicWriteObject, configDir, readObject, withFileLock } from "./files.js";
import { digest } from "./plan.js";

const probeTimeout = 2_000;
const probeInterval = 60_000;
const reminderInterval = 24 * 60 * 60_000;
const maxResponseBytes = 512 * 1024;
const states = ["trusted", "needs_review", "disabled", "unavailable"] as const;
type Authorization = {
  /** The host's trust decision for the exact ANPA command. */
  status: (typeof states)[number];
  /** Identifies the hook definition for reminder deduplication. */
  fingerprint?: string;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function codexHookTrust(result: unknown, command: string): Authorization {
  const data = record(result)?.data;
  if (!Array.isArray(data)) return { status: "unavailable" };
  const hooks = data.flatMap((item: unknown) => {
    const listed = record(item)?.hooks;
    return Array.isArray(listed) ? listed : [];
  });
  const entry = hooks
    .map(record)
    .find(
      (hook) =>
        hook?.eventName === "postToolUse" && hook.source === "user" && hook.command === command,
    );
  if (!entry) return { status: "unavailable" };
  if (entry.enabled === false) return { status: "disabled" };
  if (entry.trustStatus === "trusted" || entry.trustStatus === "managed")
    return { status: "trusted" };
  if (
    (entry.trustStatus === "untrusted" || entry.trustStatus === "modified") &&
    typeof entry.currentHash === "string"
  )
    return {
      status: "needs_review",
      fingerprint: digest(JSON.stringify([command, entry.currentHash])),
    };
  return { status: "unavailable" };
}

export function readCodex(
  executable: string,
  env: NodeJS.ProcessEnv,
  request: { method: string; params: object },
  limits = { timeout: probeTimeout, bytes: maxResponseBytes },
) {
  return new Promise<Record<string, unknown> | undefined>((resolve) => {
    const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    let bytes = 0;
    let finished = false;
    const finish = (result?: Record<string, unknown>) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.kill();
      resolve(result);
    };
    const unavailable = () => finish();
    const timer = setTimeout(unavailable, limits.timeout);
    child.once("error", unavailable);
    child.once("exit", unavailable);
    child.stdin.on("error", unavailable);
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limits.bytes) unavailable();
    });
    lines.on("line", (line) => {
      try {
        const message = record(JSON.parse(line));
        if (message?.id === 1 && message.result) {
          send({ method: "initialized" });
          send({ id: 2, ...request });
        } else if (message?.id === 2) {
          finish(record(message.result));
        } else if (message?.id === 1) unavailable();
      } catch {
        unavailable();
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "anpa-host-observation", version: "0.1" },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

async function openReviewPrompt() {
  if (process.platform !== "darwin" || process.env.SSH_CONNECTION) return false;
  const dialog = [
    'set choice to display dialog "ANPA 浏览器观察钩子需要授权。请在 Codex 的设置 → Hooks 中审核命令末尾为 native observe-hook codex 的条目。" with title "ANPA · 钩子待授权" buttons {"稍后", "打开 Codex"} default button 2 giving up after 45',
    'if (gave up of choice) is false and (button returned of choice) is "打开 Codex" then do shell script "/usr/bin/open -b com.openai.codex"',
  ].join("\n");
  return new Promise<boolean>((resolve) => {
    const child = spawn("/usr/bin/osascript", ["-e", dialog], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

export async function checkCodexObservation(
  executable: string,
  command: string,
  env: NodeJS.ProcessEnv,
  mode: "install" | "status" | "retry",
) {
  const file = join(configDir(), "codex-observation-authorization.json");
  const key = digest(command);
  return withFileLock(
    `${file}.lock`,
    async () => {
      const previous = await readObject(file).catch(() => undefined);
      const now = Date.now();
      if (
        mode === "retry" &&
        previous?.command === key &&
        typeof previous.checkedAt === "number" &&
        now - previous.checkedAt < probeInterval &&
        states.some((status) => status === previous.status)
      )
        return previous.status;
      const result = codexHookTrust(
        await readCodex(executable, env, {
          method: "hooks/list",
          params: { cwds: [process.cwd()] },
        }),
        command,
      );
      const alerted =
        result.fingerprint === previous?.alertedFingerprint &&
        typeof previous?.alertedAt === "number"
          ? previous.alertedAt
          : 0;
      const prompt = result.status === "needs_review" && now - alerted >= reminderInterval;
      const opened = prompt && (await openReviewPrompt());
      await atomicWriteObject(file, {
        command: key,
        status: result.status,
        checkedAt: now,
        alertedFingerprint: opened ? result.fingerprint : previous?.alertedFingerprint,
        alertedAt: opened ? now : previous?.alertedAt,
      });
      return result.status;
    },
    0,
  ).catch(() => "unavailable");
}
