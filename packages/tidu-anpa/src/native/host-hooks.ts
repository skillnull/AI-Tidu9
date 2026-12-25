import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  atomicWriteObject,
  atomicWriteText,
  configDir,
  LocalStateBusy,
  readObject,
  withFileLock,
} from "./files.js";
import { inspectHost, previewHostExecution, readHostProfileSettings } from "./host.js";
import { verifyCliRun, wrappedHookEnvironment } from "./host-cli.js";
import { deliverHostFeedback, hostBinding } from "./host-feedback.js";
import {
  cursorChatReceipt,
  hookFileNames,
  type NativeHookHost,
  nativeHookConfiguration,
  nativeHookOutput,
  translateNativeHook,
} from "./host-hook-protocol.js";
import { workflowRouteResult } from "./host-route.js";
import {
  checksum,
  digest,
  feedbackSignal,
  finishPayload,
  finishSignal,
  inputRecord,
  NativeRequestError,
  observationFromTaskContent,
  revisionString,
  scope,
} from "./plan.js";
import { syncContext } from "./resolve.js";
import {
  callNative,
  defaultRetryLimit,
  nativeOrigin,
  nativeToolRunner,
  validRetryLimit,
} from "./service.js";
import { taskIdentity, taskUsage } from "./task-metrics.js";

const duration = 24 * 60 * 60 * 1000;
const minimumRetryInterval = 60_000;
const turnLimit = 65_536;
const turnName = /^[a-f0-9]{64}\.json$/u;
const execute = promisify(execFile);

const receiptPath = (host: NativeHookHost, workspace: string, target: ReturnType<typeof scope>) =>
  join(configDir(), `${host}-turns`, `receipt-${digest(JSON.stringify([workspace, target]))}.json`);

const expiredAt = (started: unknown, now: number) =>
  typeof started === "number" && Number.isFinite(started) && now - started >= duration;

const reclaimCursorTurn = async (path: string, now: number) => {
  const expired = async () => {
    const pin = await readObject(path, turnLimit).catch(() => undefined);
    if (typeof pin?.created === "number" && Number.isFinite(pin.created))
      return expiredAt(pin.created, now);
    return expiredAt(
      await lstat(path).then(
        (info) => info.mtimeMs,
        () => undefined,
      ),
      now,
    );
  };
  if (!(await expired())) return;
  await withFileLock(
    `${path}.finish-lock`,
    async () => {
      if (await expired()) await rm(path, { force: true });
    },
    1,
  ).catch((error: unknown) => {
    if (!(error instanceof LocalStateBusy)) throw error;
  });
};

export const hostHookStatus = async (
  host: NativeHookHost,
  project: string,
  task: string,
): Promise<Record<string, unknown>> => {
  const workspace = await realpath(process.cwd());
  const target = scope({ project, task });
  const receipt: Record<string, unknown> = await readObject(
    receiptPath(host, workspace, target),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return { status: "no_receipt" };
    throw error;
  });
  if (
    host === "cursor" &&
    (receipt.status === "retry_pending" || receipt.reason === "retry_exhausted") &&
    expiredAt(receipt.started ?? receipt.finished, Date.now())
  ) {
    delete receipt.turnFile;
    return { ...receipt, status: "failed", reason: "retry_expired" };
  }
  return receipt;
};
const shellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const hookPolicy = (root: string, target: ReturnType<typeof scope>, cli: unknown) =>
  digest(JSON.stringify([root, target, cli]));

const hookSettings = async (workspace: string, project: string, task: string) => {
  if (!isAbsolute(workspace)) throw new Error("Use an absolute path to the approved workspace.");
  const root = await realpath(workspace);
  if (!(await stat(root)).isDirectory())
    throw new Error("The ANPA hook workspace must be a directory.");
  const target = scope({ project, task });
  const host = await inspectHost();
  if (host.status !== "ready" || !host.cli)
    throw new Error("Enable the approved ANPA CLI profile first.");
  const { cli } = host;
  const verifier =
    cli.verifier?.scope.project === target.project && cli.verifier.scope.task === target.task
      ? cli.verifier
      : undefined;
  const policy = hookPolicy(root, target, cli);
  return { root, target, cli, verifier, policy };
};

