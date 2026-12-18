import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { readObject } from "../files.js";
import { clarifyTarget, continueInHost, type HostToolAction } from "../host-route.js";
import { digest, key, NativeRequestError } from "../plan.js";
import type { Actor } from "../storage.js";
import type { createToolCandidateStore } from "../tool-candidates.js";
import { toolVersion } from "../tool-reference.js";
import {
  actionName,
  applicationId,
  type Control,
  capability,
  controlKey,
  Demonstration,
  type DesktopDriver,
  type DesktopEvidence,
  type DesktopScope,
  evidenceDigest,
  uniqueControls,
} from "./recipe.js";
import type { Delegation } from "./task.js";

type Store = ReturnType<typeof createToolCandidateStore>;
type Candidate = Awaited<ReturnType<Store["inspect"]>>;
type Session = {
  id: string;
  tenant: string;
  user: string;
  application: string;
  reviewer: string;
  demo: Demonstration;
  scope: DesktopScope;
  stop?: () => void;
  timer?: NodeJS.Timeout;
  error?: Error;
};

export const desktopOperations = {
  "desktop-start": "owner",
  "desktop-finish": "owner",
  "desktop-cancel": "owner",
  "desktop-inspect": "owner",
  "desktop-verify": "owner",
  "desktop-share": "owner",
  "desktop-task": "owner",
  "desktop-snapshot": "owner",
  "desktop-capabilities": "owner",
} as const;
export type DesktopOperation = keyof typeof desktopOperations;
export const isDesktopOperation = (value: string): value is DesktopOperation =>
  Object.hasOwn(desktopOperations, value);

const invalid = () => new NativeRequestError(400, "Invalid desktop request.");
const forbidden = () => new NativeRequestError(403, "Desktop capability not authorized.");
const busy = () => new NativeRequestError(429, "Desktop in use.");
const unavailable = () => new NativeRequestError(404, "Desktop demonstration not available.");
const interrupted = () =>
  new NativeRequestError(422, "Desktop state could not be verified. Do not repeat the action.");
const handles = (name: string) => name === capability;
const operation = ({ applications, actions }: DesktopScope) =>
  `desktop.${digest(JSON.stringify([1, applications, actions]))}`;
const fields = (input: Record<string, unknown>, ...names: string[]) => {
  if (Object.keys(input).some((name) => !names.includes(name))) throw invalid();
};

function inspectCandidate(candidate: Candidate) {
  if (!candidate.desktop) throw unavailable();
  const evidence = candidate.desktop.evidence;
  const hash = evidenceDigest(evidence);
  if (
    evidence.version !== 1 ||
    hash !== candidate.evidence.evidenceRef ||
    candidate.capability !== capability ||
    operation(evidence) !== candidate.operation ||
    candidate.readOnly !== false
  )
    throw forbidden();
  const approved =
    candidate.review?.decision === "approved" &&
    candidate.reviewerId === candidate.review.reviewerId;
  const verified = approved && candidate.desktop.verified?.hash === hash;
  return { evidence, hash, approved, verified, id: candidate.id };
}

type Team = (
  operation: "capability-catalog" | "capability-submit",
  data: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
const activate = (input: Record<string, unknown>) => {
  if (input.activate !== undefined && typeof input.activate !== "boolean") throw invalid();
  return input.activate === true;
};
const verificationText = (value: unknown) => {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !value.trim() ||
    value.trim() !== value ||
    Array.from(value).some((character) => character < " " || character === "\u007f")
  )
    throw invalid();
  return value;
};
const version = "1.0.0";
type Grant = DesktopScope & { versions: Record<string, string> };
const releaseDigest = (grant: Grant) =>
  digest(JSON.stringify([operation(grant), grant.actions.map((name) => grant.versions[name])]));
