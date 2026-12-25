import { lstat, mkdir, realpath, rmdir, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { record } from "../client.js";
import { atomicWriteObject, configDir, readObject, withFileLock } from "./files.js";
import { parseCliHost } from "./host-cli.js";
import { detectHosts, profileDir } from "./host-detect.js";
import { hookFileNames, type NativeHookHost, nativeHookHost } from "./host-hook-protocol.js";
import { buildHostHookConfig, hookPolicy, writeHookLauncher } from "./host-hooks.js";
import { digest, scope } from "./plan.js";
import { nativeOrigin } from "./service.js";

type InstallOptions = {
  workspace: string;
  project: string;
  task: string;
  entry: string;
  endpoint?: string;
  verify?: string;
  saveToken?: boolean;
  metrics?: boolean;
  host?: NativeHookHost;
  user?: boolean;
  confirm?: string;
  preview?: boolean;
};

const metadata = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });

const inside = (base: string, path: string) => {
  const location = relative(base, path);
  return (
    location === "" || (location !== ".." && !location.startsWith("../") && !isAbsolute(location))
  );
};

const existingDirectory = async (directory: string) => {
  const info = await metadata(directory);
  if (!info) return false;
  if (!info.isDirectory() || (await realpath(directory)) !== directory)
    throw new Error(`ANPA refuses a redirected directory: ${directory}`);
  return true;
};

const ensureDirectory = async (directory: string) => {
  if (await existingDirectory(directory)) return;
  await ensureDirectory(dirname(directory));
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await existingDirectory(directory))) throw new Error("ANPA directory disappeared.");
};

const readUserHooks = async (path: string) => {
  const info = await metadata(path);
  if (!info) return undefined;
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
    throw new Error("Use a private Codex hooks file owned by the current user.");
  return readObject(path);
};

const mergeUserHooks = (existing: Record<string, unknown> | undefined, incoming: unknown) => {
  const hooks = existing?.hooks === undefined ? {} : record(existing.hooks);
  const additions = record(record(incoming).hooks);
  for (const [event, entries] of Object.entries(additions)) {
    const previous = hooks[event];
    if ((previous !== undefined && !Array.isArray(previous)) || !Array.isArray(entries))
      throw new Error("Use valid Codex hook lists before installing ANPA.");
    hooks[event] = [...(previous ?? []), ...entries];
  }
  return { ...existing, hooks };
};

const prepareInstall = async (options: InstallOptions) => {
  if (process.platform === "win32") throw new Error("ANPA native installation requires POSIX.");
  if (options.user && options.host !== "codex")
    throw new Error("Use --host codex with --user for a user-level Codex installation.");
  const workspace = await realpath(options.workspace);
  if (!(await stat(workspace)).isDirectory()) throw new Error("ANPA needs a workspace directory.");
  const target = scope(options);
  const origin = nativeOrigin(options.endpoint);
  const entry = await realpath(options.entry);
  const root = resolve(configDir());
  if (inside(workspace, root))
    throw new Error("Keep the ANPA profile directory outside the workspace.");
  const verify =
    options.verify === undefined ? undefined : await readObject(resolve(options.verify));
  if (verify !== undefined && (verify.project !== target.project || verify.task !== target.task))
    throw new Error("The verifier must match the installation project and task.");
  if (verify?.report === "personal") throw new Error("Use shared or none for native verification.");
  const found = await detectHosts(options.host);
  const candidates = await Promise.all(
    found.candidates.map(async (candidate) => {
      const host = nativeHookHost(candidate.id);
      const directory = options.user
        ? resolve(process.env.CODEX_HOME ?? join(homedir(), ".codex"))
        : join(workspace, `.${host}`);
      const profile = profileDir(`native-${digest(workspace).slice(0, 20)}-${host}`);
      const capability = {
        ...candidate.capability,
        cli: {
          ...candidate.capability.cli,
          executable: candidate.launcher,
          ...(verify && { verify }),
        },
      };
      const cli = parseCliHost(capability.cli);
      const policy = hookPolicy(workspace, target, cli);
      const { configuration, launcher: hookLauncher } = buildHostHookConfig(
        host,
        workspace,
        target,
        policy,
        entry,
        profile,
        origin,
      );
      const filename = hookFileNames(host)[0];
      if (!filename) throw new Error("ANPA host has no native configuration destination.");
      const destination = join(directory, filename);
      const profilePath = join(profile, "host.json");
      const userOriginal = options.user ? await readUserHooks(destination) : undefined;
      const conflict =
        (await existingDirectory(directory).catch(() => "redirected")) === "redirected" ||
        (!options.user && Boolean(await metadata(destination))) ||
        Boolean(await metadata(profile));
      return {
        host,
        directory,
        destination,
        profile,
        profilePath,
        capability,
        configuration: options.user ? mergeUserHooks(userOriginal, configuration) : configuration,
        userOriginal,
        hookLauncher,
        conflict,
        identity: candidate.confirmation,
        executable: candidate.capability.cli.executable,
        authorizationDisplay: host === "cursor" ? "not_supported" : "host_message",
        activation: host === "codex" ? "review_in_codex_hooks" : "host_workspace_policy",
      };
    }),
  );
  const { saveToken = false } = options;
  const preview = {
    status: "preview",
    workspace,
    ...target,
    origin,
    credential: saveToken ? "save_private" : "inherit_anpa_token",
    ...(options.user && { location: "user" }),
    taskMetrics: options.metrics === true,
    // Describe attribution without printing personal values or task metadata.
    ...(options.metrics && { notice: "Usage statistics are linked to your username." }),
    verification: verify === undefined ? "none" : (verify.report ?? "none"),
    ...(verify?.report === "shared" && verify.learn !== false
      ? { cursorLearning: "authorized_verifier_evidence" }
      : {}),
    verifier:
      verify === undefined ? undefined : { executable: verify.executable, args: verify.args ?? [] },
    missing: (options.host ? [options.host] : found.supported).filter(
      (id) => !candidates.some(({ host }) => host === id),
    ),
    hosts: candidates.map(
      ({
        host,
        conflict,
        destination,
        executable,
        profilePath,
        authorizationDisplay,
        activation,
      }) => ({
        host,
        status: conflict ? "existing_configuration" : "ready",
        destination,
        executable,
        profile: profilePath,
        authorizationDisplay,
        activation,
      }),
    ),
  };
  return {
    preview: { ...preview, confirmation: digest(JSON.stringify([preview, candidates])) },
    candidates,
  };
};

