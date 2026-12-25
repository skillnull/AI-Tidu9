import { lstat, mkdir, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type DesktopEvidence, evidenceDigest } from "./desktop/recipe.js";
import { atomicWriteObject, LocalStateBusy, readObject, withFileLock } from "./files.js";
import {
  checksum,
  digest,
  inputRecord,
  key,
  NativeRequestError,
  scope,
  unassignedReviewer,
} from "./plan.js";
import type { Actor } from "./storage.js";
import { matchesToolField, toolFields, toolId } from "./tool-reference.js";

const limits = { actions: 12, page: 16, candidates: 256, receipts: 4096, bytes: 1_048_576 };
const draftRetentionMs = 30 * 24 * 60 * 60 * 1000;

const unavailable = () =>
  new NativeRequestError(503, "ANPA tool candidate storage is unavailable.");
const notFound = () => new NativeRequestError(404, "ANPA tool candidate is unavailable.");
const forbidden = () => new NativeRequestError(403, "ANPA tool candidate access is forbidden.");

function fields(value: unknown, allowed: readonly string[]) {
  const input = inputRecord(value);
  if (Object.keys(input).some((field) => !allowed.includes(field)))
    throw new NativeRequestError(400, "Unexpected ANPA tool candidate field.");
  return input;
}

function orderedFields(value: unknown) {
  return Object.fromEntries(
    Object.entries(toolFields(value)).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
}

function observedAction(value: unknown) {
  const action = fields(value, [
    "operation",
    "capability",
    "readOnly",
    "inputs",
    "outputs",
    "targetInput",
    "resourcesInput",
  ]);
  const operation = key(action.operation);
  const defaultCapability =
    operation.length <= 48
      ? operation
      : `${operation.slice(0, 29)}-${digest(operation).slice(0, 18)}`;
  const capability = toolId(
    action.capability === undefined ? defaultCapability : action.capability,
  );
  const { readOnly, targetInput, resourcesInput } = action;
  if (typeof readOnly !== "boolean")
    throw new NativeRequestError(400, "Expected an ANPA tool read-only observation.");
  const inputs = orderedFields(action.inputs);
  const outputs = orderedFields(action.outputs);
  const target = targetInput === undefined || targetInput === null ? targetInput : key(targetInput);
  if (
    typeof target === "string" &&
    (inputs[target] === undefined || !matchesToolField("target", inputs[target]))
  )
    throw new NativeRequestError(400, "Expected an observed target input of type string.");
  const resources = resourcesInput === undefined ? undefined : key(resourcesInput);
  if (
    resources !== undefined &&
    (inputs[resources] === undefined || !matchesToolField([], inputs[resources]))
  )
    throw new NativeRequestError(400, "Expected an observed resources input of type array.");
  return {
    operation,
    capability,
    readOnly,
    inputs,
    outputs,
    ...(target === undefined ? {} : { targetInput: target }),
    ...(resources === undefined ? {} : { resourcesInput: resources }),
  };
}

type Candidate = ReturnType<typeof observedAction> & {
  /** Content address of the scoped contract and, for desktop captures, its example. */
  id: string;
  /** Independent reviewer assigned by the completion integration. */
  reviewerId: string;
  /** Optional provenance. Capturing a tool does not require a business plan. */
  scope?: ReturnType<typeof scope>;
  /** First observed completion for this contract, without actual tool arguments or outputs. */
  evidence: { eventId: string; evidenceRef: string };
  /** Last time the normalized contract was observed. */
  lastSeenAt?: number;
  /** Independent review of this private candidate. No publication is performed. */
  review?: { reviewerId: string; decision: "approved" | "rejected"; evidenceRef: string };
  /** Time the matching tool version was published, in Unix milliseconds. */
  publishedAt?: number;
  /** Local observer output. Never accepted as part of a host-submitted observation. */
  desktop?: { evidence: DesktopEvidence; verified?: { hash: string; at: string } };
};

type State = {
  schemaVersion: 1;
  candidates: Record<string, Candidate>;
  receipts: Record<string, { fingerprint: string; ids: string[]; createdAt?: number }>;
};
type CandidateActor = Pick<Actor, "tenant" | "user" | "role">;

async function privateDirectory(path: string, create: boolean) {
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw unavailable();
    });
  }
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw unavailable();
  });
  if (!info) return false;
  const user = process.getuid?.();
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (user !== undefined && info.uid !== user))
    throw unavailable();
  return true;
}

