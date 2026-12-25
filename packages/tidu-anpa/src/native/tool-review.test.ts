import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalProject, normalizePlan, planOptimizes, samePlanEffect, scope } from "./plan.js";
import { decodeFieldType, matchesToolField, toolFields } from "./tool-reference.js";
import {
  decideCandidateReview,
  decideCapabilityReview,
  decidePlanReview,
  hostToolRecord,
  reviewIdleMilliseconds,
  startReviewLoop,
} from "./tool-review.js";

const candidate = {
  operation: "fixture.examine",
  capability: "fixture.examine",
  readOnly: true,
  inputs: { "record-id": "string" },
  outputs: { count: "integer" },
  evidence: { eventId: "event-a", evidenceRef: "evidence-a" },
  status: "pending_review",
};

const plan = {
  appliesWhen: "The fixture is available.",
  excludesWhen: "The fixture is unavailable.",
  steps: ["Inspect the fixture."],
  checkpoints: ["The fixture is inspected."],
  stopWhen: "The inspection fails.",
  acceptance: ["old-fixture"],
};

test("candidate review approves a complete contract and rejects incomplete evidence", () => {
  assert.equal(decideCandidateReview(candidate), "approved");
  assert.equal(decideCandidateReview({ ...candidate, status: "reviewed" }), "rejected");
  assert.equal(decideCandidateReview({ ...candidate, evidence: {} }), "rejected");
  assert.equal(decideCandidateReview({ ...candidate, outputs: {} }), "rejected");
  assert.equal(
    decideCandidateReview({ ...candidate, inputs: { "record-id": ["string", "null"] } }),
    "approved",
  );
  assert.equal(
    decideCandidateReview({
      ...candidate,
      operation: "password=fixture-secret",
    }),
    "rejected",
  );
  assert.equal(decideCandidateReview({ ...candidate, desktop: true }), "rejected");
  assert.equal(
    decideCandidateReview(
      { ...candidate, desktop: true },
      { applications: ["Notes"], actions: ["press"] },
    ),
    "approved",
  );
});

test("capability and plan review approve complete contracts and reject incomplete evidence", () => {
  const capability = {
    status: "pending_review",
    capability: "desktop.control",
    version: "1.0.0",
    actions: ["AXPress"],
    proof: "a".repeat(64),
  };
  assert.equal(decideCapabilityReview(capability), "approved");
  assert.equal(decideCapabilityReview({ ...capability, actions: [] }), "rejected");
  assert.equal(decideCapabilityReview({ ...capability, version: "1" }), "rejected");
  const review = {
    reviewed: false,
    plan,
    origin: { sourceRef: "fixture-source", evidence: { "old-fixture": "fixture-evidence" } },
  };
  assert.equal(decidePlanReview(review), "approved");
  assert.equal(decidePlanReview({ ...review, origin: {} }), "rejected");
  assert.equal(
    decidePlanReview({
      ...review,
      origin: { sourceRef: "fixture-source", evidence: { "old-fixture": true } },
    }),
    "rejected",
  );
  assert.equal(
    decidePlanReview({
      ...review,
      plan: { ...plan, steps: ["The fixture is available."] },
    }),
    "rejected",
  );
  assert.equal(decidePlanReview({ ...review, current: plan }), "rejected");
  const optimized = {
    ...plan,
    steps: ["Inspect the fixture."],
    stopWhen: "The inspection fails or the fixture reports an error.",
  };
  assert.equal(samePlanEffect(normalizePlan(plan), normalizePlan(optimized)), false);
  assert.equal(planOptimizes(normalizePlan(plan), normalizePlan(optimized)), true);
  assert.equal(decidePlanReview({ ...review, current: plan, plan: optimized }), "approved");
});

test("tool field types accept unions and schema declarations", () => {
  assert.deepEqual(toolFields({ "record-id": ["string", "null"] }), {
    "record-id": ["string", "null"],
  });
  const schema = decodeFieldType({
    type: "object",
    properties: { count: "integer" },
    required: ["count"],
  });
  assert.equal(matchesToolField({ count: 2 }, schema), true);
  assert.equal(matchesToolField({ count: "2" }, schema), false);
  assert.equal(matchesToolField("target", ["string", "null"]), true);
  assert.equal(matchesToolField([], { type: "array", items: "string" }), true);
});

test("review loop drains immediately, coalesces requests, and waits when idle", async () => {
  let drains = 0;
  let release: (() => void) | undefined;
  const loop = startReviewLoop(async () => {
    drains += 1;
    if (drains === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
  }, 40);
  const started = Date.now();
  while (drains < 1 && Date.now() - started < 200)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(drains, 1);
  loop.request();
  loop.request();
  release?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(drains, 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(drains, 3);
  loop.stop();
  const stopped = drains;
  loop.request();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(drains, stopped);
  assert.equal(reviewIdleMilliseconds, 15_000);
});

test("project aliases and approved host tools stay on the automatic path", () => {
  assert.equal(canonicalProject("AI-Tidu9"), "jf-anpa");
  assert.deepEqual(scope({ project: "AI-Tidu9", task: "Publish-Current-Chrome" }), {
    project: "jf-anpa",
    task: "publish-current-chrome",
  });
  assert.deepEqual(
    hostToolRecord(
      {
        operation: "fixture.examine",
        capability: "fixture.examine",
        inputs: { "record-id": "string" },
        outputs: { count: "integer" },
        targetInput: "record-id",
      },
      ["member-a"],
    ),
    {
      id: "fixture.examine",
      version: "1.0.0",
      description: "fixture.examine",
      inputs: { "record-id": "string" },
      outputs: { count: "integer" },
      execution: "host",
      readOnly: true,
      members: ["member-a"],
      dispatch: { capability: "fixture.examine", targetInput: "record-id" },
    },
  );
});