export const installNativeHosts = async (options: InstallOptions) => {
  const { preview, candidates } = await prepareInstall(options);
  if (options.preview || (!options.confirm && (!process.stdin.isTTY || !process.stderr.isTTY)))
    return preview;
  if (options.confirm) {
    if (options.confirm !== preview.confirmation)
      throw new Error("ANPA install preview changed. Review it again.");
  } else {
    process.stderr.write(`${JSON.stringify(preview, null, 2)}\n`);
    if (!candidates.some(({ conflict }) => !conflict))
      return { ...preview, status: "nothing_to_install" };
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      if (
        !/^(?:y|yes)$/iu.test(
          (await terminal.question("Install the native hooks shown above? [y/N] ")).trim(),
        )
      )
        return { ...preview, status: "cancelled" };
    } finally {
      terminal.close();
    }
    if ((await prepareInstall(options)).preview.confirmation !== preview.confirmation)
      throw new Error("ANPA install preview changed. Review it again.");
  }

  const token = options.saveToken ? process.env.ANPA_TOKEN : undefined;
  if (options.saveToken && !token)
    throw new Error("Set ANPA_TOKEN before saving the installation credential.");
  const results = [];
  for (const candidate of candidates) {
    const details = preview.hosts.find(({ host }) => host === candidate.host);
    if (candidate.conflict) {
      results.push(details);
      continue;
    }
    let profileCreated = false;
    let profileWritten = false;
    let launcherWritten = false;
    try {
      await ensureDirectory(candidate.directory);
      await ensureDirectory(dirname(candidate.profile));
      await mkdir(candidate.profile, { mode: 0o700 });
      profileCreated = true;
      await atomicWriteObject(
        candidate.profilePath,
        {
          capability: candidate.capability,
          ...(preview.taskMetrics && { taskMetrics: true }),
          ...(token && { nativeCredential: { origin: preview.origin, token } }),
        },
        { createOnly: true },
      );
      profileWritten = true;
      if (candidate.hookLauncher) launcherWritten = await writeHookLauncher(candidate.hookLauncher);
      if (options.user) {
        await withFileLock(join(candidate.directory, ".anpa-hooks.lock"), async () => {
          const current = await readUserHooks(candidate.destination);
          if (JSON.stringify(current) !== JSON.stringify(candidate.userOriginal))
            throw new Error("Codex hooks changed. Run the installation preview again.");
          await atomicWriteObject(candidate.destination, candidate.configuration, {
            createOnly: current === undefined,
          });
        });
      } else {
        await atomicWriteObject(candidate.destination, candidate.configuration, {
          createOnly: true,
        });
      }
      results.push({ ...details, status: "written" });
    } catch (error) {
      if (candidate.hookLauncher && launcherWritten)
        await unlink(candidate.hookLauncher.path).catch(() => undefined);
      if (profileWritten) await unlink(candidate.profilePath).catch(() => undefined);
      if (profileCreated) await rmdir(candidate.profile).catch(() => undefined);
      results.push({
        ...details,
        status: "not_written",
        code: (error as NodeJS.ErrnoException).code ?? "unsafe_path",
      });
    }
  }
  const installed = results.filter((result) => result?.status === "written").length;
  return {
    ...preview,
    status:
      installed === 0 ? "nothing_installed" : installed === results.length ? "written" : "partial",
    hosts: results,
  };
};
