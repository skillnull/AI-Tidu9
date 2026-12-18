import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createDesktopCatalog } from "./desktop/catalog.js";
import { type Control, Demonstration, type DesktopDriver } from "./desktop/recipe.js";
import { createDesktopRegistry } from "./desktop/registry.js";
import type { Delegation } from "./desktop/task.js";
import { routeHostAction } from "./host-route.js";
import { NativeRequestError } from "./plan.js";
import type { Actor } from "./storage.js";
import { createToolCandidateStore } from "./tool-candidates.js";

const member = { tenant: "tenant-a", user: "member-a", role: "owner" } as const;
const reviewer = { tenant: member.tenant, user: "reviewer-a", role: "reviewer" } as const;
const newApp = () => `org.example.sample${randomUUID()}`;
const application = newApp();
const other = newApp();
const control = (selected: boolean, role: Control["role"] = "AXCheckBox"): Control => ({
  role,
  name: `Option ${randomUUID()}`,
  identifier: randomUUID(),
  selected,
  actions: ["AXPress"],
});
const toggled = (value: Control) => ({ ...value, selected: !value.selected });

function learn(...samples: Control[][]) {
  const recording = new Demonstration(application);
  for (const controls of samples) recording.sample(controls);
  return recording.finish();
}

test("only the first unambiguous observation becomes evidence", () => {
  const first = control(false);
  const second = control(true);
  const changed = toggled(first);
  const evidence = learn(
    [second, first],
    [first, second],
    [second, changed],
    [changed, second],
    [toggled(second), changed],
  );
  const { role, name, identifier } = first;
  assert.deepEqual(evidence, {
    application,
    control: { role, name, identifier },
    selected: changed.selected,
    action: "AXPress",
  });
});

test("a radio group change learns only the newly selected control", () => {
  const previous = control(true, "AXRadioButton");
  const next = control(false, "AXRadioButton");
  const evidence = learn([previous, next], [toggled(next), toggled(previous)]);
  assert.equal(evidence.control.name, next.name);
  assert.equal(evidence.selected, true);
});

test("empty, unchanged, ambiguous and unordered changes cannot become executable", () => {
  const first = control(false);
  const second = control(false);
  assert.throws(() => learn());
  assert.throws(() => learn([first], [{ ...first }]));
  assert.throws(() => learn([first, { ...first }], [toggled(first), first]));
  assert.throws(() => learn([first, second], [toggled(first), toggled(second)]));
  assert.throws(() => learn([first], [second]));
  const unsupported = { ...first, actions: ["AXIncrement"] };
  assert.throws(() => learn([unsupported], [toggled(unsupported)]));
});

test("only semantic evidence affects identity, never extra data from a frame", () => {
  const option = control(false, "AXButton");
  const frame = { ...option, bounds: [10, 20, 30, 40], text: randomUUID(), window: randomUUID() };
  const changed = { ...toggled(frame), bounds: [50, 60, 70, 80], text: randomUUID() };
  assert.deepEqual(learn([frame], [changed]), learn([option], [toggled(option)]));
});

