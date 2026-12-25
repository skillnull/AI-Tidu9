import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { capability, type DesktopEvidence, evidenceDigest } from "./desktop/recipe.js";
import { atomicWriteObject } from "./files.js";
import { digest, unassignedReviewer } from "./plan.js";
import { createToolCandidateStore } from "./tool-candidates.js";
import { createToolLibrary } from "./tool-library.js";

const member = { tenant: "tenant-a", user: "member-a", role: "owner" } as const;
const reviewer = { tenant: member.tenant, user: "reviewer-a", role: "reviewer" } as const;
const sampleAction = {
  operation: "fixture.examine",
  readOnly: true,
  inputs: { "record-id": "string", include: "boolean", resources: "array" },
  outputs: { count: "integer" },
  targetInput: "record-id",
  resourcesInput: "resources",
};
const completion = {
  eventId: "event-a",
  evidenceRef: "evidence-a",
  reviewerId: reviewer.user,
  consent: true,
  outcome: "passed",
  observation: { actions: [sampleAction] },
};

test("only consented structured owner actions produce private candidates", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-tool-candidates-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createToolCandidateStore(root);

  assert.deepEqual(await store.capture(member, { ...completion, consent: false }), {
    status: "skipped",
  });
  assert.deepEqual(await store.capture(member, { ...completion, outcome: "failed" }), {
    status: "skipped",
  });
  assert.deepEqual(await store.capture(member, { ...completion, observation: undefined }), {
    status: "skipped",
  });
  await assert.rejects(store.capture(reviewer, completion), { status: 403 });
  await assert.rejects(store.capture(member, { ...completion, member: "someone-else" }), {
    status: 400,
  });
  await assert.rejects(store.capture(member, { ...completion, reviewerId: member.user }), {
    status: 400,
  });
  await assert.rejects(store.capture(member, { ...completion, project: "a-project" }), {
    status: 400,
  });
  for (const action of [
    { ...sampleAction, executable: "/private/adapter" },
    { ...sampleAction, rawOutput: "raw-fixture-value" },
    { ...sampleAction, inputs: { "record-id": "actual-fixture-value" } },
    { ...sampleAction, targetInput: "include" },
    { ...sampleAction, resourcesInput: "record-id" },
  ]) {
    await assert.rejects(
      store.capture(member, {
        ...completion,
        observation: { actions: [sampleAction, action] },
      }),
      { status: 400 },
    );
  }
  assert.deepEqual(await readdir(root), []);

  const captured = await store.capture(member, completion);
  assert.ok(captured.status === "captured");
  const [id] = captured.ids;
  assert.ok(id);
  assert.match(id, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    await store.capture(member, {
      ...completion,
      observation: {
        actions: [
          {
            ...sampleAction,
            inputs: { resources: "array", include: "boolean", "record-id": "string" },
          },
        ],
      },
    }),
    captured,
  );
  await assert.rejects(store.capture(member, { ...completion, evidenceRef: "reused-id" }), {
    status: 409,
  });
  assert.deepEqual(
    await store.capture(member, { ...completion, eventId: "later", evidenceRef: "evidence-b" }),
    captured,
  );

  const newProcess = createToolCandidateStore(root);
  const candidate = {
    ...sampleAction,
    capability: sampleAction.operation,
    id,
    reviewerId: reviewer.user,
    evidence: { eventId: completion.eventId, evidenceRef: completion.evidenceRef },
    status: "pending_review",
  };
  assert.deepEqual(await newProcess.list(member, {}), { candidates: [candidate] });
  assert.deepEqual(await newProcess.get(member, { id }), candidate);
  assert.deepEqual(await newProcess.get(reviewer, { id, member: member.user }), candidate);
  assert.deepEqual(await newProcess.next(reviewer, {}), {
    member: member.user,
    desktop: false,
    ...candidate,
  });
  assert.deepEqual(await newProcess.next(reviewer, { skip: [id] }), { status: "idle" });
  await assert.rejects(newProcess.next(reviewer, { skip: ["bad"] }), { status: 400 });
  assert.deepEqual(await newProcess.next({ ...reviewer, user: "unassigned-reviewer" }, {}), {
    status: "idle",
  });
  await assert.rejects(newProcess.next(member, {}), { status: 403 });
  assert.deepEqual(await newProcess.list({ ...member, tenant: "tenant-b" }, {}), {
    candidates: [],
  });
  await assert.rejects(
    newProcess.get({ ...reviewer, tenant: "tenant-b" }, { id, member: member.user }),
    { status: 404 },
  );
  await assert.rejects(
    newProcess.get({ ...reviewer, user: "unassigned-reviewer" }, { id, member: member.user }),
    { status: 404 },
  );
  await assert.rejects(
    newProcess.get({ ...member, user: "other-member" }, { id, member: member.user }),
    { status: 404 },
  );
  const statePath = join(root, member.tenant, member.user, "candidates.json");
  assert.equal((await stat(statePath)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(statePath, "utf8"), /raw-fixture-value|actual-fixture-value/u);
});

