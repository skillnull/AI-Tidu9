#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import {
  connect,
  createClient,
  readDeploymentDefaults,
  readNativeDeploymentOrigin,
  record,
  required,
  taskPath,
} from "./client.js";
import { packageManifest as manifest, packageCommand } from "./deployment.js";
import { serveMcp } from "./mcp.js";
import { cacheMode, parseCacheMode, pruneCache, setCacheMode } from "./native/cache.js";
import { parseDesktopCapabilityIndex } from "./native/desktop/catalog.js";
import { executePlan } from "./native/execute.js";
import { atomicWriteObject, readObject } from "./native/files.js";
import {
  discoverHost,
  inspectHost,
  preflightHost,
  readHostProfileSettings,
  runHost,
  setupHost,
  watchHost,
} from "./native/host.js";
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
import { grantInteractivePermission } from "./native/permission.js";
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
  nativeToolRunner,
  runStorage,
  serveNative,
} from "./native/service.js";
import { loadSigningKey, sealDocument } from "./native/signature.js";
import { parseToolIndex } from "./native/tool-library.js";
import { toolId, toolVersion } from "./native/tool-reference.js";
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

const main = async () => {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || ["--help", "help"].includes(command)) {
    process.stdout.write(
      `Usage: ${packageCommand} serve [--port <port>] | native connect | native demo\n` +
        "Personal Native: native setup <capability-file> [registration-file] [--learn <reviewer>] [--cache on|off] | native discover [--watch] | native run [--index <file.anpa>] <project> <task> <goal> -- <executable> [args] | native replay <candidate-id> <project> <task> <goal> -- <executable> [args] | native mcp | native prepare [--shared] <project> <task> | native index [file.anpa] | native resolve <file.anpa> <project> <task> [asset-id] | native candidate <id> | native submit|finish|review|release <json-file> | native migrate | native work [--once] | native archive\n" +
        "Shared entry: native entry [file.anpa]\n" +
        `Tenant network entry: native ${networkEntryOperation} [file.anpa]\n` +
        `Shared plan index: native ${sharedIndexOperation} [<project> <task>] (member token)\n` +
        "MCP transports: native mcp [--managed] [--tools] [--desktop] | native mcp --http [--port <port>] [--managed] [--tools] [--desktop]\n" +
        "Host routing and learning: native route <json-file> | native observe <json-file>\n" +
        "Tool candidates: native tool-candidates [after] | native tool-candidate <id> [member] | native tool-candidate-capture <json-file> | native tool-candidate-review <json-file>\n" +
        "Tool library: native tool-capabilities [after] | native tool-dispatch <json-file> | native tool-list [after] | native tool-index [file.anpa] [--after <cursor>] | native tool-resolve <id> <version> [file.anpa] | native tool-call <json-file>\n" +
        "Tool releases: native tool-publish <id> <version> | native tool-retire <id> <version> (maintainer)\n" +
        "Shared capabilities: native capability-index [file.anpa] | native capability-import (maintainer)\n" +
        "CodePlan history: native history [<project> <task>] [--before <cursor>] (maintainer)\n" +
        "Task metrics: native task-report (maintainer) | native task-trace <trace-id> (admin or redacted for maintainer)\n" +
        "Account: permission (interactive admin grant) | native whoami | native permissions <username> <member|stats|admin> (admin)\n" +
        "ANPA analytics: native analytics <calls|tasks|users|storage|compare> [query.json] (per-user reports require admin, storage and compare require maintainer)\n" +
        "Local cache: native cache [on|off] | native prune-cache [--days <days>] [--apply]\n" +
        "Direct execution: native execute <project> <task> <absolute-local-policy> <absolute-input-file>\n" +
        "Restricted scopes: native remote-prepare <project> <task> | native remote-execute <project> <task> <revision> <version> <absolute-input-file>\n" +
        "Offline: native offline-sync|offline-read <file.anpa> <tenant> <project> <task>\n" +
        "CI signing: native seal-evidence <absolute-input.json> <absolute-output.json>\n" +
        "Host automation: native run <project> <task> <goal> (configured CLI); use -- <executable> [args] for stdin-json.\n" +
        "CLI onboarding: native detect [<host>] | native enable <host> --confirm <preview-confirmation> (both accept --presets <file> and --verify <file>)\n" +
        "Install native hooks for all detected CLIs: native install <project> <task> [--workspace <directory>] [--verify <file>] [--save-token] [--metrics] [--preview | --confirm <code>]\n" +
        "Named hosts: native profiles | native --profile <name> <action> [args]\n" +
        "Native hook preview: native [--profile <name>] hooks <codex|claude|gemini|cursor> <absolute-workspace> <project> <task> [--output <file> [--confirm <code>]]\n" +
        "Opt-in feedback retry: native [--profile <name>] feedback-retry [--watch]\n" +
        "Latest hook receipt in this workspace: native [--profile <name>] hook-status <host> <project> <task>\n" +
        "Retry the latest interrupted hook: native [--profile <name>] hook-retry <host> <project> <task>\n" +
        "Recover Cursor hook receipts in the background: native [--profile <name>] hook-retry cursor <project> <task> --watch\n" +
        "Read the current service retry limit: native retry-policy\n" +
        "Team operations: native ready | native queue-status (maintainer)\n" +
        "Host-managed execution: native preflight <project> <task> | add --inputs <absolute-input-file> to native run.\n" +
        "Automatic verification: native feedback <json-file> | native verify-policy <absolute-policy-file> | native verify-queue <absolute-policy-file> [--once]\n" +
        "Team compatibility: connect | run <goal> [request-id] | status <task-id> | resume <task-id> | plan <task-id> <planning-id> <summary> <instruction> | block <task-id> <planning-id> <summary> | report <task-id> <step-id> <pass|fail> <summary> [revision] | verify <task-id> <revision> <pass|fail> <summary> | mcp\n",
    );
    return;
  }
  if (command === "serve") {
    output(await serveNative(args));
    return;
  }
  if (command === "permission") {
    if (args.length) throw new Error(`Use ${packageCommand} permission without arguments.`);
    return output(
      await grantInteractivePermission(
        process.env.ANPA_URL ?? readNativeDeploymentOrigin(manifest.tiduAnpaNative),
      ),
    );
  }
  if (
    command === "native" ||
    (command === "connect" &&
      !process.env.AI_NATIVE_URL &&
      !process.env.AI_NATIVE_TOKEN &&
      (process.env.ANPA_URL !== undefined || manifest.tiduAnpaNative !== undefined))
  ) {
    if (command === "native" && args[0] === "--profile") {
      process.env.ANPA_CONFIG_DIR = profileDir(args[1]);
      args.splice(0, 2);
    }
    const action = command === "native" ? args[0] : command;
    if (command === "native" && action === "entry" && args.length <= 2) {
      const entry = buildSharedEntry();
      const path = args[1];
      if (path === undefined) return output(entry);
      assertIndexPath(path);
      await atomicWriteObject(path, entry, { createOnly: true });
      return output({ exported: true, sha256: entry.sha256 });
    }
    const resolveOrigin = () =>
      process.env.ANPA_URL ?? readNativeDeploymentOrigin(manifest.tiduAnpaNative);
    if (command === "native" && action === "route" && args.length === 2 && args[1]) {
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
    if (command === "native") {
      if (action === "whoami" && args.length === 1) {
        const token = process.env.ANPA_TOKEN ?? (await readHostProfileSettings(origin)).token;
        return output(await callNative(origin, action, {}, token));
      }
      if (action === "permissions" && args.length === 3)
        return output(await callNative(origin, action, { username: args[1], role: args[2] }));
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
        return output(
          await installNativeHosts({
            workspace: values.workspace ?? process.cwd(),
            project,
            task,
            entry,
            endpoint: origin,
            verify: values.verify,
            saveToken: values["save-token"],
            metrics: values.metrics,
            confirm: values.confirm,
            preview: values.preview,
          }),
        );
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
          return serveNativeMcp(
            origin,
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
        return output({ exported: true, sha256: index.sha256, next: index.next });
      }
      if (action === "tool-resolve" && (args.length === 3 || args.length === 4)) {
        const reference = { id: toolId(args[1]), version: toolVersion(args[2]) };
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
          await callNative(origin, action, { id: toolId(args[1]), version: toolVersion(args[2]) }),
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
    if (
      !["connect", "demo", "ready"].includes(action ?? "") ||
      args.length > (command === "native" ? 1 : 0)
    ) {
      throw new Error(
        `Unknown Personal Native command or arguments. Run ${packageCommand} --help.`,
      );
    }
    output(await checkNativeService(origin, action === "demo", action === "ready"));
    return;
  }
  const defaults = readDeploymentDefaults(manifest.tiduAnpa);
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