async function readState(path: string): Promise<State> {
  const input = await readObject(path, limits.bytes).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw unavailable();
  });
  if (!input) return { schemaVersion: 1, candidates: {}, receipts: {} };
  try {
    if (input.schemaVersion !== 1) throw unavailable();
    return {
      schemaVersion: 1,
      candidates: inputRecord(input.candidates) as State["candidates"],
      receipts: inputRecord(input.receipts) as State["receipts"],
    };
  } catch {
    throw unavailable();
  }
}

async function saveState(path: string, state: State) {
  if (Buffer.byteLength(JSON.stringify(state)) + 1 > limits.bytes)
    throw new NativeRequestError(429, "ANPA tool candidate storage limit reached.");
  await atomicWriteObject(path, state);
}

const candidateStatus = (candidate: Candidate) => {
  if (candidate.review) return "reviewed" as const;
  return candidate.reviewerId === unassignedReviewer
    ? ("awaiting_reviewer" as const)
    : ("pending_review" as const);
};

const candidateView = ({
  desktop: _desktop,
  lastSeenAt: _lastSeenAt,
  ...candidate
}: Candidate) => ({
  ...candidate,
  status: candidateStatus(candidate),
});

type DashboardCandidate = Pick<Candidate, "id" | "operation" | "capability"> & {
  /** Member whose private store contains the candidate. */
  member: string;
  /** Whether an independent review has been recorded. */
  status: ReturnType<typeof candidateStatus>;
  /** Outcome when a review has been recorded. */
  decision?: "approved" | "rejected";
  /** Latest observation or store modification time in Unix milliseconds. */
  lastSeenAt: number;
  /** Whether the matching tool version is already published. */
  published?: true;
  /** Publication time in Unix milliseconds. */
  publishedAt?: number;
};

function dashboardCandidate(
  member: string,
  id: string,
  candidate: Candidate,
  fallbackAt: number,
): DashboardCandidate {
  const decision = candidate.review?.decision;
  if (candidate.review !== undefined && decision !== "approved" && decision !== "rejected")
    throw unavailable();
  return {
    id: checksum(id),
    member,
    operation: key(candidate.operation),
    capability: toolId(candidate.capability),
    status: candidateStatus(candidate),
    ...(decision === undefined ? {} : { decision }),
    lastSeenAt: candidate.lastSeenAt ?? Math.trunc(fallbackAt),
    ...(typeof candidate.publishedAt === "number"
      ? { published: true as const, publishedAt: candidate.publishedAt }
      : {}),
  };
}