const newer = (left: string, right: string) => {
  const components = (value: string) =>
    value
      .split(".")
      .map((part) => part.padStart(6, "0"))
      .join("");
  return components(left) > components(right);
};
export function createDesktopRegistry(
  policyPath: string,
  store: Store,
  driver: DesktopDriver,
  team?: Team,
) {
  if (!isAbsolute(policyPath)) throw new Error("Use an absolute desktop policy path.");
  let session: Session | undefined;
  let executing = false;
  let snapshot:
    | {
        tenant: string;
        user: string;
        application: string;
        expires: number;
        controls: Map<string, Control>;
        scope: string;
      }
    | undefined;

  async function authorized(actor: Actor, member = actor.user) {
    if (actor.role !== "owner" && actor.role !== "reviewer") throw forbidden();
    const info = await lstat(policyPath);
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw forbidden();
    const policy = await readObject(policyPath);
    fields(policy, "tenant", "member", "applications", "actions");
    if (
      policy.tenant !== actor.tenant ||
      policy.member !== member ||
      !Array.isArray(policy.applications) ||
      !Array.isArray(policy.actions) ||
      (actor.role === "owner" && member !== actor.user)
    )
      throw forbidden();
    return {
      applications: [...new Set(policy.applications.map(applicationId))].sort(),
      actions: [...new Set(policy.actions.map(actionName))].sort(),
    };
  }

  function close() {
    const current = session;
    session = undefined;
    if (!current) return;
    clearTimeout(current.timer);
    current.stop?.();
  }

  async function start(actor: Actor, input: Record<string, unknown>, reviewers: string[]) {
    fields(input, "application", "consent", "activate");
    if (input.consent !== true) throw forbidden();
    const application = applicationId(input.application);
    const reviewer = reviewers.find((name) => name !== actor.user);
    const scope = await authorized(actor);
    if (
      !reviewer ||
      !scope.applications.includes(application) ||
      !scope.actions.includes("AXPress")
    )
      throw forbidden();
    if (executing || session) throw busy();
    const current: Session = {
      id: randomUUID(),
      tenant: actor.tenant,
      user: actor.user,
      application,
      scope,
      reviewer: key(reviewer),
      demo: new Demonstration(application),
    };
    snapshot = undefined;
    session = current;
    const fail = (error: Error) => {
      if (session !== current || current.error) return;
      current.error = error;
      current.stop?.();
    };
    try {
      current.stop = await driver.observe(
        application,
        (controls) => {
          if (session !== current || current.error) return;
          try {
            current.demo.sample(controls);
          } catch {
            fail(new NativeRequestError(422, "Ambiguous desktop selection."));
          }
        },
        fail,
        activate(input),
      );
      if (session !== current || current.error) {
        current.stop();
        throw interrupted();
      }
      current.timer = setTimeout(close, 120_000).unref();
      return { status: "observing", session: current.id };
    } catch (error) {
      if (session === current) close();
      throw error;
    }
  }

  async function finish(actor: Actor, input: Record<string, unknown>, cancel: boolean) {
    fields(input, "session");
    const current = session;
    if (
      !current?.stop ||
      current.id !== input.session ||
      current.tenant !== actor.tenant ||
      current.user !== actor.user
    )
      throw unavailable();
    close();
    if (cancel) return { status: "cancelled" };
    if (current.error) throw current.error;
    if (operation(await authorized(actor)) !== operation(current.scope)) throw forbidden();
    const evidence: DesktopEvidence = {
      version: 1,
      ...current.scope,
      example: current.demo.finish(),
    };
    const captured = await store.capture(
      actor,
      {
        eventId: current.id,
        reviewerId: current.reviewer,
        evidenceRef: evidenceDigest(evidence),
        consent: true,
        outcome: "passed",
        observation: {
          actions: [
            {
              operation: operation(evidence),
              capability,
              readOnly: false,
              targetInput: "application",
              inputs: { application: "string", ref: "string", action: "string" },
              outputs: { controls: "array", actions: "integer", verified: "boolean" },
            },
          ],
        },
      },
      evidence,
    );
    const id = captured.status === "captured" ? captured.ids[0] : undefined;
    if (!id) throw unavailable();
    const result = await store.inspect(actor, { id });
    return { status: result.review ? "reviewed" : "pending_review", id, capability };
  }

  async function exclusive<Result>(work: () => Promise<Result>) {
    if (session || executing) throw busy();
    executing = true;
    try {
      return await work();
    } finally {
      executing = false;
    }
  }

  async function invoke(
    application: string,
    control: Control,
    action: string,
    expectedText?: string,
  ) {
    try {
      return await driver.perform(application, control, action, expectedText);
    } catch (error) {
      if (error instanceof NativeRequestError && error.status === 403) throw error;
      // The application may already have processed the action.
      throw interrupted();
    }
  }

  async function verify(actor: Actor, candidate: Candidate, focus: boolean) {
    const { evidence, approved, id, hash } = inspectCandidate(candidate);
    if (!approved || operation(await authorized(actor)) !== operation(evidence)) throw forbidden();
    const { application, control, selected, action } = evidence.example;
    if (!evidence.applications.includes(application) || !evidence.actions.includes(action))
      throw forbidden();
    return exclusive(async () => {
      snapshot = undefined;
      const key = controlKey(control);
      const item = uniqueControls(await driver.snapshot(application, focus)).get(key);
      if (!item || item.selected !== !selected || !item.actions.includes(action))
        throw new NativeRequestError(
          409,
          "Restore the demonstrated initial state before verification.",
        );
      if (operation(await authorized(actor)) !== operation(evidence)) throw forbidden();
      const { controls } = await invoke(application, item, action);
      const after = uniqueControls(controls).get(key);
      if (after?.selected !== selected || after.window !== item.window) throw interrupted();
      await store.recordReplay(actor, id, hash);
      return { status: "verified", id, capability };
    });
  }

  async function available(actor: Actor) {
    const scope = await authorized(actor);
    const entries = await store.desktopCandidates(actor);
    const match = entries.find(
      (item) => item.operation === operation(scope) && inspectCandidate(item).verified,
    );
    if (match)
      return [
        {
          capability,
          ...scope,
          versions: Object.fromEntries(scope.actions.map((action) => [action, version])) as Record<
            string,
            string
          >,
        },
      ];
    if (!team || !scope.applications.length) return [];
    const { capabilities, tenant } = await team("capability-catalog", {});
    if (!Array.isArray(capabilities) || (tenant !== undefined && tenant !== actor.tenant))
      throw unavailable();
    const versions: Record<string, string> = {};
    for (const entry of capabilities) {
      if (entry?.capability !== capability || !Array.isArray(entry.actions)) continue;
      const release = toolVersion(entry.version);
      if (!release.startsWith("1.")) continue;
      for (const name of entry.actions.map(actionName)) {
        if (!scope.actions.includes(name)) continue;
        const previous = versions[name];
        if (!previous || newer(release, previous)) versions[name] = release;
      }
    }
    const actions = scope.actions.filter((name) => Object.hasOwn(versions, name));
    return actions.length
      ? [{ capability, applications: scope.applications, actions, versions }]
      : [];
  }

  async function share(actor: Actor, input: Record<string, unknown>) {
    fields(input, "id", "consent");
    if (!team || input.consent !== true) throw forbidden();
    const item = await store.inspect(actor, { id: input.id });
    const { evidence, verified, hash } = inspectCandidate(item);
    if (!verified || operation(await authorized(actor)) !== operation(evidence)) throw forbidden();
    // Share only the action independently observed in the verification, never the device grant.
    return team("capability-submit", {
      capability,
      version,
      actions: [evidence.example.action],
      proof: digest(JSON.stringify([hash, item.desktop?.verified?.at])),
      consent: true,
    });
  }

  async function grant(actor: Actor, application: string) {
    const [scope] = await available(actor);
    if (!scope?.applications.includes(application)) throw forbidden();
    return scope;
  }

  function issue(actor: Actor, application: string, scope: Grant, controls: Control[]) {
    const issued = new Map<string, Control>();
    const visible = [];
    for (const item of uniqueControls(controls).values()) {
      if (!item) continue;
      const actions = item.actions.filter((action) => scope.actions.includes(action));
      if (!actions.length) continue;
      const ref = randomUUID();
      issued.set(ref, structuredClone(item));
      visible.push({ ref, role: item.role, name: item.name, actions, selected: item.selected });
    }
    snapshot = {
      tenant: actor.tenant,
      user: actor.user,
      application,
      controls: issued,
      expires: Date.now() + 60_000,
      scope: releaseDigest(scope),
    };
    return { controls: visible };
  }

  async function run(
    action: DesktopOperation,
    actor: Actor,
    input: Record<string, unknown>,
    reviewers: string[] = [],
    issueTask?: (task: Delegation) => { url: string; expiresAt: string },
  ) {
    if (actor.role !== "owner" && !(actor.role === "reviewer" && action === "desktop-inspect"))
      throw forbidden();
    switch (action) {
      case "desktop-task": {
        fields(input, "application", "action", "consent", "choices", "goal", "expectedText");
        const { goal, choices } = input;
        const application = applicationId(input.application);
        const action = actionName(input.action);
        if (!issueTask || input.consent !== true) throw forbidden();
        const expectedText = verificationText(input.expectedText);
        if (
          typeof goal !== "string" ||
          !goal.trim() ||
          goal.length > 320 ||
          !Array.isArray(choices) ||
          !choices.length ||
          choices.length > 8
        )
          throw invalid();
        const current = snapshot;
        const scope = await grant(actor, application);
        if (
          !current ||
          current !== snapshot ||
          current.tenant !== actor.tenant ||
          current.user !== actor.user ||
          current.application !== application ||
          current.scope !== releaseDigest(scope) ||
          current.expires <= Date.now() ||
          !scope.actions.includes(action)
        )
          throw forbidden();
        const names = new Set<string>();
        const approved = choices.map((ref: unknown) => {
          if (typeof ref !== "string") throw invalid();
          const control = current.controls.get(ref);
          if (!control || names.has(control.name) || !control.actions.includes(action))
            throw invalid();
          names.add(control.name);
          return {
            name: control.name,
            run: () =>
              route(actor, {
                capability,
                target: application,
                resources: [],
                inputs: { ref, action, activate: true, expectedText },
              }),
          };
        });
        return issueTask({
          goal,
          application,
          action,
          expires: current.expires,
          choices: approved,
          current: () => current === snapshot,
        });
      }
      case "desktop-start":
        return start(actor, input, reviewers);
      case "desktop-finish":
      case "desktop-cancel":
        return finish(actor, input, action === "desktop-cancel");
      case "desktop-inspect": {
        const candidate = await store.inspect(actor, input);
        const { evidence, approved, verified, id } = inspectCandidate(candidate);
        const member = input.member === undefined ? actor.user : key(input.member);
        if (operation(await authorized(actor, member)) !== operation(evidence)) throw forbidden();
        const { example, applications, actions } = evidence;
        return { id, capability, example, applications, actions, approved, verified };
      }
      case "desktop-share":
        return share(actor, input);
      case "desktop-snapshot": {
        fields(input, "application", "activate");
        const application = applicationId(input.application);
        return exclusive(async () => {
          const scope = await grant(actor, application);
          snapshot = undefined;
          return issue(
            actor,
            application,
            scope,
            await driver.snapshot(application, activate(input), true),
          );
        });
      }
      case "desktop-verify": {
        fields(input, "id", "consent", "activate", "share");
        if (input.consent !== true) throw forbidden();
        if (input.share !== undefined && typeof input.share !== "boolean") throw invalid();
        const result = await verify(
          actor,
          await store.inspect(actor, { id: input.id }),
          activate(input),
        );
        if (!input.share) return result;
        const sharing = await share(actor, { id: result.id, consent: true }).catch(() => ({
          status: "unavailable",
        }));
        return { ...result, sharing };
      }
      case "desktop-capabilities":
        fields(input);
        return { capabilities: await available(actor) };
    }
  }

  async function route(actor: Actor, request: HostToolAction) {
    const { target, inputs, resources } = request;
    if (!handles(request.capability)) return continueInHost;
    if (actor.role !== "owner") throw forbidden();
    if (!target) return clarifyTarget;
    if (resources.length) throw invalid();
    fields(inputs, "ref", "action", "activate", "expectedText");
    const expectedText = verificationText(inputs.expectedText);
    const focus = inputs.activate === undefined ? "running" : activate(inputs);
    const { ref, action } = inputs;
    if (typeof ref !== "string" || typeof action !== "string") throw invalid();
    return exclusive(async () => {
      const scope = await grant(actor, target);
      const original = snapshot?.controls.get(ref);
      if (
        !snapshot ||
        snapshot.tenant !== actor.tenant ||
        snapshot.user !== actor.user ||
        snapshot.application !== target ||
        snapshot.scope !== releaseDigest(scope) ||
        snapshot.expires <= Date.now() ||
        !original ||
        !scope.actions.includes(action) ||
        !original.actions.includes(action)
      )
        throw forbidden();
      snapshot = undefined;
      const current = uniqueControls(await driver.snapshot(target, focus)).get(
        controlKey(original),
      );
      if (
        !current ||
        current.selected !== original.selected ||
        current.window !== original.window ||
        !current.actions.includes(action)
      )
        throw unavailable();
      if (releaseDigest(await grant(actor, target)) !== releaseDigest(scope)) throw forbidden();
      const result = await invoke(target, current, action, expectedText);
      try {
        const after = uniqueControls(result.controls).get(controlKey(current));
        const verified =
          expectedText !== undefined
            ? result.matchedText === true
            : action === "AXPress" &&
              current.selected !== undefined &&
              after?.selected === !current.selected &&
              after.window === current.window;
        return {
          status: "tool_executed",
          id: capability,
          version: scope.versions[action],
          outputs: { actions: 1, verified, ...issue(actor, target, scope, result.controls) },
        };
      } catch {
        throw interrupted();
      }
    });
  }

  return { run, route, close, handles };
}
