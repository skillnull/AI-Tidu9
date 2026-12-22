import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { configDir, readObject } from "./files.js";
import { type GitLabHint, gitLabHint, gitLabOrigin, isGitLabUsername } from "./gitlab-account.js";
import { NativeRequestError } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

const execute = promisify(execFile);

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

async function localGitLabHint(endpoint: string | undefined) {
  const {
    HOME,
    PATH,
    USERPROFILE,
    SystemRoot,
    WINDIR,
    XDG_CONFIG_HOME,
    XDG_CONFIG_DIRS,
    GLAB_CONFIG_DIR,
    APPDATA,
    LOCALAPPDATA,
  } = process.env;
  const env = {
    HOME,
    PATH,
    USERPROFILE,
    SystemRoot,
    WINDIR,
    XDG_CONFIG_HOME,
    XDG_CONFIG_DIRS,
    GLAB_CONFIG_DIR,
    APPDATA,
    LOCALAPPDATA,
    GLAB_CHECK_UPDATE: "false",
    GLAB_NO_PROMPT: "true",
  };
  const deadline = AbortSignal.timeout(2400);
  const get = async (key: "host" | "user" | "api_protocol", options: string[]) =>
    (
      await execute("glab", ["config", "get", key, ...options], {
        cwd: homedir(),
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
