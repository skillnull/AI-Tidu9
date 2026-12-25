#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import {
  canonicalCliCommand,
  cliShortcut,
  isCompatibilityCliCommand,
  isNativeCliCommand,
  renderCliHelp,
} from "./cli-help.js";
import { forwardThroughKit } from "./cli-kit.js";
import { renderTokenSources } from "./cli-token.js";
import {
  connect,
  createClient,
  readDeploymentDefaults,
  readNativeDeploymentOrigin,
  record,
  required,
  taskPath,
} from "./client.js";
import {
  packageManifest as manifest,
  packageCommand,
  packagedLegacyDefaults,
  packagedNativeDefaults,
} from "./deployment.js";
import { serveMcp } from "./mcp.js";
import { runBrowserReplay } from "./native/browser-replay.js";
import { cacheMode, parseCacheMode, pruneCache, setCacheMode } from "./native/cache.js";
import {
  clientAgentStatus,
  ensureClientAgent,
  ensureInstalledClientAgent,
  runClientAgent,
} from "./native/client-agent.js";
import { readAdminDashboard, readAdminUsers } from "./native/dashboard-cli.js";
import { parseDesktopCapabilityIndex } from "./native/desktop/catalog.js";
import { executePlan } from "./native/execute.js";
import { atomicWriteObject, readObject } from "./native/files.js";
import { registerNativeAccount } from "./native/gitlab-hint.js";
import {
  discoverHost,
  inspectHost,
  managedMcpConnection,
  preflightHost,
  readHostProfileSettings,
  runHost,
  setupHost,
  watchHost,
} from "./native/host.js";
import {
  connectNativeHosts,
  enableNativeObservations,
  maintainHostLink,
  reportHostLinks,
  startHostLinkWatch,
} from "./native/host-connections.js";
import { detectHosts, enableDetectedHost, listProfiles, profileDir } from "./native/host-detect.js";
import { retryHostFeedback } from "./native/host-feedback.js";
import { nativeHookHost, nativeHookOutput } from "./native/host-hook-protocol.js";
import {
  hostHookConfig,
  hostHookStatus,
  publishHostHooks,
  recoverCursorHooks,
  runHostHook,
} from "./native/host-hooks.js";
import { installNativeHosts } from "./native/host-install.js";
import { runObservationHook } from "./native/host-observation.js";
import { hostFallback, routeWithHostFallback } from "./native/host-route.js";
import { serveNativeMcp } from "./native/mcp.js";
import { serveNativeMcpHttp } from "./native/mcp-http.js";
import {
  assertIndexPath,
  buildSharedEntry,
  maxNetworkBytes,
  networkEntryOperation,
  parseNetwork,
  parseNetworkEntry,
  sharedIndexOperation,
} from "./native/network.js";
import { installOffline, loadOffline } from "./native/offline.js";
import { callAdmin, grantInteractivePermission, readAdminCredential } from "./native/permission.js";
import {
  checksum,
  feedbackSignal,
  finishPayload,
  finishSignal,
  NativeRequestError,
  revisionString,
  scope,
  signal,
} from "./native/plan.js";
import { resolveIndex, syncContext } from "./native/resolve.js";
import {
  callNative,
  checkNativeService,
  nativeOrigin,
  nativeToolRunner,
  runStorage,
  serveNative,
} from "./native/service.js";
import { isServiceAction, requestServiceControl } from "./native/service-control.js";
import { loadSigningKey, sealDocument } from "./native/signature.js";
import { parseToolIndex } from "./native/tool-library.js";
import { toolId, toolVersion } from "./native/tool-reference.js";
import { reviewShared } from "./native/tool-review.js";
import { describeVerificationPolicy, verifyShared } from "./native/verification.js";

const execute = promisify(execFile);

const output = (result: unknown) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