test("independent review cannot publish and targetless or stateful observations stay reviewable", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-tool-candidates-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createToolCandidateStore(root);
  const action = {
    operation: "fixture.mark",
    capability: "mark.fixture",
    readOnly: false,
    inputs: {},
    outputs: {},
    targetInput: null,
  };
  const captureWithScope = {
    ...completion,
    project: "sample-project",
    task: "sample-task",
    observation: { actions: [action, action] },
  };
  const [first, duplicate] = await Promise.all([
    store.capture(member, captureWithScope),
    store.capture(member, captureWithScope),
  ]);
  assert.ok(first.status === "captured");
  assert.deepEqual(duplicate, first);
  assert.equal(first.ids.length, 1);
  const [id] = first.ids;
  assert.ok(id);
  const captured = await store.get(member, { id });
  assert.equal(captured.readOnly, false);
  assert.equal(captured.targetInput, null);
  assert.deepEqual(captured.scope, { project: "sample-project", task: "sample-task" });
  assert.deepEqual(captured.outputs, {});

  const decision = { id, member: member.user, decision: "approved", evidenceRef: "review-proof" };
  await assert.rejects(store.review(member, decision), { status: 403 });
  await assert.rejects(store.review({ ...reviewer, user: "other-reviewer" }, decision), {
    status: 404,
  });
  const review = {
    reviewerId: reviewer.user,
    decision: decision.decision,
    evidenceRef: decision.evidenceRef,
  };
  assert.deepEqual(await store.review(reviewer, decision), { status: "recorded", id, review });
  assert.deepEqual(await store.review(reviewer, decision), { status: "recorded", id, review });
  await assert.rejects(store.review(reviewer, { ...decision, decision: "rejected" }), {
    status: 409,
  });
  assert.deepEqual(await store.get(member, { id }), { ...captured, status: "reviewed", review });
  assert.deepEqual(await store.next(reviewer, {}), { status: "idle" });

  const tools = join(root, "active-tools");
  await mkdir(tools, { mode: 0o700 });
  const active = createToolLibrary(tools);
  assert.deepEqual(await active.run("tool-list", member, {}), { tools: [] });
  await assert.rejects(
    active.run("tool-call", member, {
      id: action.operation,
      version: "1.0.0",
      inputs: {},
    }),
    { status: 404 },
  );
});

test("a changed desktop example never inherits an approval or replay under the same policy", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-tool-candidates-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createToolCandidateStore(root);
  const application = "org.example.sample";
  const evidence: DesktopEvidence = {
    version: 1,
    applications: [application],
    actions: ["AXPress"],
    example: {
      application,
      control: { role: "AXCheckBox", name: "Option", identifier: "first" },
      selected: true,
      action: "AXPress",
    },
  };
  const action = {
    operation: "desktop.sample",
    capability,
    readOnly: false,
    inputs: { application: "string" },
    outputs: { actions: "integer" },
    targetInput: "application",
  };
  const event = {
    ...completion,
    observation: { actions: [action] },
    evidenceRef: evidenceDigest(evidence),
  };
  const captured = await store.capture(member, event, evidence);
  assert.ok(captured.status === "captured");
  const [id] = captured.ids;
  assert.ok(id);
  await store.review(reviewer, {
    id,
    member: member.user,
    decision: "approved",
    evidenceRef: "verified",
  });
  await store.recordReplay(member, id, event.evidenceRef);
  const original = await store.inspect(member, { id });
  assert.equal(original.desktop?.verified?.hash, event.evidenceRef);
  const reopened = createToolCandidateStore(root);
  assert.deepEqual(
    await reopened.capture(member, { ...event, eventId: "same" }, evidence),
    captured,
  );
  for (const change of ["control", "state"]) {
    const next = structuredClone(evidence);
    if (change === "control") next.example.control.identifier = "second";
    else next.example.selected = false;
    const changed = { ...event, eventId: change };
    await assert.rejects(reopened.capture(member, changed, next), { status: 400 });
    const result = await reopened.capture(
      member,
      { ...changed, evidenceRef: evidenceDigest(next) },
      next,
    );
    assert.ok(result.status === "captured");
    const [nextId] = result.ids;
    assert.ok(nextId);
    assert.notEqual(nextId, id);
    const candidate = await reopened.inspect(member, { id: nextId });
    assert.equal(candidate.review, undefined);
    assert.deepEqual(candidate.desktop, { evidence: next });
    await assert.rejects(reopened.recordReplay(member, nextId, evidenceDigest(next)), {
      status: 403,
    });
  }
  assert.deepEqual(await reopened.inspect(member, { id }), original);

  // Earlier stores keyed desktop candidates by contract alone. Direct inspection must still work.
  const legacy = digest(
    JSON.stringify([member.tenant, member.user, reviewer.user, null, action, "desktop"]),
  );
  const previous = { ...original, id: legacy };
  await atomicWriteObject(join(root, member.tenant, member.user, "candidates.json"), {
    schemaVersion: 1,
    candidates: { [legacy]: previous },
    receipts: {},
  });
  const upgraded = createToolCandidateStore(root);
  assert.deepEqual(await upgraded.inspect(member, { id: legacy }), previous);
  assert.deepEqual(await upgraded.desktopCandidates(member), [previous]);
});

