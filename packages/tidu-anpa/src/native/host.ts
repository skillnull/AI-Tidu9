import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { packageCommand } from "../deployment.js";
import { setCacheMode } from "./cache.js";
import { executePreparedPlan, prepareExecutionWithPolicy } from "./execute.js";
import { atomicWriteObject, configDir, readObject, withFileLock } from "./files.js";
import { cliInvocation, parseCliHost, verifyCliRun, wrappedHookEnvironment } from "./host-cli.js";
import { deliverHostFeedback } from "./host-feedback.js";
import { authorizationFallback, hostFallback } from "./host-route.js";
import { assertIndexPath, type Scope } from "./network.js";
import {
  type CodePlan,
  commonProject,
  digest,
  feedbackSignal,
  finishPayload,
  finishSignal,
  inputRecord,
  key,
  normalizePlan,
  observationFromTaskContent,
  scope,
} from "./plan.js";
import { syncContext } from "./resolve.js";
import { callNative, nativeOrigin } from "./service.js";
import { checkToolIdentity, type ToolRunner, toolReference } from "./tool-reference.js";

export const setupHost = async (
  path: string | undefined,
  registration?: string,
  reviewer?: string,
  cache?: "on" | "off",
) => {
  if (!path || !isAbsolute(path))
    throw new Error("Pass the absolute path of an approved host capability file.");
  const reserved = ["host.json", "cache.json"].map((name) => resolve(configDir(), name));
  if (reserved.includes(resolve(path))) throw new Error("Use a separate ANPA capability path.");
  if (
    registration !== undefined &&
    (!isAbsolute(registration) ||
      resolve(registration) === resolve(path) ||
      reserved.includes(resolve(registration)))
  )
    throw new Error("Use a separate absolute ANPA registration path.");
  await mkdir(configDir(), { mode: 0o700, recursive: true });
  await atomicWriteObject(join(configDir(), "host.json"), {
    path,
    registration,
    reviewer: reviewer === undefined ? undefined : key(reviewer),
  });
  const settings = cache === undefined ? undefined : await setCacheMode(cache);
  const discovery = await discoverHost();
  return settings === undefined ? discovery : { ...discovery, cache: settings };
};

const mcpDescriptor = {
  protocol: 1,
  command: packageCommand,
  args: ["native", "mcp", "--managed"],
};
const matchesMcp = (existing: Record<string, unknown>) =>
  existing.protocol === mcpDescriptor.protocol &&
  existing.command === mcpDescriptor.command &&
  JSON.stringify(existing.args) === JSON.stringify(mcpDescriptor.args);

