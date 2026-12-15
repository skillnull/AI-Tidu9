import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { record } from "../client.js";
import { defaultPackageCommand, packageCommand } from "../deployment.js";
import { digest, NativeRequestError } from "./plan.js";

export const maxArtifactBytes = 1_048_576;
export const configDir = (environment = process.env) => {
  if (environment.ANPA_CONFIG_DIR !== undefined) return environment.ANPA_CONFIG_DIR;
  const branded = join(homedir(), ".config", packageCommand);
  if (packageCommand === defaultPackageCommand || existsSync(branded)) return branded;
  // Earlier internal packages used the public default directory for existing host profiles.
  const legacy = join(homedir(), ".config", defaultPackageCommand);
  return existsSync(legacy) ? legacy : branded;
};

export class LocalStateBusy extends Error {}

export const withFileLock = async <Result>(
  path: string,
  work: () => Promise<Result>,
  waitAttempts = 40,
) => {
  const recovery = `${path}.recovery`;
  for (let attempt = 0; ; attempt++) {
    try {
      await atomicWriteObject(path, { pid: process.pid }, { createOnly: true });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt >= waitAttempts)
        throw new LocalStateBusy("ANPA local state is busy; retry the operation.");
      if (attempt % 10 === 0) {
        const recover = await mkdir(recovery, { mode: 0o700 }).then(
          () => true,
          (failure: NodeJS.ErrnoException) => {
            if (failure.code === "EEXIST") return false;
            throw failure;
          },
        );
        if (recover) {
          try {
            const observed = await lstat(path).catch(() => undefined);
            const owner = await readObject(path, 128).catch(() => undefined);
            if (
              observed &&
              typeof owner?.pid === "number" &&
              Number.isSafeInteger(owner.pid) &&
              owner.pid > 0
            ) {
              try {
                process.kill(owner.pid, 0);
              } catch (failure) {
                if ((failure as NodeJS.ErrnoException).code === "ESRCH") {
                  const current = await lstat(path).catch(() => undefined);
                  if (current?.dev === observed.dev && current.ino === observed.ino) {
                    await rm(path, { force: true });
                  }
                }
              }
            }
          } finally {
            await rmdir(recovery);
          }
        }
      }
      await delay(25);
    }
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
};

const readBoundedFile = async (path: string, limit: number) => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > limit) throw new Error("Unsupported ANPA file or size.");
    const buffer = Buffer.alloc(stats.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stats.size) throw new Error("ANPA file size changed while reading.");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
};

export const readObject = async (path: string, limit = 32_768) => {
  const bytes = await readBoundedFile(path, limit);
  try {
    return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    throw new Error("Invalid ANPA JSON file.");
  }
};

export const atomicWriteText = async (
  path: string,
  text: string,
  options?: { createOnly: boolean },
) => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    if (options?.createOnly) await link(temporary, path);
    else await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
};

export const atomicWriteObject = (path: string, data: unknown, options?: { createOnly: boolean }) =>
  atomicWriteText(path, `${JSON.stringify(data)}\n`, options);

export const readArtifact = async (directory: string, parts: string[], sha256: string) => {
  let bytes: Buffer;
  try {
    const root = await realpath(directory);
    const target = join(root, ...parts);
    if ((await realpath(target)) !== target) throw new Error("Symbolic link in asset path.");
    bytes = await readBoundedFile(target, maxArtifactBytes);
  } catch {
    throw new NativeRequestError(404, "ANPA artifact is unavailable in its configured store.");
  }
  if (digest(bytes) !== sha256) throw new NativeRequestError(409, "ANPA artifact digest mismatch.");
  return { sha256, encoding: "base64", content: bytes.toString("base64") };
};
