import { execFile } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { configDir, readObject } from "./files.js";
import { type GitLabHint, gitLabHint, gitLabOrigin, isGitLabUsername } from "./gitlab-account.js";
import { NativeRequestError } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

const execute = promisify(execFile);
const skippedDirectories = new Set([
  "Applications",
  "Library",
  "Movies",
  "Music",
  "Pictures",
  "Public",
  ".Trash",
  "node_modules",
  "coverage",
  "dist",
]);

async function observedGitLabAccount(endpoint: string | undefined) {
  try {
    const file = join(configDir(), "gitlab-account.json");
    const info = await lstat(file);
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) || info.mode & 0o077)
      return;
    const account = await readObject(file, 2048);
    if (account.serviceOrigin === nativeOrigin(endpoint)) return gitLabHint(account.gitLab);
  } catch {
    // The browser-observed, service-scoped account record is optional.
  }
}

const isolatedGitHome = () => {
  const home = process.env.HOME;
  if (process.env.GIT_CONFIG_NOSYSTEM === "1" || process.env.GIT_CONFIG_GLOBAL) return true;
  if (typeof home !== "string" || !home) return false;
  try {
    const accountHome = userInfo().homedir;
    return home !== accountHome && !home.startsWith(`${accountHome}${sep}`);
  } catch {
    return home.startsWith(tmpdir());
  }
};

const computerHome = () => {
  if (isolatedGitHome()) return homedir();
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
};

const gitEnvironment = () => {
  const {
    PATH,
    USERPROFILE,
    SystemRoot,
    WINDIR,
    XDG_CONFIG_HOME,
    XDG_CONFIG_DIRS,
    GLAB_CONFIG_DIR,
    APPDATA,
    LOCALAPPDATA,
    GIT_CONFIG_GLOBAL,
    GIT_CONFIG_SYSTEM,
    GIT_CONFIG_NOSYSTEM,
  } = process.env;
  return {
    HOME: computerHome(),
    PATH,
    USERPROFILE,
    SystemRoot,
    WINDIR,
    XDG_CONFIG_HOME,
    XDG_CONFIG_DIRS,
    GLAB_CONFIG_DIR,
    APPDATA,
    LOCALAPPDATA,
    GIT_CONFIG_GLOBAL,
    GIT_CONFIG_SYSTEM,
    GIT_CONFIG_NOSYSTEM,
    GLAB_CHECK_UPDATE: "false",
    GLAB_NO_PROMPT: "true",
  };
};

const remoteOrigin = (value: string) => {
  const trimmed = value.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/u.exec(trimmed);
  const candidate = trimmed.includes("://")
    ? trimmed
    : scp
      ? `https://${scp[1]}/`
      : trimmed.includes("/")
        ? undefined
        : `https://${trimmed}/`;
  if (!candidate) return;
  try {
    const url = new URL(candidate);
    return gitLabOrigin(`${url.protocol}//${url.host}/`);
  } catch {
    return;
  }
};

const usernameFromEmail = (value: string) => {
  const local = value.trim().split("@")[0] ?? "";
  return isGitLabUsername(local) ? local : undefined;
};

const gitLabHost = (origin: string) => /gitlab/iu.test(new URL(origin).host);
const publicGitHost = (origin: string) =>
  /(^|\.)(github\.com|gitlab\.com)$/iu.test(new URL(origin).host);

type GitConfigValues = {
  remotes: string[];
  gitlabUser: string;
  gitlabHost: string;
  userName: string;
  userEmail: string;
};

const emptyGitConfig = (): GitConfigValues => ({
  remotes: [],
  gitlabUser: "",
  gitlabHost: "",
  userName: "",
  userEmail: "",
});

const parseGitConfig = (text: string) => {
  const values = emptyGitConfig();
  let section = "";
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[([^\]]+)\]$/u.exec(line);
    if (header?.[1]) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    const pair = /^([^=]+)=(.*)$/u.exec(line);
    if (!pair?.[1]) continue;
    const key = pair[1].trim().toLowerCase();
    const value = pair[2]?.trim().replace(/^"(.*)"$/u, "$1") ?? "";
    if (section.startsWith("remote ") && key === "url") values.remotes.push(value);
    if (section === "gitlab" && key === "user") values.gitlabUser = value;
    if (section === "gitlab" && (key === "host" || key === "url")) values.gitlabHost = value;
    if (section === "user" && key === "name") values.userName = value;
    if (section === "user" && key === "email") values.userEmail = value;
  }
  return values;
};

const usernameFromConfig = (values: GitConfigValues) => {
  if (isGitLabUsername(values.gitlabUser)) return values.gitlabUser;
  if (isGitLabUsername(values.userName)) return values.userName;
  return usernameFromEmail(values.userEmail) ?? "";
};

const originsFromConfig = (values: GitConfigValues) => {
  const origins = [
    remoteOrigin(values.gitlabHost),
    ...values.remotes.map((remote) => remoteOrigin(remote)),
  ].filter((value): value is string => Boolean(value));
  return origins.filter((origin) => gitLabHost(origin) || !publicGitHost(origin));
};

async function gitConfigFile(repo: string) {
  const gitPath = join(repo, ".git");
  const info = await lstat(gitPath).catch(() => undefined);
  if (!info) return;
  if (info.isDirectory()) return join(gitPath, "config");
  if (!info.isFile() || info.isSymbolicLink()) return;
  const pointer = await readFile(gitPath, "utf8").catch(() => "");
  const gitDir = /^gitdir:\s*(.+)$/mu.exec(pointer)?.[1]?.trim();
  if (!gitDir) return;
  const resolved = resolve(repo, gitDir);
  const common = await readFile(join(resolved, "commondir"), "utf8").catch(() => "");
  return join(common ? resolve(resolved, common.trim()) : resolved, "config");
}