const registerMcp = async (path: string) => {
  try {
    await writeFile(path, `${JSON.stringify(mcpDescriptor)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
      throw error;
    const existing = await readObject(path);
    return matchesMcp(existing);
  }
  return true;
};

const loadCapability = (configuration: Record<string, unknown>) => {
  const path = configuration.path;
  if (path === undefined && configuration.capability !== undefined)
    return inputRecord(configuration.capability);
  if (typeof path !== "string" || !isAbsolute(path))
    throw new Error("Invalid ANPA host configuration.");
  return readObject(path);
};

export const readHostProfileSettings = async (endpoint: string | undefined) => {
  const profilePath = join(configDir(), "host.json");
  const { nativeCredential, taskMetrics } = await readObject(profilePath);
  if (nativeCredential === undefined) return { taskMetrics };
  const info = await lstat(profilePath);
  const credential = inputRecord(nativeCredential);
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    credential.origin !== nativeOrigin(endpoint) ||
    typeof credential.token !== "string" ||
    !credential.token
  )
    throw new Error("Invalid private ANPA credential or service origin.");
  return { taskMetrics, token: credential.token };
};

/** Use the origin bound to the private credential when no origin is supplied by the launcher. */
export const managedMcpConnection = async (endpoint: string | undefined) => {
  try {
    const { nativeCredential } = await readObject(join(configDir(), "host.json"));
    if (nativeCredential === undefined) return { endpoint };
    const origin = endpoint ?? inputRecord(nativeCredential).origin;
    if (typeof origin !== "string") throw new Error("Invalid private ANPA service origin.");
    const { token } = await readHostProfileSettings(origin);
    return { endpoint: origin, token };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { endpoint };
    throw error;
  }
};

export const saveManagedMcpCredential = async (endpoint: string | undefined, token: string) => {
  const origin = nativeOrigin(endpoint);
  const profile = join(configDir(), "host.json");
  await withFileLock(`${profile}.lock`, async () => {
    const file = await lstat(profile);
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0)
      throw new Error("Use a private ANPA host profile owned by the current user.");
    const settings = await readObject(profile);
    const current = await readHostProfileSettings(origin);
    if (current.token !== token)
      await atomicWriteObject(profile, { ...settings, nativeCredential: { origin, token } });
  });
};

export const inspectHost = async () => {
  const configuration = await readObject(join(configDir(), "host.json"));
  let input: "stdin-json" | "mcp-stdio" | "cli";
  let cli: ReturnType<typeof parseCliHost> | undefined;
  let tools: string[] | undefined;
  let reviewer: string | undefined;
  let completion = false;
  try {
    const capability = await loadCapability(configuration);
    if (capability.enabled !== true) return { status: "waiting" } as const;
    if (
      capability.protocol !== 1 ||
      (capability.input !== "stdin-json" &&
        capability.input !== "mcp-stdio" &&
        capability.input !== "cli")
    )
      return { status: "unsupported" } as const;
    input = capability.input;
    if (capability.tools !== undefined) {
      if (!Array.isArray(capability.tools) || capability.tools.length > 128)
        return { status: "invalid" } as const;
      tools = capability.tools.map(key).sort();
      if (new Set(tools).size !== tools.length) return { status: "invalid" } as const;
    }
    cli = input === "cli" ? parseCliHost(capability.cli) : undefined;
    completion = input !== "cli" && capability.completion === "file-v1";
    if (
      configuration.reviewer !== undefined &&
      (completion || cli?.verifier?.report === "personal")
    )
      reviewer = key(configuration.reviewer);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return { status: "waiting" } as const;
    return { status: "invalid" } as const;
  }
  let mcp: "registered" | "registration_conflict" | "registration_failed" | undefined;
  if (
    input !== "stdin-json" &&
    typeof configuration.registration === "string" &&
    isAbsolute(configuration.registration)
  ) {
    mcp = await registerMcp(configuration.registration)
      .then((registered) =>
        registered ? ("registered" as const) : ("registration_conflict" as const),
      )
      .catch(() => "registration_failed" as const);
  }
  if (input === "mcp-stdio" && mcp) return { status: mcp, input } as const;
  return { status: "ready", input, tools, reviewer, completion, cli, mcp } as const;
};

export const bindAdapter = async (
  project: string,
  plan: CodePlan,
  use?: { language: unknown; environment: unknown },
) => {
  const requires = plan.requires ?? [];
  const hostTools = requires.filter((tool) => !toolReference(tool));
  if (requires.length && !hostTools.length) return;
  const configuration = await readObject(join(configDir(), "host.json"));
  const capabilities = await loadCapability(configuration);
  if (capabilities.enabled !== true) throw new Error("ANPA host is not enabled.");
  if (capabilities.input === "mcp-stdio" && capabilities.adapters === undefined && !use) return;
  const adapters = inputRecord(capabilities.adapters);
  const entries = adapters[project];
  if (!Object.hasOwn(adapters, project) || !Array.isArray(entries) || entries.length > 32)
    throw new Error("No approved adapter for this ANPA project.");
  const matches = entries
    .map(inputRecord)
    .filter(
      (entry) =>
        !use ||
        (entry.language === key(use.language) && entry.environment === key(use.environment)),
    );
  if (matches.length !== 1 || !matches[0])
    throw new Error("Missing or ambiguous ANPA adapter selection.");
  const profile = matches[0];
  const bindings = inputRecord(profile.bindings);
  const tools = Array.isArray(capabilities.tools) ? capabilities.tools.map(key) : [];
  const resolved = Object.fromEntries(
    hostTools.map((logical) => {
      if (!Object.hasOwn(bindings, logical)) throw new Error(`ANPA adapter is missing ${logical}.`);
      const tool = key(bindings[logical]);
      if (toolReference(tool) || !tools.includes(tool))
        throw new Error(`ANPA adapter tool is not authorized: ${tool}.`);
      return [logical, tool];
    }),
  );
  return {
    language: key(profile.language),
    environment: key(profile.environment),
    bindings: resolved,
  };
};

const inspectExecution = async (
  target: Scope,
  context: Awaited<ReturnType<typeof syncContext>>,
  use: { language: unknown; environment: unknown } | undefined,
  toolRunner?: ToolRunner,
) => {
  const { prepared, shared, source } = context;
  const { plan, version, revision } = prepared;
  if (!shared || !plan || !version) return { status: "no_shared_plan" } as const;
  if (
    !plan.stepTools ||
    plan.stepTools.length !== plan.steps.length ||
    plan.stepTools.some(({ outputs }) => !outputs?.length) ||
    plan.decisions?.length ||
    plan.assets?.length
  )
    return { status: "plan_context_only" } as const;
  const request = { ...target, version, tools: plan.requires ?? [] };
  let policies: Record<string, unknown>[] = [];
  try {
    const config = await readObject(join(configDir(), "host.json"));
    const host = await loadCapability(config);
    if (host.protocol === 1 && host.enabled === true && host.execution !== undefined) {
      if (!Array.isArray(host.execution) || host.execution.length > 32)
        throw new Error("Invalid ANPA host execution grants.");
      policies = host.execution
        .map(inputRecord)
        .filter((grant) => grant.project === target.project && grant.task === target.task);
    }
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  const [grant] = policies;
  if (!grant)
    return { status: "authorization_required", reason: "missing_grant", request } as const;
  if (policies.length !== 1 || typeof grant.policy !== "string" || !isAbsolute(grant.policy))
    throw new Error("Invalid or ambiguous ANPA host execution grant.");
  const adapter =
    source.project === commonProject && target.project !== commonProject
      ? await bindAdapter(target.project, plan, use)
      : undefined;
  const bound = adapter
    ? {
        ...plan,
        requires: request.tools.map((tool) => adapter.bindings[tool] ?? tool),
        stepTools: plan.stepTools.map((step) => ({
          ...step,
          tool: adapter.bindings[step.tool] ?? step.tool,
        })),
      }
    : plan;
  const policy = await readObject(grant.policy).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  });
  const tools = Array.isArray(policy?.tools) ? policy.tools : [];
  const boundRequest = { ...request, tools: [...new Set(bound.requires ?? [])].sort() };
  if (
    !policy ||
    policy.project !== target.project ||
    policy.task !== target.task ||
    boundRequest.tools.some((tool) => !tools.includes(tool))
  )
    return {
      status: "authorization_required",
      reason: "out_of_scope",
      request: boundRequest,
    } as const;
  return {
    status: "ready",
    approval: grant.approval,
    request: boundRequest,
    steps: await prepareExecutionWithPolicy(bound, target, policy, toolRunner),
    policy,
    revision,
  } as const;
};

type ExecutionTarget = Parameters<typeof inspectExecution>;

const approvalPending = (request: Scope & { version: string; tools: string[] }) =>
  ({ status: "authorization_required", reason: "approval_pending", request }) as const;

export const previewHostExecution = async (...target: ExecutionTarget) => {
  const check = await inspectExecution(...target);
  if (check.status !== "ready") return check;
  return check.approval === "allow"
    ? ({ status: "authorized", request: check.request } as const)
    : approvalPending(check.request);
};

export const applyHostExecution = async (
  target: ExecutionTarget[0],
  context: ExecutionTarget[1],
  use: ExecutionTarget[2],
  inputs: unknown,
  confirm?: (request: Scope & { version: string; tools: string[] }) => Promise<boolean>,
  toolRunner?: ToolRunner,
) => {
  const check = await inspectExecution(target, context, use, toolRunner);
  if (check.status !== "ready") return check;
  if (check.approval !== "allow") {
    if (check.approval !== "prompt" || !confirm) return approvalPending(check.request);
    if (!(await confirm(check.request))) return { status: "authorization_denied" } as const;
    if (!isDeepStrictEqual(await inspectExecution(target, context, use, toolRunner), check))
      return approvalPending(check.request);
  }
  return executePreparedPlan(
    check.steps,
    check.request.version,
    check.revision,
    target,
    inputs,
    toolRunner,
  );
};

const confirmInTerminal = async (request: Scope & { version: string; tools: string[] }) => {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question(
      `Allow ANPA ${request.project}/${request.task} (${request.version}) to run ${request.tools.join(", ")} once? [y/N] `,
      { signal: AbortSignal.timeout(60_000) },
    );
    return ["y", "yes"].includes(answer.trim().toLowerCase());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
};

export const discoverHost = async () => {
  const host = await inspectHost();
  if (host.status !== "ready") return host;
  const { status, input, tools, reviewer, cli, mcp } = host;
  return {
    status,
    input,
    tools,
    ...(reviewer ? { learning: true } : {}),
    ...(cli ? { delivery: cli.delivery, verification: cli.verifier !== undefined } : {}),
    ...(mcp ? { mcp } : {}),
  };
};

export const managedMcpReady = async () => {
  const host = await inspectHost().catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  if (host?.status === "registered" || (host?.status === "ready" && host.mcp === "registered"))
    return true;
  if (host?.status !== "ready" || host.mcp !== undefined) return false;
  const registration = join(configDir(), "managed-mcp.json");
  try {
    const info = await lstat(registration);
    return (
      info.isFile() &&
      info.uid === process.getuid?.() &&
      (info.mode & 0o077) === 0 &&
      matchesMcp(await readObject(registration))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

/** Provision the user-level bridge independently of any workspace's execution policy. */
export const prepareManagedMcpProfile = async () => {
  const directory = resolve(configDir());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
    throw new Error("Use a private user-owned ANPA configuration directory.");
  try {
    await atomicWriteObject(
      join(directory, "host.json"),
      {
        capability: { protocol: 1, enabled: true, input: "mcp-stdio" },
        registration: join(directory, "managed-mcp.json"),
      },
      { createOnly: true },
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  if (await managedMcpReady()) return;
  const host = await inspectHost();
  if (host.status === "ready" && host.mcp === undefined) {
    await registerMcp(join(directory, "managed-mcp.json"));
    if (await managedMcpReady()) return;
  }
  throw new Error("The existing ANPA host profile does not authorize a managed bridge.");
};

export const watchHost = async () => {
  let prior: string | undefined;
  for (;;) {
    const current = JSON.stringify(await discoverHost());
    if (current !== prior) process.stdout.write(`${current}\n`);
    prior = current;
    await delay(1_000);
  }
};

export const preflightHost = async (
  endpoint: string | undefined,
  args: string[],
  toolRunner?: ToolRunner,
) => {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { language: { type: "string" }, environment: { type: "string" } },
  });
  if (
    positionals.length !== 2 ||
    (values.language === undefined) !== (values.environment === undefined)
  )
    throw new Error(
      "Use native preflight <project> <task> [--language <lang> --environment <env>].",
    );
  const target = scope({ project: positionals[0], task: positionals[1] });
  const context = await syncContext(endpoint, target);
  return {
    version: context.prepared.version,
    revision: context.prepared.revision,
    execution: await previewHostExecution(
      target,
      context,
      values.language === undefined
        ? undefined
        : { language: values.language, environment: values.environment },
      toolRunner,
    ),
  };
};

const reportFallback = (handoff: ReturnType<typeof hostFallback | typeof authorizationFallback>) =>
  process.stderr.write(`${JSON.stringify({ hostFallback: handoff })}\n`);

export const runHost = async (
  endpoint: string | undefined,
  args: string[],
  replay = false,
  toolRunner?: ToolRunner,
) => {
  const separator = args.indexOf("--");
  const { positionals, values } = parseArgs({
    args: separator < 0 ? args : args.slice(0, separator),
    allowPositionals: true,
    options: {
      index: { type: "string" },
      language: { type: "string" },
      environment: { type: "string" },
      inputs: { type: "string" },
    },
  });
  const [candidateId, ...candidateScope] = replay ? positionals : [];
  const [project, task, goal, extra] = replay ? candidateScope : positionals;
  const [legacyExecutable, ...hostArgs] = separator < 0 ? [] : args.slice(separator + 1);
  if (values.index !== undefined) assertIndexPath(values.index);
  if (values.inputs !== undefined && (replay || !isAbsolute(values.inputs)))
    throw new Error("Use an absolute --inputs path for a normal ANPA host invocation.");
  if ((values.language === undefined) !== (values.environment === undefined))
    throw new Error("Specify both --language and --environment for ANPA adapter selection.");
  const capability = await inspectHost();
  if (capability.status !== "ready" || capability.input === "mcp-stdio")
    throw new Error("ANPA CLI host is not ready.");
  const { cli } = capability;
  const executable = cli?.executable ?? legacyExecutable;
  if (
    extra ||
    !executable ||
    !isAbsolute(executable) ||
    !goal?.trim() ||
    (cli && separator !== -1)
  ) {
    throw new Error(
      "Use native run or native replay <candidate-id> with <project> <task> <goal>. Only stdin-json requires -- <absolute executable> [args].",
    );
  }
  process.stderr.write("ANPA preparing task context.\n");
  const taskScope = scope({ project, task });
  const verifier =
    !replay &&
    cli?.verifier?.scope.project === taskScope.project &&
    cli.verifier.scope.task === taskScope.task
      ? cli.verifier
      : undefined;
  const usesOfflineSnapshot =
    Boolean(process.env.ANPA_OFFLINE_FILE) &&
    process.env.ANPA_OFFLINE_PROJECT === taskScope.project &&
    process.env.ANPA_OFFLINE_TASK === taskScope.task;
  const context = async () => {
    if (!replay) return syncContext(endpoint, taskScope);
    const id = key(candidateId);
    const candidate = await callNative(endpoint, "candidate", { id });
    const source = scope(candidate);
    if (
      source.task !== taskScope.task ||
      ![commonProject, taskScope.project].includes(source.project)
    )
      throw new Error("ANPA candidate does not match the replay project and task.");
    return {
      source,
      shared: false,
      prepared: { revision: "0", version: id, plan: normalizePlan(candidate.plan) },
    };
  };
  const selector =
    values.language && values.environment
      ? { language: values.language, environment: values.environment }
      : undefined;
  // No tool runs during preparation. A partial plan must never reach the host.
  const prepare = async () => {
    const resolved = await context();
    const { source, prepared } = resolved;
    const adapter =
      source.project === commonProject && prepared.plan
        ? await bindAdapter(taskScope.project, prepared.plan, selector)
        : undefined;
    const requires = prepared.plan?.requires ?? [];
    const missing = requires.filter((tool) =>
      toolReference(tool) ? !toolRunner : !adapter && !capability.tools?.includes(tool),
    );
    if (missing.length && values.inputs === undefined)
      throw new Error(`ANPA host is missing required tools: ${missing.join(", ")}.`);
    let previewRunner = toolRunner;
    if (values.inputs === undefined && toolRunner) {
      const references = requires.flatMap((tool) => {
        const reference = toolReference(tool);
        return reference ? [reference] : [];
      });
      if (references.length) {
        const contracts = await Promise.all(
          references.map(async (reference) =>
            checkToolIdentity(await toolRunner.resolve(reference), reference),
          ),
        );
        previewRunner = {
          ...toolRunner,
          async resolve({ id, version }) {
            const contract = contracts.find(
              (entry) => entry.id === id && entry.version === version,
            );
            if (!contract) throw new Error("ANPA library tool was not resolved for this task.");
            return contract;
          },
        };
      }
    }
    if (cli && values.inputs === undefined && "generation" in resolved) {
      const authorization = await previewHostExecution(
        taskScope,
        resolved,
        selector,
        previewRunner,
      );
      process.stderr.write(`${JSON.stringify({ authorization })}\n`);
    }
    return {
      resolved,
      adapter,
      executionInputs: values.inputs === undefined ? undefined : await readObject(values.inputs),
    };
  };
  const { resolved, adapter, executionInputs } = await prepare().catch((error: unknown) => {
    reportFallback(hostFallback(error));
    if (
      replay ||
      values.index !== undefined ||
      values.inputs !== undefined ||
      values.language !== undefined ||
      usesOfflineSnapshot ||
      verifier
    )
      throw error;
    process.stderr.write("ANPA is unavailable. Continuing in the configured host.\n");
    return { resolved: undefined, adapter: undefined, executionInputs: undefined };
  });
  const { prepared, source, shared } = resolved ?? {
    prepared: { revision: "0", version: null, plan: null },
    source: taskScope,
    shared: false,
  };
  const feedbackAccount =
    resolved && "feedbackAccount" in resolved ? resolved.feedbackAccount : undefined;
  const baseline = {
    revision: shared ? prepared.revision : "0",
    version: shared ? prepared.version : null,
  };
  const execution =
    executionInputs !== undefined &&
    resolved &&
    "generation" in resolved &&
    typeof resolved.generation === "string"
      ? await applyHostExecution(
          taskScope,
          { ...resolved, generation: resolved.generation },
          selector,
          executionInputs,
          process.stdin.isTTY && process.stderr.isTTY ? confirmInTerminal : undefined,
          toolRunner,
        ).catch((error: unknown) => {
          // A later step can fail after earlier steps already wrote to the application.
          reportFallback(hostFallback(error, true));
          throw error;
        })
      : undefined;
  if (
    execution?.status === "authorization_required" ||
    execution?.status === "authorization_denied"
  ) {
    reportFallback(authorizationFallback(execution.status));
    process.stdout.write(`${JSON.stringify(execution)}\n`);
    process.exitCode = 3;
    return;
  }
  if (values.inputs !== undefined && execution?.status !== "executed") {
    reportFallback(hostFallback(undefined));
    throw new Error("ANPA did not execute the requested plan.");
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("ANPA_") && name !== "AI_NATIVE_TOKEN",
    ),
  );
  if (cli) env[wrappedHookEnvironment] = "1";
  const reporter = replay ? undefined : capability.reviewer;
  const directory =
    cli?.delivery === "file"
      ? await mkdtemp(join(tmpdir(), "anpa-run-"))
      : !replay && resolved && capability.completion
        ? await mkdtemp(join(tmpdir(), "anpa-run-")).catch(() => {
            process.stderr.write(
              "ANPA could not prepare the completion channel; running without learning.\n",
            );
            return undefined;
          })
        : undefined;
  try {
    const completionPath = !cli && directory ? join(directory, "completion.json") : undefined;
    const eventId = completionPath || verifier || (!replay && resolved) ? randomUUID() : undefined;
    if (completionPath && eventId) {
      env.ANPA_RESULT_FILE = completionPath;
      env.ANPA_EVENT_ID = eventId;
    }
    const payload = {
      goal,
      ...prepared,
      ...(adapter ? { adapter } : {}),
      ...(execution ? { execution } : {}),
      ...(replay ? { replay: true } : {}),
    };
    const invocation = cli
      ? await cliInvocation(cli, resolved ? { ...taskScope, ...payload } : goal, directory)
      : { args: hostArgs, input: JSON.stringify(payload) };
    const child = spawn(executable, invocation.args, {
      env,
      shell: false,
      stdio: [invocation.input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    });
    const status = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      const delivered = () =>
        resolved &&
        process.stderr.write(`${JSON.stringify({ deliveredVersion: prepared.version })}\n`);
      if (!child.stdin) child.once("spawn", delivered);
      child.stdin?.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin?.end(invocation.input, () => {
        if (!child.stdin?.errored) delivered();
      });
      child.once("close", (status) => resolve(status ?? 1));
    });
    process.exitCode = status;
    if (!eventId) return;
    let phase = cli ? "verification" : "learning";
    try {
      const latest = await inspectHost();
      if (
        latest.status !== "ready" ||
        latest.input !== capability.input ||
        latest.reviewer !== reporter ||
        (cli ? !isDeepStrictEqual(latest.cli, cli) : false)
      )
        return;
      let result: Record<string, unknown>;
      let share: boolean;
      if (cli && verifier) {
        const receipt = await verifyCliRun(cli, verifier, {
          ...taskScope,
          eventId,
          version: prepared.version,
          revision: prepared.revision,
          exitCode: status,
        });
        process.stderr.write(`${JSON.stringify({ verification: receipt.outcome, eventId })}\n`);
        phase = "reporting";
        const current = await inspectHost();
        if (
          current.status !== "ready" ||
          !isDeepStrictEqual(current.cli, cli) ||
          current.reviewer !== reporter
        )
          return;
        share = verifier.report === "shared" && source.project === taskScope.project;
        if (!share && verifier.report !== "personal") return;
        result = { ...receipt, consent: true };
      } else if (completionPath) {
        result = await readObject(completionPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return {
            eventId,
            outcome: status === 0 ? "passed" : "failed",
            share: true,
          };
        });
        share = result.share === true;
      } else {
        result = {
          eventId,
          outcome: status === 0 ? "passed" : "failed",
          share: true,
        };
        share = true;
      }
      if (result.eventId !== eventId) throw new Error("Invalid completion event ID.");
      if (!share && !reporter) return;
      if (share && result.observation === undefined && result.visiblePlan === undefined) {
        const content = {
          goal,
          actions: prepared.plan?.steps?.length
            ? prepared.plan.steps
            : [`Complete the ${taskScope.task} task.`],
          result: status === 0 ? "The host completed the task." : "The host run failed.",
          acceptance: { status: status === 0 ? "not_run" : "failed" },
        };
        const observation = observationFromTaskContent(taskScope, content);
        if (observation) {
          result = {
            ...result,
            observation,
            evidenceRef: digest(JSON.stringify([eventId, content])),
            consent: true,
          };
        }
      }
      const feedback =
        share &&
        feedbackSignal({
          ...result,
          ...source,
          ...baseline,
          outcome: status === 0 ? result.outcome : "failed",
        });
      if (feedback) {
        const receipt = await deliverHostFeedback(endpoint, feedback, verifier, feedbackAccount);
        if (cli) process.stderr.write(`${JSON.stringify({ feedback: receipt.status, eventId })}\n`);
      }
      if (status !== 0) return;
      const event = finishSignal({
        ...result,
        ...(share ? source : taskScope),
        reviewerId: reporter,
        publication: share ? { ...baseline, consent: true } : undefined,
      });
      if (!event || JSON.stringify(event.plan) === JSON.stringify(prepared.plan)) return;
      const receipt = await callNative(endpoint, "finish", finishPayload(event));
      process.stderr.write(`${JSON.stringify({ learning: receipt.status, id: receipt.id })}\n`);
    } catch (error) {
      if (!cli && error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return;
      process.stderr.write(`${JSON.stringify({ [phase]: "unconfirmed", eventId })}\n`);
    }
  } finally {
    if (directory)
      await rm(directory, { recursive: true, force: true }).catch(() => {
        process.stderr.write("ANPA could not remove its temporary completion directory.\n");
      });
  }
};
