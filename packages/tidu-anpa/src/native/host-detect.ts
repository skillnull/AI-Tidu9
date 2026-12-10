import { constants } from "node:fs";
import { access, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { atomicWriteObject, configDir, readObject } from "./files.js";
import { parseCliHost } from "./host-cli.js";
import { digest, inputRecord, key } from "./plan.js";

const presets = [
  { id: "codex", command: "codex", delivery: "stdin", args: ["exec", "-"] },
  { id: "claude", command: "claude", delivery: "argv", args: ["-p", "{prompt}"] },
  { id: "gemini", command: "gemini", delivery: "argv", args: ["-p", "{prompt}"] },
  { id: "cursor", command: "cursor-agent", delivery: "argv", args: ["-p", "{prompt}"] },
] as const;

const profilesDir = () => resolve(configDir(), "profiles");
export const profileDir = (name: unknown) => join(profilesDir(), key(name));

export const listProfiles = async () => {
  const entries = await readdir(profilesDir(), { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  return {
    profiles: entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(),
  };
};

const localObject = (path: string) => {
  if (!isAbsolute(path))
    throw new Error("Use an absolute path to a trusted local ANPA configuration.");
  return readObject(path);
};

const loadPresets = async (path: string | undefined) => {
  if (path === undefined) return [...presets];
  const { presets: entries } = await localObject(path);
  if (!Array.isArray(entries) || entries.length > 32) throw new Error("Invalid ANPA CLI presets.");
  const seen = new Set<string>(presets.map(({ id }) => id));
  const extensions = entries.map((entry: unknown) => {
    const { id: name, command, args, delivery } = inputRecord(entry);
    const id = key(name);
    if (
      seen.has(id) ||
      typeof command !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(command)
    )
      throw new Error("Duplicate ANPA CLI preset or invalid executable name.");
    seen.add(id);
    const parsed = parseCliHost({ executable: resolve(command), args, delivery });
    return { id, command, args: parsed.args, delivery: parsed.delivery };
  });
  return [...presets, ...extensions];
};

const locate = async (directory: string, command: string) => {
  const launcher = join(directory, process.platform === "win32" ? `${command}.exe` : command);
  try {
    const executable = await realpath(launcher);
    const file = await stat(executable, { bigint: true });
    if (!file.isFile()) return;
    await access(executable, constants.X_OK);
    return {
      launcher,
      executable,
      identity: [file.dev, file.ino, file.size, file.mode, file.mtimeNs, file.ctimeNs].map(String),
    };
  } catch (error) {
    if (
      ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "ELOOP"].includes(
        String((error as NodeJS.ErrnoException).code),
      )
    )
      return;
    throw error;
  }
};

const preview = async (
  preset: Awaited<ReturnType<typeof loadPresets>>[number],
  directories: string[],
  destination: string,
  verify?: Record<string, unknown>,
) => {
  for (const directory of directories) {
    const found = await locate(directory, preset.command);
    if (!found) continue;
    const capability = {
      protocol: 1,
      enabled: true,
      input: "cli",
      cli: {
        executable: found.executable,
        args: preset.args,
        delivery: preset.delivery,
        ...(verify ? { verify } : {}),
      },
    };
    parseCliHost(capability.cli);
    const details = { id: preset.id, launcher: found.launcher, destination, capability };
    return { ...details, confirmation: digest(JSON.stringify([details, found.identity])) };
  }
};

type OnboardingOptions = { presets?: string; verify?: string };

export const detectHosts = async (id?: string, options: OnboardingOptions = {}) => {
  const available = await loadPresets(options.presets);
  const known = id === undefined ? available : available.filter((preset) => preset.id === id);
  if (!known.length)
    throw new Error("Unknown ANPA CLI preset; use native detect to list supported CLIs.");
  const directories = [...new Set((process.env.PATH ?? "").split(delimiter).filter(isAbsolute))];
  const destination = resolve(configDir(), "host.json");
  if (options.verify !== undefined && id === undefined)
    throw new Error("Choose one ANPA CLI preset before configuring a verifier.");
  const verify = options.verify === undefined ? undefined : await localObject(options.verify);
  const candidates = await Promise.all(
    known.map((preset) => preview(preset, directories, destination, verify)),
  );
  return {
    status: "preview",
    supported: available.map((preset) => preset.id),
    candidates: candidates.filter((candidate) => candidate !== undefined),
  };
};

export const enableDetectedHost = async (
  id: string,
  confirmation: string | undefined,
  options?: OnboardingOptions,
) => {
  if (!confirmation)
    throw new Error("Run native detect first, then pass the preview confirmation with --confirm.");
  const {
    candidates: [candidate],
  } = await detectHosts(id, options);
  if (!candidate || candidate.confirmation !== confirmation)
    throw new Error("ANPA CLI preview no longer matches. Run native detect and review it again.");
  await mkdir(dirname(candidate.destination), { mode: 0o700, recursive: true });
  try {
    await atomicWriteObject(
      candidate.destination,
      { capability: candidate.capability },
      { createOnly: true },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "ANPA host configuration already exists. Use a separate ANPA_CONFIG_DIR; nothing was overwritten.",
      );
    throw error;
  }
  return { status: "enabled", id: candidate.id, destination: candidate.destination };
};