export const hostHookConfig = async (
  host: NativeHookHost,
  workspace: string,
  project: string,
  task: string,
  entry: string,
  endpoint?: string,
) => {
  if (process.platform === "win32")
    throw new Error("The ANPA native hook generator requires a POSIX shell.");
  const { root, target, policy } = await hookSettings(workspace, project, task);
  return buildHostHookConfig(
    host,
    root,
    target,
    policy,
    entry,
    resolve(configDir()),
    nativeOrigin(endpoint),
  );
};

export const buildHostHookConfig = (
  host: NativeHookHost,
  root: string,
  target: ReturnType<typeof scope>,
  policy: string,
  entry: string,
  directory: string,
  origin?: string,
) => {
  const command = [
    "env",
    `ANPA_CONFIG_DIR=${directory}`,
    ...(origin === undefined ? [] : [`ANPA_URL=${origin}`]),
    process.execPath,
    resolve(entry),
    "native",
    ...(host === "codex" ? ["codex-hook"] : ["host-hook", host]),
    root,
    target.project,
    target.task,
    policy,
  ]
    .map(shellArgument)
    .join(" ");
  if (host !== "cursor") return { configuration: nativeHookConfiguration(host, command) };
  const source = `exec ${command}\n`;
  const launcher = join(directory, `cursor-${digest(source).slice(0, 16)}.sh`);
  return {
    configuration: nativeHookConfiguration(host, `/bin/sh ${shellArgument(launcher)}`),
    launcher: { path: launcher, source },
  };
};

export const writeHookLauncher = async (launcher: { path: string; source: string }) => {
  const directory = dirname(launcher.path);
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
    throw new Error("Use a private ANPA hook launcher directory.");
  try {
    await atomicWriteText(launcher.path, launcher.source, { createOnly: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await lstat(launcher.path);
    if (
      !existing.isFile() ||
      existing.uid !== process.getuid?.() ||
      (existing.mode & 0o077) !== 0 ||
      existing.size !== Buffer.byteLength(launcher.source) ||
      (await readFile(launcher.path, "utf8")) !== launcher.source
    )
      throw error;
    return false;
  }
};

export const publishHostHooks = async (
  host: NativeHookHost,
  { configuration, launcher }: Awaited<ReturnType<typeof hostHookConfig>>,
  path: string | undefined,
  confirmation: string | undefined,
) => {
  const files = hookFileNames(host);
  if (!path || !isAbsolute(path) || !files.includes(basename(path)))
    throw new Error(`Use an absolute --output path ending in ${files.join(" or ")}.`);
  const destination = join(await realpath(dirname(path)), basename(path));
  const review = digest(JSON.stringify([destination, configuration, launcher]));
  if (confirmation === undefined)
    return { status: "preview", destination, configuration, launcher, confirmation: review };
  if (review !== confirmation) throw new Error("The ANPA hooks preview changed. Review it again.");
  if (launcher) await writeHookLauncher(launcher);
  try {
    await atomicWriteObject(destination, configuration, { createOnly: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        `Existing ${basename(path)} was not overwritten. Review and merge the hook entries yourself.`,
      );
    throw error;
  }
  return { status: "written", destination, requiresHostTrust: true };
};

const readHookInput = async () => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 1_048_576) throw new Error("ANPA hook input is too large.");
    chunks.push(bytes);
  }
  return inputRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
};

const loadHookCredential = async (endpoint: string | undefined) => {
  const { taskMetrics, token } = await readHostProfileSettings(endpoint);
  if (token !== undefined) process.env.ANPA_TOKEN = token;
  return taskMetrics;
};

