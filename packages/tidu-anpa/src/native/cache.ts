import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { packageManifest } from "../deployment.js";
import { atomicWriteObject, configDir, readObject } from "./files.js";

const hashName = /^[0-9a-f]{64}$/u;
const snapshotName = /^(?:current|\d{1,20})\.anpa(?:\.[0-9a-f-]{36}\.tmp)?$/u;
const shardName = /^\d{1,20}-[0-9a-f]{64}\.anpa(?:\.[0-9a-f-]{36}\.tmp)?$/u;
const day = 86_400_000;
const legacyDiagnostic = /^(?:[0-9]|1[0-5])\.anpa(?:\.tmp)?$/u;
const temporaryDiagnostic = /^current\.anpa\.[0-9a-f-]{36}\.tmp$/u;
const snapshotLimit = 1024;
const disappeared = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

export const parseCacheMode = (value: unknown) => {
  if (value === "on" || value === "off") return value;
  throw new Error("Use ANPA cache mode on or off.");
};

export const cacheMode = async (environment = process.env) => {
  if (environment.ANPA_CACHE !== undefined)
    return parseCacheMode(environment.ANPA_CACHE === "diagnostic" ? "on" : environment.ANPA_CACHE);
  const settings = await readObject(join(configDir(environment), "cache.json"), 1024).catch(
    (error: unknown) => {
      if (disappeared(error)) return null;
      throw error;
    },
  );
  return parseCacheMode(settings?.mode ?? packageManifest.tiduAnpaCache ?? "on");
};

const diagnosticDirectory = async (environment: NodeJS.ProcessEnv, create: boolean) => {
  const root = configDir(environment);
  const directory = join(root, "diagnostics");
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const resolved = await realpath(directory).catch((error: unknown) => {
    if (disappeared(error)) return null;
    throw error;
  });
  if (resolved !== null && resolved !== join(await realpath(root), "diagnostics"))
    throw new Error("Invalid ANPA diagnostic cache path.");
  return resolved;
};

const removeRecord = (path: string) =>
  unlink(path).catch((error: unknown) => {
    if (!disappeared(error)) throw error;
  });

const rotateDiagnostics = async (directory: string, disabled: boolean) => {
  const cutoff = Date.now() - day;
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile()) continue;
    const path = join(directory, entry.name);
    if (
      (disabled && entry.name === "current.anpa") ||
      (legacyDiagnostic.test(entry.name) && !entry.name.endsWith(".tmp"))
    ) {
      await removeRecord(path);
    } else if (temporaryDiagnostic.test(entry.name) || legacyDiagnostic.test(entry.name)) {
      const stats = await lstat(path).catch((error: unknown) => {
        if (disappeared(error)) return null;
        throw error;
      });
      if (stats?.isFile() && stats.mtimeMs < cutoff) await removeRecord(path);
    }
  }
};

export const setCacheMode = async (value: unknown, environment = process.env) => {
  const mode = parseCacheMode(value);
  const root = configDir(environment);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await atomicWriteObject(join(root, "cache.json"), { mode });
  const effective = await cacheMode(environment);
  if (effective === "off") {
    const directory = await diagnosticDirectory(environment, false);
    if (directory) {
      await rotateDiagnostics(directory, true);
      await pruneLegacyCache(directory, environment);
    }
  }
  return { mode, effective };
};

export const saveDiagnosticSnapshot = async (snapshot: unknown, environment = process.env) => {
  if ((await cacheMode(environment)) === "off") return;
  if (Buffer.byteLength(`${JSON.stringify(snapshot)}\n`) > snapshotLimit)
    throw new Error("ANPA diagnostic snapshot too large.");
  const directory = await diagnosticDirectory(environment, true);
  if (!directory) return;
  await atomicWriteObject(join(directory, "current.anpa"), snapshot);
  await rotateDiagnostics(directory, (await cacheMode(environment)) === "off");
  await pruneLegacyCache(directory, environment);
};