const drive = async (client: ReturnType<typeof createClient>, initial: Record<string, unknown>) => {
  let task = initial;
  const executor = process.env.AI_NATIVE_EXECUTOR;
  if (!executor) return task;
  if (!isAbsolute(executor))
    throw new Error("AI_NATIVE_EXECUTOR must be an approved absolute executable path.");
  const path = taskPath(task.id);
  const environment = { ...process.env };
  delete environment.AI_NATIVE_TOKEN;
  for (let iteration = 0; iteration < 16; iteration += 1) {
    const planning = task.status === "planning" && task.planning !== undefined;
    if (!planning && task.status !== "waiting_local") break;
    const work = record(planning ? task.planning : task.step);
    const workId = required(work.id, planning ? "planning ID" : "step ID");
    const kind = required(work.kind, "step kind");
    if (!["implement", "check"].includes(kind)) throw new Error("Unsupported local step.");
    process.stderr.write(
      `Task ${String(task.id)}: ${planning ? `plan ${kind}` : kind} (${workId})\n`,
    );
    let report: Record<string, unknown>;
    try {
      const execution = execute(executor, [], {
        cwd: process.cwd(),
        env: environment,
        timeout: 120_000,
        maxBuffer: 16_384,
      });
      execution.child.stdin?.on("error", () => {});
      execution.child.stdin?.end(
        JSON.stringify({
          taskId: task.id,
          goal: task.goal,
          policy: task.policy,
          ...(planning ? { planning: work } : { step: work }),
        }),
      );
      const result = await execution;
      report = record(JSON.parse(result.stdout));
    } catch {
      throw new Error(
        "Executor stopped without a usable receipt. Inspect local effects before resuming.",
      );
    }
    task = planning
      ? await client(`${path}/plan`, {
          planningId: workId,
          summary: report.summary,
          instruction: report.instruction,
          blocked: report.blocked,
        })
      : await client(`${path}/report`, {
          stepId: workId,
          passed: report.passed,
          summary: report.summary,
          revision: report.revision,
        });
  }
  return task;
};

const outcome = (value: string | undefined) => {
  if (value === "pass") return true;
  if (value === "fail") return false;
  throw new Error("Outcome must be pass or fail.");
};

const repairHosts = async () => {
  try {
    const endpoint = process.env.ANPA_URL ?? readNativeDeploymentOrigin(packagedNativeDefaults);
    await ensureClientAgent(endpoint);
    const { hosts, report } = await maintainHostLink(endpoint, "retry");
    if (report?.repair === true) return;
    for (const host of hosts) {
      if (host.status === "exhausted")
        process.stderr.write(
          `ANPA ${host.host} 接入重试已达 ${host.limit} 次。运行 ${packageCommand} hosts 查看状态。\n`,
        );
    }
  } catch {
    process.stderr.write(`ANPA 无法检查本机宿主接入。运行 ${packageCommand} hosts 查看状态。\n`);
  }
};

