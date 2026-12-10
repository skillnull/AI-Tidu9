import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { readObject } from "./files.js";
import type { Scope } from "./network.js";
import { type CodePlan, inputRecord, key } from "./plan.js";

const limit = 32_768;
const stepTimeout = 10_000;
const concurrentLimit = 4;
let activeExecutions = 0;

const invoke = (executable: string, operation: unknown) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const body = JSON.stringify(operation);
    if (Buffer.byteLength(body) > limit) {
      reject(new Error("ANPA step input exceeds the byte limit."));
      return;
    }
    const child = execFile(
      executable,
      [],
      {
        cwd: "/",
        env: { PATH: process.env.PATH, LANG: process.env.LANG },
        timeout: stepTimeout,
        killSignal: "SIGKILL",
        maxBuffer: limit,
      },
      (error, stdout) => {
        if (error) {
          reject(new Error("ANPA tool execution failed; inspect local effects before retrying."));
          return;
        }
        try {
          resolve(inputRecord(JSON.parse(stdout)));
        } catch {
          reject(new Error("Invalid ANPA tool response."));
        }
      },
    );
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(new Error("ANPA tool input failed."));
    });
    child.stdin?.end(body);
  });

export const executePlan = async (
  plan: CodePlan,
  version: string,
  revision: string,
  target: Scope,
  policyPath: string,
  inputPath: string,
) => {
  if (!isAbsolute(policyPath) || !isAbsolute(inputPath))
    throw new Error("Use absolute local policy and input paths.");
  const policy = await readObject(policyPath);
  return executeWithPolicy(
    plan,
    version,
    revision,
    target,
    policy,
    await readObject(inputPath, limit),
  );
};

export const executeWithPolicy = async (
  plan: CodePlan,
  version: string,
  revision: string,
  target: Scope,
  policy: Record<string, unknown>,
  inputs: unknown,
) => {
  if (policy.project !== target.project || policy.task !== target.task)
    throw new Error("The local ANPA execution policy does not authorize this project and task.");
  if (typeof policy.executable !== "string" || !isAbsolute(policy.executable))
    throw new Error("The local ANPA policy must name an absolute adapter executable.");
  const executable = policy.executable;
  if (!Array.isArray(policy.tools) || policy.tools.length > 32)
    throw new Error("Invalid local ANPA tool policy.");
  const authorized = new Set(policy.tools.map(key));
  const steps = plan.stepTools;
  if (
    !steps ||
    steps.length !== plan.steps.length ||
    plan.assets?.length ||
    plan.decisions?.length ||
    plan.requires?.some((tool) => !authorized.has(tool)) ||
    steps.some(({ tool, outputs }) => !authorized.has(tool) || !outputs?.length)
  )
    throw new Error("ANPA execution requires straight-line steps with approved tools and outputs.");
  const initial = inputRecord(inputs);
  if (Buffer.byteLength(JSON.stringify(initial)) > limit)
    throw new Error("ANPA execution input exceeds the byte limit.");
  const fields = new Map(Object.entries(initial));
  const available = new Set([...fields.keys()].map(key));
  for (const { inputs, outputs } of steps) {
    if (inputs?.some((name) => !available.has(name)))
      throw new Error("ANPA tool input is absent or declared by a later step.");
    for (const name of outputs ?? []) {
      if (available.has(name))
        throw new Error("ANPA tool outputs must not overwrite input fields.");
      available.add(name);
    }
  }
  const runId = randomUUID();
  const outputs = new Map<string, unknown>();
  if (activeExecutions >= concurrentLimit) throw new Error("ANPA local execution is busy.");
  activeExecutions++;
  try {
    for (const binding of steps) {
      const names = binding.outputs ?? [];
      const result = await invoke(executable, {
        runId,
        version,
        project: target.project,
        task: target.task,
        step: binding.step,
        tool: binding.tool,
        inputs: Object.fromEntries((binding.inputs ?? []).map((name) => [name, fields.get(name)])),
      });
      if (
        Object.keys(result).length !== names.length ||
        names.some((name) => !Object.hasOwn(result, name))
      )
        throw new Error("ANPA tool outputs do not match the step contract.");
      for (const name of names) {
        fields.set(name, result[name]);
        outputs.set(name, result[name]);
      }
      if (Buffer.byteLength(JSON.stringify(Object.fromEntries(fields))) > limit)
        throw new Error("ANPA execution state exceeds the byte limit.");
    }
    return {
      status: "executed" as const,
      runId,
      revision,
      version,
      outputs: Object.fromEntries(outputs),
    };
  } finally {
    activeExecutions--;
  }
};