export function createToolCandidateStore(directory: string) {
  if (!isAbsolute(directory))
    throw new Error("Use an absolute ANPA tool candidate directory path.");

  async function tenantState(tenant: string, create = false) {
    if (!(await privateDirectory(directory, false))) throw unavailable();
    const root = await realpath(directory).catch(() => {
      throw unavailable();
    });
    const tenantDirectory = join(root, key(tenant));
    if (await privateDirectory(tenantDirectory, create)) return tenantDirectory;
  }

  async function memberState(tenant: string, member: string, create = false) {
    const tenantDirectory = await tenantState(tenant, create);
    if (!tenantDirectory) return;
    const memberDirectory = join(tenantDirectory, key(member));
    if (!(await privateDirectory(memberDirectory, create))) return;
    return join(memberDirectory, "candidates.json");
  }

  async function* dashboardMembers(directory: string) {
    const members = await opendir(directory).catch(() => {
      throw unavailable();
    });
    for await (const entry of members) {
      if (!entry.isDirectory()) continue;
      try {
        yield key(entry.name);
      } catch {}
    }
  }

  async function dashboardMember(directory: string, member: string) {
    const memberDirectory = join(directory, member);
    if (!(await privateDirectory(memberDirectory, false))) return;
    const path = join(memberDirectory, "candidates.json");
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw unavailable();
    });
    if (!info?.isFile() || info.nlink !== 1) return;
    const { candidates } = await readState(path);
    return { candidates, modifiedAt: info.mtimeMs };
  }

  async function dashboard(tenant: string) {
    const tenantDirectory = await tenantState(tenant);
    const counts = { total: 0, pendingReview: 0, awaitingReviewer: 0, approved: 0, rejected: 0 };
    if (!tenantDirectory) return { ...counts, candidates: [] };
    const recent: { member: string; modifiedAt: number; items: DashboardCandidate[] }[] = [];
    for await (const member of dashboardMembers(tenantDirectory)) {
      const state = await dashboardMember(tenantDirectory, member);
      if (!state) continue;
      const candidates = Object.entries(state.candidates);
      const sample: DashboardCandidate[] = [];
      for (const [index, [id, candidate]] of candidates.entries()) {
        const row = dashboardCandidate(member, id, candidate, state.modifiedAt);
        counts.total++;
        if (!row.published)
          counts[
            row.decision ??
              (row.status === "awaiting_reviewer" ? "awaitingReviewer" : "pendingReview")
          ]++;
        if (index < candidates.length - limits.page) continue;
        sample.push(row);
      }
      if (!sample.length) continue;
      // Existing state has insertion order but no per-candidate capture timestamp.
      recent.push({ member, modifiedAt: state.modifiedAt, items: sample.reverse() });
      recent.sort(
        (left, right) =>
          right.modifiedAt - left.modifiedAt || left.member.localeCompare(right.member),
      );
      if (recent.length > limits.page) recent.pop();
    }
    return { ...counts, candidates: recent.flatMap(({ items }) => items).slice(0, limits.page) };
  }

  async function dashboardPage(tenant: string, after?: unknown) {
    const entries: DashboardCandidate[] = [];
    const cursor = after === undefined ? undefined : fields(after, ["member", "id"]);
    const afterMember = cursor ? key(cursor.member) : "";
    const afterId = cursor ? checksum(cursor.id) : "";
    const tenantDirectory = await tenantState(tenant);
    if (!tenantDirectory) return { entries };
    const members: string[] = [];
    for await (const member of dashboardMembers(tenantDirectory)) {
      if (member >= afterMember) members.push(member);
    }
    for (const member of members.sort()) {
      const state = await dashboardMember(tenantDirectory, member);
      if (!state) continue;
      const candidates = Object.entries(state.candidates).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      );
      for (const [id, candidate] of candidates) {
        if (member === afterMember && id <= afterId) continue;
        const last = entries[limits.page - 1];
        if (last) return { entries, next: { member: last.member, id: last.id } };
        entries.push(dashboardCandidate(member, id, candidate, state.modifiedAt));
      }
    }
    return { entries };
  }

  async function update<Result>(path: string, change: (state: State) => Promise<Result>) {
    try {
      return await withFileLock(`${path}.lock`, async () => change(await readState(path)));
    } catch (error) {
      if (error instanceof NativeRequestError) throw error;
      if (error instanceof LocalStateBusy)
        throw new NativeRequestError(429, "ANPA tool candidate storage is busy.");
      throw unavailable();
    }
  }

  async function capture(actor: CandidateActor, value: unknown, desktop?: DesktopEvidence) {
    if (actor.role !== "owner") throw forbidden();
    const input = fields(value, [
      "project",
      "task",
      "eventId",
      "reviewerId",
      "evidenceRef",
      "consent",
      "outcome",
      "observation",
    ]);
    if (input.consent !== true || input.outcome === "failed" || input.observation === undefined)
      return { status: "skipped" as const };
    if (input.outcome !== "passed")
      throw new NativeRequestError(400, "Invalid ANPA tool completion outcome.");
    const observation = fields(input.observation, ["actions"]);
    if (!Array.isArray(observation.actions) || observation.actions.length > limits.actions)
      throw new NativeRequestError(400, "Invalid ANPA structured tool observations.");
    if (observation.actions.length === 0) return { status: "skipped" as const };

    const reviewerId = key(input.reviewerId);
    if (reviewerId === actor.user)
      throw new NativeRequestError(400, "An ANPA tool candidate requires an independent reviewer.");
    const evidence = { eventId: key(input.eventId), evidenceRef: key(input.evidenceRef) };
    if (desktop && evidenceDigest(desktop) !== evidence.evidenceRef)
      throw new NativeRequestError(400, "Desktop evidence digest mismatch.");
    const provenance =
      input.project === undefined && input.task === undefined ? undefined : scope(input);
    const candidates = new Map<string, Candidate>();
    for (const action of observation.actions.map(observedAction)) {
      const identity = [actor.tenant, actor.user, reviewerId, provenance, action];
      // Approvals and replay receipts belong to one demonstration, not the whole device policy.
      if (desktop) identity.push("desktop", evidence.evidenceRef);
      const id = digest(JSON.stringify(identity));
      candidates.set(id, {
        ...action,
        id,
        reviewerId,
        ...(provenance ? { scope: provenance } : {}),
        evidence,
        ...(desktop ? { desktop: { evidence: desktop } } : {}),
      });
    }
    const ids = [...candidates.keys()].sort();
    const fingerprint = digest(JSON.stringify([evidence.evidenceRef, ids]));
    const receiptId = digest(evidence.eventId);
    const path = await memberState(actor.tenant, actor.user, true);
    if (!path) throw unavailable();

    return update(path, async (state) => {
      const now = Date.now();
      const cutoff = now - draftRetentionMs;
      const legacyTime = await lstat(path).then(
        ({ mtimeMs }) => mtimeMs,
        () => now,
      );
      // Preserve reviewed evidence and desktop recipes. Legacy drafts use the previous file modification time.
      for (const [id, existing] of Object.entries(state.candidates)) {
        if (existing.review || existing.desktop) continue;
        existing.lastSeenAt ??= Math.trunc(legacyTime);
        if (existing.lastSeenAt <= cutoff) delete state.candidates[id];
      }
      for (const [id, existing] of Object.entries(state.receipts)) {
        existing.createdAt ??= Math.trunc(legacyTime);
        if (existing.createdAt <= cutoff) delete state.receipts[id];
      }
      const receipt = state.receipts[receiptId];
      if (receipt) {
        if (receipt.fingerprint !== fingerprint)
          throw new NativeRequestError(409, "The ANPA tool completion event was already captured.");
        return { status: "captured" as const, ids: receipt.ids };
      }
      for (const [id, candidate] of candidates) {
        const existing = state.candidates[id] ?? candidate;
        if (!existing.desktop && !existing.review) existing.lastSeenAt = now;
        state.candidates[id] = existing;
      }
      if (
        Object.keys(state.candidates).length > limits.candidates ||
        Object.keys(state.receipts).length >= limits.receipts
      )
        throw new NativeRequestError(429, "ANPA tool candidate storage limit reached.");
      state.receipts[receiptId] = { fingerprint, ids, createdAt: now };
      await saveState(path, state);
      return { status: "captured" as const, ids };
    });
  }

  async function list(actor: CandidateActor, value: unknown) {
    if (actor.role !== "owner") throw forbidden();
    const input = fields(value, ["after"]);
    const after = input.after === undefined ? "" : checksum(input.after);
    const path = await memberState(actor.tenant, actor.user);
    if (!path) return { candidates: [] };
    const { candidates } = await readState(path);
    const matching = Object.entries(candidates)
      .filter(([id]) => id > after)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const page = matching.slice(0, limits.page);
    return {
      candidates: page.map(([, candidate]) => candidateView(candidate)),
      ...(matching.length > limits.page ? { next: page.at(-1)?.[0] } : {}),
    };
  }

  function accessible(state: State, actor: CandidateActor, id: string) {
    const candidate = state.candidates[id];
    if (!candidate || (actor.role === "reviewer" && candidate.reviewerId !== actor.user))
      throw notFound();
    return candidate;
  }

  async function inspect(actor: CandidateActor, value: unknown) {
    if (actor.role !== "owner" && actor.role !== "reviewer") throw forbidden();
    const input = fields(value, ["id", "member"]);
    const member =
      input.member === undefined && actor.role === "owner" ? actor.user : key(input.member);
    if (actor.role === "owner" && member !== actor.user) throw notFound();
    const id = checksum(input.id);
    const path = await memberState(actor.tenant, member);
    if (!path) throw notFound();
    return accessible(await readState(path), actor, id);
  }

  async function get(actor: CandidateActor, value: unknown) {
    return candidateView(await inspect(actor, value));
  }

  async function next(actor: CandidateActor, value: unknown) {
    if (actor.role !== "reviewer") throw forbidden();
    const input = fields(value, ["skip"]);
    const skipped = new Set<string>();
    if (input.skip !== undefined) {
      if (!Array.isArray(input.skip) || input.skip.length > limits.candidates)
        throw new NativeRequestError(400, "Expected an ANPA tool candidate skip list.");
      for (const item of input.skip) skipped.add(checksum(item));
    }
    const tenantDirectory = await tenantState(actor.tenant);
    if (!tenantDirectory) return { status: "idle" as const };
    const members: string[] = [];
    for await (const member of dashboardMembers(tenantDirectory)) {
      if (member !== actor.user) members.push(member);
    }
    for (const member of members.sort()) {
      const state = await dashboardMember(tenantDirectory, member);
      if (!state) continue;
      const pending = Object.entries(state.candidates)
        .filter(
          ([id, candidate]) =>
            !skipped.has(id) &&
            candidate.reviewerId === actor.user &&
            candidate.reviewerId !== unassignedReviewer &&
            !candidate.review,
        )
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
      const claimed = pending[0];
      if (!claimed) continue;
      const [id, candidate] = claimed;
      return {
        /** Candidate owner in the current tenant. */
        member,
        /** Desktop demonstrations require a separate inspect before review. */
        desktop: Boolean(candidate.desktop),
        ...candidateView(candidate),
        id,
      };
    }
    return { status: "idle" as const };
  }

  async function desktopCandidates(actor: CandidateActor) {
    if (actor.role !== "owner") throw forbidden();
    const path = await memberState(actor.tenant, actor.user);
    if (!path) return [];
    return Object.values((await readState(path)).candidates).filter((item) => item.desktop);
  }

  async function recordReplay(actor: CandidateActor, id: string, hash: string) {
    if (actor.role !== "owner") throw forbidden();
    const path = await memberState(actor.tenant, actor.user);
    if (!path) throw notFound();
    return update(path, async (state) => {
      const candidate = accessible(state, actor, checksum(id));
      if (
        !candidate.desktop ||
        candidate.review?.decision !== "approved" ||
        candidate.review.reviewerId !== candidate.reviewerId ||
        digest(JSON.stringify(candidate.desktop.evidence)) !== checksum(hash)
      )
        throw forbidden();
      candidate.desktop.verified = { hash, at: new Date().toISOString() };
      await saveState(path, state);
    });
  }

  async function review(actor: CandidateActor, value: unknown) {
    if (actor.role !== "reviewer") throw forbidden();
    const input = fields(value, ["id", "member", "decision", "evidenceRef"]);
    const member = key(input.member);
    if (member === actor.user) throw forbidden();
    const id = checksum(input.id);
    const { decision } = input;
    if (decision !== "approved" && decision !== "rejected")
      throw new NativeRequestError(400, "Invalid ANPA tool candidate decision.");
    const evidenceRef = key(input.evidenceRef);
    const reviewRecord: NonNullable<Candidate["review"]> = {
      reviewerId: actor.user,
      decision,
      evidenceRef,
    };
    const path = await memberState(actor.tenant, member);
    if (!path) throw notFound();

    return update(path, async (state) => {
      const candidate = accessible(state, actor, id);
      if (candidate.review) {
        if (candidate.review.decision !== decision || candidate.review.evidenceRef !== evidenceRef)
          throw new NativeRequestError(409, "ANPA tool candidate review was already recorded.");
      } else {
        candidate.review = reviewRecord;
        await saveState(path, state);
      }
      return { status: "recorded" as const, id, review: reviewRecord };
    });
  }

  return {
    capture,
    list,
    get,
    next,
    review,
    inspect,
    desktopCandidates,
    recordReplay,
    dashboard,
    dashboardPage,
    markPublished: async (tenant: string, memberName: string, id: string) => {
      const path = await memberState(tenant, key(memberName));
      if (!path) return false;
      return update(path, async (state) => {
        const candidate = state.candidates[checksum(id)];
        if (candidate?.review?.decision !== "approved" || candidate.desktop) return false;
        if (candidate.publishedAt === undefined) {
          candidate.publishedAt = Date.now();
          await saveState(path, state);
        }
        return true;
      });
    },
    syncPublished: async (tenant: string, capabilities: readonly string[]) => {
      const wanted = new Set(capabilities.map((capability) => toolId(capability)));
      if (wanted.size === 0) return 0;
      const tenantDirectory = await tenantState(tenant);
      if (!tenantDirectory) return 0;
      let marked = 0;
      for await (const memberName of dashboardMembers(tenantDirectory)) {
        const path = await memberState(tenant, memberName);
        if (!path) continue;
        marked += await update(path, async (state) => {
          let changed = 0;
          const now = Date.now();
          for (const candidate of Object.values(state.candidates)) {
            if (
              candidate.review?.decision !== "approved" ||
              candidate.desktop ||
              candidate.publishedAt !== undefined
            )
              continue;
            let capability: string;
            try {
              capability = toolId(candidate.capability);
            } catch {
              continue;
            }
            if (!wanted.has(capability)) continue;
            candidate.publishedAt = now;
            changed++;
          }
          if (changed) await saveState(path, state);
          return changed;
        });
      }
      return marked;
    },
    approved: async (tenant: string) => {
      const tenantDirectory = await tenantState(tenant);
      if (!tenantDirectory) return [];
      const approved: Array<Candidate & { member: string }> = [];
      for await (const member of dashboardMembers(tenantDirectory)) {
        const state = await dashboardMember(tenantDirectory, member);
        if (!state) continue;
        for (const candidate of Object.values(state.candidates)) {
          if (
            candidate.review?.decision === "approved" &&
            !candidate.desktop &&
            candidate.publishedAt === undefined
          )
            approved.push({ ...candidate, member });
        }
      }
      return approved;
    },
  };
}
