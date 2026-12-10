import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { record } from "../client.js";
import { digest, NativeRequestError } from "./plan.js";

export const maxArtifactBytes = 1_048_576;
export const configDir = (environment = process.env) =>
  environment.ANPA_CONFIG_DIR ?? join(homedir(), ".config", "tidu-anpa");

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

export const atomicWriteObject = async (
  path: string,
  data: unknown,
  options?: { createOnly: boolean },
) => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600 });
    if (options?.createOnly) await link(temporary, path);
    else await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
};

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
