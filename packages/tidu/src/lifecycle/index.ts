import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, parse, resolve } from "node:path";

import { TiduError } from "../core/index.js";
import { resolveDefaultDatabasePath } from "../storage/index.js";

export type PersonalDataLifecycleStatus = "archived" | "missing" | "purged" | "restored";

export interface PersonalDataLifecycleResult {
  /** Lifecycle operation outcome. */
  status: PersonalDataLifecycleStatus;
  /** Current personal-data directory. */
  dataDirectory: string;
  /** Snapshot used or created by the operation when applicable. */
  snapshotDirectory: string | null;
  /** Number of owned data directories removed by a purge. */
  removedDirectoryCount: number;
}

export interface RuntimeDataLock {
  /** Absolute runtime-lock file path. */
  path: string;
  /** Releases this process-owned lock without removing a replacement lock. */
  release: () => void;
}

const SNAPSHOT_MARKER = ".snapshot.";
const RUNTIME_LOCK_FILE_NAME = ".runtime.lock";
const INCOMPLETE_LOCK_GRACE_MILLISECONDS = 30_000;
const activeRuntimeLockTokens = new Set<string>();

export const resolvePersonalDataDirectory = (): string => dirname(resolveDefaultDatabasePath());

const validateOwnedDataDirectory = (dataDirectory: string): string => {
  const normalizedDirectory = resolve(dataDirectory);
  const rootDirectory = parse(normalizedDirectory).root;
  if (normalizedDirectory === rootDirectory || normalizedDirectory === resolve(homedir())) {
    throw new TiduError(
      "CONFIGURATION_INVALID",
      "Refusing to manage a broad or unsafe personal-data directory.",
    );
  }
  return normalizedDirectory;
};

const assertRealDirectory = (directory: string): void => {
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new TiduError(
      "CONFIGURATION_INVALID",
      "Personal data and snapshots must be real directories, not symbolic links.",
    );
  }
};

const isProcessActive = (processId: number): boolean => {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

const readProcessIdentity = (processId: number): string | undefined => {
  try {
    const processStat = readFileSync(`/proc/${processId}/stat`, "utf8");
    const commandEnd = processStat.lastIndexOf(")");
    const fieldsAfterCommand = processStat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/u);
    const startTime = fieldsAfterCommand[19];
    return startTime === undefined ? undefined : `${processId}:${startTime}`;
  } catch {
    return undefined;
  }
};

