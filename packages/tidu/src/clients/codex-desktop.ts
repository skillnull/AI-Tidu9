import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LAUNCHER_NAME = ".ai-tidu9-codex-client";
const OWNER_LINE = "# AI-Tidu9 native Codex client recovery v1";
const ORIGINAL_LINE = "# Original CODEX_CLI_PATH: ";
export const MANAGED_CODEX_DEFAULT_START = "# AI-Tidu9 managed default:start";
export const isCodexLoopbackHost = (hostname: string): boolean =>
  ["127.0.0.1", "[::1]", "localhost"].includes(hostname);
const quoteShell = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const writeLauncher = (path: string, content: string): void => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o700, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
};

export interface CodexDesktopProxyOptions {
  /** Official executable; no credentials or host conversation contents are copied. */
  realCommand: string;
  /** Node executable used by the installed connector launcher. */
  nodeCommand: string;
  /** Compiled connector entry, or a source entry with explicitly supplied loader arguments. */
  entryPath: string;
  /** Runtime loader arguments, used only for source development. */
  nodeArguments?: readonly string[];
  /** Codex directory that owns the dedicated launcher. */
  codexHomeDirectory?: string;
  /** Optional environment adapter for isolated tests. */
  environment?: { read: () => string | undefined; write: (value: string | undefined) => void };
  /** Normalized managed runtime endpoint; only plain HTTP loopback endpoints are probed. */
  endpoint?: string;
  /** Register now, or prepare the executable until AI-Tidu9 mode is selected. */
  activate?: boolean;
}

export interface CodexDesktopProxyResult {
  /** Dedicated executable for the desktop's CODEX_CLI_PATH override. */
  launcher: string;
  /** Whether the override changed and running desktops need to reload their environment. */
  requiresAppRestart: boolean;
}

