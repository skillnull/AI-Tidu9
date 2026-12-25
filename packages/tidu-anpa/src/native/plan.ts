import { createHash } from "node:crypto";
import { record } from "../client.js";

export class NativeRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const inputRecord = (value: unknown) => {
  try {
    return record(value);
  } catch {
    throw new NativeRequestError(400, "Expected a JSON object.");
  }
};

export const digest = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

export const checksum = (value: unknown) => {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value))
    throw new NativeRequestError(400, "Expected a SHA-256 digest.");
  return value;
};

export const key = (value: unknown) => {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/u.test(value)) {
    throw new NativeRequestError(400, "Expected a lowercase identifier of up to 80 characters.");
  }
  return value;
};

export const commonProject = "@common";
const projectAliases = new Map([["ai-tidu9", "jf-anpa"]]);

/** Normalize workspace project names before identifier checks. */
export const canonicalProject = (value: unknown) => {
  if (value === commonProject) return commonProject;
  if (typeof value !== "string")
    throw new NativeRequestError(400, "Expected a lowercase identifier of up to 80 characters.");
  const lowered = value.trim().toLowerCase();
  return key(projectAliases.get(lowered) ?? lowered);
};

export const canonicalTask = (value: unknown) => {
  if (typeof value !== "string")
    throw new NativeRequestError(400, "Expected a lowercase identifier of up to 80 characters.");
  return key(value.trim().toLowerCase());
};

export const coversScope = (
  scopes: readonly { project: string; task: string }[] | undefined,
  target: { project: string; task: string },
) =>
  Boolean(
    scopes?.some(
      (item) =>
        (item.project === target.project || item.project === "*") &&
        (item.task === target.task || item.task === "*"),
    ),
  );

const text = (value: unknown) => {
  if (typeof value !== "string" || !value.trim() || value.length > 500) {
    throw new NativeRequestError(400, "Expected nonempty text of up to 500 characters.");
  }
  return value.trim();
};

const list = <Entry>(value: unknown, decode: (entry: unknown) => Entry) => {
  if (!Array.isArray(value) || !value.length || value.length > 12) {
    throw new NativeRequestError(400, "Expected 1 to 12 items.");
  }
  return value.map(decode);
};

const optionalList = <Entry>(value: unknown, decode: (entry: unknown) => Entry) =>
  value === undefined || (Array.isArray(value) && value.length === 0) ? [] : list(value, decode);

const distinct = (values: string[], label: string) => {
  if (new Set(values).size !== values.length)
    throw new NativeRequestError(400, `Duplicate ${label} ID.`);
  return values;
};

export const artifactReference = (value: unknown) => {
  const asset = inputRecord(value);
  const id = key(asset.id);
  const sha256 = checksum(asset.sha256);
  if (asset.store === "blob") return { id, store: "blob" as const, sha256 };
  if (asset.store !== undefined && asset.store !== "file")
    throw new NativeRequestError(400, "Unsupported ANPA asset store.");
  const path = asset.path;
  if (
    typeof path !== "string" ||
    path.length > 240 ||
    !path.split("/").every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u.test(part))
  )
    throw new NativeRequestError(400, "Expected a safe relative ANPA asset path.");
  return { id, store: "file" as const, path, sha256 };
};

export const unassignedReviewer = "anpa-pending-review";
export type DraftBlock = "evidence_pending" | "awaiting_verifier" | "baseline_missing";
export const isDraftBlock = (value: unknown): value is DraftBlock =>
  value === "evidence_pending" || value === "awaiting_verifier" || value === "baseline_missing";

export const verificationBlockers = [
  "policy_missing",
  "policy_mismatch",
  "evidence_pending",
  "execution_failed",
  "comparison_failed",
  "acceptance_failed",
  "baseline_changed",
  "publication_blocked",
  "publication_rejected",
] as const;
export const verificationStages = ["claimed", "replaying", "checking", "recording"] as const;
export const isVerificationBlocker = (
  value: unknown,
): value is (typeof verificationBlockers)[number] =>
  verificationBlockers.some((status) => status === value);
export const isVerificationStage = (value: unknown): value is (typeof verificationStages)[number] =>
  verificationStages.some((stage) => stage === value);

export const scope = (input: Record<string, unknown>) => ({
  project: canonicalProject(input.project),
  task: canonicalTask(input.task),
});

