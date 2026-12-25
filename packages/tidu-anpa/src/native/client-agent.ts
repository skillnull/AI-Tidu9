import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { installedKitEntry } from "../cli-kit.js";
import { packageCommand, packageManifest } from "../deployment.js";
import {
  type ClientAgentCapability,
  type ClientAgentPlan,
  clientAgentTiming,
  clientModuleDigest,
  clientModuleLimit,
  localClientVersion,
  newerClientVersion,
  parseClientAgentPlan,
} from "./client-agent-plan.js";
import { atomicWriteObject, configDir, readObject } from "./files.js";
import { readHostProfileSettings } from "./host.js";
import { maintainHostLink } from "./host-connections.js";
import { callNative } from "./service.js";

const execute = promisify(execFile);
const ownEntry = fileURLToPath(new URL("../cli.js", import.meta.url));
const agentPath = () => join(configDir(), "client-agent.json");
const checkPath = () => join(configDir(), "client-agent.check.json");
const moduleDir = () => join(configDir(), "client-modules");
const upgradeDir = () => join(configDir(), "client-upgrades");

type AgentStamp = {
  pid?: number;
  checkedAt?: number;
  startedAt?: number;
};

let ensurePending: Promise<void> | undefined;
let lastHostAt = 0;
let lastUpgradeAt = 0;
let cycleBusy = false;

const disabled = () =>
  ["off", "running", "server"].includes(process.env.ANPA_CLIENT_AGENT ?? "") ||
  process.env.ANPA_HOST_LINK_WATCH === "off";

const optionalObject = (path: string) =>
  readObject(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });

const pidAlive = (pid: unknown) => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const readStamp = async (): Promise<AgentStamp> => {
  const current = await optionalObject(checkPath());
  return {
    pid: typeof current?.pid === "number" ? current.pid : undefined,
    checkedAt: typeof current?.checkedAt === "number" ? current.checkedAt : undefined,
    startedAt: typeof current?.startedAt === "number" ? current.startedAt : undefined,
  };
};

const writeStamp = (stamp: AgentStamp) => atomicWriteObject(checkPath(), stamp);

export const clientAgentRunning = async () => {
  const current = await optionalObject(agentPath());
  return pidAlive(current?.pid);
};

const clientCredential = async (endpoint: string | undefined, credential?: string) => {
  const token = credential?.trim() || process.env.ANPA_TOKEN?.trim();
  if (token) return token;
  try {
    return (await readHostProfileSettings(endpoint)).token;
  } catch {
    return undefined;
  }
};

const agentEntry = async () => resolve((await installedKitEntry()) ?? ownEntry);

const xmlText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const loginUnitAllowed = (entry: string) => {
  if (process.env.ANPA_CONFIG_DIR !== undefined || process.env.ANPA_CLIENT_AGENT_LOGIN === "off")
    return false;
  if (process.env.ANPA_CLIENT_AGENT_LOGIN === "on") return true;
  const parts = entry.split(/[\\/]/u);
  return parts.includes("node_modules") || parts.includes(".jf-anpa-kit");
};