const learningPayload = (
  verified: Awaited<ReturnType<typeof verifyCliRun>>,
  target: ReturnType<typeof scope>,
  revision: string,
  version: string | null,
  planHash: unknown,
) => {
  try {
    const event = finishSignal({
      ...verified,
      ...target,
      publication: { consent: true, revision, version },
    });
    if (!event || digest(JSON.stringify(event.plan)) === planHash) return;
    return finishPayload(event);
  } catch {
    return null;
  }
};

const fetchRetryLimit = async (endpoint: string | undefined) => {
  const response = await callNative(endpoint, "retry-policy", {}).catch(() => undefined);
  return validRetryLimit(response?.retryLimit) ? response.retryLimit : undefined;
};

const askForRetry = async () => {
  if (process.platform !== "darwin") return false;
  const script =
    'set choice to display dialog "自动补验已达到上限。再次补验不会重跑原任务。\nAutomatic retries reached the limit. Retry verification only?" with title "ANPA · 验收失败 / Verification failed" buttons {"关闭 / Dismiss", "重试 / Retry"} default button 1 giving up after 35\nif (gave up of choice) then return "dismiss"\nif (button returned of choice) is "重试 / Retry" then return "retry"\nreturn "dismiss"';
  const result = await execute("/usr/bin/osascript", ["-e", script], { timeout: 40_000 }).catch(
    () => undefined,
  );
  return result?.stdout.trim() === "retry";
};

type Recovery = { turnFile: string; limit?: number; manual?: true };

export const recoverCursorHooks = async (
  endpoint: string | undefined,
  workspace: string,
  project: string,
  task: string,
) => {
  const directory = join(configDir(), "cursor-turns");
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const { verifier } = await hookSettings(workspace, project, task);
  if (!verifier) throw new Error("No active Cursor verification policy for this scope.");
  await loadHookCredential(endpoint);
  let policyRead: ReturnType<typeof fetchRetryLimit> | undefined;
  for (const name of names.filter((name) => turnName.test(name))) {
    const path = join(directory, name);
    const pending = await readObject(path, turnLimit).catch(() => undefined);
    if (expiredAt(pending?.created, Date.now())) {
      await reclaimCursorTurn(path, Date.now());
      continue;
    }
    if (
      typeof pending?.completedAt !== "number" ||
      typeof pending.activationTarget !== "string" ||
      (pending.autoStopped === true &&
        pending.notified === true &&
        Date.now() - pending.completedAt < duration)
    )
      continue;
    policyRead ??= fetchRetryLimit(endpoint);
    const result: Record<string, unknown> = await runHostHook(
      "cursor",
      endpoint,
      workspace,
      project,
      task,
      undefined,
      { turnFile: name, limit: await policyRead },
    ).catch((error: unknown): Record<string, unknown> => {
      if (error instanceof LocalStateBusy) return {};
      throw error;
    });
    if (result.status === "failed" || result.learning === "rejected") {
      process.stderr.write(`${JSON.stringify(result)}\n`);
    }
    if (result.offerRetry === true) {
      if (await askForRetry()) {
        const outcome = await runHostHook("cursor", endpoint, workspace, project, task, undefined, {
          turnFile: name,
          manual: true,
        });
        if (outcome.status === "failed") process.stderr.write(`${JSON.stringify(outcome)}\n`);
      }
      break;
    }
  }
};

