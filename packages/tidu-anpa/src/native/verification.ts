import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { readObject } from "./files.js";
import {
  checksum,
  commonProject,
  configuredScopes,
  digest,
  inputRecord,
  key,
  NativeRequestError,
  normalizePlan,
  portableReplays,
  revisionString,
  scope,
} from "./plan.js";
import { callNative } from "./service.js";
import { loadSigningKey, openDocument } from "./signature.js";
import { decidePlanReview, planReviewChecks } from "./tool-review.js";

const command = (value: unknown) => {
  const { executable, args = [], timeoutMs = 12_000 } = inputRecord(value);
  if (
    typeof executable !== "string" ||
    !isAbsolute(executable) ||
    !Array.isArray(args) ||
    args.length > 32 ||
    args.some((arg) => typeof arg !== "string" || arg.length > 1000) ||
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 120_000
  )
    throw new Error("Invalid verifier command.");
  return { executable, args: args as string[], timeoutMs };
};

const discoverySource = (value: unknown) => {
  const entry = inputRecord(value);
  if (entry.directory === undefined) return command(entry);
  if (
    typeof entry.directory !== "string" ||
    !isAbsolute(entry.directory) ||
    Object.keys(entry).length !== 1
  )
    throw new Error("Use one absolute discovery directory or a discovery adapter command.");
  return { directory: entry.directory, timeoutMs: 0 };
};

const casePolicy = (value: unknown, defaultProject?: string) => {
  const entry = inputRecord(value);
  if (!Array.isArray(entry.tools) || entry.tools.length > 32)
    throw new Error("Invalid verification tool policy.");
  const profile = {
    project: key(entry.project === undefined ? defaultProject : entry.project),
    language: key(entry.language),
    environment: key(entry.environment),
  };
  const evidence = entry.evidence === undefined ? undefined : inputRecord(entry.evidence);
  const directory = evidence?.directory;
  if (
    directory !== undefined &&
    (typeof directory !== "string" ||
      !isAbsolute(directory) ||
      Object.hasOwn(evidence ?? {}, "executable"))
  )
    throw new Error("Use a trusted absolute evidence directory or an evidence adapter command.");
  return {
    profile,
    ciKey:
      entry.ciKeyFile === undefined
        ? undefined
        : loadSigningKey(typeof entry.ciKeyFile === "string" ? entry.ciKeyFile : "", false),
    tools: entry.tools.map(key),
    replay: command(entry.replay),
    accept: command(entry.accept),
    discover: entry.discover === undefined ? undefined : discoverySource(entry.discover),
    evidence:
      evidence === undefined
        ? undefined
        : typeof directory === "string"
          ? { directory, timeoutMs: 0 }
          : command(evidence),
  };
};

const caseList = (value: unknown) => {
  if (!Array.isArray(value) || !value.length || value.length > 4)
    throw new Error("Expected 1 to 4 verification cases.");
  return value as unknown[];
};

