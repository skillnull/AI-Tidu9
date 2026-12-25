import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { installedKitEntry } from "../cli-kit.js";
import { packageCommand } from "../deployment.js";
import { checkCodexObservation } from "./codex-hook-authorization.js";
import { atomicWriteObject, configDir, LocalStateBusy, readObject, withFileLock } from "./files.js";
import { refreshGitLabHint } from "./gitlab-hint.js";
import {
  prepareManagedMcpProfile,
  readHostProfileSettings,
  saveManagedMcpCredential,
} from "./host.js";
import { detectHosts } from "./host-detect.js";
import { type NativeHookHost, nativeHookHost } from "./host-hook-protocol.js";
import {
  installObservationHook,
  lastObservationRun,
  observationHookCommand,
  observationHookStatus,
} from "./host-observation.js";
import { callNative } from "./service.js";

const execute = promisify(execFile);
const ownEntry = fileURLToPath(new URL("../cli.js", import.meta.url));
const mcpArguments = ["native", "mcp", "--managed", "--tools"];
const limit = 10;
const verificationInterval = 60_000;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const optionalObject = (path: string, bytes?: number) =>
  readObject(path, bytes).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });

type Launcher = { command: string; args: string[] };
type ConnectionStatus = "connected" | "failed" | "exhausted" | "disabled" | "conflict";
type ConnectionStage = "inspect" | "register" | "handshake";

const matchLauncher = (entry: Record<string, unknown>, launcher: Record<string, unknown>) =>
  entry.command === launcher.command &&
  JSON.stringify(entry.args) === JSON.stringify(launcher.args);

const hostEnvironment = () => {
  const env = { ...process.env };
  delete env.ANPA_TOKEN;
  delete env.AI_NATIVE_TOKEN;
  return env;
};

const runHost = (executable: string, args: string[], timeout = 5_000) =>
  execute(executable, args, {
    cwd: homedir(),
    env: hostEnvironment(),
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 512 * 1024,
  });

const homeConfig = (host: NativeHookHost) => {
  const home = homedir();
  if (host === "claude") return join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  if (host === "gemini")
    return join(process.env.GEMINI_CLI_HOME || home, ".gemini", "settings.json");
  return join(home, ".cursor", "mcp.json");
};

async function readHostConnection(host: NativeHookHost, executable: string, name: string) {
  if (host === "codex") {
    const { stdout } = await runHost(executable, ["mcp", "list", "--json"]);
    const servers: unknown = JSON.parse(stdout);
    if (!Array.isArray(servers)) throw new Error("Unrecognized MCP listing.");
    const item = object(servers.find((entry: unknown) => object(entry)?.name === name));
    if (!item) return {};
    const entry: Record<string, unknown> = { ...object(item.transport), enabled: item.enabled };
    return { entry };
  }
  const path = homeConfig(host);
  if (!isAbsolute(path)) throw new Error("Expected an absolute host configuration path.");
  const config = await optionalObject(path, 512 * 1024);
  const entries = object(config?.mcpServers);
  if (config?.mcpServers !== undefined && !entries)
    throw new Error("Unrecognized MCP configuration.");
  const entry = object(entries?.[name]);
  if (entries && Object.hasOwn(entries, name) && !entry) throw new Error("Invalid MCP entry.");
  const policy = host === "gemini" ? object(config?.mcp) : undefined;
  const disabled =
    (Array.isArray(policy?.allowed) && !policy.allowed.includes(name)) ||
    (Array.isArray(policy?.excluded) && policy.excluded.includes(name));
  return { entry, path, config, disabled };
}

async function register(
  host: NativeHookHost,
  executable: string,
  name: string,
  launcher: Launcher,
  previous: Awaited<ReturnType<typeof readHostConnection>>,
) {
  if (host === "cursor" && previous.path) {
    const path = previous.path;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const current = await readHostConnection(host, executable, name);
    if (JSON.stringify(previous.config) !== JSON.stringify(current.config))
      throw new Error("Host configuration changed.");
    await atomicWriteObject(
      path,
      {
        ...current.config,
        mcpServers: { ...object(current.config?.mcpServers), [name]: launcher },
      },
      { createOnly: !current.config },
    );
    return;
  }
  const args = [launcher.command, ...launcher.args];
  if (host === "codex") await runHost(executable, ["mcp", "add", name, "--", ...args]);
  if (host === "claude")
    await runHost(
      executable,
      ["mcp", "add", "--scope", "user", "--transport", "stdio", name, "--", ...args],
      12_000,
    );
  if (host === "gemini")
    await runHost(executable, [
      "mcp",
      "add",
      "--scope",
      "user",
      "--transport",
      "stdio",
      name,
      ...args,
    ]);
}

