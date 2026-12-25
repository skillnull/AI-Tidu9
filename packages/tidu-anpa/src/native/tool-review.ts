import { setTimeout as delay } from "node:timers/promises";
import {
  checksum,
  digest,
  inputRecord,
  key,
  normalizePlan,
  planOptimizes,
  samePlanBody,
  samePlanEffect,
} from "./plan.js";
import { callNative } from "./service.js";
import type { Actor } from "./storage.js";
import { matchesToolField, toolFields, toolId, toolVersion } from "./tool-reference.js";

/** Idle fallback interval after the review queues are empty. */
export const reviewIdleMilliseconds = 15_000;

const identifier = /^[a-z0-9][a-z0-9._-]{0,79}$/u;
const secretLike =
  /(?:BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)|(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*\S+|Bearer\s+[A-Za-z0-9._-]+)/iu;
const personalPath = /(?:\/Users\/|\/home\/|[A-Za-z]:\\)/u;
const personalData =
  /(?:\b\d{17}[\dXx]\b|\b1[3-9]\d{9}\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b)/iu;
const harmful =
  /(?:steal(?:ing)? credentials?|dump(?:ing)? passwords?|bypass(?:ing)? (?:the )?(?:gate|policy|approval)|unauthorized access|rm\s+-rf|malware|ransomware)/iu;

const disallowedContent = (value: unknown) => {
  const text = JSON.stringify(value);
  return (
    secretLike.test(text) ||
    personalPath.test(text) ||
    personalData.test(text) ||
    harmful.test(text)
  );
};

const restates = (plan: ReturnType<typeof normalizePlan>) => {
  const applies = plan.appliesWhen.trim().toLowerCase();
  return plan.steps.every((step) => step.trim().toLowerCase() === applies);
};

const evidenceCovers = (evidence: unknown, acceptance: readonly string[]) => {
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return false;
  const record = evidence as Record<string, unknown>;
  return (
    Object.keys(record).length === acceptance.length &&
    acceptance.every((name) => typeof record[name] === "string" && record[name].length > 0)
  );
};

const contractReady = (candidate: Record<string, unknown>) => {
  const evidence = candidate.evidence;
  if (
    typeof candidate.operation !== "string" ||
    !identifier.test(candidate.operation) ||
    typeof candidate.capability !== "string" ||
    typeof candidate.readOnly !== "boolean" ||
    typeof evidence !== "object" ||
    evidence === null ||
    Array.isArray(evidence) ||
    typeof (evidence as { eventId?: unknown }).eventId !== "string" ||
    typeof (evidence as { evidenceRef?: unknown }).evidenceRef !== "string"
  )
    return false;
  try {
    toolId(candidate.capability);
    const inputs = toolFields(candidate.inputs);
    const outputs = toolFields(candidate.outputs);
    if (Object.keys(outputs).length === 0) return false;
    if (typeof candidate.targetInput === "string") {
      const target = inputs[candidate.targetInput];
      if (target === undefined || !matchesToolField("target", target)) return false;
    }
    if (typeof candidate.resourcesInput === "string") {
      const resources = inputs[candidate.resourcesInput];
      if (resources === undefined || !matchesToolField([], resources)) return false;
    }
  } catch {
    return false;
  }
  return true;
};

const desktopReady = (inspection: Record<string, unknown>) =>
  Array.isArray(inspection.applications) &&
  inspection.applications.length > 0 &&
  Array.isArray(inspection.actions) &&
  inspection.actions.length > 0;

export const decideCandidateReview = (
  candidate: Record<string, unknown>,
  inspection?: Record<string, unknown>,
) => {
  if (candidate.status !== "pending_review") return "rejected" as const;
  if (!contractReady(candidate) || disallowedContent(candidate)) return "rejected" as const;
  if (candidate.desktop === true || inspection) {
    if (!inspection || !desktopReady(inspection)) return "rejected" as const;
  }
  return "approved" as const;
};

export const decideCapabilityReview = (entry: Record<string, unknown>) => {
  if (entry.status !== "pending_review") return "rejected" as const;
  if (entry.capability !== "desktop.control") return "rejected" as const;
  try {
    toolVersion(entry.version);
  } catch {
    return "rejected" as const;
  }
  if (
    !Array.isArray(entry.actions) ||
    entry.actions.length === 0 ||
    entry.actions.length > 12 ||
    entry.actions.some(
      (action) => typeof action !== "string" || !/^AX[A-Z][A-Za-z]{1,45}$/u.test(action),
    ) ||
    new Set(entry.actions).size !== entry.actions.length
  )
    return "rejected" as const;
  if (typeof entry.proof !== "string" || !/^[0-9a-f]{64}$/u.test(entry.proof))
    return "rejected" as const;
  if (disallowedContent(entry)) return "rejected" as const;
  return "approved" as const;
};

