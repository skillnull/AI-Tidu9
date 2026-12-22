import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { record } from "./client.js";
import { readObject } from "./native/files.js";

export async function installedKitEntry() {
  const entry = process.argv[1];
  if (!entry) return undefined;
  const launcher = await realpath(entry).catch(() => undefined);
  if (!launcher || launcher === fileURLToPath(new URL("./cli.js", import.meta.url)))
    return undefined;
  const directory = dirname(launcher);
  if (basename(launcher) !== "cli.js" || basename(directory) !== "dist") return undefined;
  const manifest = await readObject(join(directory, "..", "package.json")).catch(() => undefined);
  if (
    typeof manifest?.name !== "string" ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?jf-anpa-kit$/u.test(manifest.name)
  )
    return undefined;
  return record(manifest.bin)["jf-anpa"] === "dist/cli.js" ? launcher : undefined;
}

export async function forwardThroughKit(args: string[]) {
  if (process.env.ANPA_TOKEN) return false;
  const launcher = await installedKitEntry();
  if (!launcher) return false;
  // Installed Kit versions already forward their own profile through the legacy command shape.
  const subprocess = spawn(process.execPath, [launcher, ...args], { stdio: "inherit" });
  const [code, signal] = (await once(subprocess, "exit")) as [number | null, NodeJS.Signals | null];
  if (signal) process.kill(process.pid, signal);
  process.exitCode = code ?? 1;
  return true;
}