const loadPolicy = async (path: string) => {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA verification policy path.");
  const policy = await readObject(path);
  if (!Array.isArray(policy.suites) || !policy.suites.length || policy.suites.length > 128)
    throw new Error("Invalid verification suites.");
  const templates = new Map<string, unknown[]>();
  const definitions = Object.entries(
    inputRecord(policy.templates === undefined ? {} : policy.templates),
  );
  if (definitions.length > 128) throw new Error("Too many verification templates.");
  for (const [name, definition] of definitions) {
    const cases = caseList(inputRecord(definition).cases);
    for (const entry of cases) casePolicy(entry, "template-project");
    templates.set(key(name), cases);
  }
  type Binding = {
    target: ReturnType<typeof scope>;
    template?: string;
    cases: ReturnType<typeof casePolicy>[];
  };
  const exact = new Map<string, Binding>();
  const grouped = new Map<string, Binding>();
  for (const entry of policy.suites) {
    const suite = inputRecord(entry);
    const template = suite.template === undefined ? undefined : key(suite.template);
    if (template !== undefined && suite.cases !== undefined)
      throw new Error("Use either a verification template or inline cases.");
    const sources = template === undefined ? caseList(suite.cases) : templates.get(template);
    if (!sources) throw new Error(`Unknown verification template: ${template}.`);
    const bindings = suite.projects === undefined ? exact : grouped;
    for (const target of configuredScopes(suite)) {
      const route = JSON.stringify(target);
      if (bindings.has(route)) throw new Error("Duplicate verification suite.");
      const defaultProject =
        template && target.project !== commonProject ? target.project : undefined;
      const cases = sources.map((source) => casePolicy(source, defaultProject));
      if (
        cases.reduce(
          (duration, { replay, accept, evidence, discover }) =>
            duration +
            (evidence || discover
              ? (evidence?.timeoutMs ?? 0) +
                (discover?.timeoutMs ?? 0) +
                2 * replay.timeoutMs +
                2 * accept.timeoutMs
              : replay.timeoutMs + accept.timeoutMs),
          0,
        ) > 140_000
      )
        throw new Error("ANPA verification suite exceeds the total execution budget.");
      if (target.project === commonProject) {
        portableReplays(
          cases.map(({ profile }, index) => ({
            ...profile,
            receipt: `case-${index}`,
          })),
        );
      } else if (cases.some(({ profile }) => profile.project !== target.project)) {
        throw new Error("Verification case does not match its project scope.");
      }
      bindings.set(route, { target, template, cases });
      if (bindings.size > 128) throw new Error("Too many verification scopes.");
    }
  }
  const suites = new Map([...grouped, ...exact]);
  if (suites.size > 128) throw new Error("Too many verification scopes.");
  return suites;
};

export const describeVerificationPolicy = async (path: string) => ({
  suites: Array.from((await loadPolicy(path)).values(), ({ target, template, cases }) => ({
    ...target,
    template: template ?? null,
    cases: cases.map(({ profile, tools, evidence, discover }) => ({
      ...profile,
      tools,
      ...(evidence || discover ? { comparative: true } : {}),
      ...(discover ? { discovery: true } : {}),
    })),
  })),
});

const run = (configured: ReturnType<typeof command>, payload: unknown) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = execFile(
      configured.executable,
      configured.args,
      {
        cwd: "/",
        timeout: configured.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 32_768,
        env: { PATH: process.env.PATH, LANG: process.env.LANG },
      },
      (error, stdout) => {
        if (error) return reject(new Error("Verification execution failed."));
        try {
          resolve(inputRecord(JSON.parse(stdout)));
        } catch {
          reject(new Error("Invalid verification result."));
        }
      },
    );
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(new Error("Verification input failed."));
    });
    child.stdin?.end(JSON.stringify(payload));
  });

export { command as parseVerifierCommand, run as runVerifierCommand };

const decodeCorpus = (corpus: unknown) => {
  if (!Array.isArray(corpus) || corpus.length > 16) throw new Error("Invalid ANPA evidence batch.");
  const cases = corpus.map((value) => {
    const entry = inputRecord(value);
    if (!Object.hasOwn(entry, "input") || !Object.hasOwn(entry, "expected"))
      throw new Error("Incomplete ANPA regression example.");
    return { id: key(entry.id), input: entry.input, expected: entry.expected };
  });
  if (new Set(cases.map((entry) => entry.id)).size !== cases.length)
    throw new Error("Duplicate ANPA regression example.");
  return cases;
};