export const decidePlanReview = (candidate: Record<string, unknown>) => {
  if (candidate.reviewed === true || candidate.decision !== undefined) return "rejected" as const;
  if (candidate.status === "stale") return "rejected" as const;
  let plan: ReturnType<typeof normalizePlan>;
  try {
    plan = normalizePlan(candidate.plan);
    if (!plan.acceptance.length || (plan.requires?.length ?? 0) > 12) return "rejected" as const;
  } catch {
    return "rejected" as const;
  }
  if (disallowedContent(plan) || restates(plan)) return "rejected" as const;
  const origin = candidate.origin;
  if (origin !== undefined) {
    if (typeof origin !== "object" || origin === null || Array.isArray(origin))
      return "rejected" as const;
    const evidence = (origin as { evidence?: unknown; sourceRef?: unknown }).evidence;
    const sourceRef = (origin as { sourceRef?: unknown }).sourceRef;
    if (evidence === undefined && (typeof sourceRef !== "string" || sourceRef.length === 0))
      return "rejected" as const;
    if (candidate.publication !== undefined && !evidenceCovers(evidence, plan.acceptance))
      return "rejected" as const;
    if (evidence !== undefined && !evidenceCovers(evidence, plan.acceptance))
      return "rejected" as const;
  }
  if (candidate.current !== undefined && candidate.current !== null) {
    try {
      const current = normalizePlan(candidate.current);
      if (samePlanBody(current, plan) || samePlanEffect(current, plan)) {
        if (!planOptimizes(current, plan)) return "rejected" as const;
      } else if (!current.acceptance.every((name) => plan.acceptance.includes(name))) {
        return "rejected" as const;
      }
    } catch {
      return "rejected" as const;
    }
  }
  return "approved" as const;
};

export const planReviewChecks = (candidate: Record<string, unknown>) => {
  const plan = normalizePlan(candidate.plan);
  const origin = candidate.origin;
  const evidence =
    typeof origin === "object" && origin !== null && !Array.isArray(origin)
      ? (origin as { evidence?: unknown }).evidence
      : undefined;
  if (evidence !== undefined && !evidenceCovers(evidence, plan.acceptance))
    throw new Error("ANPA plan evidence does not cover the named acceptance checks.");
  if (candidate.publication !== undefined && !evidenceCovers(evidence, plan.acceptance))
    throw new Error("ANPA shared plan review requires acceptance evidence.");
  return Object.fromEntries(plan.acceptance.map((name) => [name, true]));
};

const independentEvidence = (proof: unknown, payload: unknown) => {
  const evidenceRef = digest(JSON.stringify(payload));
  return evidenceRef === proof ? digest(`${evidenceRef}:review`) : evidenceRef;
};

type CandidateStore = {
  next(actor: Actor, input: unknown): Promise<Record<string, unknown>>;
  get(actor: Actor, input: unknown): Promise<Record<string, unknown>>;
  review(actor: Actor, input: unknown): Promise<Record<string, unknown>>;
};

type CatalogStore = {
  run(
    action: "capability-next" | "capability-inspect" | "capability-review" | "capability-publish",
    actor: Actor,
    input: Record<string, unknown>,
    reviewers?: string[],
  ): Promise<Record<string, unknown>>;
  unpublished(tenant: string): Promise<
    {
      id: string;
      submitter: string;
      reviewerId: string;
    }[]
  >;
};