async function desktopContext(
  context: TestContext,
  team?: Parameters<typeof createDesktopRegistry>[3],
  owner: Actor = member,
) {
  const root = await mkdtemp(join(tmpdir(), "anpa-desktop-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const policyPath = join(root, "policy.json");
  const policy = {
    tenant: owner.tenant,
    member: owner.user,
    applications: [application, other],
    actions: ["AXPress", "AXIncrement"],
  };
  await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
  const candidates = createToolCandidateStore(root);
  const performed: { target: string; identifier: string; action: string }[] = [];
  type Activation = Parameters<DesktopDriver["snapshot"]>[1];
  const reads: { target: string; activate?: Activation; allowBackgroundRead?: boolean }[] = [];
  const scenes = new Map<string, Control[]>();
  const source: {
    sample?: (controls: Control[]) => void;
    interrupted?: boolean;
    unchanged?: boolean;
    denied?: "snapshot" | "perform";
    afterSnapshot?: () => Promise<unknown>;
    visibleText?: string;
    frontmost?: string;
  } = {};
  const snapshot = async (target: string) => {
    if (source.denied === "snapshot") throw new NativeRequestError(403, "Access denied.");
    const controls = structuredClone(scenes.get(target) ?? []);
    await source.afterSnapshot?.();
    return controls;
  };
  const driver = {
    async observe(target: string, sample: (controls: Control[]) => void) {
      assert.equal(target, application);
      assert.equal(source.sample, undefined);
      source.sample = sample;
      sample(await snapshot(target));
      return () => {
        source.sample = undefined;
      };
    },
    async snapshot(target: string, activate?: Activation, allowBackgroundRead?: boolean) {
      reads.push({ target, activate, allowBackgroundRead });
      if (source.frontmost !== undefined && source.frontmost !== target) {
        if (activate === true || (activate === "running" && scenes.has(target)))
          source.frontmost = target;
        else if (!allowBackgroundRead) throw new NativeRequestError(422, "Not in front.");
      }
      return snapshot(target);
    },
    async perform(target: string, item: Control, action: string, expectedText?: string) {
      if (source.denied === "perform") throw new NativeRequestError(403, "Access denied.");
      performed.push({ target, identifier: item.identifier, action });
      if (source.interrupted) throw new Error("Lost the target after an action.");
      const controls = await snapshot(target);
      if (source.unchanged) return { controls };
      const updated = controls.map((current) =>
        current.identifier === item.identifier && current.selected !== undefined
          ? toggled(current)
          : current,
      );
      scenes.set(target, updated);
      return {
        controls: updated,
        matchedText: expectedText !== undefined && expectedText === source.visibleText,
      };
    },
  };
  const restart = () =>
    createDesktopRegistry(policyPath, createToolCandidateStore(root), driver, team);
  const desktop = restart();
  const run = (
    action: Parameters<typeof desktop.run>[0],
    input: Record<string, unknown> = {},
    actor: Actor = owner,
  ) => desktop.run(action, actor, input, [reviewer.user]);
  const start = async (initial: Control[] = []) => {
    scenes.set(application, initial);
    const observed = await run("desktop-start", { application, consent: true });
    assert.ok("session" in observed && typeof observed.session === "string");
    return { session: observed.session };
  };
  const capture = async (original: Control) => {
    const session = await start([original]);
    assert.ok(source.sample);
    const current = [toggled(original)];
    scenes.set(application, current);
    source.sample(current);
    const result = await run("desktop-finish", session);
    assert.equal(source.sample, undefined);
    assert.ok("status" in result && result.status === "pending_review");
    assert.ok("id" in result && typeof result.id === "string");
    assert.ok("capability" in result && typeof result.capability === "string");
    return { id: result.id, capability: result.capability };
  };
  const approve = (id: string) =>
    candidates.review(reviewer, {
      id,
      member: owner.user,
      decision: "approved",
      evidenceRef: "independent-review",
    });
  const verified = async () => {
    const original = control(false);
    const { id } = await capture(original);
    await approve(id);
    scenes.set(application, [original]);
    await run("desktop-verify", { id, consent: true });
  };
  const discover = async (target: string) => {
    const frame = await run("desktop-snapshot", { application: target });
    assert.ok("controls" in frame && Array.isArray(frame.controls));
    return frame.controls;
  };
  const revoke = () =>
    writeFile(policyPath, JSON.stringify({ ...policy, applications: [application] }));
  return {
    desktop,
    restart,
    run,
    start,
    capture,
    approve,
    verified,
    discover,
    performed,
    reads,
    source,
    scenes,
    revoke,
    candidates,
  };
}

test("observation requires consent and an authorized app and rejects supplied evidence", async (context) => {
  const { run, start, source } = await desktopContext(context);
  const request = { application, consent: true };
  await assert.rejects(run("desktop-start", { ...request, consent: false }));
  await assert.rejects(run("desktop-start", { ...request, application: newApp() }));
  await assert.rejects(run("desktop-start", request, { ...member, tenant: "other" }));
  await assert.rejects(run("desktop-start", request, { ...member, user: "other" }));
  await assert.rejects(run("desktop-start", { ...request, example: control(false) }));
  assert.equal(source.sample, undefined);
  const session = await start([control(false)]);
  await run("desktop-cancel", session);
  assert.equal(source.sample, undefined);
  await assert.rejects(run("desktop-finish", session));
  assert.deepEqual(await run("desktop-capabilities"), { capabilities: [] });
});

test("verification requires independent review, a reset state and an observable effect", async (context) => {
  const { restart, run, capture, approve, source, performed, candidates, scenes, discover } =
    await desktopContext(context);
  const original = control(true);
  const { id, capability } = await capture(original);
  const verify = { id, consent: true };
  const inspected = await run("desktop-inspect", { id, member: member.user }, reviewer);
  assert.ok("example" in inspected);
  assert.deepEqual(inspected.example, learn([original], [toggled(original)]));
  assert.equal("desktop" in (await candidates.get(member, { id })), false);
  await assert.rejects(
    run("desktop-inspect", { id, member: member.user }, { ...reviewer, user: "other" }),
  );
  await assert.rejects(run("desktop-verify", verify));
  await assert.rejects(discover(other));
  await approve(id);
  await assert.rejects(run("desktop-verify", { id, consent: false }));
  await assert.rejects(run("desktop-verify", verify), { status: 409 });
  assert.equal(performed.length, 0);

  scenes.set(application, [original]);
  source.unchanged = true;
  await assert.rejects(run("desktop-verify", verify), { status: 422 });
  assert.equal(performed.length, 1);
  assert.deepEqual(await run("desktop-capabilities"), { capabilities: [] });
  await assert.rejects(discover(other));
  source.unchanged = false;
  const verified = await run("desktop-verify", verify);
  assert.ok("status" in verified && verified.status === "verified");
  const fresh = restart();
  const visible = await fresh.run("desktop-capabilities", member, {}, [reviewer.user]);
  assert.ok("capabilities" in visible && Array.isArray(visible.capabilities));
  assert.equal(visible.capabilities.length, 1);
  assert.equal(visible.capabilities[0]?.capability, capability);
  assert.equal(performed.length, 2);
});

test("a fresh app exposes live roles and actions independently of the demonstration", async (context) => {
  const { desktop, verified, discover, scenes, performed } = await desktopContext(context);
  await verified();
  const newControl = {
    role: "AXStepper",
    identifier: randomUUID(),
    name: randomUUID(),
    actions: ["AXIncrement", "AXDecrement"],
  };
  scenes.set(other, [newControl]);
  const [live] = await discover(other);
  assert.ok(live);
  assert.equal(live.name, newControl.name);
  assert.equal(live.role, newControl.role);
  assert.deepEqual(live.actions, ["AXIncrement"]);
  assert.equal(live.selected, undefined);
  const routed = await routeHostAction(
    {
      kind: "tool",
      local: "missing",
      target: other,
      capability: "desktop.control",
      inputs: { ref: live.ref, action: "AXIncrement" },
    },
    (action) => desktop.route(member, action),
    async () => assert.fail("Unexpected explicit workflow"),
    async () => assert.fail("Unexpected workflow search"),
  );
  assert.ok(routed && typeof routed === "object" && "status" in routed);
  assert.equal(routed.status, "tool_executed");
  assert.equal(performed.length, 2);
  assert.deepEqual(performed.at(-1), {
    target: other,
    identifier: newControl.identifier,
    action: "AXIncrement",
  });
});

test("each reference binds the control, window, app, permissions and current state", async (context) => {
  const { desktop, verified, discover, scenes, performed, revoke } = await desktopContext(context);
  await verified();
  const option = { ...control(false), window: randomUUID() };
  scenes.set(application, [option]);
  scenes.set(other, [option, { ...option }]);
  assert.deepEqual(await discover(other), []);
  for (const changed of [
    [option, { ...option }],
    [toggled(option)],
    [{ ...option, window: randomUUID() }],
    [{ ...option, actions: ["AXIncrement"] }],
  ]) {
    scenes.set(other, [option]);
    const [live] = await discover(other);
    assert.ok(live);
    scenes.set(other, changed);
    await assert.rejects(desktop.route(member, requestFor(live.ref)));
  }
  scenes.set(other, [option]);
  const [live] = await discover(other);
  assert.ok(live);
  const request = requestFor(live.ref);
  await assert.rejects(desktop.route(member, { ...request, target: application }));
  await assert.rejects(desktop.route({ ...member, user: "other" }, request));
  await assert.rejects(
    desktop.route(member, { ...request, inputs: { ...request.inputs, action: "AXIncrement" } }),
  );
  await revoke();
  await assert.rejects(discover(other));
  await assert.rejects(desktop.route(member, request));
  assert.equal(performed.length, 1);
});

function requestFor(ref: string) {
  return {
    capability: "desktop.control",
    target: other,
    inputs: { ref, action: "AXPress" },
    resources: [],
  };
}

test("actions consume their reference even when the control disappears during execution", async (context) => {
  const { desktop, verified, discover, scenes, performed, source } = await desktopContext(context);
  await verified();
  scenes.set(other, [control(false)]);
  const [live] = await discover(other);
  assert.ok(live);
  const request = requestFor(live.ref);
  assert.equal((await desktop.route(member, request)).status, "tool_executed");
  await assert.rejects(desktop.route(member, request));
  assert.equal(performed.length, 2);

  const [latest] = await discover(other);
  assert.ok(latest);
  const again = requestFor(latest.ref);
  source.interrupted = true;
  await assert.rejects(desktop.route(member, again), { status: 422 });
  await assert.rejects(desktop.route(member, again));
  assert.equal(performed.length, 3);
});

function assertReceipt(result: unknown, verified: boolean) {
  assert.ok(result && typeof result === "object" && "status" in result && "outputs" in result);
  assert.equal(result.status, "tool_executed");
  const { outputs } = result;
  assert.ok(
    outputs && typeof outputs === "object" && "actions" in outputs && "verified" in outputs,
  );
  assert.equal(outputs.actions, 1);
  assert.equal(outputs.verified, verified);
}

test("background reads preserve focus and only authorized actions can activate a running app", async (context) => {
  const { desktop, verified, discover, scenes, source, reads, performed, revoke, run } =
    await desktopContext(context);
  await verified();
  const option = { ...control(false), window: randomUUID() };
  scenes.set(other, [option]);
  source.frontmost = application;
  const before = reads.length;
  const priorActions = performed.length;
  await assert.rejects(discover(newApp()), { status: 403 });
  await assert.rejects(run("desktop-snapshot", { application: other }, reviewer), { status: 403 });
  await assert.rejects(desktop.route(member, requestFor(randomUUID())), { status: 403 });
  assert.equal(reads.length, before);

  const [live] = await discover(other);
  assert.ok(live);
  assert.equal(reads.length, before + 1);
  assert.deepEqual(reads.at(-1), { target: other, activate: false, allowBackgroundRead: true });
  assert.equal(source.frontmost, application);
  const request = requestFor(live.ref);
  await assert.rejects(
    desktop.route(member, { ...request, inputs: { ...request.inputs, activate: false } }),
    { status: 422 },
  );
  assert.deepEqual(reads.at(-1), {
    target: other,
    activate: false,
    allowBackgroundRead: undefined,
  });
  assert.equal(source.frontmost, application);
  const activate = (ref: string) =>
    desktop.route(member, { ...request, inputs: { ...request.inputs, ref, activate: true } });
  await assert.rejects(activate(live.ref), { status: 403 });
  assert.equal(reads.length, before + 2);
  assert.equal(source.frontmost, application);
  assert.equal(performed.length, priorActions);

  const [fresh] = await discover(other);
  assert.ok(fresh);
  assertReceipt(await desktop.route(member, requestFor(fresh.ref)), true);
  assert.deepEqual(reads.at(-1), {
    target: other,
    activate: "running",
    allowBackgroundRead: undefined,
  });
  assert.equal(source.frontmost, other);
  await assert.rejects(activate(fresh.ref), { status: 403 });
  assert.equal(reads.length, before + 4);
  assert.deepEqual(performed.slice(priorActions), [
    { target: other, identifier: option.identifier, action: "AXPress" },
  ]);

  source.frontmost = application;
  const [explicit] = await discover(other);
  assert.ok(explicit);
  assertReceipt(await activate(explicit.ref), true);
  assert.deepEqual(reads.at(-1), { target: other, activate: true, allowBackgroundRead: undefined });
  assert.equal(source.frontmost, other);

  source.frontmost = application;
  const [revoked] = await discover(other);
  assert.ok(revoked);
  await revoke();
  const after = reads.length;
  await assert.rejects(desktop.route(member, requestFor(revoked.ref)), { status: 403 });
  await assert.rejects(discover(other), { status: 403 });
  assert.equal(reads.length, after);
  assert.equal(source.frontmost, application);
  assert.equal(performed.length, priorActions + 2);
});

test("demonstration verification always uses the foreground preflight", async (context) => {
  const { run, capture, approve, scenes, reads, source, performed } = await desktopContext(context);
  const original = control(false);
  const { id } = await capture(original);
  await approve(id);
  scenes.set(application, [original]);
  source.frontmost = other;
  const input = { id, consent: true };
  await assert.rejects(run("desktop-verify", input), { status: 422 });
  assert.equal(source.frontmost, other);
  assert.equal(performed.length, 0);
  const result = await run("desktop-verify", { ...input, activate: true });
  assert.ok("status" in result && result.status === "verified");
  assert.deepEqual(reads, [
    { target: application, activate: false, allowBackgroundRead: undefined },
    { target: application, activate: true, allowBackgroundRead: undefined },
  ]);
  assert.equal(source.frontmost, application);
  assert.equal(performed.length, 1);
});

test("a permission denial stops that request and the next one checks the driver again", async (context) => {
  const { desktop, verified, discover, scenes, performed, source } = await desktopContext(context);
  await verified();
  scenes.set(other, [control(false)]);
  const issued = async () => {
    const [live] = await discover(other);
    assert.ok(live);
    return requestFor(live.ref);
  };
  source.denied = "snapshot";
  await assert.rejects(discover(other), { status: 403 });
  source.denied = undefined;
  for (const phase of ["snapshot", "perform"] as const) {
    const request = await issued();
    const before = performed.length;
    source.denied = phase;
    await assert.rejects(desktop.route(member, request), { status: 403 });
    source.denied = undefined;
    await assert.rejects(desktop.route(member, request), { status: 403 });
    assert.equal(performed.length, before);
    assertReceipt(await desktop.route(member, await issued()), true);
    assert.equal(performed.length, before + 1);
  }
});

test("a recipient recovers after catalog outages and cannot use a withdrawn release", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-desktop-team-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const catalog = createDesktopCatalog(root);
  const recipient = { ...member, user: "member-b" };
  const publisher = { ...member, user: "publisher", role: "maintainer" } as const;
  let online = false;
  const connect =
    (actor: Actor): NonNullable<Parameters<typeof createDesktopRegistry>[3]> =>
    async (operation, data) => {
      if (!online) throw new NativeRequestError(503, "Catalog unavailable.");
      return catalog.run(operation, actor, data, [reviewer.user]);
    };
  const author = await desktopContext(context, connect(member));
  const reader = await desktopContext(context, connect(recipient), recipient);
  const sample = control(false);
  const { id } = await author.capture(sample);
  await author.approve(id);
  author.scenes.set(application, [sample]);
  const verified = await author.run("desktop-verify", { id, consent: true, share: true });
  assert.ok("status" in verified && verified.status === "verified" && "sharing" in verified);
  assert.deepEqual(verified.sharing, { status: "unavailable" });
  assert.equal((await author.discover(application)).length, 1);
  await assert.rejects(reader.discover(other), { status: 503 });
  online = true;
  const submission = await author.run("desktop-share", { id, consent: true });
  assert.ok("id" in submission && typeof submission.id === "string");
  assert.equal(author.performed.length, 1);
  const entry = { id: submission.id };
  await catalog.run("capability-review", reviewer, {
    ...entry,
    decision: "approved",
    evidenceRef: "team-check",
  });
  await assert.rejects(reader.discover(other), { status: 403 });
  await catalog.run("capability-publish", publisher, entry);
  const item = { ...control(false), actions: ["AXPress", "AXIncrement"] };
  reader.scenes.set(other, [item]);
  const [live] = await reader.discover(other);
  assert.ok(live);
  assert.deepEqual(live.actions, ["AXPress"]);
  await assert.rejects(reader.discover(newApp()), { status: 403 });
  online = false;
  await assert.rejects(reader.desktop.route(recipient, requestFor(live.ref)), { status: 503 });
  assert.equal(reader.performed.length, 0);
  online = true;
  const [fresh] = await reader.discover(other);
  assert.ok(fresh);
  assertReceipt(await reader.desktop.route(recipient, requestFor(fresh.ref)), true);
  assert.deepEqual(reader.performed, [
    { target: other, identifier: item.identifier, action: "AXPress" },
  ]);
  const [last] = await reader.discover(other);
  assert.ok(last);
  // Withdraw after the initial grant check but before the driver can act.
  reader.source.afterSnapshot = () => catalog.run("capability-retire", publisher, entry);
  await assert.rejects(reader.desktop.route(recipient, requestFor(last.ref)), { status: 403 });
  assert.equal(reader.performed.length, 1);
  assert.deepEqual(await reader.run("desktop-capabilities"), { capabilities: [] });
  await assert.rejects(reader.discover(other), { status: 403 });
});

test("delegation validates consent, current controls, target app and expected text before issuance", async (context) => {
  const { desktop, verified, discover, scenes, performed, revoke } = await desktopContext(context);
  await verified();
  const first = control(false);
  scenes.set(other, [first, { ...control(true), name: first.name }]);
  const [live, duplicate] = await discover(other);
  assert.ok(live && duplicate);
  const input = {
    consent: true,
    application: other,
    action: "AXPress",
    goal: "Select one option",
    choices: [live.ref],
  };
  const issue = (overrides: Record<string, unknown>, actor: Actor = member) =>
    desktop.run("desktop-task", actor, { ...input, ...overrides }, [], () =>
      assert.fail("An invalid request must not create a task."),
    );
  await assert.rejects(desktop.run("desktop-task", member, input), { status: 403 });
  await assert.rejects(issue({ consent: false }), { status: 403 });
  await assert.rejects(issue({}, reviewer), { status: 403 });
  await assert.rejects(issue({}, { ...member, user: "member-b" }), { status: 403 });
  await assert.rejects(issue({ application }), { status: 403 });
  await assert.rejects(issue({ application: newApp() }), { status: 403 });
  await assert.rejects(issue({ action: "AXDecrement" }), { status: 403 });
  await assert.rejects(issue({ action: "AXIncrement" }), { status: 400 });
  for (const choices of [[], [randomUUID()], [live.ref, duplicate.ref], Array(9).fill(live.ref)])
    await assert.rejects(issue({ choices }), { status: 400 });
  for (const expectedText of [
    null,
    false,
    "",
    " ",
    " input",
    "value ",
    "one\ntwo",
    "x\u007f",
    "a".repeat(129),
  ])
    await assert.rejects(issue({ expectedText }), { status: 400 });
  const request = requestFor(live.ref);
  await assert.rejects(
    desktop.route(member, {
      ...request,
      inputs: { ...request.inputs, expectedText: "invalid\nlabel" },
    }),
    { status: 400 },
  );
  await revoke();
  await assert.rejects(issue({}), { status: 403 });
  assert.equal(performed.length, 1);
});

test("a direct client can verify a momentary button without a task link", async (context) => {
  const { desktop, verified, discover, scenes, source, performed } = await desktopContext(context);
  await verified();
  const button = { ...control(false, "AXButton"), selected: undefined };
  scenes.set(other, [button]);
  const [live] = await discover(other);
  assert.ok(live);
  const request = requestFor(live.ref);
  const expectedText = "confirmed";
  source.visibleText = expectedText;
  const action = { ...request, inputs: { ...request.inputs, expectedText } };
  const receipt = await desktop.route(member, action);
  assertReceipt(receipt, true);
  assert.equal(JSON.stringify(receipt).includes(expectedText), false);
  assert.equal(performed.length, 2);
  await assert.rejects(desktop.route(member, action), { status: 403 });
});

test("a delegated press uses a private verification condition and requires a fresh result", async (context) => {
  const { desktop, verified, discover, scenes, performed, source, revoke } =
    await desktopContext(context);
  await verified();
  scenes.set(other, [control(false)]);
  const create = async (expectedText?: string) => {
    const [live] = await discover(other);
    assert.ok(live);
    const tasks: Delegation[] = [];
    await desktop.run(
      "desktop-task",
      member,
      {
        consent: true,
        application: other,
        action: "AXPress",
        goal: "Select one option",
        choices: [live.ref],
        expectedText,
      },
      [],
      (task) => {
        tasks.push(task);
        return { url: "about:blank", expiresAt: new Date(task.expires).toISOString() };
      },
    );
    const [task] = tasks;
    assert.ok(task);
    assert.equal(task.current(), true);
    const [choice] = task.choices;
    assert.ok(choice);
    assert.equal(choice.name, live.name);
    if (expectedText) assert.equal(JSON.stringify(task).includes(expectedText), false);
    return { task, choice };
  };
  const expected = "a".repeat(128);
  const miss = await create(expected);
  assert.equal(performed.length, 1);
  assertReceipt(await miss.choice.run(), false);
  assert.equal(miss.task.current(), false);
  await assert.rejects(miss.choice.run(), { status: 403 });
  source.visibleText = expected;
  const match = await create(expected);
  assertReceipt(await match.choice.run(), true);
  source.unchanged = true;
  const unchanged = await create();
  assertReceipt(await unchanged.choice.run(), false);
  const stale = await create();
  const active = await create();
  assert.equal(stale.task.current(), false);
  await assert.rejects(stale.choice.run(), { status: 403 });
  await revoke();
  await assert.rejects(active.choice.run(), { status: 403 });
  assert.equal(performed.length, 4);
});
