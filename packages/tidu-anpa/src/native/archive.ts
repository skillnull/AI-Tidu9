import { mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { atomicWriteObject } from "./files.js";
import { digest } from "./plan.js";

const archiveWriter = (directory: string | undefined, format: string) => {
  if (directory === undefined) return undefined;
  if (!isAbsolute(directory)) throw new Error("Use an absolute ANPA archive path.");
  return async (target: string[], rows: Record<string, unknown>[]) => {
    if (!rows.length) return;
    const root = await realpath(directory);
    const partition = join(root, digest(JSON.stringify(target)));
    await mkdir(partition, { mode: 0o700, recursive: true });
    if ((await realpath(partition)) !== partition)
      throw new Error("Invalid ANPA archive location.");
    const contents = { format, schemaVersion: 1, target, rows };
    const checksum = digest(JSON.stringify(contents));
    const path = join(partition, `${checksum}.json`);
    await atomicWriteObject(path, { ...contents, checksum });
    for (const location of [path, partition, root]) {
      const handle = await open(location, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  };
};

export const releaseArchive = (directory: string | undefined) =>
  archiveWriter(directory, "anpa-release-archive");

export const recordArchive = (directory: string | undefined) =>
  archiveWriter(directory, "anpa-record-archive");