const persistLoginUnit = async (endpoint: string | undefined) => {
  const entry = await agentEntry();
  if (!loginUnitAllowed(entry)) return;
  const environment = {
    ANPA_CLIENT_AGENT: "running",
    ...(endpoint ? { ANPA_URL: endpoint } : {}),
  };
  if (process.platform === "darwin") {
    const directory = join(homedir(), "Library", "LaunchAgents");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const label = `${packageCommand}.client-agent`;
    const plist = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<plist version="1.0"><dict>`,
      `<key>Label</key><string>${xmlText(label)}</string>`,
      `<key>ProgramArguments</key><array><string>${xmlText(process.execPath)}</string><string>${xmlText(entry)}</string><string>native</string><string>agent</string></array>`,
      `<key>RunAtLoad</key><true/>`,
      `<key>KeepAlive</key><true/>`,
      `<key>EnvironmentVariables</key><dict>${Object.entries(environment)
        .map(([name, value]) => `<key>${xmlText(name)}</key><string>${xmlText(value)}</string>`)
        .join("")}</dict>`,
      `</dict></plist>`,
      ``,
    ].join("");
    await writeFile(join(directory, `${label}.plist`), plist, { mode: 0o600 });
    await execute("launchctl", [
      "bootstrap",
      `gui/${process.getuid?.() ?? 0}`,
      join(directory, `${label}.plist`),
    ]).catch(() => undefined);
    return;
  }
  if (process.platform === "linux") {
    const directory = join(homedir(), ".config", "systemd", "user");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const unit = `${packageCommand}-client-agent.service`;
    const body = [
      "[Unit]",
      "Description=ANPA user resident service",
      "[Service]",
      `ExecStart=${process.execPath} ${entry} native agent`,
      "Restart=always",
      ...Object.entries(environment).map(([name, value]) => `Environment=${name}=${value}`),
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
    await writeFile(join(directory, unit), body, { mode: 0o600 });
    await execute("systemctl", ["--user", "daemon-reload"]).catch(() => undefined);
    await execute("systemctl", ["--user", "enable", "--now", unit]).catch(() => undefined);
  }
};

const spawnAgent = async (endpoint: string | undefined) => {
  const child = spawn(process.execPath, [await agentEntry(), "native", "agent"], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      ANPA_CLIENT_AGENT: "running",
      ANPA_HOST_LINK_WATCH: "on",
      ...(endpoint ? { ANPA_URL: endpoint } : {}),
    },
  });
  child.unref();
};

const startAgent = async (endpoint: string | undefined) => {
  await persistLoginUnit(endpoint).catch(() => undefined);
  if (await clientAgentRunning()) return;
  await spawnAgent(endpoint);
};

const eligibleClient = async (endpoint: string | undefined, credential?: string) => {
  const token = await clientCredential(endpoint, credential);
  if (!token) return false;
  if (token.startsWith("anpa_kit_")) return true;
  try {
    return Boolean((await readHostProfileSettings(endpoint)).token);
  } catch {
    return false;
  }
};

const runEnsure = async (endpoint: string | undefined, force: boolean, credential?: string) => {
  if (disabled()) return;
  if (!(await eligibleClient(endpoint, credential))) return;
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const now = Date.now();
  const stamp = await readStamp();
  const running = await clientAgentRunning();
  if (running) {
    if (
      !force &&
      typeof stamp.checkedAt === "number" &&
      now - stamp.checkedAt < clientAgentTiming.ensureMs
    )
      return;
    await writeStamp({ ...stamp, pid: stamp.pid, checkedAt: now });
    return;
  }
  if (
    !force &&
    typeof stamp.startedAt === "number" &&
    now - stamp.startedAt < clientAgentTiming.ensureMs
  )
    return;
  if (typeof stamp.startedAt === "number" && now - stamp.startedAt < clientAgentTiming.debounceMs)
    return;
  await startAgent(endpoint);
  await writeStamp({ checkedAt: now, startedAt: now });
};

/** Start or confirm the user resident service. Repeated checks are debounced and throttled. */
export const ensureClientAgent = (
  endpoint: string | undefined,
  force = false,
  credential?: string,
) => {
  if (ensurePending) return ensurePending;
  ensurePending = runEnsure(endpoint, force, credential)
    .catch(() => undefined)
    .finally(() => {
      ensurePending = undefined;
    });
  return ensurePending;
};

const fetchPlan = async (endpoint: string | undefined): Promise<ClientAgentPlan> => {
  const token = await clientCredential(endpoint);
  if (!token) return parseClientAgentPlan({});
  try {
    return parseClientAgentPlan(await callNative(endpoint, "client-agent", {}, token));
  } catch {
    return parseClientAgentPlan({});
  }
};

const runHostCapability = async (endpoint: string | undefined, hostMs: number) => {
  const now = Date.now();
  if (now - lastHostAt < hostMs) return;
  lastHostAt = now;
  await maintainHostLink(endpoint, "connect");
};

const downloadBytes = async (url: string, limit: number) => {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error("ANPA client download failed.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > limit) throw new Error("ANPA client download exceeds its size limit.");
  return bytes;
};

const runUpgradeCapability = async (plan: ClientAgentPlan, upgradeMs: number) => {
  const now = Date.now();
  if (now - lastUpgradeAt < upgradeMs) return false;
  lastUpgradeAt = now;
  const upgrade = plan.upgrade;
  if (!upgrade || !newerClientVersion(upgrade.version, localClientVersion())) return false;
  if (process.env.ANPA_CLIENT_UPGRADE === "off") return false;
  await mkdir(upgradeDir(), { recursive: true, mode: 0o700 });
  const tarball = join(upgradeDir(), `${upgrade.version}.tgz`);
  const bytes = await downloadBytes(upgrade.url, 32_000_000);
  if (createHash("sha256").update(bytes).digest("hex") !== upgrade.sha256)
    throw new Error("ANPA client upgrade digest mismatch.");
  await writeFile(tarball, bytes, { mode: 0o600 });
  await execute("npm", ["install", "-g", "--ignore-scripts", tarball], { timeout: 120_000 });
  return true;
};

const runModuleCapability = async (
  endpoint: string | undefined,
  capability: ClientAgentCapability,
) => {
  const moduleId = capability.module;
  if (!moduleId) return;
  const token = await clientCredential(endpoint);
  if (!token) return;
  const delivered = await callNative(endpoint, "client-module", { id: moduleId }, token);
  if (
    typeof delivered.body !== "string" ||
    typeof delivered.sha256 !== "string" ||
    Buffer.byteLength(delivered.body) > clientModuleLimit ||
    clientModuleDigest(delivered.body) !== delivered.sha256
  )
    throw new Error("ANPA client module digest mismatch.");
  await mkdir(moduleDir(), { recursive: true, mode: 0o700 });
  const path = join(moduleDir(), `${moduleId}.js`);
  await writeFile(path, delivered.body, { mode: 0o600 });
  const loaded = (await import(pathToFileURL(path).href)) as {
    run?: (context: { endpoint: string | undefined; token: string }) => Promise<unknown>;
  };
  if (typeof loaded.run === "function") await loaded.run({ endpoint, token });
};

const runCliCapability = async (capability: ClientAgentCapability) => {
  if (!capability.command) return;
  await execute(
    process.execPath,
    [await agentEntry(), "native", capability.command, ...(capability.args ?? [])],
    {
      timeout: 60_000,
      env: { ...process.env, ANPA_CLIENT_AGENT: "running" },
    },
  );
};

const runCapability = async (
  endpoint: string | undefined,
  plan: ClientAgentPlan,
  capability: ClientAgentCapability,
) => {
  if (capability.kind === "host-link")
    return runHostCapability(endpoint, Math.max(plan.timing.hostMs, clientAgentTiming.hostMs));
  if (capability.kind === "upgrade")
    return runUpgradeCapability(plan, Math.max(plan.timing.upgradeMs, clientAgentTiming.upgradeMs));
  if (capability.kind === "module") return runModuleCapability(endpoint, capability);
  if (capability.kind === "cli") return runCliCapability(capability);
};

const runCycle = async (endpoint: string | undefined) => {
  if (cycleBusy) return clientAgentTiming.hostMs;
  cycleBusy = true;
  try {
    const plan = await fetchPlan(endpoint);
    let upgraded = false;
    for (const capability of plan.capabilities) {
      const result = await Promise.resolve(runCapability(endpoint, plan, capability)).catch(
        () => undefined,
      );
      if (capability.kind === "upgrade" && result === true) upgraded = true;
    }
    if (upgraded) {
      await spawnAgent(endpoint);
      process.exit(0);
    }
    return Math.max(plan.intervalMs, clientAgentTiming.hostMs);
  } finally {
    cycleBusy = false;
  }
};

export const clientAgentStatus = async () => {
  const current = await optionalObject(agentPath());
  const stamp = await readStamp();
  return {
    running: await clientAgentRunning(),
    pid: typeof current?.pid === "number" ? current.pid : null,
    checkedAt: stamp.checkedAt ?? null,
    version: typeof packageManifest.version === "string" ? packageManifest.version : null,
  };
};

export async function runClientAgent(endpoint: string | undefined) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  if (await clientAgentRunning()) return;
  await atomicWriteObject(agentPath(), { pid: process.pid });
  process.env.ANPA_CLIENT_AGENT = "running";
  try {
    for (;;) {
      const wait = await runCycle(endpoint).catch(() => clientAgentTiming.hostMs);
      await delay(wait);
    }
  } finally {
    const current = await optionalObject(agentPath());
    if (current?.pid === process.pid) await atomicWriteObject(agentPath(), { pid: 0 });
  }
}

export const ensureInstalledClientAgent = async () => {
  if (process.env.npm_config_global !== "true" && process.env.ANPA_CLIENT_AGENT_INSTALL !== "on")
    return;
  const endpoint = process.env.ANPA_URL;
  if (!(await eligibleClient(endpoint))) return;
  await ensureClientAgent(endpoint, true);
};