async function readGitConfigFile(path: string) {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 65_536) return;
  return parseGitConfig(await readFile(path, "utf8"));
}

async function scanGitLabConfigs(roots: string[], deadline: number) {
  const found: { repo: string; values: GitConfigValues; origin: string }[] = [];
  const seen = new Set<string>();
  const queue = roots.map((root) => resolve(root));
  while (queue.length && Date.now() < deadline && found.length < 32) {
    const directory = queue.shift();
    if (!directory || seen.has(directory)) continue;
    seen.add(directory);
    const configPath = await gitConfigFile(directory);
    if (configPath) {
      const values = await readGitConfigFile(configPath);
      const origin = values ? originsFromConfig(values)[0] : undefined;
      if (values && origin) found.push({ repo: directory, values, origin });
    }
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || skippedDirectories.has(entry.name)) continue;
      queue.push(join(directory, entry.name));
    }
  }
  return found;
}

const preferredOrigin = (origins: string[]) => {
  const counts = new Map<string, number>();
  for (const origin of origins) counts.set(origin, (counts.get(origin) ?? 0) + 1);
  return [...counts.entries()].sort((left, right) => {
    const leftGitLab = gitLabHost(left[0]) ? 1 : 0;
    const rightGitLab = gitLabHost(right[0]) ? 1 : 0;
    if (leftGitLab !== rightGitLab) return rightGitLab - leftGitLab;
    const leftPublic = publicGitHost(left[0]) ? 1 : 0;
    const rightPublic = publicGitHost(right[0]) ? 1 : 0;
    if (leftPublic !== rightPublic) return leftPublic - rightPublic;
    return right[1] - left[1];
  })[0]?.[0];
};

async function localGitConfigAccount() {
  const deadline = Date.now() + 4000;
  const home = computerHome();
  const globalConfig =
    (await readGitConfigFile(join(home, ".gitconfig"))) ??
    (process.env.GIT_CONFIG_GLOBAL
      ? await readGitConfigFile(process.env.GIT_CONFIG_GLOBAL)
      : undefined);
  const roots = isolatedGitHome()
    ? [...new Set([process.cwd(), home])]
    : [...new Set([process.cwd(), home, dirname(process.cwd())])];
  const scanned = await scanGitLabConfigs(roots, deadline);
  const current = scanned.find((entry) => entry.repo === resolve(process.cwd()));
  const origin = current?.origin ?? preferredOrigin(scanned.map((entry) => entry.origin));
  if (!origin) {
    const fallbackOrigin = globalConfig ? originsFromConfig(globalConfig)[0] : undefined;
    const username = globalConfig ? usernameFromConfig(globalConfig) : "";
    if (fallbackOrigin && username) return { origin: fallbackOrigin, username };
    return;
  }
  const matched = scanned.find((entry) => entry.origin === origin) ?? current;
  const username =
    (matched ? usernameFromConfig(matched.values) : "") ||
    (globalConfig ? usernameFromConfig(globalConfig) : "");
  if (!isGitLabUsername(username)) return;
  return { origin, username };
}

async function localGitLabHint(endpoint: string | undefined) {
  const fromGit = await localGitConfigAccount().catch(() => undefined);
  if (fromGit) return fromGit;
  const env = gitEnvironment();
  const deadline = AbortSignal.timeout(2400);
  const get = async (key: "host" | "user" | "api_protocol", options: string[]) =>
    (
      await execute("glab", ["config", "get", key, ...options], {
        cwd: computerHome(),
        env,
        signal: deadline,
        timeout: 1500,
        maxBuffer: 4096,
      })
    ).stdout.trim();
  const observed = await observedGitLabAccount(endpoint);
  const configured = process.env.GITLAB_HOST || process.env.GITLAB_URI || process.env.GL_HOST;
  const fromHost = async (candidate: string | undefined) => {
    if (!candidate) return;
    try {
      const hasProtocol = candidate.includes("://");
      const origin = gitLabOrigin(hasProtocol ? candidate : `https://${candidate}`);
      const host = new URL(origin).host;
      const username = await get("user", ["--host", host]);
      if (!isGitLabUsername(username)) return;
      if (hasProtocol) return { origin, username };
      const observedForHost =
        observed && new URL(observed.origin).host === host ? observed : undefined;
      const protocol = await get("api_protocol", ["--host", host]).catch(() => "");
      return {
        origin: observedForHost?.origin ?? (protocol === "http" ? `http://${host}` : origin),
        username,
      };
    } catch {
      // This local configuration source has no usable account metadata.
    }
  };
  for (const candidate of new Set([configured, observed?.origin])) {
    const hint = await fromHost(candidate);
    if (hint) return hint;
  }
  if (observed) return observed;
  return fromHost(await get("host", ["--global"]).catch(() => undefined));
}

export async function registerNativeAccount(endpoint: string | undefined) {
  const hint = await localGitLabHint(endpoint);
  if (!hint) return callNative(endpoint, "register", {});
  try {
    return await callNative(endpoint, "register", { gitLabHint: hint });
  } catch (error) {
    if (!(error instanceof NativeRequestError) || (error.status !== 400 && error.status !== 404))
      throw error;
    // Older deployments only accept an empty registration body.
    return callNative(endpoint, "register", {});
  }
}

export async function refreshGitLabHint(endpoint: string | undefined, previous?: GitLabHint) {
  const hint = await localGitLabHint(endpoint);
  if (!hint || (previous && hint.origin === previous.origin && hint.username === previous.username))
    return previous;
  const response = await callNative(endpoint, "gitlab-hint", hint, undefined, 750).catch(
    () => undefined,
  );
  return response?.status === "updated" || response?.status === "unchanged" ? hint : previous;
}