const discoverCorpus = async (
  source: NonNullable<ReturnType<typeof casePolicy>["discover"]>,
  target: ReturnType<typeof scope>,
  profile: ReturnType<typeof casePolicy>["profile"],
  references: string[],
) => {
  if (!("directory" in source)) return run(source, { target, profile, references });
  let manifest: string;
  try {
    const root = await realpath(source.directory);
    manifest = join(root, target.project, profile.project, `${target.task}.json`);
    if ((await realpath(manifest)) !== manifest)
      throw new Error("Symbolic link in the ANPA discovery manifest path.");
    return await readObject(manifest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  }
};

export const readCiEvidence = (
  verifier: NonNullable<ReturnType<typeof casePolicy>["ciKey"]>,
  envelope: unknown,
  target: ReturnType<typeof scope>,
  profile: ReturnType<typeof casePolicy>["profile"],
  now = Date.now(),
) => {
  const signed = openDocument(verifier, "ci-evidence", envelope);
  const actualTarget = scope(inputRecord(signed.target));
  const actual = inputRecord(signed.profile);
  if (
    actualTarget.project !== target.project ||
    actualTarget.task !== target.task ||
    actual.project !== profile.project ||
    actual.language !== profile.language ||
    actual.environment !== profile.environment ||
    typeof signed.issued !== "number" ||
    !Number.isSafeInteger(signed.issued) ||
    signed.issued > now ||
    now - signed.issued >= 86_400_000
  )
    throw new Error("CI evidence scope, profile, or freshness mismatch.");
  return decodeCorpus(signed.cases);
};

const compare = async (
  configured: ReturnType<typeof casePolicy>,
  target: ReturnType<typeof scope>,
  id: string,
  plan: ReturnType<typeof normalizePlan>,
  baseline: ReturnType<typeof normalizePlan> | null,
  references: string[],
  monitoring = false,
) => {
  const { evidence, discover, profile, replay, accept, ciKey } = configured;
  const batch = (response: Record<string, unknown>) =>
    ciKey ? readCiEvidence(ciKey, response, target, profile) : decodeCorpus(response.cases);
  const corpus = !evidence
    ? []
    : "directory" in evidence
      ? (
          await Promise.all(
            references.map(async (id) => {
              try {
                const result = await readObject(
                  join(evidence.directory, profile.project, `${id}.json`),
                  ciKey ? 8192 : 1024,
                );
                if (!ciKey) return { ...result, id };
                const [verified, ...extra] = batch(result);
                if (verified?.id !== id || extra.length)
                  throw new Error("Wrong signed evidence ID.");
                return verified;
              } catch (error) {
                if (
                  error &&
                  typeof error === "object" &&
                  "code" in error &&
                  error.code === "ENOENT"
                )
                  return null;
                throw error;
              }
            }),
          )
        ).filter((entry) => entry !== null)
      : batch(
          await run(evidence, ciKey ? { target, profile, references } : { profile, references }),
        );
  const linked = decodeCorpus(corpus);
  const examplesById = new Map(linked.map((entry) => [entry.id, entry]));
  if (discover) {
    const found = await discoverCorpus(discover, target, profile, references);
    const discovered = (found ? batch(found) : []).sort((left, right) => {
      const priority = Number(references.includes(right.id)) - Number(references.includes(left.id));
      return priority || (left.id < right.id ? -1 : left.id === right.id ? 0 : 1);
    });
    for (const example of discovered) {
      const existing = examplesById.get(example.id);
      if (existing && !isDeepStrictEqual(existing, example))
        throw new Error("Conflicting ANPA regression example.");
      if (!existing && examplesById.size < 16) examplesById.set(example.id, example);
    }
  }
  const cases = [...examplesById.values()];
  if (!cases.length) return null;
  if (Buffer.byteLength(JSON.stringify(cases), "utf8") > 24_576)
    throw new Error("ANPA regression examples exceed the batch size budget.");
  if (monitoring && !cases.some((entry) => references.includes(entry.id))) return null;
  const inputs = cases.map(({ id: caseId, input }) => ({ id: caseId, input }));
  const evaluate = async (selected: typeof baseline) => {
    const result = await run(replay, { id, plan: selected, profile, inputs });
    const outputs = inputRecord(result.outputs);
    const checks = inputRecord((await run(accept, { profile, result })).checks);
    if (cases.some((entry) => !Object.hasOwn(outputs, entry.id)))
      throw new Error("ANPA replay did not return all examples.");
    const examples = cases.map((entry) => isDeepStrictEqual(outputs[entry.id], entry.expected));
    const passed =
      Object.values(checks).every((value) => value === true) &&
      (selected?.acceptance.every((name) => Object.hasOwn(checks, name) && checks[name] === true) ??
        true);
    return { examples, passed };
  };
  const previous = await evaluate(baseline);
  const proposed = await evaluate(plan);
  return {
    evidence: digest(JSON.stringify(cases)),
    previous,
    proposed,
    passes: proposed.passed && proposed.examples.every(Boolean),
    regression:
      previous.passed &&
      previous.examples.every(Boolean) &&
      ((!proposed.passed && !discover) ||
        proposed.examples.some((passed, index) => {
          const example = cases[index];
          return (
            !passed && (!monitoring || !discover || (example && references.includes(example.id)))
          );
        })),
  };
};

const references = (value: unknown) => {
  if (!Array.isArray(value) || value.length > 16) throw new Error("Invalid evidence references.");
  return value.map(key);
};

export const verifyShared = async (endpoint: string | undefined, path: string, once: boolean) => {
  const suites = await loadPolicy(path);
  const monitor = async () => {
    const observation = await callNative(endpoint, "monitor-next", {});
    if (observation.id === undefined) return { status: "idle" };
    if (observation.status === "stale")
      return { id: revisionString(observation.id), status: "stale" };
    const target = scope(observation);
    const suite = suites.get(JSON.stringify(target));
    const plan = observation.plan === undefined ? undefined : normalizePlan(observation.plan);
    const baseline = observation.baseline == null ? null : normalizePlan(observation.baseline);
    const results = [];
    if (plan && !suite)
      return callNative(endpoint, "monitor-result", {
        ...target,
        id: observation.id,
        regression: true,
        verification: digest(JSON.stringify({ observation, regression: true })),
      });
    if (plan && suite) {
      for (const configured of suite.cases) {
        if (
          baseline?.assets?.length ||
          plan.assets?.length ||
          [baseline, plan].some((selected) =>
            selected?.requires?.some((tool) => !configured.tools.includes(tool)),
          )
        )
          continue;
        const comparison = await compare(
          configured,
          target,
          randomUUID(),
          plan,
          baseline,
          references(observation.references),
          true,
        );
        if (comparison) results.push(comparison);
      }
      if (results.length < suite.cases.length && !results.some((entry) => entry.regression))
        return {
          id: observation.id,
          status: suite.cases.some(({ evidence, discover }) => !evidence && !discover)
            ? "policy_missing"
            : "evidence_pending",
        };
    }
    return callNative(endpoint, "monitor-result", {
      ...target,
      id: observation.id,
      ...(plan
        ? { regression: results.some((entry) => entry.regression) }
        : { notApplicable: true }),
      verification: digest(JSON.stringify({ observation, results })),
    });
  };
  const reportStatus = async (id: string, status: string, checks?: Record<string, boolean>) => {
    await callNative(endpoint, "verify-status", { id, status, checks }, undefined, 1_000).catch(
      () => undefined,
    );
    return { id, status };
  };
  const reviewCandidate = async (id: string) => {
    const candidate = await callNative(endpoint, "candidate", { id });
    const target = scope(candidate);
    const plan = normalizePlan(candidate.plan);
    const origin = candidate.origin === undefined ? undefined : inputRecord(candidate.origin);
    const cases = suites.get(JSON.stringify(target))?.cases;
    const receipt = randomUUID();
    const verification = digest(JSON.stringify({ id, target, plan, cases, receipt }));
    const reject = async (reason: string) => {
      await reportStatus(id, reason);
      return callNative(endpoint, "review", {
        id,
        receipt,
        verification: digest(`${verification}:${reason}`),
        outcome: "rejected",
      });
    };
    if (candidate.status === "stale") return reject("baseline_changed");
    if (!cases) {
      const decision = decidePlanReview(candidate);
      if (decision === "rejected") return reject("contract_rejected");
      await reportStatus(id, "recording", planReviewChecks(candidate));
      return callNative(endpoint, "review", {
        id,
        receipt,
        verification: digest(JSON.stringify({ id, candidate, decision })),
        checks: planReviewChecks(candidate),
      });
    }
    if (
      plan.assets?.length ||
      cases.some(({ tools }) => plan.requires?.some((tool) => !tools.includes(tool)))
    )
      return reject("policy_mismatch");
    const replays = [];
    await reportStatus(id, "replaying");
    for (const configured of cases) {
      const { profile, replay, accept, evidence, discover } = configured;
      if (evidence || discover) {
        const baseline = candidate.baseline === null ? null : normalizePlan(candidate.baseline);
        if (
          baseline?.assets?.length ||
          baseline?.requires?.some((tool) => !configured.tools.includes(tool))
        )
          return reject("policy_mismatch");
        const comparison = await compare(
          configured,
          target,
          id,
          plan,
          baseline,
          references(candidate.references),
        );
        if (!comparison) return reportStatus(id, "evidence_pending");
        if (!comparison.passes) return reject("comparison_failed");
        replays.push({
          ...profile,
          receipt: digest(JSON.stringify({ verification, profile, comparison })),
        });
        continue;
      }
      const result = await run(replay, {
        id,
        plan,
        profile,
        ...(origin?.browser === undefined ? {} : { browser: checksum(origin.browser) }),
      });
      await reportStatus(id, "checking");
      const checks = inputRecord((await run(accept, { profile, result })).checks);
      if (
        !Object.values(checks).every((passed) => passed === true) ||
        !plan.acceptance.every((name) => Object.hasOwn(checks, name) && checks[name] === true)
      ) {
        const observed = Object.fromEntries(
          plan.acceptance.flatMap((name) =>
            typeof checks[name] === "boolean" ? [[name, checks[name]]] : [],
          ),
        );
        await reportStatus(id, "recording", observed);
        return reject("acceptance_failed");
      }
      replays.push({
        ...profile,
        receipt: digest(JSON.stringify({ verification, profile, result, checks })),
      });
    }
    const checks = Object.fromEntries(plan.acceptance.map((name) => [name, true]));
    await reportStatus(id, "recording", checks);
    try {
      return await callNative(endpoint, "review", {
        id,
        receipt,
        verification: digest(JSON.stringify({ verification, replays })),
        checks,
        replays,
      });
    } catch (error) {
      if (error instanceof NativeRequestError && [409, 422].includes(error.status))
        return reject(error.status === 409 ? "baseline_changed" : "publication_rejected");
      throw error;
    }
  };
  const processCandidate = async () => {
    const job = await callNative(endpoint, "verify-next", {});
    if (job.id === undefined) return { status: "idle" };
    const id = checksum(job.id);
    try {
      return await reviewCandidate(id);
    } catch (error) {
      const status =
        error instanceof NativeRequestError && error.status === 424
          ? "publication_blocked"
          : "execution_failed";
      await reportStatus(id, status);
      throw error;
    }
  };
  if (once) {
    const result = await processCandidate();
    return result.status === "idle" ? monitor() : result;
  }
  for (;;) {
    try {
      const observation = await monitor();
      if (observation.status !== "idle") process.stdout.write(`${JSON.stringify(observation)}\n`);
      const result = await processCandidate();
      if (result.status !== "idle") process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.status === "published" || result.status === "rejected") continue;
    } catch {
      process.stderr.write("ANPA verification could not complete; the leased job will retry.\n");
    }
    await delay(1_000);
  }
};
