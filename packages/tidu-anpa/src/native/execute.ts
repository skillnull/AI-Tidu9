import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { readObject } from "./files.js";
import type { Scope } from "./network.js";
import { type CodePlan, inputRecord, key } from "./plan.js";
import {
  checkToolFields,
  checkToolIdentity,
  matchesToolField,
  type ToolFieldType,
  type ToolReference,
  type ToolRunner,
  toolFields,
  toolReference,
} from "./tool-reference.js";

const limit = 32_768;
const stepTimeout = 10_000;
const concurrentLimit = 4;
let activeExecutions = 0;

export class ToolAdapterNotStartedError extends Error {
  constructor() {
    super("ANPA tool adapter could not start.");
  }
}

export const invokeToolAdapter = (executable: string, operation: unknown) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const body = JSON.stringify(operation);
    if (Buffer.byteLength(body) > limit) {
      reject(new Error("ANPA step input exceeds the byte limit."));
      return;
    }
    let spawned = false;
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
          if (!spawned && ["ENOENT", "ENOTDIR", "EACCES", "ENOEXEC"].includes(String(error.code))) {
            reject(new ToolAdapterNotStartedError());
            return;
          }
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
    child.once("spawn", () => {
      spawned = true;
    });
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
  toolRunner?: ToolRunner,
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
    toolRunner,
  );
};

const schemaMatches = (names: readonly string[] = [], fields: Record<string, ToolFieldType>) =>
  names.length === Object.keys(fields).length && names.every((name) => Object.hasOwn(fields, name));

type ResolvedTool = {
  reference: ToolReference;
  inputs: Record<string, ToolFieldType>;
  outputs: Record<string, ToolFieldType>;
};

export const prepareExecutionWithPolicy = async (
  plan: CodePlan,
  target: Scope,
  policy: Record<string, unknown>,
  toolRunner?: ToolRunner,
) => {
  if (policy.project !== target.project || policy.task !== target.task)
    throw new Error("The local ANPA execution policy does not authorize this project and task.");
  const { executable } = policy;
  if (executable !== undefined && (typeof executable !== "string" || !isAbsolute(executable)))
    throw new Error("The local ANPA policy must name an absolute adapter executable.");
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

  const referencedTools = [
    ...new Set([...(plan.requires ?? []), ...steps.map(({ tool }) => tool)]),
  ].flatMap((name) => {
    const reference = toolReference(name);
    return reference ? [{ name, reference }] : [];
  });
  if (referencedTools.length && !toolRunner)
    throw new Error("ANPA library tool execution is unavailable.");
  if (executable === undefined && steps.some(({ tool }) => !toolReference(tool)))
    throw new Error("The local ANPA policy must name an absolute adapter executable.");

  const libraryTools = new Map<string, ResolvedTool>();
  if (toolRunner) {
    const resolved = await Promise.all(
      referencedTools.map(async ({ name, reference }) => {
        const tool = checkToolIdentity(await toolRunner.resolve(reference), reference);
        return [
          name,
          { reference, inputs: toolFields(tool.inputs), outputs: toolFields(tool.outputs) },
        ] as const;
      }),
    );
    for (const [name, tool] of resolved) libraryTools.set(name, tool);
  }
  return steps.map((binding) => {
    const library = libraryTools.get(binding.tool);
    if (
      library &&
      (!schemaMatches(binding.inputs, library.inputs) ||
        !schemaMatches(binding.outputs, library.outputs))
    )
      throw new Error("ANPA workflow step fields do not match the published tool contract.");
    return { binding, library, executable };
  });
};

export const executePreparedPlan = async (
  steps: Awaited<ReturnType<typeof prepareExecutionWithPolicy>>,
  version: string,
  revision: string,
  target: Scope,
  inputs: unknown,
  toolRunner?: ToolRunner,
) => {
  const initial = inputRecord(inputs);
  if (Buffer.byteLength(JSON.stringify(initial)) > limit)
    throw new Error("ANPA execution input exceeds the byte limit.");
  const fields = new Map(Object.entries(initial));
  const available = new Set([...fields.keys()].map(key));
  const declaredTypes = new Map<string, ToolFieldType>();
  for (const {
    binding: { inputs, outputs },
    library,
  } of steps) {
    if (inputs?.some((name) => !available.has(name)))
      throw new Error("ANPA tool input is absent or declared by a later step.");
    if (library) {
      for (const [name, type] of Object.entries(library.inputs)) {
        const previousType = declaredTypes.get(name);
        if (
          (fields.has(name) && !matchesToolField(fields.get(name), type)) ||
          (previousType !== undefined &&
            previousType !== type &&
            !(previousType === "integer" && type === "number"))
        )
          throw new Error("ANPA workflow input does not match the published tool contract.");
      }
    }
    for (const name of outputs ?? []) {
      if (available.has(name))
        throw new Error("ANPA tool outputs must not overwrite input fields.");
      available.add(name);
      const type = library?.outputs[name];
      if (type !== undefined) declaredTypes.set(name, type);
    }
  }
  const runId = randomUUID();
  const outputs = new Map<string, unknown>();
  if (activeExecutions >= concurrentLimit) throw new Error("ANPA local execution is busy.");
  activeExecutions++;
  try {
    for (const { binding, library, executable } of steps) {
      const names = binding.outputs ?? [];
      const stepInputs = Object.fromEntries(
        (binding.inputs ?? []).map((name) => [name, fields.get(name)]),
      );
      let result: Record<string, unknown>;
      if (library) {
        if (!toolRunner) throw new Error("ANPA library tool execution is unavailable.");
        checkToolFields(stepInputs, library.inputs);
        const response = checkToolIdentity(
          await toolRunner.call(library.reference, stepInputs),
          library.reference,
        );
        result = checkToolFields(response.outputs, library.outputs);
      } else {
        if (!executable)
          throw new Error("The local ANPA policy must name an absolute adapter executable.");
        result = await invokeToolAdapter(executable, {
          runId,
          version,
          project: target.project,
          task: target.task,
          step: binding.step,
          tool: binding.tool,
          inputs: stepInputs,
        });
      }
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

export const executeWithPolicy = async (
  plan: CodePlan,
  version: string,
  revision: string,
  target: Scope,
  policy: Record<string, unknown>,
  inputs: unknown,
  toolRunner?: ToolRunner,
) =>
  executePreparedPlan(
    await prepareExecutionWithPolicy(plan, target, policy, toolRunner),
    version,
    revision,
    target,
    inputs,
    toolRunner,
  );