test("unassigned candidates wait for review and stale draft storage is reclaimed", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-draft-candidate-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createToolCandidateStore(root);
  const draft = { ...completion, reviewerId: unassignedReviewer };
  const first = await store.capture(member, draft);
  assert.equal(first.status, "captured");
  if (first.status !== "captured") throw Error("Expected captured tool candidate.");
  const [id] = first.ids;
  assert.ok(id);
  assert.equal((await store.get(member, { id })).status, "awaiting_reviewer");
  assert.equal((await store.dashboard(member.tenant)).awaitingReviewer, 1);
  await assert.rejects(
    store.review(reviewer, {
      id,
      member: member.user,
      decision: "approved",
      evidenceRef: "independent-review",
    }),
    { status: 404 },
  );
  const path = join(root, member.tenant, member.user, "candidates.json");
  const record = JSON.parse(await readFile(path, "utf8"));
  record.candidates[id].lastSeenAt = 0;
  record.receipts[digest(draft.eventId)].createdAt = 0;
  await atomicWriteObject(path, record);
  assert.equal(
    (await store.capture(member, { ...completion, eventId: "fresh-event" })).status,
    "captured",
  );
  const current = await store.dashboard(member.tenant);
  assert.equal(current.awaitingReviewer, 0);
  assert.equal(current.pendingReview, 1);
  assert.equal(
    Object.hasOwn(JSON.parse(await readFile(path, "utf8")).receipts, digest(draft.eventId)),
    false,
  );
});

test("candidate dashboard pages traverse members in order and omit private evidence", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-tool-candidates-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createToolCandidateStore(root);
  const capture = async (user: string, eventId: string, count: number) => {
    const result = await store.capture(
      { ...member, user },
      {
        ...completion,
        eventId,
        observation: {
          actions: Array.from({ length: count }, (_, index) => ({
            ...sampleAction,
            operation: `${eventId}-${index}`,
          })),
        },
      },
    );
    assert.ok(result.status === "captured");
    return result.ids;
  };
  const second = "member-b";
  const secondIds = await capture(second, "second-member", 3);
  const firstIds = [
    ...(await capture(member.user, "first-event", 12)),
    ...(await capture(member.user, "later-event", 5)),
  ].sort();
  const [reviewed] = firstIds;
  assert.ok(reviewed);
  await store.review(reviewer, {
    id: reviewed,
    member: member.user,
    decision: "approved",
    evidenceRef: "private-review-evidence",
  });

  const first = await store.dashboardPage(member.tenant);
  assert.equal(first.entries.length, 16);
  assert.deepEqual(first.next, { member: member.user, id: firstIds[15] });
  const next = await store.dashboardPage(member.tenant, first.next);
  assert.equal(next.next, undefined);
  assert.deepEqual(
    [...first.entries, ...next.entries].map(({ member, id }) => [member, id]),
    [...firstIds.map((id) => [member.user, id]), ...secondIds.map((id) => [second, id])],
  );
  assert.equal(first.entries[0]?.decision, "approved");
  assert.equal(first.entries[0]?.published, undefined);
  assert.equal((await store.approved(member.tenant)).length, 1);
  assert.equal(typeof first.entries[0]?.capability, "string");
  assert.equal(await store.syncPublished(member.tenant, [first.entries[0]?.capability ?? ""]), 1);
  const publishedPage = await store.dashboardPage(member.tenant);
  assert.equal(publishedPage.entries[0]?.published, true);
  assert.equal(typeof publishedPage.entries[0]?.publishedAt, "number");
  assert.equal((await store.dashboard(member.tenant)).approved, 0);
  assert.equal((await store.approved(member.tenant)).length, 0);
  assert.doesNotMatch(JSON.stringify({ first, next }), /reviewerId|evidence|inputs|outputs/u);
  assert.deepEqual(await store.dashboardPage("other-tenant", first.next), { entries: [] });
  await assert.rejects(store.dashboardPage(member.tenant, { ...first.next, tenant: "other" }), {
    status: 400,
  });
});

test("candidate storage refuses symlink tenant or member directories", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-tool-candidates-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outside = await mkdtemp(join(tmpdir(), "anpa-unrelated-"));
  context.after(() => rm(outside, { recursive: true, force: true }));
  const tenant = join(root, member.tenant);
  await mkdir(tenant, { mode: 0o700 });
  await symlink(outside, join(tenant, member.user), "dir");
  const store = createToolCandidateStore(root);
  await assert.rejects(store.capture(member, completion), { status: 503 });
  assert.deepEqual(await readdir(outside), []);
});