const main = async () => {
  const [input, ...args] = process.argv.slice(2);
  const canonical = canonicalCliCommand(input);
  if (canonical === undefined || ["--help", "-h", "help"].includes(canonical)) {
    process.stdout.write(renderCliHelp(packageCommand, args.join(" "), process.stdout.columns));
    return;
  }
  const shortcut = cliShortcut(input, args);
  if (
    (args.length === 1 || ((canonical === "native" || shortcut) && args.length === 2)) &&
    ["--help", "-h"].includes(args.at(-1) ?? "")
  ) {
    const topic = [input, ...args.slice(0, -1)].join(" ");
    process.stdout.write(renderCliHelp(packageCommand, topic, process.stdout.columns));
    return;
  }
  const direct = shortcut?.cursorLength === args.length ? undefined : shortcut;
  const command = direct?.action ?? canonical;
  if (direct) {
    args.splice(0, 1, ...(direct.prefix ? [direct.prefix] : []));
  }
  if (command === "token") {
    if (args.length) throw new Error(`Use ${packageCommand} token without arguments.`);
    process.stdout.write(await renderTokenSources());
    return;
  }
  if (command === "serve") {
    output(await serveNative(args));
    return;
  }
  if (command === "permission") {
    if (args.length) throw new Error(`Use ${packageCommand} permission without arguments.`);
    await repairHosts();
    return output(
      await grantInteractivePermission(
        process.env.ANPA_URL ?? readNativeDeploymentOrigin(packagedNativeDefaults),
      ),
    );
  }
  if (command === "dashboard" || command === "users" || command === "service") {
    const endpoint = process.env.ANPA_URL ?? readNativeDeploymentOrigin(packagedNativeDefaults);
    if (command === "service") {
      const [action] = args;
      if (args.length !== 1 || !isServiceAction(action))
        throw new Error(`Use ${packageCommand} service <status|start|stop|restart>.`);
      const origin = nativeOrigin(endpoint);
      const token = await readAdminCredential(origin, "ANPA 服务控制");
      return output(await requestServiceControl(origin, action, token));
    }
    if (command === "users") {
      const operations = args.length === 1 && args[0] === "--ops";
      if (args.length && !operations) throw new Error(`Use ${packageCommand} users [--ops].`);
      process.stdout.write(await readAdminUsers(endpoint, operations));
      return;
    }
    const all = args.length === 1 && args[0] === "--all";
    if (args.length && !all) throw new Error(`Use ${packageCommand} dash [--all].`);
    if (
      !process.env.ANPA_ADMIN_TOKEN_FILE &&
      input !== command &&
      (await forwardThroughKit([command, ...args]))
    )
      return;
    if (!process.env.ANPA_ADMIN_TOKEN_FILE) await repairHosts();
    process.stdout.write(await readAdminDashboard(endpoint, { all, command: packageCommand }));
    return;
  }
  const defaults = readDeploymentDefaults(packagedLegacyDefaults);
  const explicitCompatibility = Boolean(
    process.env.AI_NATIVE_URL || process.env.AI_NATIVE_TOKEN || defaults,
  );
  if (
    command === "native" ||
    (isNativeCliCommand(command) && !(isCompatibilityCliCommand(command) && explicitCompatibility))
  ) {
    if (command !== "native") {
      if (
        !["entry", "ready", "connect", "demo"].includes(command) &&
        (await forwardThroughKit(["native", command, ...args]))
      )
        return;
      args.unshift(command);
    }
    if (args[0] === "--profile") {
      process.env.ANPA_CONFIG_DIR = profileDir(args[1]);
      args.splice(0, 2);
    }
    const action = args[0];
    if (action === "agent" && args.length === 2 && args[1] === "--ensure") {
      await ensureInstalledClientAgent().catch(() => undefined);
      return;
    }
    const resolveOrigin = () =>
      process.env.ANPA_URL ?? readNativeDeploymentOrigin(packagedNativeDefaults);
    if (action === "observe-hook" && args.length === 2) {
      await runObservationHook(nativeHookHost(args[1]), resolveOrigin()).catch(() => undefined);
      return;
    }
    if (action === "browser-replay" && args[1] && (args.length === 2 || args[2] === "--accept")) {
      if (args.length > 3) throw new Error("Use native browser-replay <policy> [--accept].");
      return output(await runBrowserReplay(args[1], args[2] === "--accept"));
    }
    if (action === "hosts") {
      const { positionals, values } = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        options: {
          "save-token": { type: "boolean" },
          "observe-tools": { type: "boolean" },
        },
      });
      const [mode = "status", host] = positionals;
      if (
        positionals.length > 2 ||
        !["connect", "observe", "status"].includes(mode) ||
        (values["save-token"] && mode === "status") ||
        (values["observe-tools"] && mode !== "connect")
      )
        throw new Error(
          `Use ${packageCommand} hosts [connect|observe|status] [host] [--save-token] [--observe-tools].`,
        );
      const options = {
        endpoint: process.env.ANPA_URL ?? readNativeDeploymentOrigin(packagedNativeDefaults),
        saveToken: values["save-token"],
        observeTools: values["observe-tools"],
      };
      const result =
        mode === "observe"
          ? await enableNativeObservations(host, options)
          : await connectNativeHosts(mode === "connect" ? "connect" : "status", host, options);
      if (mode !== "observe") {
        const snapshot = host ? await connectNativeHosts("status") : result;
        const report = await reportHostLinks(options.endpoint, snapshot.hosts).catch(
          () => undefined,
        );
        if (report?.repair === true) await startHostLinkWatch(options.endpoint);
      }
      return output(result);
    }
    if (
      action &&
      isNativeCliCommand(action) &&
      ![
        "entry",
        "ready",
        "register",
        "host-link",
        "agent",
        "mcp",
        "codex-hook",
        "host-hook",
        "work",
        "migrate",
        "archive",
        "detect",
        "enable",
        "install",
        "hooks",
        "hook-status",
        "hook-retry",
        "feedback-retry",
      ].includes(action)
    )
      await repairHosts();
    if (action === "entry" && args.length <= 2) {
      const entry = buildSharedEntry();
      const path = args[1];
      if (path === undefined) return output(entry);
      assertIndexPath(path);
      await atomicWriteObject(path, entry, { createOnly: true });
      return output({ exported: true, sha256: entry.sha256 });
    }
    if (action === "route" && args.length === 2 && args[1]) {
      const input = await readObject(args[1]).catch(() => undefined);
      if (!input) return output(hostFallback(new NativeRequestError(400, "Invalid route input.")));
      return output(
        await routeWithHostFallback(input, async (timeoutMs) => {
          let origin: string | undefined;
          let token: string | undefined;
          try {
            origin = resolveOrigin();
            token = process.env.ANPA_TOKEN ?? (await readHostProfileSettings(origin)).token;
          } catch {
            return;
          }
          if (token) return callNative(origin, "route", input, token, timeoutMs);
        }),
      );
    }
    const origin = resolveOrigin();
    if (action) {
      if (action === "register" && args.length === 1) {
        const account = await registerNativeAccount(origin);
        await ensureClientAgent(origin, true).catch(() => undefined);
        await maintainHostLink(origin, "connect").catch(() => undefined);
        return output(account);
      }
      if (
        action === "agent" &&
        (args.length === 1 ||
          (args.length === 2 && (args[1] === "status" || args[1] === "--ensure")))
      ) {
        if (args[1] === "status") return output(await clientAgentStatus());
        if (args[1] === "--ensure") {
          await ensureInstalledClientAgent();
          return;
        }
        return runClientAgent(origin);
      }
      if (
        action === "host-link" &&
        (args.length === 1 || (args.length === 2 && args[1] === "--watch"))
      ) {
        if (args[1] === "--watch") return runClientAgent(origin);
        await ensureClientAgent(origin, true).catch(() => undefined);
        return output(await maintainHostLink(origin, "retry"));
      }
      if (action === "whoami" && args.length === 1) {
        const token = process.env.ANPA_TOKEN ?? (await readHostProfileSettings(origin)).token;
        return output(await callNative(origin, action, {}, token));
      }
      if (action === "permissions" && args.length === 3)
        return output(await callAdmin(origin, action, { username: args[1], role: args[2] }));
      if (action === "retry-policy" && args.length === 1)
        return output(await callNative(origin, "retry-policy", {}));
      if (action === "queue-status" && args.length === 1)
        return output(await callNative(origin, action, {}));
      if (action === "install") {
        const { positionals, values } = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: {
            workspace: { type: "string" },
            verify: { type: "string" },
            "save-token": { type: "boolean" },
            host: { type: "string" },
            user: { type: "boolean" },
            metrics: { type: "boolean" },
            preview: { type: "boolean" },
            confirm: { type: "string" },
          },
        });
        const [project, task] = positionals;
        const entry = process.argv[1];
        if (
          positionals.length !== 2 ||
          !project ||
          !task ||
          !entry ||
          (values.preview && values.confirm !== undefined)
        )
          throw new Error(
            "Use native install <project> <task>; choose --preview or --confirm, not both.",
          );
        const installed = await installNativeHosts({
          workspace: values.workspace ?? process.cwd(),
          project,
          task,
          entry,
          endpoint: origin,
          verify: values.verify,
          saveToken: values["save-token"],
          host: values.host === undefined ? undefined : nativeHookHost(values.host),
          user: values.user,
          metrics: values.metrics,
          confirm: values.confirm,
          preview: values.preview,
        });
        if (installed.status === "written" || installed.status === "partial")
          await ensureClientAgent(origin, true).catch(() => undefined);
        return output(installed);
      }
      if (action === "detect" || action === "enable") {
        const { positionals, values } = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: {
            confirm: { type: "string" },
            presets: { type: "string" },
            verify: { type: "string" },
          },
        });
        if (action === "detect") {
          if (positionals.length > 1 || values.confirm !== undefined)
            throw new Error("Use native detect [<host>] [--presets <file>] [--verify <file>].");
          return output(await detectHosts(positionals[0], values));
        }
        if (positionals.length !== 1 || !positionals[0])
          throw new Error("Use native enable <host> --confirm <preview-confirmation>.");
        return output(await enableDetectedHost(positionals[0], values.confirm, values));
      }
      if (action === "profiles" && args.length === 1) return output(await listProfiles());
      if (action === "hooks" || action === "codex-hooks") {
        const { positionals, values } = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: { output: { type: "string" }, confirm: { type: "string" } },
        });
        const host = action === "codex-hooks" ? "codex" : nativeHookHost(positionals.shift());
        const [workspace, project, task] = positionals;
        if (positionals.length !== 3 || !workspace || !project || !task || !process.argv[1])
          throw new Error("Use native hooks <host> <absolute-workspace> <project> <task>.");
        const configuration = await hostHookConfig(
          host,
          workspace,
          project,
          task,
          process.argv[1],
          origin,
        );
        return output(
          values.output !== undefined || values.confirm !== undefined
            ? await publishHostHooks(host, configuration, values.output, values.confirm)
            : configuration.launcher
              ? configuration
              : configuration.configuration,
        );
      }
      if (action === "codex-hook" || action === "host-hook") {
        const parameters = args.slice(1);
        const host = action === "codex-hook" ? "codex" : nativeHookHost(parameters.shift());
        const [workspace, project, task, policy] = parameters;
        if (parameters.length === 4 && workspace && project && task && policy) {
          return output(
            await runHostHook(host, origin, workspace, project, task, policy).catch(() =>
              nativeHookOutput(
                host,
                "ANPA hook did not complete. No additional tool permissions were granted.",
              ),
            ),
          );
        }
      }
      if (action === "hook-status" && args.length === 4 && args[2] && args[3])
        return output(await hostHookStatus(nativeHookHost(args[1]), args[2], args[3]));
      if (
        action === "hook-retry" &&
        args.length === 5 &&
        args[1] === "cursor" &&
        args[2] &&
        args[3] &&
        args[4] === "--watch"
      ) {
        const workspace = await realpath(process.cwd());
        const [, , project, task] = args;
        for (;;) {
          await recoverCursorHooks(origin, workspace, project, task);
          await delay(60_000);
        }
      }
      if (action === "hook-retry" && args.length === 4 && args[2] && args[3])
        return output(
          await runHostHook(
            nativeHookHost(args[1]),
            origin,
            await realpath(process.cwd()),
            args[2],
            args[3],
            undefined,
            true,
          ),
        );
      if (
        action === "feedback-retry" &&
        (args.length === 1 || (args.length === 2 && args[1] === "--watch"))
      ) {
        const watch = args[1] === "--watch";
        do {
          const host = await inspectHost();
          if (host.status !== "ready" || !host.cli?.verifier)
            throw new Error("No active ANPA CLI verification policy.");
          const token = process.env.ANPA_TOKEN ?? (await readHostProfileSettings(origin)).token;
          output(await retryHostFeedback(origin, host.cli.verifier, token));
          if (watch) await delay(60_000);
        } while (watch);
        return;
      }
      if (action === "setup") {
        const { positionals, values } = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: { learn: { type: "string" }, cache: { type: "string" } },
        });
        if (positionals.length > 2) throw new Error("Unexpected ANPA setup arguments.");
        const mode = values.cache === undefined ? undefined : parseCacheMode(values.cache);
        return output(await setupHost(positionals[0], positionals[1], values.learn, mode));
      }
      if (action === "cache" && args.length <= 2)
        return output(
          args[1] === undefined ? { effective: await cacheMode() } : await setCacheMode(args[1]),
        );
      if (action === "discover" && args.length === 1) return output(await discoverHost());
      if (action === "discover" && args[1] === "--watch" && args.length === 2) return watchHost();
      if (action === "prune-cache") {
        const { values } = parseArgs({
          args: args.slice(1),
          options: { apply: { type: "boolean" }, days: { type: "string" } },
        });
        const days = values.days ?? "30";
        if (!/^[1-9]\d{0,2}$/u.test(days) || Number(days) > 365)
          throw new Error("Use a cache retention period between 1 and 365 days.");
        const result = await pruneCache(values.apply === true, Number(days));
        if (result.errors) process.exitCode = 1;
        return output(result);
      }
      if (action === "run") return runHost(origin, args.slice(1), false, nativeToolRunner(origin));
      if (action === "preflight")
        return output(await preflightHost(origin, args.slice(1), nativeToolRunner(origin)));
      if (action === "seal-evidence" && args.length === 3) {
        const source = required(args[1], "CI evidence input path");
        const target = required(args[2], "CI evidence output path");
        if (!isAbsolute(source) || !isAbsolute(target))
          throw new Error("Use absolute CI evidence paths.");
        const signer = loadSigningKey(
          required(process.env.ANPA_CI_SIGNING_KEY_FILE, "ANPA_CI_SIGNING_KEY_FILE"),
          true,
        );
        const envelope = sealDocument(signer, "ci-evidence", {
          ...(await readObject(source, 16_384)),
          issued: Date.now(),
        });
        await atomicWriteObject(target, envelope);
        return output({ signed: true });
      }
      if ((action === "offline-sync" || action === "offline-read") && args.length === 5) {
        const path = required(args[1], "offline .anpa path");
        const tenant = required(args[2], "tenant");
        const target = scope({ project: args[3], task: args[4] });
        const verifier = loadSigningKey(
          required(process.env.ANPA_VERIFY_KEY_FILE, "ANPA_VERIFY_KEY_FILE"),
          false,
        );
        if (action === "offline-read")
          return output(await loadOffline(path, verifier, tenant, target));
        return output(
          await installOffline(
            path,
            await callNative(origin, action, target),
            verifier,
            tenant,
            target,
          ),
        );
      }
      if (action === "remote-prepare" && args.length === 3)
        return output(await callNative(origin, action, scope({ project: args[1], task: args[2] })));
      if (action === "remote-execute" && args.length === 6) {
        const input = required(args[5], "remote execution input file");
        if (!isAbsolute(input)) throw new Error("Use an absolute remote execution input path.");
        return output(
          await callNative(origin, action, {
            ...scope({ project: args[1], task: args[2] }),
            revision: revisionString(args[3]),
            version: checksum(args[4]),
            executionInputs: await readObject(input),
          }),
        );
      }
      if (action === "execute" && args.length === 5) {
        const target = scope({ project: args[1], task: args[2] });
        const { prepared, shared } = await syncContext(origin, target);
        if (!shared || !prepared.plan || !prepared.version)
          throw new Error("Direct execution requires a published shared ANPA plan.");
        return output(
          await executePlan(
            prepared.plan,
            prepared.version,
            prepared.revision,
            target,
            required(args[3], "local execution policy"),
            required(args[4], "execution input"),
            nativeToolRunner(origin),
          ),
        );
      }
      if (action === "replay")
        return runHost(origin, args.slice(1), true, nativeToolRunner(origin));
      if (action === "verify-policy" && args.length === 2 && args[1])
        return output(await describeVerificationPolicy(args[1]));
      if (
        action === "verify-queue" &&
        args[1] &&
        (args.length === 2 || (args.length === 3 && args[2] === "--once"))
      )
        return output(await verifyShared(origin, args[1], args.length === 3));
      if (
        action === "review-queue" &&
        (args.length === 1 || (args.length === 2 && args[1] === "--once"))
      )
        return output(await reviewShared(origin, args.length === 2));
      if (action === "mcp") {
        const { values } = parseArgs({
          args: args.slice(1),
          options: {
            http: { type: "boolean" },
            managed: { type: "boolean" },
            port: { type: "string" },
            tools: { type: "boolean" },
            desktop: { type: "boolean" },
          },
        });
        const version = required(manifest.version, "package version");
        if (!values.http) {
          if (values.port !== undefined) throw new Error("--port requires --http.");
          const managed =
            values.managed && !process.env.ANPA_TOKEN
              ? await managedMcpConnection(origin)
              : undefined;
          if (managed?.token) process.env.ANPA_TOKEN = managed.token;
          return serveNativeMcp(
            managed?.endpoint ?? origin,
            version,
            values.managed === true,
            values.tools === true,
            values.desktop === true,
          );
        }
        const port = values.port ?? "37831";
        if (!/^\d{1,5}$/u.test(port) || Number(port) > 65_535) throw new Error("Invalid MCP port.");
        const address = await serveNativeMcpHttp(
          origin,
          version,
          values.managed === true,
          Number(port),
          values.tools === true,
          values.desktop === true,
        );
        process.stdout.write(`${JSON.stringify(address)}\n`);
        return;
      }
      if (
        (action === "tool-list" ||
          action === "tool-capabilities" ||
          action === "tool-candidates") &&
        args.length <= 2
      )
        return output(await callNative(origin, action, args[1] ? { after: args[1] } : {}));
      if (action === "tool-candidate" && (args.length === 2 || args.length === 3))
        return output(
          await callNative(origin, action, {
            id: args[1],
            ...(args[2] ? { member: args[2] } : {}),
          }),
        );
      if (action === "tool-candidate-next" && args.length === 1)
        return output(await callNative(origin, action, {}));
      if (action === "tool-index") {
        const { positionals, values } = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: { after: { type: "string" } },
        });
        if (positionals.length > 1) throw new Error("Use at most one output .anpa path.");
        const path = positionals[0];
        if (path !== undefined) assertIndexPath(path);
        const index = parseToolIndex(
          await callNative(
            origin,
            action,
            values.after === undefined ? {} : { after: values.after },
          ),
        );
        if (path === undefined) return output(index);
        await atomicWriteObject(path, index);
        return output({
          exported: true,
          sha256: index.sha256,
          next: index.next,
        });
      }
      if (action === "tool-resolve" && (args.length === 3 || args.length === 4)) {
        const reference = {
          id: toolId(args[1]),
          version: toolVersion(args[2]),
        };
        const path = args[3];
        if (path === undefined) return output(await callNative(origin, action, reference));
        assertIndexPath(path);
        const index = parseToolIndex(await readObject(path, maxNetworkBytes));
        const tool = index.tools.find(
          ({ id, version }) => id === reference.id && version === reference.version,
        );
        if (!tool)
          throw new Error("The requested tool version is absent from this ANPA index page.");
        return output(tool);
      }
      if ((action === "tool-publish" || action === "tool-retire") && args.length === 3) {
        return output(
          await callNative(origin, action, {
            id: toolId(args[1]),
            version: toolVersion(args[2]),
          }),
        );
      }
      if (action === "capability-import" && args.length === 1)
        return output(await callNative(origin, action, {}));
      if ((action === networkEntryOperation || action === "capability-index") && args.length <= 2) {
        const path = args[1];
        if (path !== undefined) assertIndexPath(path);
        const response = await callNative(origin, action, {});
        const index =
          action === networkEntryOperation
            ? parseNetworkEntry(response)
            : parseDesktopCapabilityIndex(response);
        if (path === undefined) return output(index);
        await atomicWriteObject(path, index);
        return output({ exported: true, sha256: index.sha256 });
      }
      if (action === "tool-call" && args.length === 4 && args[3])
        return output(
          await callNative(origin, action, {
            id: toolId(args[1]),
            version: toolVersion(args[2]),
            inputs: await readObject(args[3]),
          }),
        );
      if (action === "tool-dispatch" && args.length === 3 && args[2])
        return output(
          await callNative(origin, action, {
            capability: toolId(args[1]),
            inputs: await readObject(args[2]),
          }),
        );
      if (
        (action === "observe" ||
          action === "tool-candidate-capture" ||
          action === "tool-candidate-review" ||
          action === "tool-call" ||
          action === "tool-dispatch") &&
        args.length === 2 &&
        args[1]
      )
        return output(await callNative(origin, action, await readObject(args[1])));
      if (action === "prepare" && args.length === 3)
        return output(
          (await syncContext(origin, scope({ project: args[1], task: args[2] }))).prepared,
        );
      if (action === "prepare" && args.length === 4 && args[1] === "--shared") {
        const { prepared, shared } = await syncContext(
          origin,
          scope({ project: args[2], task: args[3] }),
          undefined,
          true,
        );
        return output(shared ? prepared : { revision: "0", version: null, plan: null });
      }
      if (action === "task-report" && args.length === 1)
        return output(await callNative(origin, action, {}));
      if (action === "analytics" && (args.length === 2 || args.length === 3)) {
        const query = args[2] === undefined ? {} : await readObject(args[2]);
        return output(await callNative(origin, action, { ...query, view: args[1] }));
      }
      if (action === "task-trace" && args.length === 2)
        return output(await callNative(origin, action, { traceId: args[1] }));
      if (action === "history") {
        const { positionals, values } = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: { before: { type: "string" } },
        });
        if (positionals.length !== 0 && positionals.length !== 2)
          throw new Error(
            `Usage: ${packageCommand} native history [<project> <task>] [--before <cursor>]`,
          );
        return output(
          await callNative(origin, action, {
            ...(positionals.length === 2
              ? scope({ project: positionals[0], task: positionals[1] })
              : {}),
            ...(values.before === undefined ? {} : { before: values.before }),
          }),
        );
      }
      if (
        (action === sharedIndexOperation || action === "catalog") &&
        (args.length === 1 || args.length === 3)
      )
        return output(
          await callNative(
            origin,
            action,
            args.length === 1
              ? {}
              : {
                  after: scope({ project: args[1], task: args[2] }),
                },
          ),
        );
      if (action === "index" && args.length <= 2) {
        const path = args[1];
        if (path !== undefined) assertIndexPath(path);
        const index = await callNative(origin, "network", {});
        parseNetwork(index);
        if (path !== undefined) {
          await atomicWriteObject(path, index);
          return output({ exported: true, sha256: index.sha256 });
        }
        process.stdout.write(`${JSON.stringify(index)}\n`);
        return;
      }
      if (action === "resolve" && (args.length === 4 || args.length === 5) && args[1])
        return output(
          await resolveIndex(origin, args[1], scope({ project: args[2], task: args[3] }), args[4]),
        );
      if (action === "candidate" && args.length === 2)
        return output(await callNative(origin, action, { id: args[1] }));
      if (action === "finish" && args.length === 2 && args[1]) {
        const event = finishSignal(await readObject(args[1]));
        return output(
          event ? await callNative(origin, action, finishPayload(event)) : { status: "skipped" },
        );
      }
      if (action === "feedback" && args.length === 2 && args[1]) {
        const event = feedbackSignal(await readObject(args[1]));
        return output(event ? await callNative(origin, action, event) : { status: "skipped" });
      }
      if (
        (action === "submit" || action === "review" || action === "release") &&
        args.length === 2 &&
        args[1]
      ) {
        const input = await readObject(args[1]);
        return output(
          await callNative(
            origin,
            action,
            action === "submit" ? { ...signal(input), consent: true } : input,
          ),
        );
      }
      if (
        (action === "migrate" || action === "work" || action === "archive") &&
        (args.length === 1 || (action === "work" && args[1] === "--once" && args.length === 2))
      ) {
        return output(await runStorage(action, args.length === 2));
      }
    }
    if (!["connect", "demo", "ready"].includes(action ?? "") || args.length !== 1) {
      throw new Error(
        `Unknown Personal Native command or arguments. Run ${packageCommand} --help.`,
      );
    }
    output(await checkNativeService(origin, action === "demo", action === "ready"));
    return;
  }
  if (!isCompatibilityCliCommand(command))
    throw new Error(`Unknown command. Run ${packageCommand} --help.`);
  const expectedProject = process.env.AI_NATIVE_PROJECT ?? defaults?.project;
  const client = createClient(
    required(process.env.AI_NATIVE_URL ?? defaults?.url, "AI_NATIVE_URL"),
    required(process.env.AI_NATIVE_TOKEN, "AI_NATIVE_TOKEN"),
  );
  if (command === "mcp") {
    await serveMcp(client, required(manifest.version, "package version"), expectedProject);
    return;
  }
  const profile = await connect(client, expectedProject);
  if (command === "connect") {
    output(profile);
  } else if (command === "run") {
    const { project } = profile;
    const goal = required(args[0], "goal");
    const requestId = args[1] ?? randomUUID();
    taskPath(requestId);
    process.stderr.write(`Task ${requestId}\n`);
    const task = await client("/tasks", { project, goal, requestId });
    output(await drive(client, task));
  } else if (command === "status") {
    output(await client(taskPath(args[0])));
  } else if (command === "resume") {
    output(await drive(client, await client(`${taskPath(args[0])}/resume`, {})));
  } else if (command === "plan" || command === "block") {
    output(
      await client(`${taskPath(args[0])}/plan`, {
        planningId: required(args[1], "planning ID"),
        summary: required(args[2], "summary"),
        ...(command === "plan"
          ? { instruction: required(args[3], "instruction") }
          : { blocked: true }),
      }),
    );
  } else if (command === "report") {
    output(
      await client(`${taskPath(args[0])}/report`, {
        stepId: required(args[1], "step ID"),
        passed: outcome(args[2]),
        summary: required(args[3], "summary"),
        revision: args[4],
      }),
    );
  } else if (command === "verify") {
    output(
      await client(`${taskPath(args[0])}/verify`, {
        revision: required(args[1], "revision"),
        passed: outcome(args[2]),
        summary: required(args[3], "summary"),
      }),
    );
  } else {
    throw new Error(`Unknown command. Run ${packageCommand} --help.`);
  }
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Request failed."}\n`);
  process.exitCode = 1;
});
