import { isAbsolute } from "node:path";
import { executeWithPolicy, prepareExecutionWithPolicy } from "./execute.js";
import { readObject } from "./files.js";
import type { Scope } from "./network.js";
import {
  type CodePlan,
  checksum,
  inputRecord,
  key,
  NativeRequestError,
  revisionString,
} from "./plan.js";
import { type ToolRunner, toolReference } from "./tool-reference.js";

type Principal = { tenant: string; user: string };
type VerifiedPlan = { plan: CodePlan; version: string; revision: string };
type Mode = "remote-prepare" | "remote-execute";

const unavailable = () => new NativeRequestError(404, "ANPA remote capability is unavailable.");

const names = (value: unknown, limit: number) => {
  if (!Array.isArray(value) || value.length > limit)
    throw new Error("Invalid remote execution list.");
  const result = value.map(key);
  if (new Set(result).size !== result.length) throw new Error("Duplicate remote execution entry.");
  return result;
};

export const remoteExecution = async (
  policyPath: string | undefined,
  actor: Principal,
  target: Scope,
  mode: Mode,
  input: Record<string, unknown>,
  load: () => Promise<VerifiedPlan>,
  toolRunner?: ToolRunner,
) => {
  if (policyPath === undefined) throw unavailable();
  if (!isAbsolute(policyPath)) throw new Error("Use an absolute remote execution policy path.");
  const policy = await readObject(policyPath, 65_536);
  if (!Object.hasOwn(policy, actor.tenant)) throw unavailable();
  const entries = policy[actor.tenant];
  if (!Array.isArray(entries) || entries.length > 128)
    throw new Error("Invalid remote execution policy.");
  const matches = entries
    .map(inputRecord)
    .filter((entry) => entry.project === target.project && entry.task === target.task);
  if (matches.length > 1) throw new Error("Ambiguous remote execution scope.");
  const entry = matches[0];
  if (entry?.readOnly !== true || !names(entry.members, 256).includes(actor.user))
    throw unavailable();
  const executable = entry.executable;
  if (executable !== undefined && (typeof executable !== "string" || !isAbsolute(executable)))
    throw new Error("Invalid remote adapter executable.");
  const tools = names(entry.tools, 32);
  const allowedInputs = names(entry.inputs, 32);
  const allowedOutputs = names(entry.outputs, 32);
  const pinned = await load();
  const { version, revision, plan } = pinned;
  const policyForPlan = { ...target, executable, tools };
  if (mode === "remote-prepare") {
    if (executable === undefined || plan.requires?.some((tool) => toolReference(tool)))
      await prepareExecutionWithPolicy(plan, target, policyForPlan, toolRunner);
    return { status: "remote_ready", version, revision };
  }
  if (checksum(input.version) !== version || revisionString(input.revision) !== revision)
    throw new NativeRequestError(409, "ANPA remote release changed; prepare the task again.");
  const inputs = inputRecord(input.executionInputs);
  if (Object.keys(inputs).some((name) => !allowedInputs.includes(name)))
    throw new NativeRequestError(400, "ANPA remote input is not approved.");
  const result = await executeWithPolicy(
    plan,
    version,
    revision,
    target,
    policyForPlan,
    inputs,
    toolRunner,
  ).catch(() => {
    throw new NativeRequestError(422, "ANPA remote execution failed.");
  });
  const outputs = Object.fromEntries(
    allowedOutputs
      .filter((name) => Object.hasOwn(result.outputs, name))
      .map((name) => [name, result.outputs[name]]),
  );
  return { status: result.status, runId: result.runId, version, revision, outputs };
};
