import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { checksum, digest, inputRecord, key, NativeRequestError, scope } from "./plan.js";

const execute = promisify(execFile);
export const taskDayMs = 86_400_000;
export const statisticsRetentionDays = 90;
export const startOfRetainedDays = (now: number, days = statisticsRetentionDays) =>
  Math.floor(now / taskDayMs) * taskDayMs - (days - 1) * taskDayMs;
export const isTaskCost = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 1_000_000_000_000;
const duration = (value: unknown, max: number) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new NativeRequestError(400, "Invalid ANPA task measurement.");
  return value;
};

const label = (value: unknown) =>
  typeof value === "string" &&
  /^[\p{L}\p{N}][\p{L}\p{N}._ /:+-]{0,79}$/u.test(value) &&
  !/^(?:sk-|anpa_kit_|Bearer |gh[pousr]_)/iu.test(value)
    ? value.trim()
    : undefined;

const optionalLabel = (value: unknown) => {
  if (value === undefined) return null;
  const valid = label(value);
  if (!valid) throw new NativeRequestError(400, "Invalid ANPA usage label.");
  return valid;
};

const localId = (origin: string, kind: string, value: unknown) =>
  typeof value === "string" && /^[^\s@]+@[^\s@]+$/u.test(value) && value.length <= 254
    ? `email-${digest(JSON.stringify([origin, kind, value.toLowerCase()]))}`
    : label(value);

// Sharing private identifiers requires a local choice for this exact service.
const shareIdentity = (origin: string) =>
  process.env.ANPA_TASK_METRICS !== "off" && process.env.ANPA_SHARE_TASK_IDENTITY === origin;

/** Select only non-secret labels supplied by the host for this task. */
export const taskUsage = (origin: string, client: unknown, metadata?: unknown, saved?: unknown) => {
  const fields = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const event = fields(metadata);
  const previous = fields(saved);
  const aiClient = label(client) ?? label(previous.aiClient) ?? label(process.env.ANPA_AI_CLIENT);
  const model =
    label(event.model_id) ??
    label(event.model) ??
    label(fields(event.model).id) ??
    label(previous.model) ??
    label(process.env.ANPA_AI_MODEL) ??
    (aiClient === "claude"
      ? label(process.env.ANTHROPIC_MODEL)
      : aiClient === "gemini"
        ? label(process.env.GEMINI_MODEL)
        : aiClient === "codex"
          ? (label(process.env.CODEX_MODEL) ?? label(process.env.TIDU_CODEX_MODEL))
          : undefined);
  const aiAccount = shareIdentity(origin)
    ? (localId(origin, "ai", event.account_id) ??
      label(previous.aiAccount) ??
      localId(origin, "ai", process.env.ANPA_AI_ACCOUNT))
    : undefined;
  return {
    /** Host application for this execution. */
    aiClient,
    /** Model selected for this execution, when disclosed. */
    model,
    /** Non-secret provider account label or service-scoped email digest. */
    aiAccount,
  };
};

export type TaskContent = {
  /** The concrete objective of this execution. */
  goal: string;
  /** Short descriptions of the actions that actually ran. */
  actions: string[];
  /** Observed result or the reason execution stopped. */
  result: string;
  /** Receipt for the checks run on this execution, independent of shared-plan publication. */
  acceptance: { status: "verified" | "failed" | "not_run"; evidence?: string };
};

const invalidTaskContent = () => new NativeRequestError(400, "Invalid ANPA task content.");
const credentialText =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:authorization\s*:\s*)?(?:bearer|basic)\s+[-\w.+/=]{12,}|\b(?:glpat-|gh[pousr]_|sk-|anpa_kit_|AKIA)[\w-]{12,}|\b(?:password|api[_ -]?key|access[_ -]?token|secret|cookie)\s*[:=]\s*\S{6,})/iu;
const summaryText = (value: unknown, limit: number) => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(value) ||
    credentialText.test(value)
  ) {
    throw invalidTaskContent();
  }
  return value.trim();
};