export const configuredScopes = (input: Record<string, unknown>) => {
  if (input.projects === undefined) {
    if (input.task === "*" || input.project === "*") {
      return [
        {
          project: input.project === "*" ? "*" : canonicalProject(input.project),
          task: input.task === "*" ? "*" : canonicalTask(input.task),
        },
      ];
    }
    return [scope(input)];
  }
  if (
    input.project !== undefined ||
    !Array.isArray(input.projects) ||
    !input.projects.length ||
    input.projects.length > 128
  )
    throw new Error("Expected either project or an explicit list of projects.");
  const task = input.task === "*" ? "*" : canonicalTask(input.task);
  return distinct(
    input.projects.map((project) => (project === "*" ? "*" : canonicalProject(project))),
    "project",
  ).map((project) => ({
    project,
    task,
  }));
};

const acceptsWholeStep = (value: unknown, count: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= count;

export const normalizePlan = (value: unknown) => {
  const plan = inputRecord(value);
  const acceptance = distinct(list(plan.acceptance, key), "check");
  const steps = list(plan.steps, text);
  const decisions = optionalList(plan.decisions, (value) => {
    const decision = inputRecord(value);
    return { when: text(decision.when), action: text(decision.action) };
  });
  const stepTools = optionalList(plan.stepTools, (value) => {
    const binding = inputRecord(value);
    if (!acceptsWholeStep(binding.step, steps.length))
      throw new NativeRequestError(400, "Expected a tool binding to an existing step number.");
    const inputs = distinct(optionalList(binding.inputs, key), "tool input");
    const outputs = distinct(optionalList(binding.outputs, key), "tool output");
    return {
      step: binding.step,
      tool: key(binding.tool),
      ...(inputs.length ? { inputs } : {}),
      ...(outputs.length ? { outputs } : {}),
    };
  });
  distinct(
    stepTools.map(({ step }) => String(step)),
    "step binding",
  );
  stepTools.sort((left, right) => left.step - right.step);
  const operation = plan.operation === undefined ? undefined : key(plan.operation);
  const scenario = plan.scenario === undefined ? undefined : key(plan.scenario);
  const targetInput =
    plan.targetInput === undefined || plan.targetInput === null
      ? plan.targetInput
      : key(plan.targetInput);
  const resourcesInput = plan.resourcesInput === undefined ? undefined : key(plan.resourcesInput);
  const contextInputs = [targetInput, resourcesInput].filter((name) => typeof name === "string");
  if (
    new Set(contextInputs).size !== contextInputs.length ||
    contextInputs.some(
      (name) =>
        !stepTools.some(({ inputs }) => inputs?.includes(name)) ||
        stepTools.some(({ outputs }) => outputs?.includes(name)),
    )
  )
    throw new NativeRequestError(
      400,
      "Expected ANPA target input and resource input bindings consumed by workflow steps.",
    );
  const declared = distinct(optionalList(plan.requires, key), "tool");
  const requires = [...new Set([...declared, ...stepTools.map(({ tool }) => tool)])].sort();
  if (requires.length > 12) throw new NativeRequestError(400, "Too many required tools.");
  const assets = optionalList(plan.assets, artifactReference);
  distinct(
    assets.map((asset) => asset.id),
    "asset",
  );
  assets.sort((left, right) => (left.id > right.id ? 1 : -1));
  return {
    appliesWhen: text(plan.appliesWhen),
    excludesWhen: text(plan.excludesWhen),
    steps,
    checkpoints: list(plan.checkpoints, text),
    stopWhen: text(plan.stopWhen),
    acceptance,
    ...(decisions.length ? { decisions } : {}),
    ...(requires.length ? { requires } : {}),
    ...(operation === undefined ? {} : { operation }),
    ...(scenario === undefined ? {} : { scenario }),
    ...(targetInput === undefined ? {} : { targetInput }),
    ...(resourcesInput === undefined ? {} : { resourcesInput }),
    ...(stepTools.length ? { stepTools } : {}),
    ...(assets.length ? { assets } : {}),
  };
};

export type CodePlan = ReturnType<typeof normalizePlan>;

const planText = (value: string) => value.trim().replace(/\s+/gu, " ").toLowerCase();
const sortedText = (values: readonly string[]) => [...values].map(planText).sort();
const toolContract = (plan: CodePlan) =>
  JSON.stringify({
    requires: [...(plan.requires ?? [])].sort(),
    stepTools: (plan.stepTools ?? [])
      .map(({ tool, inputs, outputs }) => ({
        tool,
        inputs: [...(inputs ?? [])].sort(),
        outputs: [...(outputs ?? [])].sort(),
      }))
      .sort((left, right) => (left.tool < right.tool ? -1 : left.tool > right.tool ? 1 : 0)),
    operation: plan.operation,
    scenario: plan.scenario,
    targetInput: plan.targetInput,
    resourcesInput: plan.resourcesInput,
  });

export const samePlanBody = (left: CodePlan, right: CodePlan) =>
  JSON.stringify(left) === JSON.stringify(right);

export const samePlanEffect = (left: CodePlan, right: CodePlan) =>
  planText(left.appliesWhen) === planText(right.appliesWhen) &&
  planText(left.excludesWhen) === planText(right.excludesWhen) &&
  planText(left.stopWhen) === planText(right.stopWhen) &&
  JSON.stringify(sortedText(left.acceptance)) === JSON.stringify(sortedText(right.acceptance)) &&
  JSON.stringify(sortedText(left.checkpoints)) === JSON.stringify(sortedText(right.checkpoints)) &&
  JSON.stringify(sortedText(left.steps)) === JSON.stringify(sortedText(right.steps)) &&
  toolContract(left) === toolContract(right);

export const planOptimizes = (current: CodePlan, incoming: CodePlan) => {
  if (samePlanBody(current, incoming)) return false;
  if (!current.acceptance.every((name) => incoming.acceptance.includes(name))) return false;
  const currentTools = current.requires ?? [];
  const incomingTools = incoming.requires ?? [];
  if (incomingTools.some((tool) => !currentTools.includes(tool))) return false;
  const preciseApplies =
    planText(incoming.appliesWhen) !== planText(current.appliesWhen) &&
    planText(incoming.appliesWhen).includes(planText(current.appliesWhen));
  if (planText(incoming.appliesWhen) !== planText(current.appliesWhen) && !preciseApplies)
    return false;
  const clearerExcludes =
    planText(incoming.excludesWhen) !== planText(current.excludesWhen) &&
    planText(incoming.excludesWhen).includes(planText(current.excludesWhen));
  if (planText(incoming.excludesWhen) !== planText(current.excludesWhen) && !clearerExcludes)
    return false;
  return (
    incoming.steps.length < current.steps.length ||
    incomingTools.length < currentTools.length ||
    incoming.acceptance.length > current.acceptance.length ||
    preciseApplies ||
    clearerExcludes ||
    planText(incoming.stopWhen).length > planText(current.stopWhen).length
  );
};

export const distillObservation = (value: unknown) => {
  const observation = inputRecord(value);
  const actions = list(observation.actions, (value) => {
    const action = inputRecord(value);
    return {
      step: text(action.step),
      tool: action.tool === undefined ? undefined : key(action.tool),
      inputs: action.inputs,
      outputs: action.outputs,
    };
  });
  return {
    ...observation,
    steps: actions.map(({ step }) => step),
    requires: undefined,
    stepTools: actions.flatMap(({ tool, inputs, outputs }, index) => {
      if (tool) return [{ step: index + 1, tool, inputs, outputs }];
      if (inputs !== undefined || outputs !== undefined)
        throw new NativeRequestError(
          400,
          "Tool input and output contracts require a logical tool.",
        );
      return [];
    }),
  };
};

const clipPlanText = (value: string) => value.trim().slice(0, 500);

/** Distill a reusable observation from a completed task summary. */
export const observationFromTaskContent = (
  target: { task: string },
  content: {
    goal: string;
    actions: string[];
    result: string;
    acceptance: { status: string };
  },
) => {
  if (content.acceptance.status === "failed" || content.actions.length === 0) return;
  const steps = content.actions.map(clipPlanText).filter(Boolean);
  if (!steps.length) return;
  return {
    operation: target.task,
    scenario: target.task,
    targetInput: null,
    appliesWhen: clipPlanText(content.goal),
    excludesWhen: "The requested result was not produced.",
    steps,
    checkpoints: [clipPlanText(content.result)],
    stopWhen: "The requested result is missing or the run failed.",
    acceptance: ["task-accepted"],
    actions: steps.map((step) => ({ step })),
  };
};

export const revisionString = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{1,20}$/u.test(value))
    throw new NativeRequestError(400, "Expected an ANPA revision string.");
  return value;
};