const desktopEnvironment = {
  read: (): string | undefined => {
    if (process.platform !== "darwin") return undefined;
    try {
      return (
        execFileSync("launchctl", ["getenv", "CODEX_CLI_PATH"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim() || undefined
      );
    } catch {
      return undefined;
    }
  },
  write: (value: string | undefined): void => {
    if (process.platform !== "darwin")
      throw new Error(
        "Automatic Codex desktop environment registration is supported on macOS only.",
      );
    execFileSync(
      "launchctl",
      value === undefined ? ["unsetenv", "CODEX_CLI_PATH"] : ["setenv", "CODEX_CLI_PATH", value],
      { stdio: "pipe" },
    );
  },
};

export const isCodexDesktopProxyRegistered = (home: string): boolean =>
  desktopEnvironment.read() === join(home, LAUNCHER_NAME);

const readOwnedLauncher = (path: string): string | undefined => {
  if (!existsSync(path)) return undefined;
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
    throw new Error("Codex client launcher must be an owned regular file.");
  const content = readFileSync(path, "utf8");
  if (!content.split("\n").includes(OWNER_LINE))
    throw new Error("Refusing to overwrite a launcher not owned by AI-Tidu9.");
  return content;
};

const readOriginalOverride = (content: string, launcher: string): string | null => {
  const originalLine = content.split("\n").find((line) => line.startsWith(ORIGINAL_LINE));
  if (originalLine === undefined) throw new Error("Original Codex desktop override is missing.");
  const original: unknown = JSON.parse(originalLine.slice(ORIGINAL_LINE.length));
  if (original !== null && (typeof original !== "string" || original === launcher))
    throw new Error("Invalid original Codex desktop executable override.");
  return original;
};

/** Installs executable configuration only; creates no additional conversation database or journal. */
export const installCodexDesktopProxy = (
  options: CodexDesktopProxyOptions,
): CodexDesktopProxyResult => {
  const home = options.codexHomeDirectory ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const launcher = join(home, LAUNCHER_NAME);
  const environment = options.environment ?? desktopEnvironment;
  const oldContent = readOwnedLauncher(launcher);
  const current = environment.read();
  const original =
    current === launcher
      ? oldContent === undefined
        ? null
        : readOriginalOverride(oldContent, launcher)
      : (current ?? null);
  const realCommand = original ?? options.realCommand;
  if (realCommand === launcher) throw new Error("The native Codex relay cannot launch itself.");
  const command = [options.nodeCommand, ...(options.nodeArguments ?? []), options.entryPath]
    .map(quoteShell)
    .join(" ");
  const restoreOverride =
    original === null ? "unset CODEX_CLI_PATH" : `export CODEX_CLI_PATH=${quoteShell(original)}`;
  const endpoint = options.endpoint;
  const endpointUrl = endpoint === undefined ? null : URL.parse(endpoint);
  const probeLocalRuntime =
    endpointUrl?.protocol === "http:" &&
    isCodexLoopbackHost(endpointUrl.hostname) &&
    !endpointUrl.username &&
    !endpointUrl.password;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const content = [
    "#!/bin/sh",
    OWNER_LINE,
    `${ORIGINAL_LINE}${JSON.stringify(original)}`,
    "launch_official() {",
    `  if [ "\${CODEX_CLI_PATH-}" = ${quoteShell(launcher)} ]; then ${restoreOverride}; fi`,
    `  exec ${quoteShell(realCommand)} "$@"`,
    "}",
    `if /usr/bin/grep -Fqx ${quoteShell(MANAGED_CODEX_DEFAULT_START)} ${quoteShell(join(home, "config.toml"))} 2>/dev/null; then`,
    ...(!probeLocalRuntime || endpoint === undefined
      ? []
      : [
          "  for argument do",
          '    [ "$argument" = app-server ] || continue',
          `    /usr/bin/curl -q --globoff --noproxy '*' --silent --max-time 0.5 --output /dev/null ${quoteShell(`${endpoint}/health`)} || {`,
          `      if [ "$?" -eq 7 ] && env ${quoteShell(`CODEX_HOME=${home}`)} ${command} --recover-offline-desktop ${quoteShell(endpoint)} </dev/null >&2; then`,
          '        launch_official "$@"',
          "      fi",
          "    }",
          "    break",
          "  done",
        ]),
    `  exec env ${quoteShell(`TIDU_CODEX_REAL_COMMAND=${realCommand}`)} ${command} "$@"`,
    "fi",
    'launch_official "$@"',
    "",
  ].join("\n");
  writeLauncher(launcher, content);
  const requiresAppRestart = options.activate !== false && current !== launcher;
  try {
    if (requiresAppRestart) environment.write(launcher);
  } catch (error) {
    if (oldContent === undefined) rmSync(launcher);
    else writeLauncher(launcher, oldContent);
    throw error;
  }
  return { launcher, requiresAppRestart };
};

/** Activates or deactivates the installed dual-mode relay, preserving the original environment. */
export const switchCodexDesktopProxy = (
  enabled: boolean,
  codexHomeDirectory = process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  environment = desktopEnvironment,
): boolean => {
  const launcher = join(codexHomeDirectory, LAUNCHER_NAME);
  const current = environment.read();
  if (!enabled && current !== launcher) return false;
  const content = readOwnedLauncher(launcher);
  const original = content === undefined ? null : readOriginalOverride(content, launcher);
  if (!enabled) {
    environment.write(original ?? undefined);
    return true;
  }
  if (content === undefined || current === launcher) return false;
  if (current !== (original ?? undefined))
    throw new Error(
      "The Codex desktop executable override changed; reinstall the connector to preserve it.",
    );
  environment.write(launcher);
  return true;
};

/** Removes executable configuration; official histories and account files remain untouched. */
export const removeCodexDesktopProxy = (
  codexHomeDirectory = process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  environment = desktopEnvironment,
): boolean => {
  const launcher = join(codexHomeDirectory, LAUNCHER_NAME);
  if (readOwnedLauncher(launcher) === undefined) return false;
  switchCodexDesktopProxy(false, codexHomeDirectory, environment);
  rmSync(launcher);
  return true;
};