const readRuntimeLock = (
  lockPath: string,
): { processId: number; processIdentity?: string; token: string } | undefined => {
  try {
    const value = JSON.parse(readFileSync(lockPath, "utf8")) as {
      processId?: unknown;
      processIdentity?: unknown;
      token?: unknown;
    };
    if (Number.isInteger(value.processId) && typeof value.token === "string") {
      return {
        processId: Number(value.processId),
        processIdentity:
          typeof value.processIdentity === "string" ? value.processIdentity : undefined,
        token: value.token,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
};

const readLockVersion = (lockPath: string) => {
  try {
    const { dev, ino, mtimeNs, size, mtimeMs } = lstatSync(lockPath, { bigint: true });
    return { identity: `${dev}.${ino}.${mtimeNs}.${size}`, updatedAt: Number(mtimeMs) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
};

const reclaimRuntimeLock = (lockPath: string, identity: string): void => {
  const recoveryPath = `${lockPath}.reclaim.${identity}`;
  let recoveryFile: number;
  try {
    recoveryFile = openSync(recoveryPath, "wx", 0o600);
  } catch (error) {
    throw new TiduError("CONFIGURATION_CONFLICT", "Runtime lock recovery is already in progress.", {
      cause: error,
    });
  }
  try {
    const current = readLockVersion(lockPath);
    if (current === undefined) return;
    if (current.identity !== identity) {
      throw new TiduError("CONFIGURATION_CONFLICT", "Runtime lock changed during recovery.");
    }
    rmSync(lockPath, { force: true });
  } finally {
    closeSync(recoveryFile);
    rmSync(recoveryPath, { force: true });
  }
};

const assertDataDirectoryUnlocked = (dataDirectory: string): void => {
  const lockPath = resolve(dataDirectory, RUNTIME_LOCK_FILE_NAME);
  const version = readLockVersion(lockPath);
  if (version === undefined) return;
  const lock = readRuntimeLock(lockPath);
  if (lock === undefined) {
    const lockAge = Date.now() - version.updatedAt;
    if (lockAge < INCOMPLETE_LOCK_GRACE_MILLISECONDS) {
      throw new TiduError("CONFIGURATION_CONFLICT", "Runtime data is being locked.");
    }
    reclaimRuntimeLock(lockPath, version.identity);
    return;
  }
  const currentIdentity = readProcessIdentity(lock.processId);
  const identityMatches =
    lock.processIdentity === undefined || currentIdentity === undefined
      ? lock.processId !== process.pid || activeRuntimeLockTokens.has(lock.token)
      : lock.processIdentity === currentIdentity;
  if (isProcessActive(lock.processId) && identityMatches) {
    throw new TiduError(
      "CONFIGURATION_CONFLICT",
      "Stop the running personal runtime before changing its data.",
    );
  }
  reclaimRuntimeLock(lockPath, version.identity);
};

export const acquireRuntimeDataLock = (databasePath: string): RuntimeDataLock | undefined => {
  if (databasePath === ":memory:") {
    return undefined;
  }
  const dataDirectory = validateOwnedDataDirectory(dirname(databasePath));
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const lockPath = resolve(dataDirectory, RUNTIME_LOCK_FILE_NAME);
  assertDataDirectoryUnlocked(dataDirectory);
  const token = randomUUID();
  let lockFile: number;
  try {
    lockFile = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    throw new TiduError("CONFIGURATION_CONFLICT", "Runtime data is already in use.", {
      cause: error,
    });
  }
  try {
    writeFileSync(
      lockFile,
      JSON.stringify({
        processId: process.pid,
        processIdentity: readProcessIdentity(process.pid),
        token,
      }),
      "utf8",
    );
    activeRuntimeLockTokens.add(token);
  } catch (error) {
    closeSync(lockFile);
    rmSync(lockPath, { force: true });
    throw error;
  }
  closeSync(lockFile);
  let released = false;
  return {
    path: lockPath,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      activeRuntimeLockTokens.delete(token);
      if (readRuntimeLock(lockPath)?.token === token) {
        rmSync(lockPath, { force: true });
      }
    },
  };
};

const snapshotPrefix = (dataDirectory: string): string =>
  `${basename(dataDirectory)}${SNAPSHOT_MARKER}`;

export const listPersonalDataSnapshots = (
  dataDirectory = resolvePersonalDataDirectory(),
): readonly string[] => {
  const normalizedDirectory = validateOwnedDataDirectory(dataDirectory);
  const parentDirectory = dirname(normalizedDirectory);
  if (!existsSync(parentDirectory)) {
    return [];
  }
  const prefix = snapshotPrefix(normalizedDirectory);
  return readdirSync(parentDirectory, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith(prefix),
    )
    .map((entry) => resolve(parentDirectory, entry.name))
    .sort()
    .reverse();
};

const createSnapshotDirectory = (dataDirectory: string, timestamp: Date): string => {
  const compactTimestamp = timestamp.toISOString().replace(/[-:.]/gu, "");
  const prefix = `${snapshotPrefix(dataDirectory)}${compactTimestamp}`;
  let candidate = resolve(dirname(dataDirectory), prefix);
  let collisionIndex = 1;
  while (existsSync(candidate)) {
    collisionIndex += 1;
    candidate = resolve(dirname(dataDirectory), `${prefix}.${collisionIndex}`);
  }
  return candidate;
};

export const archivePersonalData = (
  dataDirectory = resolvePersonalDataDirectory(),
  timestamp = new Date(),
): PersonalDataLifecycleResult => {
  const normalizedDirectory = validateOwnedDataDirectory(dataDirectory);
  if (!existsSync(normalizedDirectory)) {
    return {
      status: "missing",
      dataDirectory: normalizedDirectory,
      snapshotDirectory: null,
      removedDirectoryCount: 0,
    };
  }
  assertRealDirectory(normalizedDirectory);
  assertDataDirectoryUnlocked(normalizedDirectory);
  const snapshotDirectory = createSnapshotDirectory(normalizedDirectory, timestamp);
  renameSync(normalizedDirectory, snapshotDirectory);
  return {
    status: "archived",
    dataDirectory: normalizedDirectory,
    snapshotDirectory,
    removedDirectoryCount: 0,
  };
};

export const restoreLatestPersonalData = (
  dataDirectory = resolvePersonalDataDirectory(),
): PersonalDataLifecycleResult => {
  const normalizedDirectory = validateOwnedDataDirectory(dataDirectory);
  if (existsSync(normalizedDirectory)) {
    throw new TiduError(
      "CONFIGURATION_CONFLICT",
      "Personal data already exists; restore will not overwrite it.",
    );
  }
  const snapshotDirectory = listPersonalDataSnapshots(normalizedDirectory)[0];
  if (snapshotDirectory === undefined) {
    return {
      status: "missing",
      dataDirectory: normalizedDirectory,
      snapshotDirectory: null,
      removedDirectoryCount: 0,
    };
  }
  assertRealDirectory(snapshotDirectory);
  assertDataDirectoryUnlocked(snapshotDirectory);
  renameSync(snapshotDirectory, normalizedDirectory);
  return {
    status: "restored",
    dataDirectory: normalizedDirectory,
    snapshotDirectory,
    removedDirectoryCount: 0,
  };
};

export const purgePersonalData = (
  dataDirectory = resolvePersonalDataDirectory(),
): PersonalDataLifecycleResult => {
  const normalizedDirectory = validateOwnedDataDirectory(dataDirectory);
  const ownedDirectories = [
    ...(existsSync(normalizedDirectory) ? [normalizedDirectory] : []),
    ...listPersonalDataSnapshots(normalizedDirectory),
  ];
  for (const ownedDirectory of ownedDirectories) {
    assertRealDirectory(ownedDirectory);
    assertDataDirectoryUnlocked(ownedDirectory);
    rmSync(ownedDirectory, { force: true, recursive: true });
  }
  return {
    status: ownedDirectories.length === 0 ? "missing" : "purged",
    dataDirectory: normalizedDirectory,
    snapshotDirectory: null,
    removedDirectoryCount: ownedDirectories.length,
  };
};