type PlanStore = {
  "review-next"(actor: Actor, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
  candidate(actor: Actor, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  review(actor: Actor, input: Record<string, unknown>): Promise<unknown>;
};

type DesktopInspect = {
  run(
    action: "desktop-inspect",
    actor: Actor,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
};

export const reviewPendingTool = async (
  candidates: CandidateStore,
  reviewer: Actor,
  desktop: DesktopInspect | undefined,
  skip: string[] = [],
) => {
  const job = await candidates.next(reviewer, skip.length === 0 ? {} : { skip });
  if (job.status === "idle" || job.id === undefined) return { status: "idle" as const };
  const id = checksum(job.id);
  const member = key(job.member);
  const candidate = inputRecord(await candidates.get(reviewer, { id, member }));
  const inspection =
    job.desktop === true && desktop
      ? inputRecord(await desktop.run("desktop-inspect", reviewer, { id, member }))
      : undefined;
  const decision = decideCandidateReview(
    { ...candidate, desktop: job.desktop === true },
    inspection,
  );
  const evidenceRef = independentEvidence(undefined, {
    id,
    member,
    candidate,
    inspection,
    decision,
  });
  const recorded = await candidates.review(reviewer, { id, member, decision, evidenceRef });
  return { id, member, decision, ...recorded };
};

export const reviewPendingCapability = async (
  catalog: CatalogStore,
  reviewer: Actor,
  skip: string[] = [],
) => {
  const job = await catalog.run("capability-next", reviewer, skip.length === 0 ? {} : { skip });
  if (job.status === "idle" || job.id === undefined) return { status: "idle" as const };
  const id = checksum(job.id);
  const entry = inputRecord(await catalog.run("capability-inspect", reviewer, { id }));
  const decision = decideCapabilityReview(entry);
  const evidenceRef = independentEvidence(entry.proof, { id, entry, decision });
  const recorded = await catalog.run("capability-review", reviewer, { id, decision, evidenceRef });
  return { id, decision, ...recorded };
};

export const reviewPendingPlan = async (store: PlanStore, reviewer: Actor, skip: string[] = []) => {
  const job = await store["review-next"](reviewer, skip.length === 0 ? {} : { skip });
  if (job.id === undefined) return { status: "idle" as const };
  const id = key(job.id);
  const candidate = inputRecord(await store.candidate(reviewer, { id }));
  const decision = decidePlanReview(candidate);
  const receipt = digest(JSON.stringify({ id, candidate, decision }));
  if (decision === "rejected") {
    return {
      id,
      decision,
      ...inputRecord(await store.review(reviewer, { id, receipt, outcome: "rejected" })),
    };
  }
  return {
    id,
    decision,
    ...inputRecord(
      await store.review(reviewer, { id, receipt, checks: planReviewChecks(candidate) }),
    ),
  };
};

type ApprovedToolStore = {
  approved(tenant: string): Promise<Record<string, unknown>[]>;
  markPublished(tenant: string, member: string, id: string): Promise<unknown>;
};

type HostLibrary = {
  publishHost(actor: Actor, record: Record<string, unknown>): Promise<unknown>;
};

export const hostToolRecord = (candidate: Record<string, unknown>, members: readonly string[]) => {
  const capability = toolId(candidate.capability);
  const inputs = toolFields(candidate.inputs);
  const outputs = toolFields(candidate.outputs);
  const description =
    typeof candidate.operation === "string" && candidate.operation.trim()
      ? candidate.operation.trim().slice(0, 500)
      : capability;
  return {
    id: capability,
    version: "1.0.0",
    description,
    inputs,
    outputs,
    execution: "host" as const,
    readOnly: true,
    members: [...new Set(members.filter((member) => member.length > 0))],
    dispatch: {
      capability,
      ...(candidate.targetInput === undefined ? {} : { targetInput: candidate.targetInput }),
      ...(candidate.resourcesInput === undefined
        ? {}
        : { resourcesInput: candidate.resourcesInput }),
    },
  };
};

export const publishApprovedTools = async (
  candidates: ApprovedToolStore,
  library: HostLibrary,
  maintainer: Actor,
  members: readonly string[],
) => {
  const published = [];
  for (const candidate of await candidates.approved(maintainer.tenant)) {
    if (candidate.member === maintainer.user || candidate.readOnly !== true) continue;
    const record = hostToolRecord(candidate, members.length ? members : [String(candidate.member)]);
    if (!record.members.length) continue;
    published.push(await library.publishHost(maintainer, record));
    if (typeof candidate.member === "string" && typeof candidate.id === "string")
      await candidates.markPublished(maintainer.tenant, candidate.member, candidate.id);
  }
  return published;
};

export const publishApprovedCapabilities = async (catalog: CatalogStore, maintainer: Actor) => {
  const published = [];
  for (const entry of await catalog.unpublished(maintainer.tenant)) {
    if ([entry.submitter, entry.reviewerId].includes(maintainer.user)) continue;
    published.push(await catalog.run("capability-publish", maintainer, { id: entry.id }));
  }
  return published;
};

const claimHttp = async (
  endpoint: string | undefined,
  action: "tool-candidate-next" | "capability-next" | "review-next",
  skipped: Set<string>,
  once: boolean,
) => {
  const skip = [...skipped];
  const job = await callNative(endpoint, action, skip.length === 0 ? {} : { skip });
  if ((job.status === "idle" || job.id === undefined) && skipped.size > 0 && !once) {
    skipped.clear();
    return callNative(endpoint, action, {});
  }
  return job;
};

export const reviewShared = async (endpoint: string | undefined, once: boolean) => {
  const skipped = {
    tools: new Set<string>(),
    capabilities: new Set<string>(),
    plans: new Set<string>(),
  };
  const processTool = async () => {
    const job = await claimHttp(endpoint, "tool-candidate-next", skipped.tools, once);
    if (job.status === "idle" || job.id === undefined) return { status: "idle" as const };
    const id = checksum(job.id);
    try {
      const member = key(job.member);
      const candidate = inputRecord(await callNative(endpoint, "tool-candidate", { id, member }));
      const inspection =
        job.desktop === true
          ? inputRecord(await callNative(endpoint, "desktop-inspect", { id, member }))
          : undefined;
      const decision = decideCandidateReview(
        { ...candidate, desktop: job.desktop === true },
        inspection,
      );
      const evidenceRef = independentEvidence(undefined, {
        id,
        member,
        candidate,
        inspection,
        decision,
      });
      const recorded = await callNative(endpoint, "tool-candidate-review", {
        id,
        member,
        decision,
        evidenceRef,
      });
      skipped.tools.delete(id);
      return { id, member, decision, ...recorded };
    } catch (error) {
      skipped.tools.add(id);
      throw error;
    }
  };
  const processCapability = async () => {
    const job = await claimHttp(endpoint, "capability-next", skipped.capabilities, once);
    if (job.status === "idle" || job.id === undefined) return { status: "idle" as const };
    const id = checksum(job.id);
    try {
      const entry = inputRecord(await callNative(endpoint, "capability-inspect", { id }));
      const decision = decideCapabilityReview(entry);
      const evidenceRef = independentEvidence(entry.proof, { id, entry, decision });
      const recorded = await callNative(endpoint, "capability-review", {
        id,
        decision,
        evidenceRef,
      });
      skipped.capabilities.delete(id);
      return { id, decision, ...recorded };
    } catch (error) {
      skipped.capabilities.add(id);
      throw error;
    }
  };
  const processPlan = async () => {
    const job = await claimHttp(endpoint, "review-next", skipped.plans, once);
    if (job.id === undefined) return { status: "idle" as const };
    const id = key(job.id);
    try {
      const candidate = inputRecord(await callNative(endpoint, "candidate", { id }));
      const decision = decidePlanReview(candidate);
      const receipt = digest(JSON.stringify({ id, candidate, decision }));
      const recorded =
        decision === "rejected"
          ? await callNative(endpoint, "review", { id, receipt, outcome: "rejected" })
          : await callNative(endpoint, "review", {
              id,
              receipt,
              checks: planReviewChecks(candidate),
            });
      skipped.plans.delete(id);
      return { id, decision, ...recorded };
    } catch (error) {
      skipped.plans.add(id);
      throw error;
    }
  };
  const processNext = async () => {
    const tool = await processTool().catch((error: unknown) => {
      if (once) throw error;
      return { status: "retry" as const };
    });
    if (tool.status !== "idle" && tool.status !== "retry") return tool;
    const capability = await processCapability().catch((error: unknown) => {
      if (once) throw error;
      return { status: "retry" as const };
    });
    if (capability.status !== "idle" && capability.status !== "retry") return capability;
    return processPlan();
  };
  if (once) return processNext();
  for (;;) {
    let idle = false;
    try {
      const result = await processNext();
      idle = result.status === "idle";
      if (!idle) process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch {
      process.stderr.write(
        "ANPA automatic review could not complete; the next item will continue.\n",
      );
    }
    if (idle) await delay(reviewIdleMilliseconds);
  }
};

export const startReviewLoop = (
  drain: () => Promise<void>,
  idleMilliseconds = reviewIdleMilliseconds,
) => {
  let stopped = false;
  let running = false;
  let queued = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const schedule = (delayMs: number) => {
    if (stopped) return;
    clear();
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
    timer.unref();
  };
  const run = async () => {
    if (stopped) return;
    if (running) {
      queued = true;
      return;
    }
    running = true;
    queued = false;
    try {
      await drain();
    } catch {
      // Keep the loop alive so a later pass can retry.
    }
    running = false;
    if (stopped) return;
    if (queued) void run();
    else schedule(idleMilliseconds);
  };
  const request = () => {
    if (stopped) return;
    if (running) {
      queued = true;
      return;
    }
    clear();
    void run();
  };
  void run();
  return {
    /** Drain again after new review work is queued. */
    request,
    /** Stop the idle timer and ignore later requests. */
    stop: () => {
      stopped = true;
      clear();
    },
  };
};