async function probe(launcher: Launcher) {
  const requests = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "anpa-health", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ];
  const running = runHost(launcher.command, launcher.args);
  running.child.stdin?.on("error", () => {});
  const frames = requests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }));
  running.child.stdin?.end(`${frames.join("\n")}\n`);
  const { stdout } = await running;
  const replies = stdout
    .trim()
    .split("\n")
    .map((line) => object(JSON.parse(line)));
  const initialized = object(replies.find((reply) => reply?.id === 1)?.result);
  const tools = object(replies.find((reply) => reply?.id === 2)?.result)?.tools;
  if (
    typeof initialized?.protocolVersion !== "string" ||
    !Array.isArray(tools) ||
    !tools.some((tool: unknown) => object(tool)?.name === "anpa_prepare")
  )
    throw new Error("ANPA MCP handshake failed.");
}

async function reconcile(
  directory: string,
  host: NativeHookHost,
  executable: string,
  launcher: Launcher,
  install: boolean,
  verify: () => Promise<void>,
) {
  const file = join(directory, `${host}.json`);
  return withFileLock(
    `${file}.lock`,
    async () => {
      const previous = await optionalObject(file);
      const recorded = previous?.attempts;
      const attempts =
        !install &&
        typeof recorded === "number" &&
        Number.isInteger(recorded) &&
        recorded >= 0 &&
        recorded <= limit
          ? recorded
          : 0;
      const save = async (
        status: ConnectionStatus,
        count: number,
        verifiedAt = 0,
        failedAt?: ConnectionStage,
      ) => {
        if (
          previous?.status !== status ||
          previous.attempts !== count ||
          previous.verifiedAt !== verifiedAt ||
          previous.failedAt !== failedAt
        )
          await atomicWriteObject(file, { status, attempts: count, verifiedAt, failedAt });
        return { host, status, attempts: count, limit, failedAt };
      };
      let stage: ConnectionStage = "inspect";
      try {
        const config = await readHostConnection(host, executable, packageCommand);
        const entry = config.entry;
        if (config.disabled || entry?.enabled === false || entry?.disabled === true)
          return save("disabled", attempts);
        const matches = entry && matchLauncher(entry, launcher);
        if (entry && !matches) {
          // Do not replace a server explicitly configured by the user or their administrator.
          return save("conflict", attempts);
        }
        const verifiedAt = previous?.verifiedAt;
        if (
          matches &&
          !install &&
          typeof verifiedAt === "number" &&
          verifiedAt <= Date.now() &&
          Date.now() - verifiedAt < verificationInterval
        )
          return save("connected", 0, verifiedAt);
        if (attempts >= limit) return { host, status: "exhausted", attempts: limit, limit };
        stage = matches ? "handshake" : "register";
        await save("failed", attempts + 1, 0, stage);
        if (!matches) {
          // A host command can save the configuration before exiting or timing out.
          await register(host, executable, packageCommand, launcher, config).catch(() => undefined);
          const updated = await readHostConnection(host, executable, packageCommand);
          if (
            updated.disabled ||
            updated.entry?.enabled === false ||
            updated.entry?.disabled === true
          )
            return save("disabled", attempts);
          if (!updated.entry || !matchLauncher(updated.entry, launcher))
            throw new Error("Host did not retain its MCP configuration.");
        }
        stage = "handshake";
        await verify();
        return save("connected", 0, Date.now());
      } catch {
        const count = Math.min(attempts + 1, limit);
        return save(count === limit ? "exhausted" : "failed", count, 0, stage);
      }
    },
    0,
  ).catch((error) => {
    if (error instanceof LocalStateBusy) return { host, status: "busy", limit } as const;
    throw error;
  });
}

const observationLauncher = { command: process.execPath, args: [resolve(ownEntry)] };

const observationAuthorization = async (
  host: NativeHookHost,
  executable: string | undefined,
  mode: "install" | "status" | "retry",
) => {
  if (host !== "codex" || !executable) return undefined;
  const command = observationHookCommand(host, observationLauncher);
  if ((await observationHookStatus(host, command)) !== "configured") return undefined;
  return checkCodexObservation(executable, command, hostEnvironment(), mode);
};

const installObservation = async (host: NativeHookHost, executable: string) => {
  const observation = await installObservationHook(host, observationLauncher).catch(() => "failed");
  const authorization =
    observation === "configured"
      ? await observationAuthorization(host, executable, "install")
      : undefined;
  return {
    observation,
    ...(authorization === undefined ? {} : { observationAuthorization: authorization }),
  };
};

export async function enableNativeObservations(
  target: string | undefined,
  options: { endpoint?: string; saveToken?: boolean },
) {
  if (process.getuid?.() === 0) throw new Error("请用自己的账号配置 ANPA 宿主。");
  const token = process.env.ANPA_TOKEN?.trim();
  if (options.saveToken && !token) throw new Error("Set ANPA_TOKEN before saving the credential.");
  const { candidates } = await detectHosts(
    target === undefined ? undefined : nativeHookHost(target),
  );
  await prepareManagedMcpProfile();
  if (options.saveToken && token) await saveManagedMcpCredential(options.endpoint, token);
  return {
    hosts: await Promise.all(
      candidates.map(async ({ id, launcher }) => {
        const host = nativeHookHost(id);
        return { host, ...(await installObservation(host, launcher)) };
      }),
    ),
  };
}

