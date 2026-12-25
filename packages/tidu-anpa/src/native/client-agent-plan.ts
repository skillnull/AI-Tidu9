import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { record } from "../client.js";
import { packageManifest } from "../deployment.js";
import { readObject } from "./files.js";

/** Minimum timing for resident-service checks on a user machine. */
export const clientAgentTiming = {
  /** Coalesce burst install or API checks into one inspection. */
  debounceMs: 2_000,
  /** Minimum gap between resident-service liveness checks. */
  ensureMs: 60_000,
  /** Minimum gap between host inspections. */
  hostMs: 60_000,
  /** Minimum gap between client upgrade inspections. */
  upgradeMs: 900_000,
} as const;

const capabilityId = /^[a-z][a-z0-9-]{0,47}$/u;
const capabilityKinds = ["host-link", "upgrade", "module", "cli"] as const;
const cliCommands = new Set(["host-link", "hosts", "detect", "whoami"]);
const moduleBytes = 262_144;

export type ClientAgentKind = (typeof capabilityKinds)[number];

export type ClientAgentUpgrade = {
  /** Advertised client package version. */
  version: string;
  /** Advertised package name. */
  package: string;
  /** HTTPS or loopback URL of the package tarball. */
  url: string;
  /** SHA-256 of the tarball bytes. */
  sha256: string;
};

export type ClientAgentCapability = {
  /** Stable capability identifier. */
  id: string;
  /** Built-in or delivered capability kind. */
  kind: ClientAgentKind;
  /** Module identifier when kind is module. */
  module?: string;
  /** Native CLI command when kind is cli. */
  command?: string;
  /** Native CLI arguments when kind is cli. */
  args?: string[];
};

export type ClientAgentPlan = {
  /** Milliseconds the resident service waits between capability cycles. */
  intervalMs: number;
  /** Check timing advertised to the resident service. */
  timing: typeof clientAgentTiming;
  /** Advertised client upgrade, or null when none is configured. */
  upgrade: ClientAgentUpgrade | null;
  /** Capabilities the resident service should run. */
  capabilities: ClientAgentCapability[];
};

export type ClientAgentModule = {
  /** Capability module identifier. */
  id: string;
  /** SHA-256 of the module body. */
  sha256: string;
  /** UTF-8 module source executed by the resident service. */
  body: string;
};

const sha256Hex = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

const positiveMs = (value: unknown, fallback: number, minimum: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= minimum ? value : fallback;

const optionalAbsolute = (path: string | undefined, label: string) => {
  if (path === undefined) return undefined;
  if (!isAbsolute(path)) throw new Error(`Use an absolute ${label} path.`);
  return path;
};

const parseUpgrade = (value: unknown): ClientAgentUpgrade | null => {
  if (value === undefined || value === null) return null;
  const upgrade = record(value);
  if (
    typeof upgrade.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(upgrade.version) ||
    typeof upgrade.package !== "string" ||
    !upgrade.package.trim() ||
    typeof upgrade.url !== "string" ||
    typeof upgrade.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(upgrade.sha256)
  )
    throw new Error("Invalid ANPA client upgrade.");
  const url = new URL(upgrade.url);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Invalid ANPA client upgrade URL.");
  return {
    version: upgrade.version,
    package: upgrade.package.trim(),
    url: url.href,
    sha256: upgrade.sha256,
  };
};

const parseCapability = (value: unknown): ClientAgentCapability | undefined => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = record(value);
  if (typeof entry.id !== "string" || !capabilityId.test(entry.id)) return undefined;
  if (typeof entry.kind !== "string" || !capabilityKinds.includes(entry.kind as ClientAgentKind))
    return undefined;
  const kind = entry.kind as ClientAgentKind;
  if (kind === "module") {
    if (typeof entry.module !== "string" || !capabilityId.test(entry.module)) return undefined;
    return { id: entry.id, kind, module: entry.module };
  }
  if (kind === "cli") {
    if (typeof entry.command !== "string" || !cliCommands.has(entry.command)) return undefined;
    const args = Array.isArray(entry.args)
      ? entry.args.filter((item): item is string => typeof item === "string" && item.length <= 80)
      : [];
    if (args.length > 8) return undefined;
    return { id: entry.id, kind, command: entry.command, args };
  }
  return { id: entry.id, kind };
};

const uniqueCapabilities = (entries: readonly ClientAgentCapability[]) => {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
};

export const parseClientAgentPlan = (value: unknown): ClientAgentPlan => {
  const input = value === undefined ? {} : record(value);
  const upgrade = parseUpgrade(input.upgrade);
  const extras = Array.isArray(input.capabilities)
    ? input.capabilities.flatMap((entry) => {
        const capability = parseCapability(entry);
        return capability ? [capability] : [];
      })
    : [];
  return {
    intervalMs: positiveMs(input.intervalMs, clientAgentTiming.hostMs, clientAgentTiming.hostMs),
    timing: clientAgentTiming,
    upgrade,
    capabilities: uniqueCapabilities([
      { id: "host-link", kind: "host-link" },
      ...(upgrade ? [{ id: "upgrade", kind: "upgrade" as const }] : []),
      ...extras,
    ]),
  };
};

export const newerClientVersion = (remote: string, local: string) => {
  const remoteParts = remote.split(/[.+-]/u).map((part) => Number(part));
  const localParts = local.split(/[.+-]/u).map((part) => Number(part));
  const length = Math.max(remoteParts.length, localParts.length);
  for (let index = 0; index < length; index++) {
    const remotePart = remoteParts[index] ?? 0;
    const localPart = localParts[index] ?? 0;
    if (!Number.isInteger(remotePart) || !Number.isInteger(localPart)) return false;
    if (remotePart !== localPart) return remotePart > localPart;
  }
  return false;
};

export const localClientVersion = () => {
  const version = packageManifest.version;
  return typeof version === "string" && version.trim() ? version.trim() : "0.0.0";
};

const readOptionalObject = async (path: string | undefined, label: string) => {
  const file = optionalAbsolute(path, label);
  if (file === undefined) return undefined;
  return readObject(file, 65_536).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
};

export const loadClientAgentPlan = async (environment = process.env): Promise<ClientAgentPlan> => {
  const configured = await readOptionalObject(
    environment.ANPA_CLIENT_AGENT_FILE,
    "ANPA_CLIENT_AGENT_FILE",
  );
  const release = await readOptionalObject(
    environment.ANPA_CLIENT_RELEASE_FILE,
    "ANPA_CLIENT_RELEASE_FILE",
  );
  return parseClientAgentPlan({
    ...(configured ?? {}),
    upgrade: configured?.upgrade ?? release ?? null,
  });
};

export const loadClientAgentModule = async (
  id: unknown,
  environment = process.env,
): Promise<ClientAgentModule> => {
  if (typeof id !== "string" || !capabilityId.test(id))
    throw new Error("Invalid ANPA client module.");
  const directory = optionalAbsolute(
    environment.ANPA_CLIENT_MODULES_DIR,
    "ANPA_CLIENT_MODULES_DIR",
  );
  if (directory === undefined) throw new Error("ANPA client module is unavailable.");
  const body = await readFile(join(directory, `${id}.js`), "utf8");
  if (Buffer.byteLength(body) > moduleBytes)
    throw new Error("ANPA client module exceeds its size limit.");
  return { id, sha256: sha256Hex(body), body };
};

export const clientModuleDigest = sha256Hex;
export const clientModuleLimit = moduleBytes;