export const taskContent = (value: unknown): TaskContent | undefined => {
  if (value === undefined) return undefined;
  const input = inputRecord(value);
  const acceptance = inputRecord(input.acceptance);
  const { status } = acceptance;
  if (
    Object.keys(input).some(
      (field) => !["goal", "actions", "result", "acceptance"].includes(field),
    ) ||
    !Array.isArray(input.actions) ||
    input.actions.length > 12 ||
    Object.keys(acceptance).some((field) => !["status", "evidence"].includes(field)) ||
    (status !== "verified" && status !== "failed" && status !== "not_run") ||
    (status !== "not_run" && acceptance.evidence === undefined)
  ) {
    throw invalidTaskContent();
  }
  return {
    goal: summaryText(input.goal, 400),
    actions: input.actions.map((action) => summaryText(action, 400)),
    result: summaryText(input.result, 1000),
    acceptance: {
      status,
      ...(acceptance.evidence === undefined
        ? {}
        : { evidence: summaryText(acceptance.evidence, 1000) }),
    },
  };
};

export const taskMeasurement = (
  input: Record<string, unknown>,
  now: number,
  acceptIdentity = false,
) => {
  const started = duration(input.started, now);
  const finished = duration(input.finished, now + 60_000);
  if (finished < started || now - started > taskDayMs || finished - started > taskDayMs)
    throw new NativeRequestError(400, "ANPA task measurement is outside its reporting window.");
  const shared = acceptIdentity && input.identityConsent === true;
  const identity = inputRecord(shared ? (input.identity ?? {}) : {});
  const usage = inputRecord(input.usage ?? {});
  if (Object.keys(usage).some((field) => !["aiClient", "model", "aiAccount"].includes(field)))
    throw new NativeRequestError(400, "Unexpected ANPA usage field.");
  const gitUser = identity.gitUser;
  if (
    gitUser !== undefined &&
    (typeof gitUser !== "string" ||
      !gitUser.trim() ||
      gitUser.length > 80 ||
      /[\p{Cc}]/u.test(gitUser))
  )
    throw new NativeRequestError(400, "Invalid ANPA Git identity.");
  if (input.outcome !== "completed" && input.outcome !== "failed" && input.outcome !== "passed")
    throw new NativeRequestError(400, "Invalid ANPA task outcome.");
  if (input.costMicrosUsd !== undefined && !isTaskCost(input.costMicrosUsd))
    throw new NativeRequestError(400, "Invalid ANPA task cost.");
  return {
    ...scope(input),
    traceId: key(input.traceId),
    host: key(input.host),
    started,
    finished,
    elapsedMs: finished - started,
    day: new Date(finished).toISOString().slice(0, 10),
    outcome: input.outcome,
    content: taskContent(input.content),
    costMicrosUsd: input.costMicrosUsd ?? null,
    gitUser: gitUser ?? null,
    // Optional Git identifier and task-only host metadata. None select the authenticated owner.
    gitId: optionalLabel(identity.gitId),
    aiClient: optionalLabel(usage.aiClient),
    model: optionalLabel(usage.model),
    aiAccount: shared ? optionalLabel(usage.aiAccount) : null,
    device: identity.device === undefined ? null : checksum(identity.device),
  };
};

export const taskIdentity = async (workspace: string, origin: string) => {
  if (!shareIdentity(origin)) return {};
  const readGit = async (level: "--global" | "--local") => {
    const result = await execute(
      "git",
      ["config", level, "--null", "--get-regexp", "^user\\.(name|id|email)$"],
      {
        cwd: workspace,
        timeout: 750,
        maxBuffer: 4096,
      },
    ).catch(() => undefined);
    const fields = new Map<string, string>();
    for (const item of result?.stdout.split("\0") ?? []) {
      const separator = item.indexOf("\n");
      if (separator > 0) fields.set(item.slice(0, separator), item.slice(separator + 1).trim());
    }
    return fields;
  };
  const [global, local] = await Promise.all([readGit("--global"), readGit("--local")]);
  const field = (name: string) => global.get(name) || local.get(name);
  const name = field("user.name");
  const email = field("user.email");
  const gitId = localId(
    origin,
    "git",
    field("user.id") || (email?.includes("@") ? email : undefined),
  );
  const macs = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter(
      (entry) =>
        !entry.internal &&
        /^[a-f\d]{2}(?::[a-f\d]{2}){5}$/iu.test(entry.mac) &&
        entry.mac !== "00:00:00:00:00:00",
    )
    .map((entry) => entry.mac.toLowerCase());
  const selected = [...new Set(macs)].sort()[0];
  return {
    /** Explicit client opt-in, independent of ordinary task timing. */
    identityConsent: true,
    /** Git and device hints for the authorized origin only. */
    identity: {
      gitUser: name && name.length <= 80 && !/[\p{Cc}@]/u.test(name) ? name : undefined,
      gitId,
      device: selected ? digest(JSON.stringify([origin, selected])) : undefined,
    },
  };
};