const pruneLegacyCache = async (directory: string, environment: NodeJS.ProcessEnv) => {
  const legacyDirectory = join(directory, "..", "network");
  const legacy = await lstat(legacyDirectory).catch((error: unknown) => {
    if (disappeared(error)) return null;
    throw error;
  });
  if (!legacy?.isDirectory()) return;
  const marker = join(directory, "legacy-sweep");
  const prior = await lstat(marker).catch((error: unknown) => {
    if (disappeared(error)) return null;
    throw error;
  });
  if (prior && (!prior.isFile() || prior.mtimeMs >= Date.now() - day)) return;
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(
    marker,
    prior ? flags : flags | constants.O_CREAT | constants.O_EXCL,
    0o600,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") return null;
    throw error;
  });
  if (!handle) return;
  try {
    if (prior) {
      const current = await handle.stat();
      const now = new Date();
      if (!current.isFile() || current.mtimeMs >= now.getTime() - day) return;
      await handle.utimes(now, now);
    }
  } finally {
    await handle.close();
  }
  const result = await pruneCache(true, 0, environment, false);
  if (result.errors) throw new Error("ANPA could not clean some legacy cache records.");
};

export const pruneCache = async (
  apply: boolean,
  days: number,
  environment = process.env,
  includeDiagnostics = true,
) => {
  const cutoff = Date.now() - days * day;
  const summary = { dryRun: !apply, days, eligible: 0, eligibleBytes: 0, removed: 0, errors: 0 };
  const root = await realpath(configDir(environment)).catch((error: unknown) => {
    if (disappeared(error)) return null;
    throw error;
  });
  if (!root) return summary;

  const scan = async (path: string, visit: (entry: Dirent) => Promise<void>) => {
    try {
      if ((await realpath(path)) !== path) return;
      const entries = await opendir(path);
      for await (const entry of entries) await visit(entry);
    } catch (error) {
      if (!disappeared(error)) summary.errors += 1;
    }
  };

  const cleanup = async (file: string) => {
    try {
      const stats = await lstat(file);
      const safeCutoff = file.endsWith(".tmp") ? Math.min(cutoff, Date.now() - day) : cutoff;
      if (!stats.isFile() || stats.mtimeMs >= safeCutoff) return;
      if ((await realpath(file)) !== file) return;
      summary.eligible += 1;
      summary.eligibleBytes += stats.size;
      if (apply) {
        const claimed = `${file.replace(/\.[0-9a-f-]{36}\.tmp$/u, "")}.${randomUUID()}.tmp`;
        await rename(file, claimed);
        await unlink(claimed);
        summary.removed += 1;
      }
    } catch (error) {
      if (!disappeared(error)) summary.errors += 1;
    }
  };

  await scan(join(root, "network"), async (tenant) => {
    if (!tenant.isDirectory() || !hashName.test(tenant.name)) return;
    const folder = join(root, "network", tenant.name);
    for (const kind of ["shards", "snapshots"] as const) {
      const collection = join(folder, kind);
      await scan(collection, async (task) => {
        if (!task.isDirectory() || !hashName.test(task.name)) return;
        const capability = join(collection, task.name);
        await scan(capability, async (project) => {
          if (!project.isDirectory() || !hashName.test(project.name)) return;
          const route = join(capability, project.name);
          await scan(route, async (file) => {
            const pattern = kind === "shards" ? shardName : snapshotName;
            if (file.isFile() && pattern.test(file.name)) await cleanup(join(route, file.name));
          });
        });
      });
    }
  });

  if (includeDiagnostics)
    await scan(join(root, "diagnostics"), async (entry) => {
      if (
        entry.isFile() &&
        (legacyDiagnostic.test(entry.name) || temporaryDiagnostic.test(entry.name))
      )
        await cleanup(join(root, "diagnostics", entry.name));
    });

  return summary;
};