export const runHostHook = async (
  host: NativeHookHost,
  endpoint: string | undefined,
  workspace: string,
  project: string,
  task: string,
  expectedPolicy: string | undefined,
  retry: boolean | Recovery = false,
): Promise<Record<string, unknown>> => {
  const received = Date.now();
  const event = retry ? undefined : await readHookInput();
  const input = event ? translateNativeHook(host, event) : undefined;
  if (!retry && (process.env[wrappedHookEnvironment] === "1" || !input || !isAbsolute(input.cwd)))
    return {};
  const { cwd, session, turn, prompt, phase, activation } = input ?? {
    cwd: workspace,
    phase: "finish",
  };
  const chatAction = input?.chatAction;
  const starting = phase === "start" || phase === "context";
  const activeContext =
    activation?.project === project && activation.task === task ? activation : undefined;
  if (starting && !chatAction && !activeContext) return {};
  // Session-only callbacks need the same activation to identify the intended task.
  if (!retry && !starting && (activation !== undefined || turn === null) && !activeContext)
    return {};
  if (!((await realpath(cwd)) === workspace && (await realpath(process.cwd())) === workspace))
    return {};
  if (chatAction) {
    try {
      const { policy } = await hookSettings(workspace, project, task);
      if (policy !== expectedPolicy) return cursorChatReceipt(chatAction.chinese, undefined);
      const receipt = chatAction.retry
        ? await runHostHook(host, endpoint, workspace, project, task, undefined, true)
        : await hostHookStatus(host, project, task);
      return cursorChatReceipt(chatAction.chinese, receipt.status, receipt.reason);
    } catch {
      return cursorChatReceipt(chatAction.chinese, undefined);
    }
  }
  const { target, cli, verifier, policy } = await hookSettings(workspace, project, task);
  if (!retry && policy !== expectedPolicy)
    return nativeHookOutput(
      host,
      "ANPA hook policy changed. Preview and trust the updated hook before using it.",
    );
  const taskMetrics = await loadHookCredential(endpoint);
  const correlation =
    prompt === undefined ? turn : hostBinding(endpoint, ["gemini-prompt", prompt]);
  const pending = join(configDir(), `${host}-turns`);
  const statusPath = receiptPath(host, workspace, target);
  let turnFile = `${digest(JSON.stringify([workspace, session, correlation, policy]))}.json`;
  const targeted = typeof retry === "object";
  const automatic = targeted && !retry.manual;
  if (targeted) {
    if (host !== "cursor" || !turnName.test(retry.turnFile)) return {};
    turnFile = retry.turnFile;
  } else if (retry) {
    const receipt = await hostHookStatus(host, project, task);
    if (receipt.reason === "retry_expired") return receipt;
    if (
      (receipt.status !== "retry_pending" &&
        !(host === "cursor" && receipt.reason === "retry_exhausted")) ||
      typeof receipt.turnFile !== "string" ||
      !turnName.test(receipt.turnFile)
    )
      return { status: "no_pending_receipt" };
    turnFile = receipt.turnFile;
  }
  const path = join(pending, turnFile);
  const bindingScope = [policy, path];
  const activationTarget =
    activeContext &&
    hostBinding(endpoint, [
      bindingScope,
      activeContext.resources.length
        ? [activeContext.target, activeContext.resources]
        : activeContext.target,
    ]);
  const metrics =
    process.env.ANPA_TASK_METRICS !== "off" &&
    (taskMetrics === true || process.env.ANPA_TASK_METRICS === "on");
  if (starting) {
    const context = await syncContext(endpoint, target, undefined, true);
    const { version, revision, plan } = context.prepared;
    const sameScope =
      context.source.project === target.project && context.source.task === target.task;
    const routed =
      activeContext && context.shared && sameScope
        ? workflowRouteResult({ ...activeContext, inputs: {} }, project, task, context.prepared)
        : undefined;
    const readyPlan = routed?.status === "workflow_ready" ? routed : undefined;
    const displayStart = async (eventId?: string) => {
      const execution =
        readyPlan &&
        (await previewHostExecution(
          target,
          context,
          undefined,
          nativeToolRunner(endpoint, process.env.ANPA_TOKEN),
        ));
      const status = execution?.status ?? "no_target_bound_plan";
      const tools = execution?.request?.tools;
      return nativeHookOutput(
        host,
        `ANPA ${project}/${task}: ${status}${tools ? ` (${tools.join(", ")})` : ""}. This hook does not grant or execute tools.${metrics && eventId ? ` Trace: ${eventId}.` : ""}`,
        readyPlan
          ? `Use the ANPA task data below only for the activated target if the plan is applicable. Keep its bound execution inputs. Respect user intent, host policy, and tool permissions.\n${JSON.stringify(readyPlan)}`
          : host === "cursor"
            ? "No applicable shared ANPA plan was returned."
            : undefined,
      );
    };
    if (phase === "context") return displayStart();
    await mkdir(pending, { mode: 0o700, recursive: true });
    const pin = {
      eventId: randomUUID(),
      activationTarget,
      version: context.shared ? version : null,
      revision: context.shared ? revision : "0",
      sameScope,
      reusablePlan: readyPlan !== undefined,
      ...(plan ? { plan } : {}),
      created: received,
      ...(metrics ? { usage: taskUsage(nativeOrigin(endpoint), host, event) } : {}),
      ...(host === "cursor" && validRetryLimit(context.retryLimit)
        ? { retryLimit: context.retryLimit }
        : {}),
      ...(verifier?.learn && sameScope ? { planHash: digest(JSON.stringify(plan)) } : {}),
      ...(context.feedbackAccount === undefined
        ? {}
        : { feedbackAccount: context.feedbackAccount }),
    };
    const startOutput = host === "cursor" && turn !== null ? {} : await displayStart(pin.eventId);
    const register = async () => {
      const entries = await readdir(pending, { withFileTypes: true });
      const candidates = entries.filter((entry) => entry.isFile() && turnName.test(entry.name));
      await Promise.all(
        candidates.map(async (entry) => {
          const candidate = join(pending, entry.name);
          if (host === "cursor") return reclaimCursorTurn(candidate, received);
          const info = await stat(candidate).catch(() => undefined);
          if (expiredAt(info?.mtimeMs, received)) await rm(candidate, { force: true });
        }),
      );
      const active = (await readdir(pending)).filter((entry) => turnName.test(entry));
      if (active.length >= 128 && !active.includes(basename(path)))
        throw new Error("ANPA turn state is full.");
      try {
        await atomicWriteObject(
          path,
          { ...pin, binding: hostBinding(endpoint, [bindingScope, pin]) },
          { createOnly: true },
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          if (host === "claude") await atomicWriteObject(path, { ambiguous: true });
          return {};
        }
        throw error;
      }
      return startOutput;
    };
    return host === "cursor" ? withFileLock(join(pending, ".start-lock"), register) : register();
  }
  if (
    !(await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }))
  )
    return retry ? { status: "no_pending_receipt" } : {};
  return withFileLock(`${path}.finish-lock`, async () => {
    const saved = await readObject(path, turnLimit).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!saved) return retry ? { status: "no_pending_receipt" } : {};
    const { binding, ...pin } = saved;
    if (
      (binding !== hostBinding(endpoint, [bindingScope, pin]) &&
        (retry || binding !== hostBinding(endpoint, [host === "codex" ? policy : path, pin]))) ||
      typeof pin.created !== "number" ||
      pin.created > Date.now() ||
      (Date.now() - pin.created > duration &&
        !(host === "cursor" && retry && typeof pin.completedAt === "number")) ||
      typeof pin.eventId !== "string"
    ) {
      return retry ? { status: "receipt_unavailable" } : {};
    }
    const activated = typeof pin.activationTarget === "string";
    if (!activated && (!retry || automatic)) return {};
    if (activationTarget !== undefined && activationTarget !== pin.activationTarget) return {};
    if (phase === "discard") {
      await rm(path, { force: true });
      return {};
    }
    const attempts = typeof pin.attempts === "number" ? pin.attempts : 0;
    if (automatic && typeof pin.completedAt !== "number") return {};
    if (host === "cursor" && !retry && typeof pin.completedAt === "number") return {};
    const savedLimit = validRetryLimit(pin.retryLimit) ? pin.retryLimit : defaultRetryLimit;
    const refreshed = targeted
      ? retry.limit
      : host === "cursor" && retry
        ? await fetchRetryLimit(endpoint)
        : undefined;
    const limit = refreshed ?? savedLimit;
    const finished = typeof pin.completedAt === "number" ? pin.completedAt : Date.now();
    const hookContent = () => {
      const stored = pin.plan === undefined ? {} : inputRecord(pin.plan);
      const steps = Array.isArray(stored.steps)
        ? stored.steps.filter((step) => typeof step === "string" && step.trim())
        : [];
      return {
        goal: `Complete the ${target.task} task.`,
        actions: (steps.length ? steps : [`Finish the ${target.task} task.`]).slice(0, 12),
        result: "The host completed the task.",
        acceptance: { status: "not_run" as const },
      };
    };
    const reportMetric = async (
      outcome: "completed" | "passed" | "failed",
      costMicrosUsd?: number,
    ) => {
      if (!metrics) return;
      await callNative(endpoint, "task-metric", {
        ...target,
        host,
        traceId: pin.eventId,
        started: pin.created,
        finished,
        outcome,
        content: hookContent(),
        ...(await taskIdentity(workspace, nativeOrigin(endpoint))),
        usage: taskUsage(nativeOrigin(endpoint), host, event, pin.usage),
        costMicrosUsd,
      }).catch(() => undefined);
    };
    const learnFromHook = async () => {
      const content = hookContent();
      const observation = observationFromTaskContent(target, content);
      if (observation === undefined) return;
      await callNative(endpoint, "observe", {
        outcome: "passed",
        consent: true,
        eventId: pin.eventId,
        evidenceRef: digest(JSON.stringify([pin.eventId, content])),
        scope: target,
        workflow: { ...target, observation },
      }).catch(() => undefined);
    };
    const reportReuse = async (outcome: "passed" | "failed") => {
      if (pin.version === null || pin.version === undefined) return;
      const feedback = feedbackSignal({
        ...target,
        consent: true,
        eventId: pin.eventId,
        evidenceRef: pin.eventId,
        outcome,
        revision: revisionString(pin.revision),
        version: checksum(pin.version),
      });
      if (feedback) await callNative(endpoint, "feedback", feedback).catch(() => undefined);
    };
    if (!verifier || pin.sameScope !== true) {
      await reportMetric("completed");
      await learnFromHook();
      await reportReuse("passed");
      await rm(path, { force: true });
      return {};
    }
    const revision = revisionString(pin.revision);
    const version = pin.version === null ? null : checksum(pin.version);
    const unusedSharedPlan = pin.reusablePlan === false && version !== null;
    const feedbackAccount =
      pin.feedbackAccount === undefined ? undefined : checksum(pin.feedbackAccount);
    const { eventId } = pin;
    const savePin = async () =>
      atomicWriteObject(path, { ...pin, binding: hostBinding(endpoint, [bindingScope, pin]) });
    const saveStatus = async (fields: Record<string, unknown>) => {
      const next = { ...fields, eventId, started: pin.created, finished };
      if (host !== "cursor") return atomicWriteObject(statusPath, next);
      return withFileLock(`${statusPath}.lock`, async () => {
        const latest = await readObject(statusPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (
          latest?.eventId !== eventId &&
          typeof latest?.finished === "number" &&
          latest.finished > finished
        )
          return;
        await atomicWriteObject(statusPath, next);
      });
    };
    const stopAutomatic = async (reason: "retry_expired" | "retry_exhausted", count: number) => {
      const offerRetry = reason === "retry_exhausted" && automatic && pin.notified !== true;
      const result = {
        status: "failed",
        reason,
        attempts: count,
        retryLimit: limit,
        ...(reason === "retry_exhausted" ? { turnFile } : {}),
      };
      if (reason === "retry_expired") {
        await saveStatus(result);
        await rm(path, { force: true });
      } else {
        pin.autoStopped = true;
        if (offerRetry) pin.notified = true;
        await savePin();
        await saveStatus(result);
      }
      return { ...result, eventId, finished, ...(offerRetry ? { offerRetry: true } : {}) };
    };
    if (host === "cursor") {
      pin.completedAt = finished;
      if (retry && Date.now() - pin.created > duration)
        return stopAutomatic("retry_expired", attempts);
      if (automatic && pin.autoStopped === true) {
        if (pin.notified === true) return {};
        return stopAutomatic("retry_exhausted", attempts);
      }
      pin.retryLimit = limit;
      if (
        automatic &&
        (attempts >= limit || (typeof pin.lastAttempt === "number" && attempts >= savedLimit))
      )
        return stopAutomatic("retry_exhausted", attempts);
      if (
        automatic &&
        typeof pin.lastAttempt === "number" &&
        Date.now() - pin.lastAttempt < minimumRetryInterval
      ) {
        if (limit !== savedLimit) await savePin();
        return {};
      }
      if (retry && pin.autoStopped !== true) pin.attempts = attempts + 1;
      if (retry) pin.lastAttempt = Date.now();
      await savePin();
    }
    try {
      await saveStatus({ status: "retry_pending", turnFile });
      const verified =
        pin.receipt === undefined
          ? await verifyCliRun(cli, verifier, {
              ...target,
              revision: unusedSharedPlan ? "0" : revision,
              version: unusedSharedPlan ? null : version,
              eventId,
              exitCode: null,
            })
          : undefined;
      const receipt = verified ?? inputRecord(pin.receipt);
      if (receipt.outcome !== "passed" && receipt.outcome !== "failed")
        throw new Error("Invalid ANPA hook receipt.");
      if (verified) {
        pin.receipt = { outcome: receipt.outcome, evidenceRef: receipt.evidenceRef };
        if (activated && verifier.learn && typeof pin.planHash === "string") {
          const payload = learningPayload(verified, target, revision, version, pin.planHash);
          if (payload === null) pin.learningStatus = "rejected";
          else if (payload !== undefined) pin.learningPayload = payload;
        }
        await savePin();
        await reportMetric(
          receipt.outcome,
          typeof receipt.costMicrosUsd === "number" ? receipt.costMicrosUsd : undefined,
        );
      }
      const feedback =
        !unusedSharedPlan &&
        verifier.report === "shared" &&
        feedbackSignal({ ...target, ...receipt, eventId, revision, version, consent: true });
      const report =
        feedback && pin.feedbackStatus === undefined
          ? await deliverHostFeedback(
              endpoint,
              feedback,
              host === "cursor" ? undefined : verifier,
              feedbackAccount,
            )
          : undefined;
      if (report && pin.learningPayload !== undefined) {
        pin.feedbackStatus = report.status;
        await savePin();
      }
      if (pin.learningPayload !== undefined) {
        try {
          const learned = await callNative(endpoint, "finish", inputRecord(pin.learningPayload));
          if (learned.status !== "queued" && learned.status !== "skipped")
            throw new Error("ANPA learning is unconfirmed.");
          pin.learningStatus = learned.status;
        } catch (error) {
          if (
            !(error instanceof NativeRequestError) ||
            error.status >= 500 ||
            [408, 429].includes(error.status)
          )
            throw error;
          pin.learningStatus = "rejected";
        }
      }
      const fields = {
        status: receipt.outcome,
        feedback: report?.status ?? pin.feedbackStatus,
        learning: pin.learningStatus,
      };
      await saveStatus(fields);
      await rm(path, { force: true });
      if (retry) return { ...fields, eventId, finished };
      if (host === "cursor" && receipt.outcome === "passed" && pin.learningStatus !== "rejected")
        return {};
      return nativeHookOutput(
        host,
        `ANPA verification: ${receipt.outcome}${report ? `; feedback: ${report.status}` : ""}${pin.learningStatus === "rejected" ? "; learning rejected" : ""}.`,
      );
    } catch {
      if (host === "cursor" && (pin.autoStopped === true || Number(pin.attempts ?? 0) >= limit)) {
        const result = await stopAutomatic("retry_exhausted", Number(pin.attempts ?? 0));
        return retry ? result : {};
      }
      await saveStatus({ status: "retry_pending", turnFile });
      if (retry) return { status: "retry_pending", eventId };
      if (host === "cursor") return {};
      return nativeHookOutput(
        host,
        "ANPA verification or feedback was interrupted; the turn is retained for retry.",
      );
    }
  });
};