export const preparedPlan = (value: unknown) => {
  const plan = inputRecord(value);
  const revision = revisionString(plan.revision);
  if (plan.version === null && plan.plan === null) return { revision, version: null, plan: null };
  return {
    revision,
    version: checksum(plan.version),
    plan: normalizePlan(plan.plan),
  };
};

const acceptanceEvidence = (value: unknown, checks: string[]) => {
  const evidence = inputRecord(value);
  if (
    Object.keys(evidence).length !== checks.length ||
    !checks.every((check) => Object.hasOwn(evidence, check))
  )
    throw new NativeRequestError(
      400,
      "Expected evidence references for all named acceptance checks.",
    );
  return Object.fromEntries(checks.map((check) => [check, key(evidence[check])]));
};

export const signal = (input: Record<string, unknown>) => {
  if (input.consent !== true)
    throw new NativeRequestError(400, "Explicit learning consent is required.");
  const plan = normalizePlan(input.plan);
  const publication = input.publication === undefined ? undefined : inputRecord(input.publication);
  if (input.project === commonProject && !publication)
    throw new NativeRequestError(400, "Common capabilities require shared publication review.");
  if (publication && (input.evidence === undefined || publication.consent !== true))
    throw new NativeRequestError(400, "Shared publication requires explicit consent and evidence.");
  const base = publication && {
    revision: revisionString(publication.revision),
    version: publication.version === null ? null : checksum(publication.version),
  };
  return {
    ...scope(input),
    eventId: key(input.eventId),
    sourceRef: key(input.sourceRef),
    reviewerId: key(input.reviewerId ?? (base ? "auto" : undefined)),
    ...(input.browser !== undefined &&
    ((base && input.automated === true) || input.reviewerId === unassignedReviewer)
      ? { browser: checksum(input.browser) }
      : {}),
    ...(input.reviewerId === unassignedReviewer && isDraftBlock(input.draftBlock)
      ? { draftBlock: input.draftBlock }
      : {}),
    ...(base && input.automated === true ? { automated: true } : {}),
    plan,
    ...(base
      ? {
          publication: {
            consent: true,
            revision: base.revision,
            version: base.version,
          },
        }
      : {}),
    ...(input.evidence === undefined
      ? {}
      : { evidence: acceptanceEvidence(input.evidence, plan.acceptance) }),
  };
};