export async function connectNativeHosts(
  mode: "connect" | "retry" | "status",
  target?: string,
  options?: { endpoint?: string; saveToken?: boolean; observeTools?: boolean },
) {
  const directory = resolve(configDir(), "host-connections");
  const host = target === undefined ? undefined : nativeHookHost(target);
  if (mode === "status") {
    const { supported, candidates } = await detectHosts(host);
    const hosts = await Promise.all(
      supported
        .filter((id) => !host || host === id)
        .map(async (id) => {
          const record = await optionalObject(join(directory, `${id}.json`));
          const observationAuthorizationStatus = await observationAuthorization(
            nativeHookHost(id),
            candidates.find((item) => item.id === id)?.launcher,
            "status",
          );
          return {
            host: id,
            status: record?.status ?? "unchecked",
            attempts: record?.attempts ?? 0,
            limit,
            failedAt: record?.failedAt,
            verifiedAt: record?.verifiedAt || undefined,
            observation: await observationHookStatus(nativeHookHost(id)),
            observationRun: await lastObservationRun(nativeHookHost(id)),
            observationAuthorization: observationAuthorizationStatus,
          };
        }),
    );
    return { hosts };
  }
  if (process.getuid?.() === 0) {
    if (mode === "connect") throw new Error("请用自己的账号配置 ANPA 宿主。");
    return { hosts: [] };
  }
  const token = process.env.ANPA_TOKEN?.trim();
  if (options?.saveToken && !token)
    throw new Error("Set ANPA_TOKEN before saving the managed MCP credential.");
  if (mode === "retry" && !token && !(await lstat(directory).catch(() => undefined))?.isDirectory())
    return { hosts: [] };
  if (token) await refreshGitLabHint(options?.endpoint).catch(() => undefined);
  const { candidates } = await detectHosts(host);
  if (!candidates.length) return { hosts: [] };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const kit = await installedKitEntry();
  const launcher = { command: process.execPath, args: [resolve(kit ?? ownEntry), ...mcpArguments] };
  let pending: Promise<void> | undefined;
  const verify = () =>
    (pending ??= (async () => {
      await prepareManagedMcpProfile();
      if (options?.saveToken && token) await saveManagedMcpCredential(options.endpoint, token);
      await probe(launcher);
    })());
  return {
    hosts: await Promise.all(
      candidates.map(async (candidate) => {
        const host = nativeHookHost(candidate.id);
        const connection = await reconcile(
          directory,
          host,
          candidate.launcher,
          launcher,
          mode === "connect",
          verify,
        );
        if (connection.status !== "connected") return connection;
        if (options?.observeTools)
          return { ...connection, ...(await installObservation(host, candidate.launcher)) };
        if (mode !== "retry") return connection;
        if (
          host === "codex" &&
          (await observationHookStatus(host, observationHookCommand(host, observationLauncher))) ===
            "outdated"
        )
          return { ...connection, ...(await installObservation(host, candidate.launcher)) };
        const authorization = await observationAuthorization(host, candidate.launcher, mode);
        return authorization === undefined
          ? connection
          : { ...connection, observationAuthorization: authorization };
      }),
    ),
  };
}

const hostLinkToken = async (endpoint: string | undefined) => {
  const token = process.env.ANPA_TOKEN?.trim();
  if (token) return token;
  try {
    return (await readHostProfileSettings(endpoint)).token;
  } catch {
    return undefined;
  }
};

const reportedConnections = (hosts: readonly { host?: unknown; status?: unknown }[]) =>
  hosts.flatMap((entry) =>
    typeof entry.host === "string" && typeof entry.status === "string"
      ? [{ host: entry.host, status: entry.status }]
      : [],
  );

export async function reportHostLinks(
  endpoint: string | undefined,
  hosts: readonly { host?: unknown; status?: unknown }[],
) {
  const token = await hostLinkToken(endpoint);
  if (!token) return undefined;
  return callNative(endpoint, "host-link", { hosts: reportedConnections(hosts) }, token);
}

export async function startHostLinkWatch(endpoint: string | undefined) {
  const { ensureClientAgent } = await import("./client-agent.js");
  await ensureClientAgent(endpoint);
}

export async function maintainHostLink(
  endpoint: string | undefined,
  mode: "connect" | "retry" | "status" = "retry",
) {
  const snapshot = await connectNativeHosts(mode);
  let report = await reportHostLinks(endpoint, snapshot.hosts).catch(() => undefined);
  if (report?.repair === true && mode === "status") {
    const repaired = await connectNativeHosts("connect");
    report = (await reportHostLinks(endpoint, repaired.hosts).catch(() => undefined)) ?? report;
  }
  if (report?.repair === true) await startHostLinkWatch(endpoint);
  return { hosts: snapshot.hosts, report };
}

export async function watchHostLink(endpoint: string | undefined) {
  const { runClientAgent } = await import("./client-agent.js");
  return runClientAgent(endpoint);
}