export const portableReplays = (value: unknown) => {
  const replays = list(value, (entry) => {
    const replay = inputRecord(entry);
    const { project, task: language } = scope({
      project: replay.project,
      task: replay.language,
    });
    if (project === commonProject)
      throw new NativeRequestError(422, "Replay requires a concrete project.");
    return {
      project,
      language,
      environment: key(replay.environment),
      receipt: key(replay.receipt),
    };
  });
  if (
    !replays.some((first) =>
      replays.some(
        (second) =>
          first.project !== second.project &&
          first.language !== second.language &&
          first.receipt !== second.receipt,
      ),
    )
  )
    throw new NativeRequestError(
      422,
      "Common capability review needs evidence from two projects and languages.",
    );
  return replays;
};

export const finishSignal = (input: Record<string, unknown>, draftBlock?: DraftBlock) => {
  if (input.outcome === "failed") return null;
  if (input.outcome !== "passed") throw new NativeRequestError(400, "Invalid ANPA task outcome.");
  if (input.consent !== true) return null;
  if (input.visiblePlan !== undefined && input.observation !== undefined)
    throw new NativeRequestError(400, "Send either a visible plan or a structured observation.");
  const plan =
    input.observation === undefined ? input.visiblePlan : distillObservation(input.observation);
  if (plan === undefined) return null;
  return signal(
    draftBlock
      ? {
          ...input,
          plan,
          draftBlock,
          reviewerId: unassignedReviewer,
          publication: undefined,
          automated: false,
        }
      : { ...input, plan, evidence: input.evidence ?? null },
  );
};

export const finishPayload = (event: NonNullable<ReturnType<typeof finishSignal>>) => {
  const { plan, ...evidence } = event;
  return { ...evidence, visiblePlan: plan, consent: true, outcome: "passed" };
};

export const feedbackSignal = (input: Record<string, unknown>) => {
  if (input.consent !== true || input.evidenceRef === undefined) return null;
  if (input.outcome !== "passed" && input.outcome !== "failed")
    throw new NativeRequestError(400, "Invalid ANPA feedback outcome.");
  return {
    ...scope(input),
    consent: true,
    eventId: key(input.eventId),
    evidenceRef: key(input.evidenceRef),
    outcome: input.outcome,
    revision: revisionString(input.revision),
    version: input.version === null ? null : checksum(input.version),
  };
};
