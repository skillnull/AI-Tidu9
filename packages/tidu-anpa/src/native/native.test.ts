import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { openAccounts, openSqlAccounts } from "./accounts.js";
import { releaseArchive } from "./archive.js";
import { browserPlan, readBrowserPublication } from "./browser-learning.js";
import { saveDiagnosticSnapshot } from "./cache.js";
import { mapDirectoryActor } from "./directory.js";
import { executePlan } from "./execute.js";
import { withFileLock } from "./files.js";
import { parseCliHost } from "./host-cli.js";
import { deliverHostFeedback, retryHostFeedback } from "./host-feedback.js";
import { objectReader } from "./http-storage.js";
import {
  buildCatalog,
  buildNetwork,
  buildSharedEntry,
  capabilityRoute,
  parseCatalog,
  parseNetwork,
  verifyNetworkPlan,
} from "./network.js";
import { decodeOffline, installOffline, loadOffline, offlineLifetime } from "./offline.js";
import {
  digest,
  feedbackSignal,
  finishSignal,
  normalizePlan,
  observationFromTaskContent,
  signal,
  unassignedReviewer,
} from "./plan.js";
import { remoteExecution } from "./remote-execution.js";
import { sealDocument, signatureNonce, signResponse, verifyResponse } from "./signature.js";
import { sqlServerDDL, sqlServerPool, sqlServerStatement } from "./sqlserver.js";
import { openStore } from "./storage.js";
import { openSqlToolMetrics, openToolMetrics } from "./tool-metrics.js";
import { readCiEvidence } from "./verification.js";

process.env.ANPA_CLIENT_AGENT = "off";
process.env.ANPA_HOST_LINK_WATCH = "off";
process.env.ANPA_CLIENT_AGENT_LOGIN = "off";
const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const exec = promisify(execFile);
const native = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  exec(process.execPath, [cli, "native", ...args], {
    env: { ANPA_HOST_LINK_WATCH: "off", ANPA_CLIENT_AGENT: "off", ...env },
  });
const sample = (project: string, reviewerId: string) => ({
  project,
  task: "compatibility",
  eventId: "call-001",
  sourceRef: "approved-plan-001",
  reviewerId,
  consent: true,
  plan: {
    appliesWhen: "An existing consumer must keep working.",
    excludesWhen: "No compatibility contract exists.",
    steps: ["Compare old and new fixtures."],
    checkpoints: ["Old fixtures still pass."],
    stopWhen: "The contract cannot be verified.",
    acceptance: ["old-fixture", "new-fixture"],
  },
});

test("response signatures bind the route, status, nonce and original bytes", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const route = "/v1/anpa/sync";
  const nonce = signatureNonce();
  const bytes = Buffer.from('{"revision":"1"}');
  const signed = signResponse(privateKey, route, 200, nonce, bytes);
  assert.doesNotThrow(() => verifyResponse(publicKey, route, 200, nonce, bytes, signed));
  assert.throws(() => verifyResponse(publicKey, route, 200, nonce, bytes, null));
  assert.throws(() => verifyResponse(publicKey, route, 201, nonce, bytes, signed));
  assert.throws(() => verifyResponse(publicKey, "/v1/anpa/prepare", 200, nonce, bytes, signed));
  assert.throws(() => verifyResponse(publicKey, route, 200, signatureNonce(), bytes, signed));
  assert.throws(() => verifyResponse(publicKey, route, 200, nonce, Buffer.from("{}"), signed));
});

test("local state recovers a lock abandoned by an exited process", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-lock-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.lock");
  const child = exec(process.execPath, ["-e", ""]);
  const pid = child.child.pid;
  await child;
  assert.ok(pid);
  await writeFile(path, JSON.stringify({ pid }));
  assert.equal(await withFileLock(path, async () => "recovered"), "recovered");
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("offline snapshots install locally and reject wrong tenant, tampering and expiry", async (context) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const directory = await mkdtemp(join(tmpdir(), "anpa-offline-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "scope.anpa");
  const target = { project: "sample", task: "compatibility" };
  const plan = normalizePlan(sample(target.project, "reviewer").plan);
  const prepared = { revision: "2", version: digest("offline-version"), plan };
  const snapshot = {
    catalog: buildCatalog("demo"),
    generation: "3",
    shared: true,
    route: capabilityRoute(target),
    shard: buildNetwork([{ ...target, ...prepared }]),
    prepared,
  };
  const issued = Date.now();
  const document = sealDocument(privateKey, "offline-shard", { target, issued, snapshot });
  await installOffline(path, document, publicKey, "demo", target);
  assert.equal((await loadOffline(path, publicKey, "demo", target)).version, prepared.version);
  assert.throws(() => decodeOffline(document, publicKey, "other", target));
  assert.throws(() => decodeOffline(document, publicKey, "demo", target, issued + offlineLifetime));
  await assert.rejects(
    installOffline(path, { ...document, body: "{}" }, publicKey, "demo", target),
  );
  assert.equal((await loadOffline(path, publicKey, "demo", target)).revision, "2");
  const withdrawal = sealDocument(privateKey, "offline-shard", {
    target,
    issued,
    withdrawn: true,
    catalog: snapshot.catalog,
    generation: "4",
  });
  await installOffline(path, withdrawal, publicKey, "demo", target);
  assert.equal((await loadOffline(path, publicKey, "demo", target)).plan, null);
  const restored = sealDocument(privateKey, "offline-shard", {
    target,
    issued,
    snapshot: { ...snapshot, generation: "5" },
  });
  await Promise.all([
    installOffline(path, restored, publicKey, "demo", target),
    installOffline(path, document, publicKey, "demo", target),
  ]);
  assert.equal((await loadOffline(path, publicKey, "demo", target)).generation, "5");
  await installOffline(path, withdrawal, publicKey, "demo", target);
  assert.equal((await loadOffline(path, publicKey, "demo", target)).version, prepared.version);
});

test("offline key rotation preserves the signed generation and a damaged cache leaves verified online prepare available", async (context) => {
  const oldKey = generateKeyPairSync("ed25519");
  const currentKey = generateKeyPairSync("ed25519");
  const directory = await mkdtemp(join(tmpdir(), "anpa-offline-rotation-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "scope.anpa");
  const newPublicKey = join(directory, "current.pem");
  const oldPublicKey = join(directory, "previous.pem");
  await writeFile(newPublicKey, currentKey.publicKey.export({ type: "spki", format: "pem" }));
  await writeFile(oldPublicKey, oldKey.publicKey.export({ type: "spki", format: "pem" }));
  const target = { project: "sample", task: "compatibility" };
  const tenant = "demo";
  const catalog = buildCatalog(tenant);
  const old = sealDocument(oldKey.privateKey, "offline-shard", {
    target,
    issued: Date.now(),
    withdrawn: true,
    catalog,
    generation: "3",
  });
  await installOffline(path, old, oldKey.publicKey, tenant, target);
  const prepared = {
    revision: "2",
    version: digest("new"),
    plan: normalizePlan(sample(target.project, "reviewer").plan),
  };
  let generation = "4";
  let issueDifferentVersion = false;
  const server = createServer((request, response) => {
    const nonce = request.headers["anpa-nonce"];
    assert.ok(typeof nonce === "string" && typeof request.url === "string");
    const snapshot = {
      catalog,
      generation,
      shared: true,
      route: capabilityRoute(target),
      shard: buildNetwork([{ ...target, ...prepared }]),
      prepared,
    };
    const issued = Date.now();
    const body = Buffer.from(
      JSON.stringify(
        request.url.endsWith("/offline-sync")
          ? sealDocument(
              currentKey.privateKey,
              "offline-shard",
              issueDifferentVersion
                ? { target, issued, generation, catalog, withdrawn: true }
                : { target, issued, snapshot },
            )
          : snapshot,
      ),
    );
    response
      .writeHead(200, {
        "content-type": "application/json",
        "anpa-signature": signResponse(currentKey.privateKey, request.url, 200, nonce, body),
      })
      .end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    ANPA_URL: `http://127.0.0.1:${address.port}`,
    ANPA_TOKEN: "offline-rotation-fixture",
    ANPA_VERIFY_KEY_FILE: newPublicKey,
    ANPA_CONFIG_DIR: directory,
    ANPA_CLIENT_AGENT: "off",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_OFFLINE_FILE: path,
    ANPA_OFFLINE_TENANT: tenant,
    ANPA_OFFLINE_PROJECT: target.project,
    ANPA_OFFLINE_TASK: target.task,
  };
  const sync = (environment: NodeJS.ProcessEnv) =>
    native(environment, "offline-sync", path, tenant, target.project, target.task);
  await assert.rejects(sync(env), /previous public key/u);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), old);

  const rotating = { ...env, ANPA_OFFLINE_PREVIOUS_VERIFY_KEY_FILE: oldPublicKey };
  await assert.rejects(native(rotating, "offline-read", path, tenant, target.project, target.task));
  generation = "2";
  assert.equal(JSON.parse((await sync(rotating)).stdout).generation, "3");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), old);
  generation = "4";
  assert.equal(JSON.parse((await sync(rotating)).stdout).generation, "4");
  assert.equal(
    (await loadOffline(path, currentKey.publicKey, tenant, target)).version,
    prepared.version,
  );

  await writeFile(path, "malformed cache");
  const onlinePrepare = () => native(env, "prepare", target.project, target.task);
  const online = await onlinePrepare();
  assert.equal(JSON.parse(online.stdout).version, prepared.version);
  assert.match(online.stderr, /could not refresh its offline cache/u);
  assert.equal(await readFile(path, "utf8"), "malformed cache");
  issueDifferentVersion = true;
  await assert.rejects(onlinePrepare(), /changed during offline refresh/u);
});

test("CI evidence signatures bind a fresh regression batch to its target and runner", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const target = { project: "shared", task: "compatibility" };
  const profile = { project: "sample", language: "typescript", environment: "node" };
  const issued = Date.now();
  const cases = [{ id: "case", input: {}, expected: { passed: true } }];
  const envelope = sealDocument(privateKey, "ci-evidence", { target, profile, issued, cases });
  assert.deepEqual(readCiEvidence(publicKey, envelope, target, profile, issued), cases);
  assert.throws(() => readCiEvidence(publicKey, { cases }, target, profile, issued));
  assert.throws(() =>
    readCiEvidence(publicKey, envelope, target, { ...profile, environment: "other" }, issued),
  );
  assert.throws(() =>
    readCiEvidence(publicKey, envelope, target, profile, issued + offlineLifetime),
  );
});

test("directory groups grant contribution only to active scoped members", () => {
  const policy = { issuer: "issuer", audience: "audience", group: "contributors", tenant: "demo" };
  const now = Date.now();
  const claims = {
    active: true,
    iss: "issuer",
    aud: ["audience"],
    groups: ["contributors"],
    exp: Math.ceil(now / 1000) + 60,
    sub: "External Subject",
    role: "maintainer",
  };
  const actor = mapDirectoryActor(policy, claims, now);
  assert.equal(actor?.tenant, "demo");
  assert.equal(actor?.role, "owner");
  assert.match(actor?.user ?? "", /^dir-[0-9a-f]{64}$/u);
  assert.equal(mapDirectoryActor(policy, { ...claims, groups: [] }, now), undefined);
  assert.equal(mapDirectoryActor(policy, { ...claims, exp: 0 }, now), undefined);
  assert.equal(mapDirectoryActor(policy, { ...claims, aud: "other" }, now), undefined);
});

test("object reads use fixed HTTPS storage and verify the released digest", async (context) => {
  const transport = context.mock.method(globalThis, "fetch", async () => new Response("content"));
  const read = objectReader("https://objects.example.test", "fixture-token");
  const sha256 = digest("content");
  assert.deepEqual(await read(["demo", "owner", sha256], sha256), {
    sha256,
    encoding: "base64",
    content: Buffer.from("content").toString("base64"),
  });
  assert.equal(
    transport.mock.calls[0]?.arguments[0],
    `https://objects.example.test/demo/owner/${sha256}`,
  );
  await assert.rejects(read(["demo", "owner", sha256], digest("other")), { status: 409 });
  assert.throws(() => objectReader("http://objects.example.test", undefined));
});

test("archive batches are digest-addressed and retries do not create duplicates", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-archive-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const save = releaseArchive(root);
  if (!save) assert.fail("Expected configured archive.");
  const target = ["demo", "@shared", "sample", "compatibility"];
  const rows = [{ revision: "1", version: null, publisher: "owner" }];
  await save(target, rows);
  await save(target, rows);
  const partition = join(root, digest(JSON.stringify(target)));
  const [file, ...extra] = await readdir(partition);
  assert.ok(file);
  assert.deepEqual(extra, []);
  const { checksum, ...body } = JSON.parse(await readFile(join(partition, file), "utf8"));
  assert.equal(checksum, digest(JSON.stringify(body)));
  assert.deepEqual(body.rows, rows);
});

test("direct execution rejects unbound or unauthorized steps before launching the adapter", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-execute-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const policy = join(directory, "policy.json");
  const input = join(directory, "input.json");
  const target = { project: "sample", task: "compatibility" };
  await writeFile(
    policy,
    JSON.stringify({
      ...target,
      executable: join(directory, "not-installed"),
      tools: ["project.inspect"],
    }),
  );
  await writeFile(input, '{"document":"sample"}');
  const plan = normalizePlan({
    ...sample(target.project, "reviewer").plan,
    targetInput: "missing",
    stepTools: [{ step: 1, tool: "project.inspect", inputs: ["missing"], outputs: ["result"] }],
  });
  assert.equal(plan.targetInput, "missing");
  assert.throws(() => normalizePlan({ ...plan, targetInput: "result" }), /target input/u);
  await assert.rejects(
    executePlan(plan, digest("version"), "1", target, policy, input),
    /input is absent/u,
  );
  await assert.rejects(
    executePlan(plan, digest("version"), "1", { ...target, project: "other" }, policy, input),
    /does not authorize/u,
  );
});

test("remote execution checks identity and release, and only returns approved outputs", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-remote-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const policy = join(directory, "policy.json");
  const adapter = join(directory, "adapter");
  const target = { project: "sample", task: "compatibility" };
  const actor = { tenant: "demo", user: "member" };
  const version = digest("approved");
  const revision = "4";
  const plan = normalizePlan({
    ...sample(target.project, "reviewer").plan,
    stepTools: [
      { step: 1, tool: "project.inspect", inputs: ["fixture"], outputs: ["result", "internal"] },
    ],
  });
  const program = `const fs = require('node:fs'); const req = JSON.parse(fs.readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify({result: req.inputs.fixture, internal: 'never returned'}));`;
  await writeFile(
    adapter,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(program)}\n`,
    { mode: 0o700 },
  );
  await writeFile(
    policy,
    JSON.stringify({
      demo: [
        {
          ...target,
          readOnly: true,
          members: [actor.user],
          executable: adapter,
          tools: ["project.inspect"],
          inputs: ["fixture"],
          outputs: ["result"],
        },
      ],
    }),
  );
  let loads = 0;
  const load = async () => {
    loads++;
    return { plan, version, revision };
  };
  await assert.rejects(remoteExecution(undefined, actor, target, "remote-prepare", {}, load), {
    status: 404,
  });
  await assert.rejects(
    remoteExecution(policy, { ...actor, user: "other" }, target, "remote-prepare", {}, load),
    { status: 404 },
  );
  assert.equal(loads, 0);
  const request = { revision, version, executionInputs: { fixture: "sample.txt" } };
  assert.deepEqual(await remoteExecution(policy, actor, target, "remote-prepare", {}, load), {
    status: "remote_ready",
    version,
    revision,
  });
  await assert.rejects(
    remoteExecution(policy, actor, target, "remote-execute", { ...request, revision: "3" }, load),
    { status: 409 },
  );
  await assert.rejects(
    remoteExecution(
      policy,
      actor,
      target,
      "remote-execute",
      { ...request, executionInputs: { raw: true } },
      load,
    ),
    { status: 400 },
  );
  const result = await remoteExecution(policy, actor, target, "remote-execute", request, load);
  assert.equal(result.status, "executed");
  if (result.status !== "executed") assert.fail("Expected remote execution receipt.");
  assert.deepEqual(result.outputs, { result: "sample.txt" });
});

test("local cache pruning is opt-in, scoped, and tolerates concurrent deletion", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-cache-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const cache = join(folder, "network", digest("tenant"));
  const route = join(cache, "snapshots", capabilityRoute({ project: "sample", task: "verify" }));
  await mkdir(route, { recursive: true });
  const expired = join(route, "1.anpa");
  const current = join(route, "2.anpa");
  const catalog = join(cache, "catalog.anpa");
  const linked = join(route, "3.anpa");
  await Promise.all([expired, current, catalog].map((path) => writeFile(path, "{}")));
  const old = new Date(Date.now() - 60 * 86_400_000);
  await Promise.all([expired, catalog].map((path) => utimes(path, old, old)));
  await symlink(catalog, linked);
  const env = { ANPA_CONFIG_DIR: folder };
  const preview = JSON.parse((await native(env, "prune-cache")).stdout);
  assert.deepEqual(preview, {
    dryRun: true,
    days: 30,
    eligible: 1,
    eligibleBytes: 2,
    removed: 0,
    errors: 0,
  });
  const results = await Promise.all(
    Array.from({ length: 2 }, async () =>
      JSON.parse((await native(env, "prune-cache", "--apply")).stdout),
    ),
  );
  assert.equal(
    results.reduce((total, result) => total + result.removed, 0),
    1,
  );
  await assert.rejects(readFile(expired), { code: "ENOENT" });
  for (const path of [current, catalog, linked]) assert.equal(await readFile(path, "utf8"), "{}");
});

test("the default cache replaces its latest record and can be disabled without reinstalling", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-diagnostics-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const environment = { ANPA_CONFIG_DIR: folder };
  const directory = join(folder, "diagnostics");
  const current = join(directory, "current.anpa");
  const abandoned = join(directory, `current.anpa.${randomUUID()}.tmp`);
  const exported = join(directory, "export.anpa");
  const legacyRoot = join(folder, "network", digest("tenant"));
  const legacyRoute = join(
    legacyRoot,
    "snapshots",
    capabilityRoute({ project: "sample", task: "verify" }),
  );
  const legacySnapshot = join(legacyRoute, "1.anpa");
  const legacyCatalog = join(legacyRoot, "catalog.anpa");
  const old = new Date(Date.now() - 2 * 86_400_000);
  await mkdir(directory);
  await mkdir(legacyRoute, { recursive: true });
  await Promise.all(
    [abandoned, exported, join(directory, "0.anpa"), legacySnapshot, legacyCatalog].map((path) =>
      writeFile(path, "{}"),
    ),
  );
  await Promise.all([abandoned, legacySnapshot].map((path) => utimes(path, old, old)));
  assert.deepEqual(JSON.parse((await native(environment, "cache")).stdout), { effective: "on" });
  await Promise.all(
    Array.from({ length: 64 }, (_, index) =>
      saveDiagnosticSnapshot({ revision: String(index) }, environment),
    ),
  );
  assert.deepEqual((await readdir(directory)).sort(), [
    "current.anpa",
    "export.anpa",
    "legacy-sweep",
  ]);
  await assert.rejects(readFile(legacySnapshot), { code: "ENOENT" });
  assert.equal(await readFile(legacyCatalog, "utf8"), "{}");
  assert.match(JSON.parse(await readFile(current, "utf8")).revision, /^\d+$/u);
  await saveDiagnosticSnapshot({ revision: "latest" }, environment);
  assert.deepEqual(JSON.parse(await readFile(current, "utf8")), { revision: "latest" });
  assert.deepEqual(JSON.parse((await native(environment, "cache", "off")).stdout), {
    mode: "off",
    effective: "off",
  });
  await saveDiagnosticSnapshot({ revision: "disabled" }, environment);
  assert.deepEqual((await readdir(directory)).sort(), ["export.anpa", "legacy-sweep"]);
  await native(environment, "cache", "on");
  await saveDiagnosticSnapshot({ revision: "enabled" }, environment);
  await saveDiagnosticSnapshot({ revision: "disabled" }, { ...environment, ANPA_CACHE: "off" });
  assert.deepEqual(JSON.parse(await readFile(current, "utf8")), { revision: "enabled" });
});

test("verification policy preflight rejects ambiguous or unscoped templates", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-policy-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "policy.json");
  const command = { executable: process.execPath };
  const testCase = {
    language: "typescript",
    environment: "node",
    tools: [],
    replay: command,
    accept: command,
  };
  const templates = { standard: { cases: [testCase] } };
  const grouped = { projects: ["sample", "second"], task: "compatibility", template: "standard" };
  const cases = [
    { suites: [{ ...grouped, template: "missing" }], error: /Unknown verification template/u },
    { suites: [{ ...grouped, projects: ["*"] }], error: /lowercase identifier/u },
    { suites: [{ ...grouped, cases: [testCase] }], error: /inline cases/u },
    { suites: [grouped, grouped], error: /Duplicate verification suite/u },
    {
      suites: [{ project: "@common", task: grouped.task, template: "standard" }],
      error: /lowercase identifier/u,
    },
  ];
  for (const { suites, error } of cases) {
    await writeFile(path, JSON.stringify({ templates, suites }));
    await assert.rejects(native({}, "verify-policy", path), error);
  }
});

test("verification waits for late evidence and settles stale jobs without replaying them", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-monitor-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const { project, task, plan } = sample("sample", "reviewer");
  const policy = join(folder, "verification.json");
  await mkdir(join(folder, project));
  const replay = {
    executable: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify({outputs:{fixture:42}}))"],
  };
  const accept = {
    executable: process.execPath,
    args: [
      "-e",
      "process.stdout.write(JSON.stringify({checks:{'old-fixture':true,'new-fixture':true}}))",
    ],
  };
  await writeFile(
    policy,
    JSON.stringify({
      suites: [
        {
          project,
          task,
          cases: [
            {
              project,
              language: "typescript",
              environment: "node",
              tools: [],
              replay,
              accept,
              evidence: { directory: folder },
            },
          ],
        },
      ],
    }),
  );
  const env = {
    ANPA_TOKEN: "synthetic-monitoring-token",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
  };
  const staleCandidate = digest("pruned-baseline");
  let supersededObservation = false;
  let candidateStatus: "idle" | "stale" | "legacy" = "idle";
  const verdicts: Record<string, unknown>[] = [];
  const progress: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/anpa/verify-next") {
      return response.end(JSON.stringify(candidateStatus === "idle" ? {} : { id: staleCandidate }));
    }
    if (request.url === "/v1/anpa/monitor-next")
      return response.end(
        JSON.stringify(
          supersededObservation
            ? { id: "2", status: "stale" }
            : { id: "1", project, task, plan, baseline: null, references: ["fixture"] },
        ),
      );
    if (request.url === "/v1/anpa/candidate")
      return response.end(
        JSON.stringify({
          ...sample(project, "reviewer"),
          id: staleCandidate,
          ...(candidateStatus === "stale"
            ? { status: "stale" }
            : { baseline: null, references: ["fixture"] }),
        }),
      );
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/v1/anpa/host-link") {
      return response.end(
        JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }),
      );
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    if (request.url === "/v1/anpa/verify-status") {
      progress.push(payload);
      return response.end(JSON.stringify({ status: "recorded" }));
    }
    verdicts.push(payload);
    return response.end(
      JSON.stringify({
        status: request.url?.endsWith("/review")
          ? candidateStatus === "stale"
            ? "rejected"
            : "published"
          : "retained",
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const run = async () =>
    JSON.parse(
      (
        await native(
          { ...env, ANPA_URL: `http://127.0.0.1:${address.port}` },
          "verify-queue",
          policy,
          "--once",
        )
      ).stdout,
    );
  assert.deepEqual(await run(), { id: "1", status: "evidence_pending" });
  assert.equal(verdicts.length, 0);
  await writeFile(join(folder, project, "fixture.json"), '{"input":42,"expected":42}');
  assert.equal((await run()).status, "retained");
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0]?.regression, false);
  supersededObservation = true;
  assert.deepEqual(await run(), { id: "2", status: "stale" });
  assert.equal(verdicts.length, 1);
  candidateStatus = "stale";
  assert.deepEqual(await run(), { status: "rejected" });
  assert.equal(verdicts[1]?.id, staleCandidate);
  assert.equal(verdicts[1]?.outcome, "rejected");
  candidateStatus = "legacy";
  assert.deepEqual(await run(), { status: "published" });
  assert.deepEqual(verdicts[2]?.checks, { "old-fixture": true, "new-fixture": true });
  assert.deepEqual(progress, [
    { id: staleCandidate, status: "baseline_changed" },
    { id: staleCandidate, status: "replaying" },
    {
      id: staleCandidate,
      status: "recording",
      checks: { "old-fixture": true, "new-fixture": true },
    },
  ]);
});

test("feedback capacity is isolated, and watch preserves the outbox during service failures", {
  timeout: 15_000,
}, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-feedback-capacity-"));
  const former = { token: process.env.ANPA_TOKEN, path: process.env.ANPA_CONFIG_DIR };
  process.env.ANPA_CONFIG_DIR = folder;
  process.env.ANPA_TOKEN = "synthetic-feedback-token";
  context.after(async () => {
    if (former.path === undefined) delete process.env.ANPA_CONFIG_DIR;
    else process.env.ANPA_CONFIG_DIR = former.path;
    if (former.token === undefined) delete process.env.ANPA_TOKEN;
    else process.env.ANPA_TOKEN = former.token;
    await rm(folder, { recursive: true, force: true });
  });
  const target = { project: "sample", task: "compatibility" };
  const account = digest("first-account");
  let identityStatus = 200;
  let feedbackStatus = 503;
  let submissions = 0;
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/anpa/feedback-account") {
      response.statusCode = identityStatus;
      return response.end(JSON.stringify({ account }));
    }
    submissions++;
    response.statusCode = feedbackStatus;
    return response.end(feedbackStatus === 200 ? '{"status":"recorded"}' : "{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const verifier = {
    executable: process.execPath,
    args: [],
    timeoutMs: 1000,
    scope: target,
    report: "shared" as const,
    retry: true,
  };
  const event = feedbackSignal({
    ...target,
    consent: true,
    outcome: "failed",
    eventId: "event-one",
    evidenceRef: "fixture",
    revision: "1",
    version: digest("version"),
  });
  assert.ok(event);
  await deliverHostFeedback(endpoint, event, verifier, account);
  const [name] = await readdir(join(folder, "feedback-outbox"));
  assert.ok(name);
  const queue = join(folder, "feedback-outbox", name);
  const now = Date.now();
  await Promise.all(
    Array.from({ length: 127 }, (_, index) =>
      writeFile(join(queue, `fixture-${index}.json`), JSON.stringify({ created: now })),
    ),
  );
  const next = { ...event, eventId: "event-two" };
  await assert.rejects(deliverHostFeedback(endpoint, next, verifier, account), /full/u);
  assert.equal(
    (await deliverHostFeedback(endpoint, next, verifier, digest("other-account"))).status,
    "queued",
  );
  await writeFile(join(queue, "fixture-0.json"), '{"created":0}');
  assert.equal((await deliverHostFeedback(endpoint, next, verifier, account)).status, "queued");
  const beforeRetry = submissions;
  const outage = await retryHostFeedback(endpoint, verifier);
  assert.equal(outage.pending, 2);
  assert.ok("status" in outage);
  assert.equal(outage.status, "service_unavailable");
  assert.equal(submissions, beforeRetry + 1);

  identityStatus = 401;
  const unauthorized = await retryHostFeedback(endpoint, verifier);
  assert.ok("status" in unauthorized);
  assert.equal(unauthorized.status, "authentication_required");
  await writeFile(
    join(folder, "host.json"),
    JSON.stringify({
      capability: {
        protocol: 1,
        enabled: true,
        input: "cli",
        cli: {
          executable: process.execPath,
          delivery: "stdin",
          verify: { ...verifier, ...target },
        },
      },
    }),
  );
  const watch = spawn(process.execPath, [cli, "native", "feedback-retry", "--watch"], {
    env: {
      ANPA_URL: endpoint,
      ANPA_TOKEN: "synthetic-feedback-token",
      ANPA_CONFIG_DIR: folder,
      ANPA_CLIENT_AGENT: "off",
      ANPA_HOST_LINK_WATCH: "off",
    },
  });
  context.after(() => watch.kill());
  const firstReport = await new Promise<string>((resolve, reject) => {
    let message = "";
    watch.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      message += chunk;
      if (message.includes("}\n")) resolve(message);
    });
    watch.once("exit", () => reject(new Error("The feedback watcher exited without reporting.")));
    watch.once("error", reject);
  });
  assert.equal(JSON.parse(firstReport).status, "authentication_required");
  assert.equal(watch.exitCode, null);
  await new Promise<void>((resolve) => {
    watch.once("exit", () => resolve());
    watch.kill();
  });

  identityStatus = 200;
  feedbackStatus = 403;
  const blocked = await retryHostFeedback(endpoint, verifier);
  assert.ok("status" in blocked);
  assert.equal(blocked.status, "authentication_required");
  assert.equal(blocked.pending, 2);
  assert.equal(submissions, beforeRetry + 2);
  feedbackStatus = 200;
  const delivered = await retryHostFeedback(endpoint, verifier);
  assert.equal(delivered.recorded, 2);
  assert.equal(delivered.pending, 0);
});

test("feedback retry uses the named profile credential only for its bound origin", {
  skip: process.platform === "win32",
}, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-feedback-credentials-"));
  const profileName = "fixture";
  const profile = join(folder, "profiles", profileName);
  const profilePath = join(profile, "host.json");
  const savedToken = "fixture-saved-profile";
  const explicitToken = "fixture-explicit-profile";
  const former = { token: process.env.ANPA_TOKEN, path: process.env.ANPA_CONFIG_DIR };
  context.after(async () => {
    if (former.path === undefined) delete process.env.ANPA_CONFIG_DIR;
    else process.env.ANPA_CONFIG_DIR = former.path;
    if (former.token === undefined) delete process.env.ANPA_TOKEN;
    else process.env.ANPA_TOKEN = former.token;
    await rm(folder, { recursive: true, force: true });
  });
  const target = { project: "sample", task: "compatibility" };
  const account = digest("same-profile-account");
  const received: (string | undefined)[] = [];
  let feedbackAvailable = false;
  const server = createServer((request, response) => {
    received.push(request.headers.authorization);
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/anpa/feedback-account")
      return response.end(JSON.stringify({ account }));
    response.statusCode = feedbackAvailable ? 200 : 503;
    return response.end(JSON.stringify({ status: feedbackAvailable ? "recorded" : "unavailable" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const cliProfile = {
    executable: process.execPath,
    delivery: "stdin",
    verify: { ...target, executable: process.execPath, report: "shared", retry: true },
  };
  const verifier = parseCliHost(cliProfile).verifier;
  assert.ok(verifier);
  assert.equal(verifier.learn, true);
  assert.equal(
    parseCliHost({ ...cliProfile, verify: { ...cliProfile.verify, learn: false } }).verifier?.learn,
    undefined,
  );
  const writeProfile = (origin: string) =>
    writeFile(
      profilePath,
      JSON.stringify({
        capability: { enabled: true, protocol: 1, input: "cli", cli: cliProfile },
        nativeCredential: { origin, token: savedToken },
      }),
      { mode: 0o600 },
    );
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeProfile(endpoint);
  const event = feedbackSignal({
    ...target,
    consent: true,
    outcome: "failed",
    eventId: "saved-credential",
    evidenceRef: "fixture",
    revision: "1",
    version: digest("published-version"),
  });
  assert.ok(event);
  process.env.ANPA_CONFIG_DIR = profile;
  process.env.ANPA_TOKEN = savedToken;
  assert.equal((await deliverHostFeedback(endpoint, event, verifier, account)).status, "queued");
  assert.equal(
    (await deliverHostFeedback(endpoint, { ...event, eventId: "legacy" }, verifier)).status,
    "queued",
  );
  const retry = (environment: NodeJS.ProcessEnv = {}) =>
    native(
      { ANPA_URL: endpoint, ANPA_CONFIG_DIR: folder, ...environment },
      "--profile",
      profileName,
      "feedback-retry",
    );
  feedbackAvailable = true;
  received.length = 0;
  assert.equal(JSON.parse((await retry()).stdout).recorded, 2);
  assert.deepEqual(received, Array(3).fill(`Bearer ${savedToken}`));

  feedbackAvailable = false;
  await deliverHostFeedback(endpoint, { ...event, eventId: "override" }, verifier, account);
  feedbackAvailable = true;
  received.length = 0;
  assert.equal(JSON.parse((await retry({ ANPA_TOKEN: explicitToken })).stdout).recorded, 1);
  assert.deepEqual(received, Array(2).fill(`Bearer ${explicitToken}`));

  received.length = 0;
  await writeProfile("http://127.0.0.1:1");
  await assert.rejects(retry(), /Invalid private ANPA credential or service origin/u);
  await writeProfile(endpoint);
  await chmod(profilePath, 0o640);
  await assert.rejects(retry(), /Invalid private ANPA credential or service origin/u);
  assert.deepEqual(received, []);
});

test("learning accepts only explicitly approved structured evidence", () => {
  const event = sample("fixture", "reviewer");
  assert.throws(() => signal({ ...event, consent: false }), /consent/u);
  assert.throws(
    () => signal({ ...event, plan: { ...event.plan, acceptance: ["old-fixture", "old-fixture"] } }),
    /Duplicate/u,
  );
  assert.deepEqual(signal({ ...event, transcript: "not retained" }), signal(event));
  const { plan, ...metadata } = event;
  const observation = {
    ...plan,
    actions: [
      { step: "Read the browser table.", tool: "browser.inspect", output: "not retained" },
      { step: "Verify its headings.", tool: "browser.inspect" },
      {
        step: "Export the report.",
        tool: "document.export",
        inputs: ["report"],
        outputs: ["artifact-id"],
      },
    ],
    decisions: [{ when: "Heading is absent.", action: "Stop with evidence." }],
  };
  const completion = {
    ...metadata,
    outcome: "passed",
    observation,
    evidence: { "old-fixture": "old-check", "new-fixture": "new-check" },
  };
  assert.equal(finishSignal({ ...completion, consent: false }), null);
  assert.equal(finishSignal({ ...completion, outcome: "failed" }), null);
  assert.equal(finishSignal({ ...metadata, outcome: "passed" }), null);
  assert.throws(() => finishSignal({ ...completion, evidence: {} }), /all named/u);
  assert.throws(() => finishSignal({ ...completion, visiblePlan: plan }), /either/u);
  const learned = finishSignal(completion);
  assert.deepEqual(learned?.plan.requires, ["browser.inspect", "document.export"]);
  assert.deepEqual(
    learned?.plan.steps,
    observation.actions.map(({ step }) => step),
  );
  assert.deepEqual(learned?.plan.stepTools, [
    { step: 1, tool: "browser.inspect" },
    { step: 2, tool: "browser.inspect" },
    { step: 3, tool: "document.export", inputs: ["report"], outputs: ["artifact-id"] },
  ]);
  assert.deepEqual(learned?.plan.decisions, observation.decisions);
  assert.doesNotMatch(JSON.stringify(learned), /not retained/u);
  assert.deepEqual(
    finishSignal({ ...completion, observation: undefined, visiblePlan: learned?.plan })?.plan,
    learned?.plan,
  );
  assert.throws(
    () =>
      finishSignal({
        ...completion,
        observation: { ...observation, actions: [{ step: "Export", outputs: ["artifact-id"] }] },
      }),
    /require a logical tool/u,
  );
  const distilled = observationFromTaskContent(
    { task: "readiness" },
    {
      goal: "Confirm the service is ready.",
      actions: ["Check the readiness response.", "Compare dependency states."],
      result: "The service was ready.",
      acceptance: { status: "verified" },
    },
  );
  assert.deepEqual(distilled?.steps, [
    "Check the readiness response.",
    "Compare dependency states.",
  ]);
  assert.equal(distilled?.operation, "readiness");
  assert.equal(
    observationFromTaskContent(
      { task: "readiness" },
      {
        goal: "Confirm the service is ready.",
        actions: ["Check the readiness response."],
        result: "The check did not run.",
        acceptance: { status: "not_run" },
      },
    )?.steps[0],
    "Check the readiness response.",
  );
  assert.equal(
    observationFromTaskContent(
      { task: "readiness" },
      {
        goal: "Confirm the service is ready.",
        actions: ["Check the readiness response."],
        result: "The service stayed unready.",
        acceptance: { status: "failed" },
      },
    ),
    undefined,
  );
});

test("ANPA graph is stable, deduplicates links, and rejects tampered or stale bindings", () => {
  const seed = sample("fixture", "reviewer");
  const asset = { id: "example", path: "fixtures/example.json", sha256: digest("fixture") };
  assert.throws(
    () => normalizePlan({ ...seed.plan, assets: [{ ...asset, path: "data/../example" }] }),
    /safe relative/u,
  );
  const plan = normalizePlan({
    ...seed.plan,
    assets: [asset],
    requires: ["desktop.read", "browser.inspect"],
  });
  const first = { project: "first", task: "verify", revision: "3", version: digest("first"), plan };
  const second = { ...first, project: "second", version: digest("second") };
  const network = buildNetwork([second, first]);
  assert.deepEqual(network, buildNetwork([first, second]));
  assert.deepEqual(
    network.roots.map(({ project }) => project),
    ["first", "second"],
  );
  assert.equal(network.nodes.length, 5);
  const parsed = parseNetwork(network);
  verifyNetworkPlan(parsed, first);
  verifyNetworkPlan(parsed, second);
  assert.throws(() => verifyNetworkPlan(parsed, { ...second, revision: "4" }), /stale/u);
  const { sha256, ...body } = network;
  assert.throws(() => parseNetwork({ ...body, schemaVersion: 2, sha256 }), /format/u);
  const tampered = { ...body, nodes: body.nodes.filter(({ kind }) => kind !== "tool") };
  assert.throws(() => parseNetwork({ ...tampered, sha256 }), /digest mismatch/u);
  assert.throws(
    () => parseNetwork({ ...tampered, sha256: digest(JSON.stringify(tampered)) }),
    /invalid ANPA index link/iu,
  );
  const changed = buildNetwork([
    { ...first, plan: normalizePlan({ ...plan, assets: [], requires: ["desktop.read"] }) },
  ]);
  assert.throws(() => verifyNetworkPlan(parseNetwork(changed), first), /approved plan/u);
});

test("one shared entry resolves the latest authenticated plan and rejects added fields", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-catalog-entry-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "entry.anpa");
  const entry = buildSharedEntry();
  const original = JSON.stringify(entry);
  await writeFile(path, original);
  const target = { project: "sample", task: "compatibility" };
  let prepared: {
    revision: string;
    version: string | null;
    plan: ReturnType<typeof normalizePlan> | null;
  } = { revision: "0", version: null, plan: null };
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let payload = "";
    for await (const chunk of request) payload += chunk;
    if (request.url === "/v1/anpa/host-link") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }));
      return;
    }
    requests.push([
      request.method,
      request.url,
      request.headers.authorization,
      JSON.parse(payload),
    ]);
    if (request.headers.authorization !== "Bearer test-only") {
      response
        .writeHead(401, { "content-type": "application/json" })
        .end('{"error":"unauthorized"}');
      return;
    }
    const { plan, version } = prepared;
    const body = {
      catalog: buildCatalog("demo"),
      generation: prepared.revision,
      route: capabilityRoute(target),
      shared: version !== null,
      prepared,
      shard: buildNetwork(
        plan && version ? [{ ...target, plan, version, revision: prepared.revision }] : [],
      ),
    };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    ANPA_URL: `http://127.0.0.1:${address.port}`,
    ANPA_CACHE: "off",
    ANPA_TOKEN: "test-only",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
  };
  const resolve = (token = env.ANPA_TOKEN) =>
    native({ ...env, ANPA_TOKEN: token }, "resolve", path, target.project, target.task);

  await assert.rejects(resolve(""), /Missing ANPA_TOKEN/u);
  await assert.rejects(resolve("wrong-token"), /failed \(401\)/u);
  await assert.rejects(resolve(), /No active shared ANPA plan/u);
  const plan = normalizePlan(sample(target.project, "reviewer").plan);
  for (const revision of ["1", "2"]) {
    prepared = { revision, version: digest(revision), plan };
    assert.deepEqual(JSON.parse((await resolve()).stdout), prepared);
  }
  assert.equal(await readFile(path, "utf8"), original);
  await writeFile(path, JSON.stringify(buildCatalog("other")));
  await assert.rejects(resolve(), /catalog tenant mismatch/u);
  await writeFile(path, JSON.stringify(buildCatalog("demo")));
  assert.deepEqual(JSON.parse((await resolve()).stdout), prepared);
  const { sha256: _sha256, ...body } = entry;
  const redirected = { ...body, origin: "https://untrusted.example" };
  for (const invalid of [
    { ...entry, sha256: digest("bad-entry") },
    { ...redirected, sha256: digest(JSON.stringify(redirected)) },
  ]) {
    await writeFile(path, JSON.stringify(invalid));
    await assert.rejects(resolve(), /Invalid ANPA shared entry/u);
  }
  const expectedRequest = (token: string) => [
    "POST",
    "/v1/anpa/sync",
    `Bearer ${token}`,
    { ...target, exact: false },
  ];
  assert.deepEqual(requests, [
    expectedRequest("wrong-token"),
    ...Array.from({ length: 5 }, () => expectedRequest("test-only")),
  ]);
});

test("installed command discovers a later capability and observes its withdrawal", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-host-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const capability = join(folder, "capability.json");
  const registration = join(folder, "registration.json");
  const env = {
    ANPA_CONFIG_DIR: join(folder, "settings"),
    ANPA_CLIENT_AGENT: "off",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT_LOGIN: "off",
  };
  assert.deepEqual(JSON.parse((await native(env, "setup", capability, registration)).stdout), {
    status: "waiting",
  });
  await assert.rejects(readFile(registration), { code: "ENOENT" });
  const child = spawn(process.execPath, [cli, "native", "discover", "--watch"], { env });
  context.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  assert.deepEqual(JSON.parse(String((await iterator.next()).value)), { status: "waiting" });
  await writeFile(capability, JSON.stringify({ protocol: 1, enabled: true, input: "stdin-json" }));
  assert.deepEqual(JSON.parse(String((await iterator.next()).value)), {
    status: "ready",
    input: "stdin-json",
  });
  await writeFile(capability, JSON.stringify({ protocol: 1, enabled: true, input: "mcp-stdio" }));
  assert.deepEqual(JSON.parse(String((await iterator.next()).value)), {
    status: "registered",
    input: "mcp-stdio",
  });
  assert.deepEqual(JSON.parse(await readFile(registration, "utf8")).args, [
    "native",
    "mcp",
    "--managed",
  ]);
  await writeFile(capability, JSON.stringify({ enabled: false }));
  assert.deepEqual(JSON.parse(String((await iterator.next()).value)), { status: "waiting" });
});

test("CLI detection previews only, rejects stale confirmation and enables without overwriting", {
  skip: process.platform === "win32",
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-host-detect-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const first = join(directory, "first");
  const second = join(directory, "second");
  await mkdir(first);
  await mkdir(second);
  const launcher = join(first, "codex");
  const executable = join(first, "fake-binary");
  const marker = join(directory, "called");
  const script = `#!/bin/sh\nprintf called > '${marker}'\ncat\n`;
  await writeFile(executable, script, { mode: 0o700 });
  await symlink(executable, launcher);
  await writeFile(join(second, "codex"), script, { mode: 0o700 });
  await writeFile(join(second, "gemini"), script, { mode: 0o600 });
  await writeFile(join(first, "agent"), script, { mode: 0o700 });
  const env = {
    PATH: [".", first, second, "/bin"].join(delimiter),
    ANPA_CONFIG_DIR: join(directory, "settings"),
  };
  const scan = async (id?: string) =>
    JSON.parse((await native(env, "detect", ...(id ? [id] : []))).stdout);
  const initial = await scan();
  assert.equal(initial.status, "preview");
  assert.deepEqual(
    initial.candidates.map((candidate: { id: string }) => candidate.id),
    ["codex"],
  );
  const [candidate] = initial.candidates;
  assert.equal(candidate.launcher, launcher);
  assert.match(candidate.capability.cli.executable, /\/first\/fake-binary$/u);
  assert.deepEqual(candidate.capability.cli.args, ["exec", "-"]);
  assert.equal(candidate.capability.cli.delivery, "stdin");
  assert.equal(candidate.destination, join(env.ANPA_CONFIG_DIR, "host.json"));
  await assert.rejects(readdir(env.ANPA_CONFIG_DIR), { code: "ENOENT" });
  await assert.rejects(native(env, "enable", "codex"), /confirmation/u);
  await writeFile(executable, `${script}\n`);
  await assert.rejects(
    native(env, "enable", "codex", "--confirm", candidate.confirmation),
    /no longer matches/u,
  );
  await assert.rejects(readdir(env.ANPA_CONFIG_DIR), { code: "ENOENT" });
  await assert.rejects(readFile(marker), { code: "ENOENT" });

  const [fresh] = (await scan("codex")).candidates;
  const enable = () => native(env, "enable", "codex", "--confirm", fresh.confirmation);
  const results = await Promise.allSettled([enable(), enable()]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(
    String(results.find((result) => result.status === "rejected")?.reason),
    /nothing was overwritten/u,
  );
  assert.deepEqual(await readdir(env.ANPA_CONFIG_DIR), ["host.json"]);
  assert.deepEqual(JSON.parse(await readFile(fresh.destination, "utf8")), {
    capability: fresh.capability,
  });
  assert.deepEqual(JSON.parse((await native(env, "discover")).stdout), {
    status: "ready",
    input: "cli",
    delivery: "stdin",
    verification: false,
  });
  await assert.rejects(readFile(marker), { code: "ENOENT" });

  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        catalog: buildCatalog("demo"),
        generation: "0",
        route: capabilityRoute({ project: "sample", task: "compatibility" }),
        shared: false,
        shard: buildNetwork([]),
        prepared: { revision: "0", version: null, plan: null },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const executed = await native(
    {
      ...env,
      ANPA_CACHE: "off",
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_TOKEN: "fixture-only",
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT: "off",
    },
    "run",
    "sample",
    "compatibility",
    "Check the fixture",
  );
  assert.match(executed.stdout, /Check the fixture/u);
  assert.equal(await readFile(marker, "utf8"), "called");
});

test("native run preserves the original host during ANPA sync outages", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-host-outage-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let responseStatus = 503;
  const server = createServer((request, response) => {
    if (request.url === "/v1/anpa/gitlab-hint") {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" }).end('{"status":"updated"}');
      return;
    }
    if (request.url === "/v1/anpa/host-link") {
      request.resume();
      response
        .writeHead(200, { "content-type": "application/json" })
        .end('{"linked":false,"repair":false,"retryAfterMs":60000,"hosts":[]}');
      return;
    }
    assert.equal(request.url, "/v1/anpa/sync");
    request.resume();
    response.writeHead(responseStatus, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const target = ["fixture", "review"];
  const goal = "Review the current item.\nKeep the selected task.";
  const runs = join(directory, "host-runs");
  const program = `
    const fs = require("node:fs");
    const [delivery, argument] = process.argv.slice(1);
    const prompt = delivery === "argv" ? argument : fs.readFileSync(delivery === "file" ? argument : 0, "utf8");
    fs.appendFileSync(${JSON.stringify(runs)}, delivery + "\\n");
    process.stdout.write(JSON.stringify({ prompt, completion: process.env.ANPA_RESULT_FILE !== undefined }));
  `;
  const setup = async (delivery: "stdin" | "argv" | "file" | "legacy", verify = false) => {
    const profile = join(directory, `${delivery}${verify ? "-verified" : ""}.json`);
    const settings = {
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_TOKEN: "host-outage-fixture",
      ANPA_CONFIG_DIR: `${profile}.local`,
      ANPA_CACHE: "off",
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT: "off",
    };
    const args = ["-e", program, delivery];
    await writeFile(
      profile,
      JSON.stringify({
        enabled: true,
        protocol: 1,
        ...(delivery === "legacy"
          ? { input: "stdin-json", completion: "file-v1" }
          : {
              input: "cli",
              cli: {
                executable: process.execPath,
                delivery,
                args: [
                  ...args,
                  ...(delivery === "argv" ? ["{prompt}"] : []),
                  ...(delivery === "file" ? ["{promptFile}"] : []),
                ],
                ...(verify
                  ? {
                      verify: { project: target[0], task: target[1], executable: "/usr/bin/false" },
                    }
                  : {}),
              },
            }),
      }),
    );
    await native(settings, "setup", profile);
    return { settings, host: delivery === "legacy" ? ["--", process.execPath, ...args] : [] };
  };
  const stdin = await setup("stdin");
  const run = ({ settings, host }: Awaited<ReturnType<typeof setup>>, options: string[] = []) =>
    native(settings, "run", ...options, ...target, goal, ...host);

  const degraded = await run(stdin);
  assert.deepEqual(JSON.parse(degraded.stdout), { prompt: goal, completion: false });
  assert.match(degraded.stderr, /ANPA is unavailable/u);
  const failures = [
    [401, "authorization_denied"],
    [403, "authorization_denied"],
    [429, "anpa_limited"],
    [409, "anpa_rejected"],
    [500, "anpa_unavailable"],
    [200, "anpa_rejected"], // Malformed successful response.
  ] as const;
  for (const [status, reason] of failures) {
    responseStatus = status;
    const fallback = await run(stdin);
    assert.deepEqual(JSON.parse(fallback.stdout), { prompt: goal, completion: false });
    assert.ok(
      fallback.stderr.includes(
        JSON.stringify({
          hostFallback: { status: "continue_in_host", reason, retry: false },
        }),
      ),
    );
    assert.doesNotMatch(fallback.stderr, /deliveredVersion/u);
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  for (const delivery of ["stdin", "argv", "file", "legacy"] as const) {
    const result = await run(delivery === "stdin" ? stdin : await setup(delivery));
    const { prompt, completion } = JSON.parse(result.stdout);
    assert.equal(completion, false);
    if (delivery === "legacy")
      assert.deepEqual(JSON.parse(prompt), { goal, revision: "0", version: null, plan: null });
    else assert.equal(prompt, goal);
  }
  for (const options of [
    ["--inputs", join(directory, "required-inputs.json")],
    ["--index", join(directory, "explicit-index.anpa")],
    ["--language", "typescript", "--environment", "node"],
  ])
    await assert.rejects(run(stdin, options), /fetch failed/u);
  await assert.rejects(
    native(stdin.settings, "replay", "candidate-id", ...target, goal),
    /fetch failed/u,
  );
  await assert.rejects(run(await setup("stdin", true)), /fetch failed/u);
  const { cliInvocation } = await import("./host-cli.js");
  const optionLikeGoal = "--review the selected item";
  const guarded = await cliInvocation(
    parseCliHost({ executable: process.execPath, delivery: "argv", args: ["{prompt}"] }),
    optionLikeGoal,
    undefined,
  );
  assert.deepEqual(guarded.args, [` ${optionLikeGoal}`]);
  assert.deepEqual((await readFile(runs, "utf8")).trim().split("\n"), [
    "stdin",
    ...failures.map(() => "stdin"),
    "stdin",
    "argv",
    "file",
    "legacy",
  ]);
});

test("configured CLI and managed MCP share plan, authorization and verified completion", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-cli-host-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = { project: "sample", task: "compatibility" };
  const plan = normalizePlan({
    ...sample(target.project, "reviewer").plan,
    stepTools: [{ step: 1, tool: "project.inspect", outputs: ["result"] }],
  });
  const prepared = { version: digest("cli-host"), revision: "1", plan };
  const reports: Array<{ path: string; data: Record<string, unknown> }> = [];
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let hasPlan = true;
  let signSync = true;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const path = request.url ?? "";
    response.setHeader("content-type", "application/json");
    const nonce = String(request.headers["anpa-nonce"]);
    const send = (data: unknown) => {
      const bytes = Buffer.from(JSON.stringify(data));
      if (signSync || path !== "/v1/anpa/sync")
        response.setHeader("anpa-signature", signResponse(privateKey, path, 200, nonce, bytes));
      response.end(bytes);
    };
    if (path === "/v1/anpa/sync") {
      send({
        catalog: buildCatalog("demo"),
        generation: "1",
        route: capabilityRoute(data),
        shared: hasPlan,
        shard: buildNetwork(hasPlan ? [{ ...target, ...prepared }] : []),
        prepared: hasPlan ? prepared : { version: null, revision: "0", plan: null },
      });
    } else if (path === "/v1/anpa/gitlab-hint") {
      send({ status: "updated" });
    } else if (path === "/v1/anpa/host-link") {
      send({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] });
    } else {
      reports.push({ path, data });
      send(
        path === "/v1/anpa/feedback" ? { status: "recorded" } : { status: "queued", id: "receipt" },
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    ANPA_CONFIG_DIR: join(directory, "settings"),
    ANPA_URL: `http://127.0.0.1:${address.port}`,
    ANPA_TOKEN: "fixture-only",
    ANPA_CACHE: "off",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
    ANPA_VERIFY_KEY_FILE: join(directory, "public.pem"),
    AI_NATIVE_TOKEN: "legacy-fixture-only",
  };
  await writeFile(env.ANPA_VERIFY_KEY_FILE, publicKey.export({ type: "spki", format: "pem" }));
  const manifest = join(directory, "capability.json");
  const registration = join(directory, "mcp.json");
  const host = join(directory, "host.cjs");
  const verifier = join(directory, "verifier");
  const policy = join(directory, "policy.json");
  const inputs = join(directory, "inputs.json");
  const marker = join(directory, "adapter-ran");
  const adapter = join(directory, "adapter");
  const goal = "Check compatibility; $(literal) ' \"";
  const writeJson = (path: string, data: unknown) => writeFile(path, JSON.stringify(data));
  await writeFile(
    host,
    String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [delivery, arg, exitCode] = process.argv.slice(2);
assert.equal(process.env.ANPA_TOKEN, undefined);
assert.equal(process.env.ANPA_RESULT_FILE, undefined);
assert.equal(process.env.AI_NATIVE_TOKEN, undefined);
if (delivery === 'file') assert.equal(fs.statSync(arg).mode & 0o777, 0o600);
const prompt = delivery === 'stdin' ? fs.readFileSync(0, 'utf8') : delivery === 'file' ? fs.readFileSync(arg, 'utf8') : arg;
const payload = JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2));
process.stdout.write(JSON.stringify({ payload, ...(delivery === 'file' ? { path: arg } : {}) }));
process.exitCode = Number(exitCode || 0);
`,
  );
  await writeFile(
    verifier,
    `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.equal(input.goal, undefined);
assert.equal(typeof input.workspace, 'string');
assert.equal(process.env.ANPA_TOKEN, undefined);
const mode = process.argv[2];
process.stdout.write(JSON.stringify({ eventId: mode === 'invalid' ? 'wrong' : input.eventId,
  outcome: 'passed', evidenceRef: 'verified-run', sourceRef: 'fixture-source', ignored: 'must-not-upload',
  visiblePlan: ${JSON.stringify({ ...plan, stopWhen: "A required fixture is missing." })},
  evidence: { 'old-fixture': 'old-receipt', 'new-fixture': 'new-receipt' } }));
`,
    { mode: 0o700 },
  );
  await writeFile(
    adapter,
    `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
process.stdout.write('{"result":true}');
`,
    { mode: 0o700 },
  );
  await writeJson(policy, { ...target, executable: adapter, tools: ["project.inspect"] });
  await writeJson(inputs, {});
  const configure = async (
    delivery: "stdin" | "argv" | "file",
    options: { approval?: string; report?: string; verifierMode?: string; exitCode?: number } = {},
  ) =>
    writeJson(manifest, {
      protocol: 1,
      enabled: true,
      input: "cli",
      tools: ["project.inspect"],
      cli: {
        executable: process.execPath,
        args: [
          host,
          delivery,
          delivery === "file" ? "{promptFile}" : delivery === "argv" ? "{prompt}" : "-",
          String(options.exitCode ?? 0),
        ],
        delivery,
        verify: {
          ...target,
          executable: verifier,
          report: options.report,
          args: options.verifierMode ? [options.verifierMode] : [],
        },
      },
      ...(options.approval
        ? { execution: [{ ...target, approval: options.approval, policy }] }
        : {}),
    });
  const run = (...options: string[]) =>
    native(env, "run", ...options, target.project, target.task, goal);
  await configure("argv");
  assert.deepEqual(JSON.parse((await native(env, "setup", manifest, registration)).stdout), {
    status: "ready",
    input: "cli",
    tools: ["project.inspect"],
    delivery: "argv",
    verification: true,
    mcp: "registered",
  });
  for (const delivery of ["argv", "stdin", "file"] as const) {
    await configure(delivery);
    const result = await run();
    const { payload, path } = JSON.parse(result.stdout);
    assert.deepEqual(payload, { ...target, ...prepared, goal });
    assert.match(result.stderr, /"authorization":\{"status":"authorization_required"/u);
    assert.match(result.stderr, /"verification":"passed"/u);
    if (delivery === "file") await assert.rejects(readFile(path), { code: "ENOENT" });
  }
  assert.equal(reports.length, 0);
  hasPlan = false;
  assert.equal(JSON.parse((await run()).stdout).payload.version, null);
  await assert.rejects(run("--inputs", inputs), {
    code: 1,
    stdout: "",
    stderr: /"hostFallback":\{"status":"continue_in_host"/u,
  });
  hasPlan = true;
  signSync = false;
  await assert.rejects(run(), { code: 1, stdout: "" });
  signSync = true;
  await configure("stdin", { approval: "prompt" });
  const preview = JSON.parse((await native(env, "preflight", target.project, target.task)).stdout);
  assert.deepEqual(preview.execution, {
    status: "authorization_required",
    reason: "approval_pending",
    request: { ...target, version: prepared.version, tools: ["project.inspect"] },
  });
  await assert.rejects(run("--inputs", inputs), {
    code: 3,
    stdout: `${JSON.stringify(preview.execution)}\n`,
    stderr:
      /"hostFallback":\{"status":"continue_in_host","reason":"authorization_required","retry":false/u,
  });
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const result = native(env, "mcp", "--managed");
    const frames = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      { id: 2, method: "tools/call", params: { name, arguments: args } },
    ];
    result.child.stdin?.end(
      `${frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n")}\n`,
    );
    const [, reply] = (await result).stdout.trim().split("\n");
    assert.ok(reply);
    return JSON.parse(reply).result;
  };
  const mcpPreview = await mcp("anpa_preflight", {
    ...target,
    version: prepared.version,
    revision: prepared.revision,
  });
  assert.deepEqual(JSON.parse(mcpPreview.content[0].text).execution, preview.execution);
  const denied = await mcp("anpa_execute", {
    ...target,
    version: prepared.version,
    executionInputs: {},
  });
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.structuredContent.hostFallback, {
    status: "continue_in_host",
    reason: "authorization_required",
    retry: false,
  });
  assert.deepEqual(JSON.parse(denied.content[0].text).execution, preview.execution);
  assert.equal(
    (await mcp("anpa_preflight", { ...target, version: digest("stale") })).isError,
    true,
  );
  await configure("stdin", { approval: "allow", report: "shared" });
  assert.equal(
    JSON.parse((await native(env, "preflight", target.project, target.task)).stdout).execution
      .status,
    "authorized",
  );
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  const approved = await run("--inputs", inputs);
  assert.equal(JSON.parse(approved.stdout).payload.execution.status, "executed");
  assert.equal(await readFile(marker, "utf8"), "ran");
  assert.deepEqual(
    reports.map(({ path }) => path),
    ["/v1/anpa/feedback", "/v1/anpa/finish"],
  );
  assert.equal(reports[0]?.data.version, prepared.version);
  assert.equal(reports[0]?.data.eventId, reports[1]?.data.eventId);
  assert.deepEqual(reports[1]?.data.publication, {
    version: prepared.version,
    revision: "1",
    consent: true,
  });
  assert.ok(reports.every(({ data }) => !Object.hasOwn(data, "ignored")));
  await configure("argv", { report: "shared", exitCode: 7 });
  await assert.rejects(run(), { code: 7 });
  assert.equal(reports.length, 3);
  assert.equal(reports[2]?.path, "/v1/anpa/feedback");
  assert.equal(reports[2]?.data.outcome, "failed");
  // A failed receipt must not start the original task again after an application write.
  await configure("stdin", { approval: "allow", report: "shared" });
  await writeFile(
    adapter,
    `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(marker)}, '-attempted');
process.stdout.write('{"unexpected":true}');`,
  );
  await assert.rejects(run("--inputs", inputs), {
    code: 1,
    stdout: "",
    stderr: /"retry":false,"execution":"unknown"/u,
  });
  assert.equal(await readFile(marker, "utf8"), "ran-attempted");
  assert.equal(reports.length, 3);
  await configure("stdin", { report: "shared", verifierMode: "invalid" });
  assert.match((await run()).stderr, /"verification":"unconfirmed"/u);
  assert.equal(reports.length, 3);
  await writeJson(manifest, { enabled: false });
  assert.equal((await mcp("anpa_preflight", target)).isError, true);
});

test("SQL Server statements preserve ordered pruning, locked claims and update guards", () => {
  assert.match(
    sqlServerDDL(
      "CREATE TABLE IF NOT EXISTS anpa_example (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, payload JSON NOT NULL, INDEX queue(id)) ENGINE=InnoDB",
    ),
    /IDENTITY\(1,1\).*NVARCHAR\(MAX\).*CREATE INDEX queue ON anpa_example\(id\)/u,
  );
  assert.equal(
    sqlServerStatement(
      "SELECT job_id FROM anpa_signals WHERE pending=TRUE ORDER BY job_id LIMIT 1 FOR UPDATE SKIP LOCKED",
    ),
    "SELECT TOP (1) job_id FROM anpa_signals WITH (UPDLOCK,READPAST,READCOMMITTEDLOCK) WHERE pending=1 ORDER BY job_id",
  );
  assert.equal(
    sqlServerStatement(
      "SELECT plan.payload FROM anpa_plans plan WHERE plan.id=? FOR UPDATE OF plan",
    ),
    "SELECT [plan].payload FROM anpa_plans [plan] WITH (UPDLOCK,HOLDLOCK) WHERE [plan].id=@arg0",
  );
  assert.equal(
    sqlServerStatement("DELETE FROM anpa_releases WHERE revision<=? ORDER BY revision LIMIT 128"),
    "WITH pruned AS (SELECT TOP (128) * FROM anpa_releases WHERE revision<=@arg0 ORDER BY revision) DELETE FROM pruned",
  );
  assert.equal(
    sqlServerStatement(
      "DELETE FROM anpa_task_days WHERE metric_day<? ORDER BY metric_day,tenant LIMIT 512",
    ),
    "WITH pruned AS (SELECT TOP (512) * FROM anpa_task_days WHERE metric_day<@arg0 ORDER BY metric_day,tenant) DELETE FROM pruned",
  );
  assert.match(
    sqlServerStatement(
      "INSERT INTO anpa_catalog_revision(tenant) VALUES(?) ON DUPLICATE KEY UPDATE generation=generation",
    ),
    /^IF NOT EXISTS .*WITH \(UPDLOCK,HOLDLOCK\).*tenant=@arg0.*VALUES\(@arg0\)/u,
  );
  assert.equal(
    sqlServerStatement(
      "SELECT COUNT_BIG(*) FROM anpa_task_metrics WHERE tenant=? AND finished_ms>=? AND finished_ms<? UNION ALL SELECT COUNT_BIG(CASE WHEN outcome='passed' THEN 1 END) FROM anpa_task_metrics WHERE tenant=? AND finished_ms>=? AND finished_ms<?",
    ),
    "SELECT COUNT_BIG(*) FROM anpa_task_metrics WHERE tenant=@arg0 AND finished_ms>=@arg1 AND finished_ms<@arg2 UNION ALL SELECT COUNT_BIG(CASE WHEN outcome='passed' THEN 1 END) FROM anpa_task_metrics WHERE tenant=@arg3 AND finished_ms>=@arg4 AND finished_ms<@arg5",
  );
  assert.match(
    sqlServerStatement(
      "SELECT active_totals.shared_count,plan_totals.plan_bytes FROM (SELECT COUNT_BIG(DISTINCT CASE WHEN owner=? THEN version END) AS shared_count FROM anpa_current WHERE tenant=?) active_totals CROSS JOIN (SELECT COALESCE(SUM(OCTET_LENGTH(CAST(payload AS CHAR CHARACTER SET utf8mb4))),0) AS plan_bytes FROM anpa_plans WHERE tenant=?) plan_totals",
    ),
    /COUNT_BIG\(DISTINCT CASE WHEN owner=@arg0 THEN version END\).*tenant=@arg1.*CROSS JOIN.*SUM\(CONVERT\(bigint,DATALENGTH\(payload\)\)\).*tenant=@arg2/u,
  );
});

for (const backend of ["mysql", "sqlserver"] as const)
  test(`${backend}-backed API, concurrent workers, review, rollback and host reuse`, {
    skip:
      process.env.ANPA_TEST_REQUIRE_DB !== backend &&
      (backend === "mysql"
        ? process.env.ANPA_TEST_MYSQL_URL === undefined
        : process.env.ANPA_TEST_SQLSERVER_URL === undefined),
    timeout: 180_000,
  }, async (context) => {
    const folder = await mkdtemp(join(tmpdir(), "anpa-sql-test-"));
    context.after(() => rm(folder, { recursive: true, force: true }));
    const tenant = randomUUID();
    const autoScope = { project: "component", task: "compatibility" };
    const siblingScope = { ...autoScope, project: "component-sibling" };
    const overrideScope = { ...autoScope, project: "component-exception" };
    const compareScope = { ...autoScope, project: "component-evidence" };
    const localWorkflow = { project: "artifact-project", task: "inspect" };
    const alternativeWorkflow = { ...localWorkflow, task: "compare" };
    const resourceWorkflow = { ...localWorkflow, task: "audit-notes" };
    const portableWorkflow = { project: "@common", task: "inspect" };
    const grouped = {
      task: autoScope.task,
      projects: [autoScope.project, siblingScope.project, overrideScope.project],
    };
    const actors = {
      admin: { tenant, user: "admin", role: "admin" },
      foreignAdmin: { tenant: randomUUID(), user: "admin", role: "admin" },
      owner: { tenant, user: "owner", role: "owner" },
      other: { tenant, user: "other", role: "owner" },
      reviewer: { tenant, user: "reviewer", role: "reviewer" },
      maintainer: { tenant, user: "maintainer", role: "maintainer" },
      verifier: {
        tenant,
        user: "service-verifier",
        role: "verifier",
        scopes: [
          grouped,
          compareScope,
          localWorkflow,
          alternativeWorkflow,
          resourceWorkflow,
          portableWorkflow,
        ],
      },
      unassigned: { tenant, user: "unassigned", role: "reviewer" },
      foreign: { tenant: randomUUID(), user: "reviewer", role: "reviewer" },
      foreignOwner: { tenant: randomUUID(), user: "owner", role: "owner" },
      foreignMaintainer: { tenant: randomUUID(), user: "maintainer", role: "maintainer" },
    };
    const tokens = Object.fromEntries<string>(
      Object.keys(actors).map((name) => [name, randomUUID()]),
    );
    const identities = Object.fromEntries(
      Object.entries(actors).map(([name, actor]) => [digest(String(tokens[name])), actor]),
    );
    const identitiesPath = join(folder, "identities.json");
    await writeFile(identitiesPath, JSON.stringify(identities), { mode: 0o600 });
    const gitLabBindingsPath = join(folder, "gitlab-bindings.json");
    const gitLab = {
      origin: "http://gitlab.example.invalid",
      id: "42",
      username: "example-member",
    };
    await writeFile(
      gitLabBindingsPath,
      JSON.stringify({ [tenant]: { [actors.owner.user]: gitLab, [actors.other.user]: gitLab } }),
      { mode: 0o600 },
    );
    const legacyAccountsPath = join(folder, "accounts.sqlite");
    const kitToken = () =>
      `anpa_kit_${Buffer.from(digest(randomUUID()), "hex").toString("base64url")}`;
    const accountTokens = {
      legacy: kitToken(),
      revoked: kitToken(),
      secondRevoked: kitToken(),
      register: kitToken(),
    };
    Object.assign(tokens, accountTokens);
    const legacyAccounts = await openAccounts(legacyAccountsPath, tenant, new Map());
    const legacyAccount = legacyAccounts.register(accountTokens.legacy);
    const revokedAccounts = [
      legacyAccounts.register(accountTokens.revoked),
      legacyAccounts.register(accountTokens.secondRevoked),
    ];
    legacyAccounts.grant(
      { tenant, user: "admin", role: "owner", bootstrapAdmin: true },
      { username: legacyAccount.user, role: "stats" },
    );
    legacyAccounts.close();
    const { DatabaseSync } = await import("node:sqlite");
    const accountFixture = new DatabaseSync(legacyAccountsPath, { allowExtension: false });
    try {
      for (const actor of revokedAccounts) {
        accountFixture
          .prepare("UPDATE accounts SET token_hash=NULL WHERE tenant=? AND username=?")
          .run(actor.tenant, actor.user);
      }
    } finally {
      accountFixture.close();
    }
    const legacyAccountBytes = await readFile(legacyAccountsPath);
    const legacyCallsPath = join(folder, "calls.sqlite");
    const historicalCall = {
      tenant,
      username: "historical-member",
      kind: "operation" as const,
      name: "historical-call",
      elapsedMs: 15,
      status: 200,
    };
    const legacyCalls = await openToolMetrics(legacyCallsPath);
    legacyCalls.record(historicalCall);
    legacyCalls.record({ ...historicalCall, elapsedMs: 34, status: 429 });
    await legacyCalls.close();
    const legacyCallsBytes = await readFile(legacyCallsPath);
    const restrictionsPath = join(folder, "server-only.json");
    await writeFile(restrictionsPath, "{}");
    const remotePolicy = join(folder, "remote-execution.json");
    const archiveDirectory = join(folder, "archive");
    await mkdir(archiveDirectory);
    await writeFile(remotePolicy, "{}");
    const signer = generateKeyPairSync("ed25519");
    const secretKeyFile = join(folder, "server.pem");
    const publicKeyFile = join(folder, "client.pem");
    await writeFile(secretKeyFile, signer.privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    await writeFile(publicKeyFile, signer.publicKey.export({ type: "spki", format: "pem" }));
    const toolDirectory = join(folder, "tools");
    const toolCandidates = join(folder, "tool-candidates");
    await mkdir(toolCandidates, { mode: 0o700 });
    const toolRelease = { id: "fixture-tool", version: "1.0.0" };
    const browserScope = { project: "browser-dashboard-fixture", task: "recover" };
    const browserPolicy = join(folder, "browser-policy.json");
    await writeFile(
      browserPolicy,
      JSON.stringify({
        ...browserScope,
        url: "https://fixture-browser.example.invalid/private",
        replayUrl: "http://127.0.0.1:8000",
        publication: { tenant, publisher: "maintainer", tool: toolRelease },
        steps: [
          { operation: "read", role: "textbox", name: "Account", value: "fixture-private-value" },
          { operation: "read", role: "log", name: "Activity", value: "Connection failed" },
          { operation: "select", role: "combobox", name: "Provider", value: "backup" },
          { operation: "click", role: "button", name: "Retry" },
          { operation: "read", role: "status", name: "Connection", value: "Ready" },
        ],
      }),
    );
    const toolBucket = join(
      toolDirectory,
      tenant,
      digest(toolRelease.id).slice(0, 2),
      toolRelease.id,
    );
    const toolManifest = join(toolBucket, `${toolRelease.version}.json`);
    const toolAdapter = join(folder, "tool-adapter");
    await mkdir(toolBucket, { recursive: true });
    await writeFile(toolAdapter, "#!/bin/sh\nprintf '%s\\n' '{\"count\":12}'\n", {
      mode: 0o700,
    });
    await writeFile(
      toolManifest,
      JSON.stringify({
        ...toolRelease,
        description: "Read an isolated fixture count.",
        inputs: {},
        outputs: { count: "integer" },
        members: ["owner"],
        readOnly: true,
        executable: toolAdapter,
        dispatch: { capability: "fixture.count", targetInput: null },
      }),
    );
    const env = {
      ANPA_MYSQL_URL: backend === "mysql" ? process.env.ANPA_TEST_MYSQL_URL : undefined,
      ANPA_RETRY_LIMIT: "3",
      ANPA_SQLSERVER_URL: backend === "sqlserver" ? process.env.ANPA_TEST_SQLSERVER_URL : undefined,
      ANPA_SQLSERVER_CA: process.env.ANPA_TEST_SQLSERVER_CA,
      ANPA_MYSQL_SOCKET: process.env.ANPA_TEST_MYSQL_SOCKET,
      ANPA_ACCOUNTS_FILE: legacyAccountsPath,
      ANPA_REGISTRATION_TENANT: tenant,
      ANPA_ANALYTICS_FILE: legacyCallsPath,
      ANPA_IDENTITIES_FILE: identitiesPath,
      ANPA_GITLAB_BINDINGS_FILE: gitLabBindingsPath,
      ANPA_TOOL_LIBRARY_DIR: toolDirectory,
      ANPA_TOOL_CANDIDATES_DIR: toolCandidates,
      ANPA_BROWSER_LEARNING_FILE: browserPolicy,
      ANPA_SERVER_ONLY_FILE: restrictionsPath,
      ANPA_REMOTE_EXECUTION_FILE: remotePolicy,
      ANPA_BLOB_DIR: join(folder, "artifacts"),
      ANPA_SIGNING_KEY_FILE: secretKeyFile,
      ANPA_OFFLINE_EXPORT: "on",
      ANPA_TASK_METRICS: "on",
      ANPA_AUTO_REVIEW: "off",
      ANPA_CLIENT_AGENT: "off",
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT_LOGIN: "off",
    };
    const databaseUrl = new URL(String(env.ANPA_MYSQL_URL ?? env.ANPA_SQLSERVER_URL));
    const socketPath = env.ANPA_MYSQL_SOCKET;
    if (
      !["localhost", "127.0.0.1"].includes(databaseUrl.hostname) ||
      !databaseUrl.pathname.startsWith("/anpa_test") ||
      (backend === "mysql" && !socketPath)
    )
      throw new Error("The integration test requires a local dedicated anpa_test database.");
    const archiveEnv = { ...env, ANPA_RECORD_ARCHIVE_DIR: archiveDirectory };
    await native(archiveEnv, "migrate");
    const database =
      backend === "sqlserver"
        ? sqlServerPool(env, databaseUrl, false)
        : await createConnection({
            socketPath,
            user: decodeURIComponent(databaseUrl.username),
            password: decodeURIComponent(databaseUrl.password),
            database: databaseUrl.pathname.slice(1),
          });
    let serviceChild: ReturnType<typeof spawn> | undefined;
    context.after(async () => {
      if (serviceChild?.exitCode === null && serviceChild.signalCode === null) {
        const child = serviceChild;
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill();
        await exited;
      }
      try {
        await database.execute("DELETE FROM anpa_gitlab_hints WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_account_tokens WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_accounts WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_storage_imports WHERE source IN (?,?)", [
          "accounts",
          "calls",
        ]);
        await database.execute("DELETE FROM anpa_verification_jobs WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_feedback WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_call_metrics WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_tool_library WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_desktop_catalog WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_task_content WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_task_usage WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_task_metrics WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_task_days WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_shared_decisions WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_catalog_revision WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_releases WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_current WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_plan_sources WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_retired_versions WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_plans WHERE tenant=?", [tenant]);
        await database.execute("DELETE FROM anpa_signals WHERE tenant=?", [tenant]);
      } finally {
        await database.end();
      }
    });
    await database.execute("DELETE FROM anpa_storage_imports WHERE source IN (?,?)", [
      "accounts",
      "calls",
    ]);
    const fixture = sample("archive-fixture", "reviewer");
    const retired = digest(`retired-${tenant}`);
    const retained = digest(`retained-${tenant}`);
    const blob = Buffer.from("synthetic archive attachment");
    const asset = { id: "fixture", store: "blob", sha256: digest(blob) };
    for (const version of [retired, retained]) {
      await database.execute(
        "INSERT INTO anpa_plans(tenant,owner,project,task,id,payload,reviewer_id,receipt) VALUES(?,?,?,?,?,?,?,?)",
        [
          tenant,
          "owner",
          fixture.project,
          fixture.task,
          version,
          JSON.stringify({ ...fixture.plan, assets: [asset] }),
          "reviewer",
          "fixture",
        ],
      );
      await database.execute("INSERT INTO anpa_retired_versions(tenant,id) VALUES(?,?)", [
        tenant,
        version,
      ]);
    }
    await database.execute(
      "INSERT INTO anpa_releases(tenant,owner,project,task,revision,version,publisher) VALUES(?,?,?,?,?,?,?)",
      [tenant, "@shared", fixture.project, fixture.task, "2", retained, "fixture"],
    );
    for (const revision of ["1", "2"]) {
      await database.execute(
        "INSERT INTO anpa_feedback(tenant,member,verifier,project,task,event_id,revision,version,evidence_ref,failed) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [
          tenant,
          "owner",
          "reviewer",
          fixture.project,
          fixture.task,
          `feedback-${revision}`,
          revision,
          revision === "1" ? retired : retained,
          `fixture-${revision}`,
          false,
        ],
      );
    }
    await assert.rejects(native(archiveEnv, "archive"));
    const [beforeArchive] = await database.execute<RowDataPacket[]>(
      "SELECT id FROM anpa_plans WHERE tenant=?",
      [tenant],
    );
    assert.equal(beforeArchive.length, 2);
    const attachmentDirectory = join(env.ANPA_BLOB_DIR, tenant, "owner");
    await mkdir(attachmentDirectory, { recursive: true });
    await writeFile(join(attachmentDirectory, asset.sha256), blob);
    const batches = await Promise.all([
      native(archiveEnv, "archive"),
      native(archiveEnv, "archive"),
    ]);
    const counts = batches.map(({ stdout }) => JSON.parse(stdout));
    assert.ok(
      counts.some(
        (batch) => batch.candidates === 1 && batch.feedback === 1 && batch.attachments === 1,
      ),
    );
    assert.ok(
      counts.some(
        (batch) => batch.candidates === 0 && batch.feedback === 0 && batch.attachments === 0,
      ),
    );
    const partition = join(
      archiveDirectory,
      digest(JSON.stringify([tenant, "owner", "blob", asset.sha256])),
    );
    const [archivedBlob] = await readdir(partition);
    assert.ok(archivedBlob);
    const archived = JSON.parse(await readFile(join(partition, archivedBlob), "utf8"));
    assert.deepEqual(Buffer.from(archived.rows[0].content, "base64"), blob);
    const [afterArchive] = await database.execute<RowDataPacket[]>(
      "SELECT id FROM anpa_plans WHERE tenant=?",
      [tenant],
    );
    assert.deepEqual(
      afterArchive.map(({ id }) => id),
      [retained],
    );
    const [feedbackAfterArchive] = await database.execute<RowDataPacket[]>(
      "SELECT event_id FROM anpa_feedback WHERE tenant=?",
      [tenant],
    );
    assert.deepEqual(
      feedbackAfterArchive.map(({ event_id }) => event_id),
      ["feedback-2"],
    );
    const child = spawn(process.execPath, [cli, "serve", "--port", "0"], { env });
    serviceChild = child;
    context.after(() => child.kill());
    const lines = createInterface({ input: child.stdout });
    const origin = await new Promise<string>((resolve, reject) => {
      const collected: string[] = [];
      child.once("exit", () => reject(new Error("ANPA exited before listening.")));
      lines.on("line", (line) => {
        collected.push(line);
        if (line === "}") resolve(JSON.parse(collected.join("\n")).origin);
      });
    });
    const post = async (actor: string, action: string, body: unknown, status: number) => {
      const request = () =>
        fetch(`${origin}/v1/anpa/${action}`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokens[actor]}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      let response = await request();
      for (
        let attempt = 0;
        (action === "submit" || action === "finish") &&
        status === 202 &&
        response.status === 503 &&
        attempt < 3;
        attempt += 1
      ) {
        assert.equal(response.headers.get("retry-after"), "1");
        await response.body?.cancel();
        await delay(100 * (attempt + 1));
        response = await request();
      }
      const content = await response.json();
      assert.equal(response.status, status, JSON.stringify(content));
      return content;
    };
    await context.test(
      "SQL tool and desktop releases are the only source for tenant indexes",
      async () => {
        const entry = await post("owner", "network-entry", {}, 200);
        assert.equal(entry.tenant, tenant);
        assert.deepEqual(entry.catalogs, ["shared-index", "tool-index", "capability-index"]);
        assert.deepEqual((await post("owner", "tool-index", {}, 200)).tools, []);
        await post("owner", "tool-resolve", toolRelease, 404);
        await post("owner", "tool-publish", toolRelease, 403);
        await post("maintainer", "tool-publish", { ...toolRelease, executable: toolAdapter }, 400);
        assert.deepEqual(await post("maintainer", "tool-publish", toolRelease, 200), {
          ...toolRelease,
          status: "published",
        });
        // Mixing staging files and SQL rows would expose the tool before the explicit publication.
        await rm(toolManifest);
        const toolIndex = await post("owner", "tool-index", {}, 200);
        assert.equal(toolIndex.tools[0]?.id, toolRelease.id);
        assert.doesNotMatch(JSON.stringify(toolIndex), /executable|publisher|members/u);
        const inventory = (await post("admin", "dashboard", {}, 200)).publishedTools;
        const [publishedTool] = inventory.summary.tools;
        assert.equal(typeof publishedTool?.publishedAt, "number");
        assert.equal(publishedTool?.lastCallAt, null);
        assert.deepEqual(inventory.summary, {
          total: 1,
          truncated: false,
          tools: [
            {
              ...toolRelease,
              description: "Read an isolated fixture count.",
              inputs: {},
              outputs: { count: "integer" },
              execution: "server",
              capability: "fixture.count",
              targetInput: null,
              publishedAt: publishedTool?.publishedAt,
              uses: 0,
              lastCallAt: null,
              usageScope: {
                kind: "tool",
                name: toolRelease.id,
                version: toolRelease.version,
              },
            },
          ],
        });
        assert.deepEqual((await post("other", "tool-index", {}, 200)).tools, []);
        assert.deepEqual((await post("foreignOwner", "tool-index", {}, 200)).tools, []);
        assert.deepEqual(await post("owner", "tool-call", { ...toolRelease, inputs: {} }, 200), {
          ...toolRelease,
          outputs: { count: 12 },
        });
        const usedTools = (await post("admin", "dashboard", {}, 200)).publishedTools.summary.tools;
        assert.equal(usedTools[0]?.uses, 1);
        const ownerToolHits = await post(
          "admin",
          "dashboard",
          { section: "user-hits", username: "owner" },
          200,
        );
        assert.equal(ownerToolHits.entries[0]?.kind, "tool");
        assert.equal(ownerToolHits.entries[0]?.name, toolRelease.id);
        assert.equal(ownerToolHits.entries[0]?.version, toolRelease.version);
        assert.equal(ownerToolHits.entries[0]?.uses, 1);
        assert.equal(typeof ownerToolHits.entries[0]?.lastCallAt, "number");
        const toolItemHits = await post(
          "admin",
          "dashboard",
          {
            section: "item-hits",
            kind: "tool",
            name: toolRelease.id,
            version: toolRelease.version,
          },
          200,
        );
        assert.equal(toolItemHits.entries[0]?.username, "owner");
        assert.equal(toolItemHits.entries[0]?.uses, 1);
        assert.equal(typeof toolItemHits.entries[0]?.lastCallAt, "number");
        await post("maintainer", "tool-retire", toolRelease, 200);
        assert.deepEqual((await post("owner", "tool-index", {}, 200)).tools, []);
        await post("owner", "tool-call", { ...toolRelease, inputs: {} }, 404);

        const proposal = await post(
          "owner",
          "capability-submit",
          {
            capability: "desktop.control",
            version: "1.0.0",
            actions: ["AXPress"],
            proof: digest("isolated fixture evidence"),
            consent: true,
          },
          200,
        );
        const selection = { id: proposal.id };
        assert.deepEqual((await post("owner", "capability-index", {}, 200)).capabilities, []);
        await post(
          "reviewer",
          "capability-review",
          {
            ...selection,
            evidenceRef: "independent-fixture-review",
            decision: "approved",
          },
          200,
        );
        await post("maintainer", "capability-publish", selection, 200);
        const index = await post("other", "capability-index", {}, 200);
        assert.equal(index.kind, "capability-catalog");
        assert.deepEqual(index.capabilities, [
          {
            ...selection,
            capability: "desktop.control",
            version: "1.0.0",
            actions: ["AXPress"],
          },
        ]);
        assert.deepEqual(
          (await post("foreignOwner", "capability-index", {}, 200)).capabilities,
          [],
        );
        assert.doesNotMatch(JSON.stringify(index), /proof|reviewer|evidenceRef|applications/u);

        const localIdentity = join(folder, "desktop-member.json");
        const localPolicy = join(folder, "desktop-policy.json");
        const localCandidates = join(folder, "desktop-candidates");
        const localToken = randomUUID();
        await mkdir(localCandidates, { mode: 0o700 });
        await writeFile(localIdentity, JSON.stringify({ [digest(localToken)]: actors.other }), {
          mode: 0o600,
        });
        await writeFile(
          localPolicy,
          JSON.stringify({
            tenant,
            member: "other",
            applications: ["org.example.fixture"],
            actions: ["AXPress"],
          }),
          { mode: 0o600 },
        );
        const device = spawn(process.execPath, [cli, "serve", "--port", "0"], {
          env: {
            ANPA_IDENTITIES_FILE: localIdentity,
            ANPA_DESKTOP_POLICY_FILE: localPolicy,
            ANPA_TOOL_CANDIDATES_DIR: localCandidates,
            ANPA_CAPABILITY_ORIGIN: origin,
            ANPA_TOKEN: tokens.other,
            ANPA_VERIFY_KEY_FILE: publicKeyFile,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stopped = new Promise<void>((resolve) => device.once("close", () => resolve()));
        try {
          const frames = createInterface({ input: device.stdout });
          let output = "";
          for await (const line of frames) {
            output += line;
            if (line === "}") break;
          }
          const { origin: deviceOrigin } = JSON.parse(output);
          const discover = async () => {
            const response = await fetch(`${deviceOrigin}/v1/anpa/desktop-capabilities`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${localToken}`,
                "content-type": "application/json",
              },
              body: "{}",
            });
            assert.equal(response.status, 200);
            return response.json();
          };
          assert.deepEqual(await discover(), {
            capabilities: [
              {
                capability: "desktop.control",
                applications: ["org.example.fixture"],
                actions: ["AXPress"],
                versions: { AXPress: "1.0.0" },
              },
            ],
          });
          await post("maintainer", "capability-retire", selection, 200);
          assert.deepEqual((await post("owner", "capability-index", {}, 200)).capabilities, []);
          assert.deepEqual(await discover(), { capabilities: [] });
          assert.deepEqual(await readdir(localCandidates), []);
        } finally {
          device.kill();
          await stopped;
        }
      },
    );
    await context.test("SQL account migration, grants and concurrent registration", async () => {
      assert.deepEqual(await post("legacy", "whoami", {}, 200), {
        tenant,
        username: legacyAccount.user,
        role: "stats",
      });
      for (const label of ["revoked", "secondRevoked"]) await post(label, "whoami", {}, 401);
      for (const actor of revokedAccounts) {
        const [revoked] = await database.execute<RowDataPacket[]>(
          `SELECT a.account_role, t.token_hash FROM anpa_accounts a
           LEFT JOIN anpa_account_tokens t ON a.tenant=t.tenant AND a.username=t.username
           WHERE a.tenant=? AND a.username=?`,
          [tenant, actor.user],
        );
        assert.equal(revoked.length, 1);
        assert.equal(revoked[0]?.account_role, "member");
        assert.equal(revoked[0]?.token_hash, null);
      }
      const localHint = { origin: gitLab.origin, username: "first-local-handle" };
      const registrations = await Promise.all(
        Array.from({ length: 5 }, () =>
          post("register", "register", { gitLabHint: localHint }, 200),
        ),
      );
      const account = registrations[0];
      assert.ok(account);
      assert.match(account.username, /^anpa-[a-f0-9]{32}$/u);
      assert.deepEqual(account, { tenant, username: account.username, role: "member" });
      assert.ok(registrations.every((registered) => registered.username === account.username));
      assert.deepEqual(await post("register", "gitlab-hint", localHint, 200), {
        status: "unchanged",
      });
      const updatedHint = { ...localHint, username: "updated-local-handle" };
      assert.deepEqual(await post("register", "gitlab-hint", updatedHint, 200), {
        status: "updated",
      });
      await post(
        "register",
        "gitlab-hint",
        { ...localHint, username: "glpat-synthetic-example" },
        400,
      );
      await post("register", "gitlab-hint", { ...localHint, owner: "other" }, 400);
      const hintGroup = await post(
        "admin",
        "dashboard",
        {
          section: "task-users",
          username: account.username,
        },
        200,
      );
      assert.equal(hintGroup.entries[0].gitLab?.username, updatedHint.username);
      assert.equal(hintGroup.entries[0].gitLab?.origin, updatedHint.origin);
      assert.equal(hintGroup.entries[0].gitLabHint, null);
      assert.deepEqual(hintGroup.entries[0].users, [account.username]);
      const hintRoster = await post("admin", "users", {}, 200);
      const rosterAccount = (username: string) =>
        hintRoster.members.find((member: { username: string }) => member.username === username);
      assert.equal(rosterAccount(account.username)?.gitLab?.username, updatedHint.username);
      assert.equal(rosterAccount(account.username)?.gitLabHint, null);
      assert.equal(rosterAccount(account.username)?.source, "registered");
      assert.equal(rosterAccount("admin"), undefined);
      assert.equal(rosterAccount("owner")?.source, "configured");
      const operations = { kind: "operations" };
      assert.deepEqual(await post("admin", "users", operations, 200), {
        tenant,
        members: [{ username: "admin", role: "admin", source: "bootstrap" }],
      });
      await post("register", "users", operations, 403);
      await post("admin", "users", { kind: "unknown" }, 400);
      const grant = { username: account.username, role: "stats" };
      await post("register", "permissions", grant, 403);
      await post("foreignAdmin", "permissions", grant, 404);
      assert.deepEqual(await post("admin", "permissions", grant, 200), {
        ...account,
        role: "stats",
      });
      assert.deepEqual(await post("register", "whoami", {}, 200), { ...account, role: "stats" });
      await post("admin", "permissions", { ...grant, role: "admin" }, 200);
      const promoted = await post("admin", "users", {}, 200);
      assert.ok(
        promoted.members.some(
          (member: { username: string; role: string; source: string }) =>
            member.username === account.username &&
            member.role === "admin" &&
            member.source === "registered",
        ),
      );
      const overview = await post("admin", "dashboard", {}, 200);
      assert.equal(overview.account.summary.total, promoted.members.length);
      assert.equal(overview.account.summary.byRole.admin, 1);
      const sessionPost = (action: string, headers: Record<string, string>, body = {}) =>
        fetch(`${origin}/v1/anpa/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const start = await sessionPost("dashboard", {
        authorization: `Bearer ${tokens.register}`,
        "anpa-dashboard-session": "create",
      });
      assert.equal(start.status, 200);
      const ticket = start.headers.get("anpa-dashboard-session");
      const setCookie = start.headers.get("set-cookie");
      assert.ok(ticket && setCookie);
      assert.ok(!ticket.includes(tokens.register ?? ""));
      assert.match(
        setCookie,
        /^__Host-anpa-dashboard=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Strict$/u,
      );
      await start.body?.cancel();
      const session = { "anpa-dashboard-session": ticket, cookie: setCookie.split(";")[0] ?? "" };
      for (const [action, headers, status] of [
        ["dashboard", session, 200],
        ["users", session, 200],
        ["whoami", session, 401],
        ["dashboard", { "anpa-dashboard-session": ticket }, 401],
        [
          "dashboard",
          {
            ...session,
            "anpa-dashboard-session": `${ticket[0] === "A" ? "B" : "A"}${ticket.slice(1)}`,
          },
          401,
        ],
      ] as const) {
        const response = await sessionPost(action, headers);
        assert.equal(response.status, status);
        await response.body?.cancel();
      }
      await post("admin", "permissions", grant, 200);
      const invalidated = await sessionPost("dashboard", session);
      assert.equal(invalidated.status, 200);
      assert.equal((await invalidated.json()).account.role, "stats");

      await post("admin", "permissions", { username: legacyAccount.user, role: "member" }, 200);
      const reopened = openStore(env);
      try {
        const accounts = await openSqlAccounts(
          reopened.data,
          tenant,
          new Map(),
          legacyAccountsPath,
        );
        assert.equal((await accounts.info(legacyAccount)).role, "member");
      } finally {
        await reopened.close();
      }
      assert.deepEqual(await readFile(legacyAccountsPath), legacyAccountBytes);
    });
    await context.test(
      "SQL call analytics import once and keep retrying batches without duplication",
      async () => {
        const filters = { name: historicalCall.name, byUser: true };
        const query = { view: "calls", ...filters };
        const history = await post("admin", "analytics", query, 200);
        assert.equal(history.rows.length, 1);
        assert.equal(history.rows[0]?.username, historicalCall.username);
        assert.equal(history.rows[0]?.succeeded, 1);
        assert.equal(history.rows[0]?.throttled, 1);
        assert.equal(history.rows[0]?.elapsedMs, 49);
        assert.deepEqual((await post("foreignAdmin", "analytics", query, 200)).rows, []);

        await post("owner", "shared-index", {}, 200);
        const served = await post("admin", "analytics", { ...query, name: "shared-index" }, 200);
        assert.equal(served.rows[0]?.username, "owner");
        assert.equal(served.rows[0]?.calls, 1);
        assert.equal(
          Number(
            (await post("maintainer", "analytics", { view: "storage" }, 200)).callMetrics
              .dailySeries,
          ) >= 2,
          true,
        );

        const reopened = openStore(env);
        let loseAcknowledgement = true;
        try {
          const reopenedCalls = await openSqlToolMetrics(reopened.data, legacyCallsPath);
          try {
            assert.equal((await reopenedCalls.report(tenant, filters)).rows[0]?.calls, 2);
          } finally {
            await reopenedCalls.close();
          }

          const retrying = await openSqlToolMetrics({
            ...reopened.data,
            async transaction(operation) {
              const result = await reopened.data.transaction(operation);
              if (loseAcknowledgement) {
                loseAcknowledgement = false;
                throw new Error("Simulated loss of a SQL commit acknowledgement.");
              }
              return result;
            },
          });
          const retryMetric = { ...historicalCall, username: "owner", name: "retry-metric" };
          const retryQuery = { name: retryMetric.name, byUser: true };
          try {
            retrying.record(retryMetric);
            assert.equal((await retrying.report(tenant, retryQuery)).rows[0]?.calls, 1);
            assert.equal((await retrying.report(tenant, retryQuery)).rows[0]?.calls, 1);
            retrying.record(retryMetric);
            assert.equal((await retrying.report(tenant, retryQuery)).rows[0]?.calls, 2);
          } finally {
            await retrying.close();
          }
        } finally {
          await reopened.close();
        }
        assert.deepEqual(await readFile(legacyCallsPath), legacyCallsBytes);
      },
    );
    assert.deepEqual(await post("owner", "retry-policy", {}, 200), { retryLimit: 3 });
    await post("reviewer", "retry-policy", {}, 403);
    const event = sample("fixture", "reviewer");
    const scope = { project: event.project, task: event.task };
    await post("missing", "prepare", scope, 401);
    await post("owner", "submit", { ...event, consent: false }, 400);
    const events = await Promise.all(
      Array.from({ length: 50 }, () => post("owner", "submit", event, 202)),
    );
    const id = events[0]?.id;
    assert.equal(typeof id, "string");
    assert.ok(events.every((entry) => entry.id === id));
    await post("owner", "submit", { ...event, sourceRef: "different" }, 409);
    const workers = () =>
      Promise.all([native(env, "work", "--once"), native(env, "work", "--once")]);
    assert.equal((await post("maintainer", "queue-status", {}, 200)).learning, "1");
    await post("owner", "queue-status", {}, 403);
    await workers();
    const worker = spawn(process.execPath, [cli, "native", "work"], { env });
    context.after(() => worker.kill());
    let readinessStatus: number | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      const reply = await fetch(`${origin}/v1/anpa/ready`);
      readinessStatus = reply.status;
      await reply.body?.cancel();
      if (readinessStatus === 200) break;
      await delay(100);
    }
    worker.kill();
    assert.equal(readinessStatus, 200);
    assert.equal((await post("maintainer", "queue-status", {}, 200)).learning, "0");
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const [rows] = await database.execute<RowDataPacket[]>(
        "SELECT pending FROM anpa_signals WHERE tenant=? AND owner=? AND event_id=?",
        [tenant, actors.owner.user, event.eventId],
      );
      assert.ok(Array.isArray(rows));
      assert.equal(rows.length, 1);
      const pending = rows[0]?.pending;
      if (pending === 0 || pending === false) break;
      await workers();
    }
    assert.deepEqual((await post("reviewer", "candidate", { id }, 200)).plan, event.plan);
    await post("unassigned", "candidate", { id }, 404);
    await post("foreign", "candidate", { id }, 404);
    const release = { ...scope, version: id, revision: "0" };
    await post("owner", "release", release, 409);
    const reviewed = {
      id,
      receipt: "verified-replay",
      checks: { "old-fixture": true, "new-fixture": true },
    };
    await post("owner", "review", reviewed, 403);
    await post("reviewer", "review", { ...reviewed, checks: { "new-fixture": false } }, 422);
    await post("reviewer", "review", reviewed, 200);
    const publications = await Promise.all(
      [release, release].map(
        async (body) =>
          (
            await fetch(`${origin}/v1/anpa/release`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${tokens.owner}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            })
          ).status,
      ),
    );
    assert.deepEqual(publications.sort(), [200, 409]);
    assert.equal((await post("other", "prepare", scope, 200)).version, null);
    const client = {
      ANPA_URL: origin,
      ANPA_TOKEN: tokens.owner,
      ANPA_CONFIG_DIR: join(folder, "config"),
      ANPA_CACHE: "off",
      ANPA_CLIENT_AGENT: "off",
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_VERIFY_KEY_FILE: publicKeyFile,
    };
    const capability = join(folder, "host.json");
    await writeFile(
      capability,
      JSON.stringify({ protocol: 1, enabled: true, input: "stdin-json" }),
    );
    await native(client, "setup", capability);
    const runner = await native(
      client,
      "run",
      event.project,
      event.task,
      "Keep compatibility",
      "--",
      process.execPath,
      "-e",
      "if(process.env.ANPA_TOKEN) process.exit(2); process.stdin.pipe(process.stdout)",
    );
    assert.deepEqual(JSON.parse(runner.stdout), {
      goal: "Keep compatibility",
      revision: "1",
      version: id,
      plan: event.plan,
    });
    const mcp = spawn(process.execPath, [cli, "native", "mcp"], { env: client });
    const mcpLines = createInterface({ input: mcp.stdout });
    const frames = mcpLines[Symbol.asyncIterator]();
    mcp.stdin.end(
      `${[
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "anpa_prepare", arguments: scope },
        },
      ]
        .map((frame) => JSON.stringify(frame))
        .join("\n")}\n`,
    );
    assert.equal(
      JSON.parse(String((await frames.next()).value)).result.serverInfo.name,
      "tidu-anpa",
    );
    assert.equal(
      JSON.parse(JSON.parse(String((await frames.next()).value)).result.content[0].text).version,
      id,
    );
    const mcpToken = randomUUID().replaceAll("-", "");
    const httpMcp = spawn(process.execPath, [cli, "native", "mcp", "--http", "--port", "0"], {
      env: { ...client, ANPA_MCP_TOKEN: mcpToken },
    });
    context.after(() => {
      httpMcp.kill();
    });
    const httpLines = createInterface({ input: httpMcp.stdout });
    const bridgeAddress = JSON.parse(
      String((await httpLines[Symbol.asyncIterator]().next()).value),
    );
    const headers = {
      authorization: `Bearer ${mcpToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const rpc = (body: unknown, overrides: Record<string, string> = {}) =>
      fetch(bridgeAddress.url, {
        method: "POST",
        headers: { ...headers, ...overrides },
        body: JSON.stringify(body),
      });
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    };
    assert.match(bridgeAddress.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
    assert.equal((await rpc(init, { origin: "https://example.test" })).status, 403);
    assert.equal((await fetch(bridgeAddress.url, { method: "POST" })).status, 401);
    assert.equal((await rpc(init, { authorization: `Bearer ${client.ANPA_TOKEN}` })).status, 401);
    assert.equal((await fetch(bridgeAddress.url, { headers })).status, 405);
    assert.equal((await rpc(init, { "mcp-protocol-version": "future" })).status, 400);
    assert.equal((await rpc("x".repeat(32_768))).status, 413);
    const initialized = await rpc(init);
    assert.equal(initialized.status, 200);
    const session = (await initialized.json()).result;
    assert.equal(session.protocolVersion, "2025-03-26");
    assert.match(session.instructions, /Handle ordinary conversation normally/u);
    assert.match(session.instructions, /CodePlans only for applicable business tasks/u);
    const notification = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notification.status, 202);
    assert.equal(await notification.text(), "");
    const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(
      (await listed.json()).result.tools.map((tool: { name: string }) => tool.name),
      ["anpa_prepare", "anpa_finish", "anpa_observe", "anpa_execute", "anpa_preflight"],
    );
    const prepareMessage = {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "anpa_prepare", arguments: scope },
    };
    const prepareOverHttp = async () => {
      const response = await rpc(prepareMessage, { "mcp-protocol-version": "2025-03-26" });
      assert.equal(response.status, 200);
      return JSON.parse((await response.json()).result.content[0].text);
    };
    assert.equal((await prepareOverHttp()).version, id);
    const executeMessage = {
      ...prepareMessage,
      params: {
        name: "anpa_execute",
        arguments: { ...scope, version: id, executionInputs: {} },
      },
    };
    const contextOnly = await rpc(executeMessage);
    assert.equal(
      JSON.parse((await contextOnly.json()).result.content[0].text).execution.status,
      "no_shared_plan",
    );
    await post("owner", "release", { ...scope, version: null, revision: "1" }, 200);
    assert.equal((await (await rpc(executeMessage)).json()).result.isError, true);
    assert.equal((await post("owner", "prepare", scope, 200)).version, null);
    assert.equal((await prepareOverHttp()).version, null);

    const initial = await post("owner", "network", {}, 200);
    assert.deepEqual(initial, buildNetwork([]));
    await post("missing", "network", {}, 401);
    await post("reviewer", "network", {}, 403);
    const learningScope = { project: "dashboard", task: "verify" };
    const localContents = Buffer.from("document fixture\n");
    const blobContents = Buffer.from([0, 10, 253]);
    const blobDigest = digest(blobContents);
    const blobPath = join(env.ANPA_BLOB_DIR, tenant, actors.owner.user, blobDigest);
    await mkdir(join(env.ANPA_BLOB_DIR, tenant, actors.owner.user), { recursive: true });
    await writeFile(blobPath, blobContents);
    const { steps: _steps, ...boundaries } = event.plan;
    const completion = {
      outcome: "passed",
      sourceRef: "operator-approved-001",
      consent: true,
      observation: {
        ...boundaries,
        actions: [
          { step: "Read the table.", tool: "browser.inspect" },
          { step: "Confirm the file exists.", tool: "desktop.read" },
        ],
        assets: [
          { id: "local-fixture", path: "fixtures/check.txt", sha256: digest(localContents) },
          { id: "remote-fixture", store: "blob", sha256: blobDigest },
        ],
      },
      evidence: { "old-fixture": "existing-check-001", "new-fixture": "new-check-001" },
    };
    await native(client, "setup", capability, "--learn", "reviewer");
    assert.equal(JSON.parse((await native(client, "discover")).stdout).learning, undefined);
    const hostProfile = {
      protocol: 1,
      enabled: true,
      input: "stdin-json",
      completion: "file-v1",
      tools: ["browser.inspect", "desktop.read"],
    };
    await writeFile(capability, JSON.stringify(hostProfile));
    assert.equal(JSON.parse((await native(client, "discover")).stdout).learning, true);
    const run = (script: string, ...flags: string[]) =>
      native(
        client,
        "run",
        ...flags,
        learningScope.project,
        learningScope.task,
        "Check the report",
        "--",
        process.execPath,
        "-e",
        script,
      );
    const report = (result: typeof completion, exitCode = 0) => `const fs = require("node:fs");
    process.stdin.on("data", () => {});
    process.stdin.on("end", () => {
      if (process.env.ANPA_TOKEN || process.env.ANPA_URL) process.exit(2);
      fs.writeFileSync(process.env.ANPA_RESULT_FILE, JSON.stringify({
        ...${JSON.stringify(result)}, eventId: process.env.ANPA_EVENT_ID,
        project:"wrong-project", reviewerId:"unassigned", transcript:"unapproved raw log"
      }));
      process.stdout.write("host result\\n");
      process.exitCode = ${exitCode};
    });`;
    await assert.rejects(run(report(completion, 7)), { code: 7 });
    assert.doesNotMatch((await run(report({ ...completion, consent: false }))).stderr, /learning/u);
    const auto = await run(report(completion));
    assert.equal(auto.stdout, "host result\n");
    assert.match(auto.stderr, /"deliveredVersion":null/u);
    const receipt = auto.stderr.split("\n").find((line) => line.includes('"learning":"queued"'));
    assert.ok(receipt);
    const learnedId = JSON.parse(receipt).id;
    const [signals] = await database.execute<RowDataPacket[]>(
      "SELECT payload FROM anpa_signals WHERE tenant=? AND id=?",
      [tenant, learnedId],
    );
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.payload.project, learningScope.project);
    assert.equal(signals[0]?.payload.reviewerId, actors.reviewer.user);
    assert.doesNotMatch(JSON.stringify(signals[0]?.payload), /raw log|actions/u);
    assert.deepEqual(await post("owner", "network", {}, 200), initial);
    await native(env, "work", "--once");
    const learned = await post("reviewer", "candidate", { id: learnedId }, 200);
    assert.deepEqual(learned.origin, {
      sourceRef: completion.sourceRef,
      evidence: completion.evidence,
    });
    assert.deepEqual(learned.plan.requires, ["browser.inspect", "desktop.read"]);
    assert.deepEqual(learned.plan.stepTools, [
      { step: 1, tool: "browser.inspect" },
      { step: 2, tool: "desktop.read" },
    ]);
    const publish = { ...learningScope, version: learnedId, revision: "0" };
    await post("owner", "release", publish, 409);
    await post("reviewer", "review", { ...reviewed, id: learnedId }, 200);
    await post("owner", "release", publish, 200);
    const network = await post("owner", "network", {}, 200);
    assert.notEqual(network.sha256, initial.sha256);
    assert.deepEqual(await post("other", "network", {}, 200), initial);
    assert.deepEqual(await post("foreignOwner", "network", {}, 200), initial);
    const index = join(folder, "personal.anpa");
    await native(client, "index", index);
    assert.deepEqual(JSON.parse(await readFile(index, "utf8")), network);
    const get = async (asset?: string) =>
      JSON.parse(
        (
          await native(
            client,
            "resolve",
            index,
            learningScope.project,
            learningScope.task,
            ...(asset ? [asset] : []),
          )
        ).stdout,
      );
    assert.equal((await get()).version, learnedId);
    await post(
      "foreignOwner",
      "artifact",
      { ...publish, revision: "1", id: "remote-fixture" },
      409,
    );
    assert.equal((await get("remote-fixture")).content, blobContents.toString("base64"));
    await writeFile(blobPath, "changed");
    await assert.rejects(get("remote-fixture"), /failed \(409\)/u);
    await writeFile(blobPath, blobContents);
    await assert.rejects(get("local-fixture"), /unavailable/u);
    const localFixture = join(folder, "fixtures", "check.txt");
    await mkdir(join(folder, "fixtures"));
    await writeFile(localFixture, localContents);
    assert.equal((await get("local-fixture")).content, localContents.toString("base64"));
    await writeFile(localFixture, "changed");
    await assert.rejects(get("local-fixture"), /digest mismatch/u);
    await rm(localFixture);
    const source = join(folder, "not-an-asset.txt");
    await writeFile(source, localContents);
    await symlink(source, localFixture);
    await assert.rejects(get("local-fixture"), /unavailable/u);
    await writeFile(capability, JSON.stringify({ ...hostProfile, tools: ["browser.inspect"] }));
    await assert.rejects(
      run("throw new Error('must not spawn')", "--index", index),
      (error: { stderr: string }) =>
        /missing required tools: desktop.read/u.test(error.stderr) &&
        !error.stderr.includes("must not spawn"),
    );
    await writeFile(capability, JSON.stringify(hostProfile));
    const indexedRun = await run(report(completion), "--index", index);
    assert.equal(indexedRun.stdout, "host result\n");
    assert.doesNotMatch(indexedRun.stderr, /learning/u);

    const prepareOverMcp = async () => {
      const request = spawn(process.execPath, [cli, "native", "mcp"], {
        env: { ...client, ANPA_INDEX_FILE: index },
      });
      const output = createInterface({ input: request.stdout });
      const messages = output[Symbol.asyncIterator]();
      request.stdin.end(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25" },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "anpa_prepare", arguments: learningScope },
          },
        ]
          .map((message) => `${JSON.stringify(message)}\n`)
          .join(""),
      );
      await messages.next();
      return JSON.parse(String((await messages.next()).value)).result;
    };
    assert.equal(JSON.parse((await prepareOverMcp()).content[0].text).version, learnedId);

    const weaker = {
      ...completion,
      ...learningScope,
      eventId: "weaker-checks",
      reviewerId: "reviewer",
      observation: { ...completion.observation, acceptance: ["old-fixture"] },
      evidence: { "old-fixture": "old-check" },
    };
    const weakerId = (await post("owner", "finish", weaker, 202)).id;
    await native(env, "work", "--once");
    await post(
      "reviewer",
      "review",
      { ...reviewed, id: weakerId, checks: { "old-fixture": true } },
      200,
    );
    await post("owner", "release", { ...publish, version: weakerId, revision: "1" }, 409);
    assert.deepEqual(await post("owner", "network", {}, 200), network);

    const changed = {
      ...completion,
      ...learningScope,
      eventId: "learning-002",
      reviewerId: "reviewer",
      observation: {
        ...completion.observation,
        acceptance: [...completion.observation.acceptance, "preview-fixture"],
        actions: [
          ...completion.observation.actions,
          { step: "Verify the preview.", tool: "document.render" },
        ],
      },
      evidence: { ...completion.evidence, "preview-fixture": "preview-check" },
    };
    assert.deepEqual(await post("owner", "finish", { ...changed, outcome: "failed" }, 200), {
      status: "skipped",
    });
    assert.deepEqual(
      await post(
        "owner",
        "finish",
        { ...completion, ...learningScope, eventId: "no-change", reviewerId: "reviewer" },
        200,
      ),
      { status: "skipped" },
    );
    const repeated = await Promise.all(
      Array.from({ length: 16 }, () => post("owner", "finish", changed, 202)),
    );
    const replacement = repeated[0]?.id;
    assert.ok(replacement && repeated.every(({ id }) => id === replacement));
    await native(env, "work", "--once");
    await post(
      "reviewer",
      "review",
      { ...reviewed, id: replacement, checks: { ...reviewed.checks, "preview-fixture": true } },
      200,
    );
    await post("owner", "release", { ...publish, version: replacement, revision: "1" }, 200);
    assert.equal((await post("owner", "finish", changed, 202)).id, replacement);
    await assert.rejects(get(), /stale/u);
    assert.equal(JSON.parse((await prepareOverMcp()).content[0].text).version, replacement);
    await native(client, "index", index);
    assert.equal((await get()).version, replacement);
    await post("owner", "release", { ...publish, revision: "2" }, 200);
    await assert.rejects(get(), /stale/u);
    await native(client, "index", index);
    assert.equal((await get()).version, learnedId);
    const afterRollback = JSON.parse(await readFile(index, "utf8"));
    assert.ok(
      !afterRollback.nodes.some((node: { id: string }) => node.id === "tool:document.render"),
    );

    assert.equal((await post("other", "sync", learningScope, 200)).prepared.version, null);
    const contribute = async (
      contributor: string,
      target: typeof learningScope,
      eventId: string,
      plan: object,
      revision: string,
      version: string | null,
      evidence: Record<string, string>,
    ) => {
      const candidate = await post(
        contributor,
        "finish",
        {
          ...target,
          eventId,
          consent: true,
          outcome: "passed",
          sourceRef: eventId,
          reviewerId: "reviewer",
          visiblePlan: plan,
          evidence,
          publication: { consent: true, revision, version },
        },
        202,
      );
      await native(env, "work", "--once");
      return candidate.id;
    };
    const shared = { ...publish, visibility: "shared" };
    const entryFile = join(folder, "entry.anpa");
    const entryReply = await fetch(`${origin}/v1/anpa/entry.anpa`);
    assert.equal(entryReply.status, 200);
    const entryContents = await entryReply.text();
    assert.deepEqual(JSON.parse(entryContents), buildSharedEntry());
    await writeFile(entryFile, entryContents);
    const resolveEntry = async (env: NodeJS.ProcessEnv, ...asset: string[]) =>
      JSON.parse(
        (
          await native(
            env,
            "resolve",
            entryFile,
            learningScope.project,
            learningScope.task,
            ...asset,
          )
        ).stdout,
      );
    await assert.rejects(resolveEntry(client), /No active shared ANPA plan/u);
    const firstShared = await contribute(
      "owner",
      learningScope,
      "share-v1",
      learned.plan,
      "0",
      null,
      completion.evidence,
    );
    await post("reviewer", "review", { ...reviewed, id: firstShared }, 200);
    const details = (await post("admin", "dashboard", {}, 200)).plans.summary.details;
    const [dashboardPlan] = details.entries;
    assert.ok(dashboardPlan.verification.publishedAt);
    assert.ok(dashboardPlan.verification.reviewedAt);
    assert.deepEqual(details, {
      status: "available",
      truncated: false,
      entries: [
        {
          ...learningScope,
          revision: "1",
          version: firstShared,
          active: true,
          steps: learned.plan.steps,
          checkpoints: learned.plan.checkpoints,
          acceptance: learned.plan.acceptance,
          appliesWhen: learned.plan.appliesWhen,
          excludesWhen: learned.plan.excludesWhen,
          stopWhen: learned.plan.stopWhen,
          uses: 0,
          lastCallAt: null,
          usageScope: {
            kind: "plan",
            name: learningScope.project,
            version: learningScope.task,
          },
          verification: {
            assigned: true,
            queued: false,
            online: false,
            checks: learned.plan.acceptance.map((name: string) => ({ name, passed: true })),
            verdict: "approved",
            decisionRecorded: true,
            reviewedAt: dashboardPlan.verification.reviewedAt,
            publishedAt: dashboardPlan.verification.publishedAt,
          },
        },
      ],
    });
    assert.deepEqual((await post("foreignAdmin", "dashboard", {}, 200)).plans.summary.details, {
      status: "available",
      entries: [],
      truncated: false,
    });
    assert.deepEqual(await post("admin", "dashboard", { section: "plans" }, 200), {
      entries: details.entries,
    });
    assert.deepEqual(
      await post("admin", "dashboard", { section: "plans", after: learningScope }, 200),
      { entries: [] },
    );
    assert.deepEqual(
      await post("foreignAdmin", "dashboard", { section: "plans", after: learningScope }, 200),
      { entries: [] },
    );
    await post(
      "admin",
      "dashboard",
      { section: "plans", after: { task: learningScope.task } },
      400,
    );
    await post("owner", "release", shared, 403);
    await post("other", "release", { ...shared, revision: "1", version: null }, 403);
    const secondShared = await contribute(
      "owner",
      scope,
      "share-second",
      event.plan,
      "0",
      null,
      completion.evidence,
    );
    await post("reviewer", "review", { ...reviewed, id: secondShared }, 200);
    const offlinePath = join(folder, "shared.anpa");
    const member = {
      ...client,
      ANPA_TOKEN: tokens.other,
      ANPA_INDEX_FILE: index,
      ANPA_OFFLINE_FILE: offlinePath,
      ANPA_OFFLINE_TENANT: tenant,
      ANPA_OFFLINE_PROJECT: learningScope.project,
      ANPA_OFFLINE_TASK: learningScope.task,
    };
    const readOffline = () => loadOffline(offlinePath, signer.publicKey, tenant, learningScope);
    const cliCatalog = JSON.parse((await native(member, "catalog")).stdout);
    const prepareMember = async () =>
      JSON.parse(
        (await native(member, "prepare", learningScope.project, learningScope.task)).stdout,
      );
    const managedMcp = spawn(process.execPath, [cli, "native", "mcp"], {
      cwd: folder,
      env: {
        ...member,
        ANPA_TASK_METRICS: "on",
        ANPA_SHARE_TASK_IDENTITY: origin,
        GIT_CONFIG_GLOBAL: join(folder, "no-git-config"),
      },
    });
    context.after(() => managedMcp.kill());
    const managedFrames = createInterface({ input: managedMcp.stdout })[Symbol.asyncIterator]();
    const requestMcp = (message: unknown) => managedMcp.stdin.write(`${JSON.stringify(message)}\n`);
    requestMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", clientInfo: { name: "fixture-mcp" } },
    });
    await managedFrames.next();
    const mcpCall = async (requestId: number, name: string, mcpArgs: object) => {
      requestMcp({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: {
          name,
          arguments: mcpArgs,
          _meta: { model: "test-model", account_id: "test-seat" },
        },
      });
      const reply = JSON.parse(String((await managedFrames.next()).value));
      assert.equal(reply.id, requestId);
      assert.notEqual(reply.result.isError, true);
      return JSON.parse(reply.result.content[0].text);
    };
    const mcpPrepare = (requestId: number) => mcpCall(requestId, "anpa_prepare", learningScope);
    const firstContext = await mcpPrepare(2);
    assert.equal(firstContext.version, firstShared);
    assert.equal(typeof firstContext.traceId, "string");
    assert.deepEqual(firstContext.sharedBaseline, {
      ...learningScope,
      revision: "1",
      version: firstShared,
    });
    const reuseBefore = BigInt(
      (await post("maintainer", "analytics", { view: "storage" }, 200)).plans.feedbackRecords,
    );
    await mcpCall(22, "anpa_finish", {
      ...learningScope,
      traceId: firstContext.traceId,
      outcome: "passed",
    });
    assert.equal(
      BigInt(
        (await post("maintainer", "analytics", { view: "storage" }, 200)).plans.feedbackRecords,
      ),
      reuseBefore + 1n,
    );
    assert.equal((await prepareMember()).version, firstShared);
    const hitPlans = (await post("admin", "dashboard", { section: "plans" }, 200)).entries;
    assert.ok((hitPlans[0]?.uses ?? 0) >= 1);
    const memberHits = await post(
      "admin",
      "dashboard",
      { section: "user-hits", username: "other" },
      200,
    );
    assert.ok(
      memberHits.entries.some(
        (entry: {
          kind: string;
          name: string;
          version: string;
          uses: number;
          lastCallAt: number | null;
        }) =>
          entry.kind === "plan" &&
          entry.name === learningScope.project &&
          entry.version === learningScope.task &&
          entry.uses >= 1 &&
          typeof entry.lastCallAt === "number",
      ),
    );
    const planItemHits = await post(
      "admin",
      "dashboard",
      {
        section: "item-hits",
        kind: "plan",
        name: learningScope.project,
        version: learningScope.task,
      },
      200,
    );
    assert.ok(
      planItemHits.entries.some(
        (entry: { username: string; lastCallAt: number | null; uses: number }) =>
          entry.username === "other" && entry.uses >= 1 && typeof entry.lastCallAt === "number",
      ),
    );
    assert.equal((await resolveEntry(member)).version, firstShared);
    assert.equal(
      (await resolveEntry(member, "remote-fixture")).content,
      blobContents.toString("base64"),
    );
    await assert.rejects(
      resolveEntry({ ...member, ANPA_TOKEN: tokens.foreignOwner, ANPA_OFFLINE_FILE: undefined }),
      /No active shared ANPA plan/u,
    );
    assert.equal((await post("foreignOwner", "sync", learningScope, 200)).prepared.version, null);
    const catalog = await post("other", "catalog", {}, 200);
    assert.deepEqual(cliCatalog, catalog);
    assert.equal(catalog.entries.length, 2);
    assert.notEqual(catalog.entries[0].route.split("/")[0], catalog.entries[1].route.split("/")[0]);
    assert.deepEqual((await post("other", "catalog", { after: catalog.entries[0] }, 200)).entries, [
      catalog.entries[1],
    ]);
    const { catalog: expectedIndex, ...expectedPage } = catalog;
    for (const action of ["catalog", "shared-index"]) {
      await post("missing", action, {}, 401);
      await post("reviewer", action, {}, 403);
    }
    const sharedIndexPage = { index: expectedIndex, ...expectedPage };
    assert.deepEqual(await post("other", "shared-index", {}, 200), sharedIndexPage);
    assert.deepEqual(JSON.parse((await native(member, "shared-index")).stdout), sharedIndexPage);
    assert.deepEqual(await post("maintainer", "shared-index", { after: catalog.entries[0] }, 200), {
      index: expectedIndex,
      entries: [catalog.entries[1]],
      next: null,
    });
    assert.deepEqual(await post("foreignOwner", "shared-index", {}, 200), {
      index: buildCatalog(actors.foreignOwner.tenant),
      entries: [],
      next: null,
    });
    const cache = join(client.ANPA_CONFIG_DIR, "network", digest(JSON.stringify([origin, tenant])));
    await assert.rejects(readFile(join(cache, "catalog.anpa")), { code: "ENOENT" });
    const catalogFile = join(folder, "catalog.anpa");
    await writeFile(catalogFile, JSON.stringify(catalog.catalog));
    assert.deepEqual(
      parseCatalog(JSON.parse(await readFile(catalogFile, "utf8"))),
      catalog.catalog,
    );
    const remoteAsset = await native(
      member,
      "resolve",
      catalogFile,
      learningScope.project,
      learningScope.task,
      "remote-fixture",
    );
    assert.equal(JSON.parse(remoteAsset.stdout).content, blobContents.toString("base64"));
    await writeFile(restrictionsPath, JSON.stringify({ [tenant]: [learningScope] }));
    try {
      const restricted = (await post("admin", "dashboard", {}, 200)).plans.summary.details;
      assert.equal(restricted.status, "available");
      assert.equal(
        restricted.entries.some(
          ({ project, task }: typeof learningScope) =>
            project === learningScope.project && task === learningScope.task,
        ),
        false,
      );
      await post("admin", "dashboard", { section: "plan-versions", ...learningScope }, 404);
      await post("other", "remote-prepare", learningScope, 404);
      await writeFile(
        remotePolicy,
        JSON.stringify({
          [tenant]: [
            {
              ...learningScope,
              readOnly: true,
              members: ["owner"],
              executable: process.execPath,
              tools: ["browser.inspect"],
              inputs: [],
              outputs: [],
            },
          ],
        }),
      );
      await post("other", "remote-prepare", learningScope, 404);
      assert.deepEqual(await post("owner", "remote-prepare", learningScope, 200), {
        status: "remote_ready",
        revision: "1",
        version: firstShared,
      });
      await post(
        "owner",
        "remote-execute",
        {
          ...learningScope,
          revision: "0",
          version: firstShared,
          executionInputs: {},
        },
        409,
      );
      await post("other", "sync", learningScope, 404);
      await post("other", "prepare", learningScope, 404);
      await post("maintainer", "history", learningScope, 404);
      await post(
        "other",
        "artifact",
        {
          ...learningScope,
          shared: true,
          revision: "1",
          version: firstShared,
          id: "remote-fixture",
        },
        404,
      );
      const visible = await post("other", "catalog", {}, 200);
      assert.equal(
        visible.entries.some(
          (entry: { route: string }) => entry.route === capabilityRoute(learningScope),
        ),
        false,
      );
    } finally {
      await Promise.all([writeFile(restrictionsPath, "{}"), writeFile(remotePolicy, "{}")]);
    }
    const diagnostic = await native(
      { ...member, ANPA_CACHE: "diagnostic" },
      "prepare",
      learningScope.project,
      learningScope.task,
    );
    assert.equal(JSON.parse(diagnostic.stdout).revision, "1");
    const route = capabilityRoute(learningScope);
    const snapshot = JSON.parse(
      await readFile(join(client.ANPA_CONFIG_DIR, "diagnostics", "current.anpa"), "utf8"),
    );
    assert.equal(snapshot.route, route);
    assert.equal(snapshot.revision, "1");
    assert.equal(snapshot.shard, undefined);
    assert.equal(snapshot.plan, undefined);
    const releaseSignal = join(folder, "finish-pinned-run");
    const runnerReady = join(folder, "pinned-run-ready");
    const pending = run(
      `const fs = require("node:fs"); let body = "";
    process.stdin.on("data", (chunk) => body += chunk);
    process.stdin.on("end", () => {
      fs.writeFileSync(${JSON.stringify(runnerReady)}, body);
      const wait = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(releaseSignal)})) return;
        clearInterval(wait); process.stdout.write(body);
      }, 20);
    });`,
      "--index",
      index,
    );
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await readFile(runnerReady).catch(() => null)) break;
        await delay(25);
      }
      assert.equal(JSON.parse(await readFile(runnerReady, "utf8")).version, firstShared);
      const updatedPlan = (await post("reviewer", "candidate", { id: replacement }, 200)).plan;
      const { id: improved, status: queued } = await mcpCall(20, "anpa_finish", {
        ...learningScope,
        eventId: "share-v2",
        sourceRef: "share-v2",
        consent: true,
        outcome: "passed",
        reviewerId: "reviewer",
        visiblePlan: { ...updatedPlan, assets: [] },
        evidence: changed.evidence,
        publication: { ...firstContext.sharedBaseline, consent: true },
      });
      assert.equal(queued, "queued");
      await native(env, "work", "--once");
      const stale = await contribute(
        "owner",
        learningScope,
        "stale-v2",
        { ...updatedPlan, steps: ["Check dependencies.", "Check preview.", "Verify fixture."] },
        "1",
        firstShared,
        changed.evidence,
      );
      const decision = {
        id: improved,
        receipt: "share-v2-replay",
        checks: { ...reviewed.checks, "preview-fixture": true },
      };
      await post("owner", "review", decision, 403);
      await post("unassigned", "review", decision, 404);
      assert.equal((await post("reviewer", "review", decision, 200)).status, "published");
      assert.equal((await post("reviewer", "review", decision, 200)).revision, "2");
      await post("reviewer", "review", { ...decision, id: stale }, 409);
      assert.equal(
        (
          await post(
            "reviewer",
            "review",
            { id: stale, receipt: "stale-rejected", outcome: "rejected" },
            200,
          )
        ).status,
        "rejected",
      );
      assert.equal((await mcpPrepare(3)).version, improved);
      assert.equal((await prepareMember()).version, improved);
      assert.equal((await resolveEntry(member)).version, improved);
      assert.equal((await readOffline()).version, improved);
      await writeFile(
        capability,
        JSON.stringify({ ...hostProfile, tools: [...hostProfile.tools, "document.render"] }),
      );
      assert.equal(
        JSON.parse((await run("process.stdin.pipe(process.stdout)", "--index", index)).stdout)
          .version,
        improved,
      );
      await post("maintainer", "release", { ...shared, version: firstShared, revision: "2" }, 200);
      assert.equal((await mcpPrepare(4)).version, firstShared);
      assert.equal((await prepareMember()).revision, "3");
      assert.equal((await readOffline()).version, firstShared);
      const versionsRequest = { section: "plan-versions", ...learningScope };
      const versions = await post("admin", "dashboard", versionsRequest, 200);
      assert.deepEqual(
        versions.entries.map(
          ({
            revision,
            version,
            active,
            steps,
          }: {
            revision: string;
            version: string;
            active: boolean;
            steps: string[];
          }) => ({ revision, version, active, steps }),
        ),
        [
          { revision: "3", version: firstShared, active: true, steps: learned.plan.steps },
          { revision: "2", version: improved, active: false, steps: updatedPlan.steps },
        ],
      );
      assert.doesNotMatch(JSON.stringify(versions), /receipt|reviewer|sourceRef|sha256|evidence/u);
      assert.deepEqual(await post("admin", "dashboard", { ...versionsRequest, after: "3" }, 200), {
        entries: [versions.entries[1]],
      });
      assert.deepEqual(await post("foreignAdmin", "dashboard", versionsRequest, 200), {
        entries: [],
      });
      assert.equal((await post("owner", "dashboard", versionsRequest, 200)).entries.length, 2);
      await post("admin", "dashboard", { ...versionsRequest, after: "0" }, 400);
      await assert.rejects(readFile(join(cache, "snapshots", route, "current.anpa")), {
        code: "ENOENT",
      });
      await post("maintainer", "release", { ...shared, revision: "3", version: null }, 200);
      assert.deepEqual(
        (await post("admin", "dashboard", versionsRequest, 200)).entries,
        versions.entries.map((entry: Record<string, unknown>) => ({ ...entry, active: false })),
      );
      await assert.rejects(resolveEntry(member), /No active shared ANPA plan/u);
      assert.equal(await readFile(entryFile, "utf8"), entryContents);
      await post("owner", "history", learningScope, 403);
      await post("reviewer", "history", learningScope, 403);
      assert.deepEqual(
        (await post("foreignMaintainer", "history", learningScope, 200)).entries,
        [],
      );
      await post("maintainer", "history", { ...learningScope, before: "0" }, 400);
      const history = await post("maintainer", "history", learningScope, 200);
      assert.deepEqual(
        history.entries.map(
          ({
            revision,
            version,
            status,
          }: {
            revision: string;
            version: string | null;
            status: string;
          }) => [revision, version, status],
        ),
        [
          ["4", null, "withdrawn"],
          ["3", firstShared, "activated"],
          ["2", improved, "activated"],
          ["1", firstShared, "activated"],
        ],
      );
      assert.deepEqual(history.entries[0].previous, { revision: "3", version: firstShared });
      assert.equal(history.entries[0].publisher, "maintainer");
      assert.equal(history.entries[2].reviewer, "reviewer");
      assert.equal(history.entries[2].receipt, "share-v2-replay");
      assert.equal(history.entries[3].contributor, "owner");
      assert.equal(history.entries[3].sourceRef, "share-v1");
      assert.equal(history.next, null);
      const earlier = await post("maintainer", "history", { ...learningScope, before: "2" }, 200);
      assert.deepEqual(earlier.entries, history.entries.slice(3));
      const pageScope = { project: "history-fixture", task: learningScope.task };
      for (let revision = 1; revision <= 33; revision += 1) {
        await database.execute(
          "INSERT INTO anpa_releases(tenant,owner,project,task,revision,version,publisher) VALUES(?,?,?,?,?,?,?)",
          [tenant, "@shared", pageScope.project, pageScope.task, String(revision), null, "fixture"],
        );
      }
      const firstPage = await post("maintainer", "history", pageScope, 200);
      assert.equal(firstPage.entries.length, 32);
      assert.equal(firstPage.entries[0].revision, "33");
      assert.equal(firstPage.next, "2");
      const lastPage = await post(
        "maintainer",
        "history",
        { ...pageScope, before: firstPage.next },
        200,
      );
      assert.equal(lastPage.entries.length, 1);
      assert.equal(lastPage.entries[0].revision, "1");
      assert.equal(lastPage.next, null);
      const latest = await post("maintainer", "history", {}, 200);
      assert.equal(latest.entries.length, 32);
      assert.equal(typeof latest.next, "string");
      const nextPage = await post("maintainer", "history", { before: latest.next }, 200);
      assert.ok(nextPage.entries.length > 0);
      const releaseKey = (entry: { project: string; task: string; revision: string }) =>
        JSON.stringify([entry.project, entry.task, entry.revision]);
      assert.equal(
        new Set([...latest.entries, ...nextPage.entries].map(releaseKey)).size,
        latest.entries.length + nextPage.entries.length,
      );
      assert.deepEqual((await post("foreignMaintainer", "history", {}, 200)).entries, []);
      await post("maintainer", "history", { before: "malformed" }, 400);

      const finished = Date.now();
      const content = {
        goal: "Verify the isolated status report",
        actions: ["Open the status view", "Compare the displayed count"],
        result: "The status view reported 12 items.",
        acceptance: {
          status: "verified",
          evidence: "The displayed and expected counts both equal 12.",
        },
      };
      const measurement = {
        ...learningScope,
        traceId: randomUUID(),
        host: "fixture-cli",
        started: finished - 750,
        finished,
        outcome: "passed",
        identity: { gitUser: "Fixture User", gitId: "demo-id", device: digest("fixture-device") },
        identityConsent: true,
        usage: { aiClient: "fixture", model: "first", aiAccount: "seat-one" },
        username: "other",
        costMicrosUsd: 4000,
      };
      assert.equal((await post("owner", "task-metric", measurement, 200)).status, "recorded");
      const learnedMetric = await post("owner", "task-metric", { ...measurement, content }, 200);
      assert.equal(learnedMetric.status, "duplicate");
      assert.equal(learnedMetric.traceId, measurement.traceId);
      assert.equal(learnedMetric.contentRecorded, true);
      assert.equal(learnedMetric.learning.status, "queued");
      assert.equal(
        (await post("owner", "task-metric", { ...measurement, content }, 200)).contentRecorded,
        true,
      );
      const skippedMetric = await post(
        "owner",
        "task-metric",
        {
          ...measurement,
          traceId: randomUUID(),
          started: measurement.started + 1,
          finished: finished + 1,
          costMicrosUsd: undefined,
          outcome: "completed",
          content: { ...content, acceptance: { status: "not_run" } },
        },
        200,
      );
      assert.equal(skippedMetric.learning.status, "queued");
      for (;;) {
        if (!JSON.parse((await native(env, "work", "--once")).stdout).processed) break;
      }
      await post("owner", "task-metric", { ...measurement, project: "different", content }, 409);
      await post(
        "owner",
        "task-metric",
        { ...measurement, content: { ...content, result: "Different report." } },
        409,
      );
      await post(
        "owner",
        "task-metric",
        {
          ...measurement,
          content: { ...content, result: "password=synthetic-test-only" },
        },
        400,
      );
      await post(
        "owner",
        "task-metric",
        {
          ...measurement,
          traceId: randomUUID(),
          started: measurement.started + 2,
          finished: finished + 2,
          costMicrosUsd: undefined,
          outcome: "completed",
          identity: { ...measurement.identity, gitUser: "Fixture User Updated" },
          usage: { aiClient: "fixture-2", model: "second", aiAccount: "seat-two" },
        },
        200,
      );
      await post("owner", "task-metric", { ...measurement, usage: { username: "other" } }, 400);
      await post("owner", "analytics", { view: "users" }, 403);
      const users = { view: "users", username: actors.owner.user, limit: 1 };
      await post("maintainer", "analytics", users, 403);
      const firstUser = await post("admin", "analytics", users, 200);
      assert.deepEqual(firstUser.fields, {
        identity: ["username", "gitUser", "gitId"],
        usage: ["aiClient", "model", "aiAccount"],
      });
      assert.equal(firstUser.rows[0].username, actors.owner.user);
      assert.equal(firstUser.rows[0].gitId, "demo-id");
      assert.equal(firstUser.rows[0].model, "first");
      assert.equal(firstUser.rows[0].aiAccount, "seat-one");
      assert.equal(String(firstUser.rows[0].runs), "2");
      assert.equal(firstUser.next, 1);
      const secondUser = await post("admin", "analytics", { ...users, after: firstUser.next }, 200);
      assert.equal(secondUser.rows[0].username, actors.owner.user);
      assert.equal(secondUser.rows[0].aiClient, "fixture-2");
      assert.equal(secondUser.rows[0].model, "second");
      assert.equal(secondUser.rows[0].aiAccount, "seat-two");
      assert.equal(secondUser.rows[0].costMicrosUsd, null);
      const toolObservation = {
        eventId: "git-name-candidate",
        evidenceRef: "fixture-evidence",
        outcome: "passed",
        consent: true,
        tools: {
          actions: [{ operation: "fixture.inspect", readOnly: true, inputs: {}, outputs: {} }],
        },
      };
      for (const member of ["owner", "other"]) {
        const result = await post(member, "observe", toolObservation, 200);
        assert.equal(result.tools.status, "captured");
      }
      const dashboard = await post("admin", "dashboard", {}, 200);
      assert.deepEqual(
        Object.fromEntries(
          dashboard.toolCandidates.summary.candidates.map(
            ({ member, gitUser }: { member: string; gitUser: string | null }) => [member, gitUser],
          ),
        ),
        { owner: "Fixture User Updated", other: null },
      );
      assert.deepEqual(
        (await post("foreignAdmin", "dashboard", {}, 200)).toolCandidates.summary.candidates,
        [],
      );
      assert.deepEqual((await post("foreignAdmin", "analytics", users, 200)).rows, []);
      assert.deepEqual(
        (await post("admin", "analytics", { ...users, username: "other" }, 200)).rows,
        [],
      );
      assert.deepEqual(await post("owner", "whoami", {}, 200), {
        tenant,
        username: "owner",
        role: "member",
      });
      const diagnostic = await post(
        "maintainer",
        "task-trace",
        { traceId: measurement.traceId },
        200,
      );
      assert.equal(Number(diagnostic.entries[0].elapsedMs), 750);
      assert.doesNotMatch(
        JSON.stringify(diagnostic),
        /owner|gitUser|gitId|aiClient|model|aiAccount|device|host/u,
      );
      await post("owner", "task-trace", { traceId: measurement.traceId }, 403);
      const trace = await post("admin", "task-trace", { traceId: measurement.traceId }, 200);
      assert.equal(trace.entries[0].aiClient, "fixture");
      assert.equal(trace.entries[0].aiAccount, "seat-one");
      assert.equal(trace.entries[0].gitUser, "Fixture User");
      assert.equal(trace.entries[0].device, measurement.identity.device);
      assert.equal(Number(trace.entries[0].elapsedMs), 750);
      assert.deepEqual(trace.entries[0].content, content);
      assert.equal(diagnostic.entries[0].content, undefined);
      const userQuery = { section: "task-users", username: actors.other.user };
      await post("owner", "dashboard", userQuery, 403);
      const taskGroup = (await post("admin", "dashboard", userQuery, 200)).entries[0];
      assert.deepEqual(taskGroup.gitLab, gitLab);
      assert.deepEqual(taskGroup.users, ["other", "owner"]);
      assert.equal(taskGroup.runs, "3");
      const runQuery = { section: "task-runs", userKey: taskGroup.userKey };
      const groupRuns = (await post("admin", "dashboard", runQuery, 200)).entries;
      assert.equal(groupRuns.length, 3);
      const ownerAccess = await post(
        "admin",
        "dashboard",
        { section: "user-access", username: "owner" },
        200,
      );
      assert.equal(ownerAccess.username, "owner");
      assert.ok(
        ownerAccess.hosts.some(
          (entry: { host: string; aiClient: string | null; runs: string }) =>
            entry.host === "fixture-cli" && entry.aiClient === "fixture" && entry.runs === "2",
        ),
      );
      await post("owner", "dashboard", { section: "user-access", username: "owner" }, 403);
      assert.equal(groupRuns[0].content, null);
      assert.deepEqual(groupRuns[1].content, {
        ...content,
        acceptance: { status: "not_run" },
      });
      assert.deepEqual(groupRuns[2].content, content);
      assert.deepEqual((await post("foreignAdmin", "dashboard", runQuery, 200)).entries, []);
      assert.deepEqual(
        (await post("admin", "users", {}, 200)).members.find(
          ({ username }: { username: string }) => username === "owner",
        )?.gitLab,
        gitLab,
      );
      const renamed = { origin: gitLab.origin, username: "renamed-member" };
      assert.deepEqual(await post("other", "gitlab-hint", renamed, 200), { status: "updated" });
      const unlinked = (await post("admin", "dashboard", userQuery, 200)).entries[0];
      assert.equal(unlinked.gitLab?.username, renamed.username);
      assert.equal(unlinked.gitLab?.origin, renamed.origin);
      assert.equal(unlinked.gitLabHint, null);
      assert.deepEqual(unlinked.users, [actors.other.user]);
      assert.equal(unlinked.runs, "0");
      assert.equal(
        (await post("admin", "dashboard", { ...runQuery, userKey: unlinked.userKey }, 200)).entries
          .length,
        0,
      );
      const verified = { ...gitLab, username: renamed.username };
      await writeFile(
        gitLabBindingsPath,
        JSON.stringify({
          [tenant]: { [actors.owner.user]: verified, [actors.other.user]: verified },
        }),
      );
      const linked = (await post("admin", "dashboard", userQuery, 200)).entries[0];
      assert.deepEqual(linked.gitLab, verified);
      assert.deepEqual(linked.users, taskGroup.users);
      assert.equal((await post("admin", "dashboard", runQuery, 200)).entries.length, 3);
      await post("admin", "dashboard", { ...runQuery, after: { finished: "x" } }, 400);
      await post("owner", "task-report", {}, 403);
      assert.deepEqual((await post("foreignMaintainer", "task-report", {}, 200)).days, []);
      const summary = await post("maintainer", "task-report", {}, 200);
      assert.deepEqual(
        summary.days.map((day: Record<string, string>) => [
          String(day.runs),
          String(day.elapsedMs),
          String(day.costCoveredRuns),
          String(day.costMicrosUsd),
        ]),
        [["3", "2250", "1", "4000"]],
      );
      await database.execute(
        "UPDATE anpa_task_metrics SET finished_ms=? WHERE tenant=? AND trace_id=?",
        [0, tenant, measurement.traceId],
      );
      const metricsStore = openStore(env);
      try {
        await metricsStore.pruneTaskMetrics();
      } finally {
        await metricsStore.close();
      }
      const [retainedLabels] = await database.execute(
        "SELECT trace_id FROM anpa_task_usage WHERE tenant=? AND trace_id=?",
        [tenant, measurement.traceId],
      );
      assert.deepEqual(retainedLabels, []);
      const [retainedContent] = await database.execute(
        "SELECT trace_id FROM anpa_task_content WHERE tenant=? AND trace_id=?",
        [tenant, measurement.traceId],
      );
      assert.deepEqual(retainedContent, []);
      assert.deepEqual(
        (await post("maintainer", "task-trace", { traceId: measurement.traceId }, 200)).entries,
        [],
      );
      assert.deepEqual(await post("maintainer", "task-report", {}, 200), summary);
      const preparedTrace = await mcpPrepare(5);
      assert.equal(preparedTrace.version, null);
      assert.equal(typeof preparedTrace.traceId, "string");
      await mcpCall(51, "anpa_finish", {
        ...learningScope,
        traceId: preparedTrace.traceId,
        eventId: randomUUID(),
        consent: true,
        outcome: "passed",
      });
      const mcpTrace = await post("admin", "task-trace", { traceId: preparedTrace.traceId }, 200);
      assert.equal(mcpTrace.entries[0]?.outcome, "passed");
      assert.equal(mcpTrace.entries[0]?.host, "mcp");
      assert.equal(mcpTrace.entries[0]?.aiClient, "fixture-mcp");
      assert.equal(mcpTrace.entries[0]?.model, "test-model");
      assert.equal(mcpTrace.entries[0]?.aiAccount, "test-seat");
      assert.equal(mcpTrace.entries[0]?.owner, actors.other.user);
      assert.equal(mcpTrace.entries[0]?.costMicrosUsd, null);
      const billed = { owner: actors.other.user, traceId: preparedTrace.traceId, costMicrosUsd: 0 };
      await post("other", "task-cost", billed, 403);
      await post("foreignMaintainer", "task-cost", billed, 404);
      assert.equal((await post("maintainer", "task-cost", billed, 200)).status, "recorded");
      assert.equal((await post("maintainer", "task-cost", billed, 200)).status, "duplicate");
      await post("maintainer", "task-cost", { ...billed, costMicrosUsd: 50 }, 409);
      const afterBilling = await post("maintainer", "task-report", {}, 200);
      assert.equal(String(afterBilling.days[0]?.costCoveredRuns), "2");
      const storageQuery = { view: "storage" };
      await post("owner", "analytics", storageQuery, 403);
      const foreignStorage = await post("foreignMaintainer", "analytics", storageQuery, 200);
      assert.equal(foreignStorage.plans.storedPlanVersions, "0");
      assert.equal(foreignStorage.plans.releaseHistoryRows, "0");
      assert.equal(foreignStorage.plans.feedbackRecords, "0");
      assert.equal(foreignStorage.plans.retainedTaskDetails, "0");
      assert.equal(foreignStorage.plans.logicalPayloadBytes, "0");
      const storage = (await post("maintainer", "analytics", storageQuery, 200)).plans;
      assert.ok(BigInt(storage.storedPlanVersions) > 0n);
      assert.ok(BigInt(storage.releaseHistoryRows) > 0n);
      assert.ok(BigInt(storage.feedbackRecords) > 0n);
      assert.ok(BigInt(storage.retainedTaskDetails) >= 2n);
      assert.ok(BigInt(storage.logicalPayloadBytes) > 0n);
      assert.equal(storage.payloadEncoding, backend === "mysql" ? "utf8" : "utf16le");
      assert.equal(
        storage.logicalPayloadBytes,
        String(
          BigInt(storage.planPayloadBytes) +
            BigInt(storage.signalPayloadBytes) +
            BigInt(storage.decisionPayloadBytes),
        ),
      );

      const dayMs = 86_400_000;
      const today = finished - (finished % dayMs);
      const date = (daysAgo: number) =>
        new Date(today - daysAgo * dayMs).toISOString().slice(0, 10);
      const cohortHost = "comparison-fixture";
      const cohortRows = [
        { daysAgo: 88, elapsed: 1100, outcome: "passed", cost: 5500, host: cohortHost },
        { daysAgo: 90, elapsed: 1250, outcome: "passed", cost: 6500, host: cohortHost },
        { daysAgo: 5, elapsed: 900, outcome: "passed", cost: 4200, host: cohortHost },
        { daysAgo: 5, elapsed: 1300, outcome: "failed", cost: null, host: cohortHost },
        { daysAgo: 3, elapsed: 600, outcome: "passed", cost: null, host: cohortHost },
        { daysAgo: 2, elapsed: 400, outcome: "passed", cost: 2200, host: cohortHost },
        { daysAgo: 2, elapsed: 1400, outcome: "completed", cost: null, host: cohortHost },
        { daysAgo: 2, elapsed: 9000, outcome: "passed", cost: 9000, host: "other-fixture" },
      ];
      for (const { daysAgo, elapsed, outcome, cost, host } of cohortRows) {
        const ended = today - daysAgo * dayMs + 3_600_000;
        // Seed complete historical days without bypassing the production ingestion age limit.
        await database.execute(
          `INSERT INTO anpa_task_metrics(tenant,owner,trace_id,project,task,host,started_ms,finished_ms,outcome,cost_micros_usd)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
          [
            tenant,
            actors.owner.user,
            randomUUID(),
            learningScope.project,
            learningScope.task,
            host,
            ended - elapsed,
            ended,
            outcome,
            cost,
          ],
        );
      }
      const compare = {
        view: "compare",
        ...learningScope,
        host: cohortHost,
        baseline: { from: date(5), to: date(5) },
        candidate: { from: date(2), to: date(2) },
      };
      await post("owner", "analytics", compare, 403);
      await post("maintainer", "analytics", { ...compare, candidate: compare.baseline }, 400);
      await post(
        "maintainer",
        "analytics",
        { ...compare, baseline: { from: "2026-02-30", to: "2026-03-01" } },
        400,
      );
      const foreignCompare = await post("foreignMaintainer", "analytics", compare, 200);
      assert.equal(foreignCompare.baseline.runs, "0");
      assert.equal(foreignCompare.candidate.runs, "0");
      assert.deepEqual(foreignCompare.candidateMinusBaseline, {
        meanPassedElapsedMs: null,
        meanPassedCostMicrosUsd: null,
      });
      const observed = await post("maintainer", "analytics", compare, 200);
      assert.equal(observed.method, "observational");
      assert.equal(observed.baseline.runs, "2");
      assert.equal(observed.baseline.failed, "1");
      assert.equal(observed.baseline.assessed, "2");
      assert.equal(observed.candidate.runs, "2");
      assert.equal(observed.candidate.passed, "1");
      assert.equal(observed.candidate.passedCostCoveredRuns, "1");
      assert.deepEqual(observed.candidateMinusBaseline, {
        meanPassedElapsedMs: "-500",
        meanPassedCostMicrosUsd: "-2000",
      });
      for (const daysAgo of [88, 90]) {
        await database.execute(
          `INSERT INTO anpa_task_days(tenant,metric_day,runs,total_ms,passed,failed,measured_cost_runs,cost_micros_usd)
           VALUES(?,?,?,?,?,?,?,?)`,
          [tenant, date(daysAgo), 1, 1100, 1, 0, 1, 5500],
        );
      }
      const currentTaskDays = await post(
        "maintainer",
        "analytics",
        { view: "tasks", limit: 1 },
        200,
      );
      assert.equal(currentTaskDays.days.length, 1);
      assert.equal(currentTaskDays.next, currentTaskDays.days[0]?.day);
      const olderTaskDays = await post(
        "maintainer",
        "analytics",
        { view: "tasks", before: currentTaskDays.next, limit: 1 },
        200,
      );
      assert.equal(olderTaskDays.days[0]?.day, date(88));
      assert.equal(String(olderTaskDays.days[0]?.costMicrosUsd), "5500");
      assert.equal(olderTaskDays.next, undefined);
      const oldComparison = await post(
        "maintainer",
        "analytics",
        { ...compare, baseline: { from: date(88), to: date(88) } },
        200,
      );
      assert.equal(oldComparison.baseline.passed, "1");
      assert.equal(oldComparison.candidateMinusBaseline.meanPassedCostMicrosUsd, "-3300");
      await post(
        "maintainer",
        "analytics",
        { ...compare, baseline: { from: date(90), to: date(90) } },
        400,
      );
      const retentionStore = openStore(env);
      try {
        await retentionStore.pruneTaskMetrics();
      } finally {
        await retentionStore.close();
      }
      const [retainedDays] = await database.execute<RowDataPacket[]>(
        "SELECT metric_day AS day FROM anpa_task_days WHERE tenant=? AND metric_day<=? ORDER BY metric_day",
        [tenant, date(88)],
      );
      assert.deepEqual(
        retainedDays.map(({ day }) => day),
        [date(88)],
      );
      const partial = await post(
        "maintainer",
        "analytics",
        { ...compare, candidate: { from: date(3), to: date(2) } },
        200,
      );
      assert.equal(partial.candidate.passed, "2");
      assert.equal(partial.candidate.passedCostCoveredRuns, "1");
      assert.equal(partial.candidateMinusBaseline.meanPassedElapsedMs, "-400");
      assert.equal(partial.candidateMinusBaseline.meanPassedCostMicrosUsd, null);
      await writeFile(restrictionsPath, JSON.stringify({ [tenant]: [learningScope] }));
      try {
        await post("maintainer", "analytics", compare, 404);
      } finally {
        await writeFile(restrictionsPath, "{}");
      }
      assert.equal((await prepareMember()).version, null);
      assert.equal((await readOffline()).version, null);
    } finally {
      managedMcp.stdin.end();
      await writeFile(releaseSignal, "done");
      assert.equal(JSON.parse((await pending).stdout).version, firstShared);
    }
    const common = { project: "@common", task: "calculate" };
    const portablePlan = {
      ...event.plan,
      steps: ["Run the project's smoke check using the adapter."],
      stepTools: [{ step: 1, tool: "project.smoke" }],
    };
    const commonId = await contribute(
      "other",
      common,
      "portable-v1",
      portablePlan,
      "0",
      null,
      completion.evidence,
    );
    const portableReview = { ...reviewed, id: commonId };
    await post("reviewer", "review", portableReview, 400);
    const python = (
      await exec("python3", ["-c", "import sys; print(sys.executable)"])
    ).stdout.trim();
    const projects = [
      {
        project: "ts-sample",
        language: "typescript",
        tool: "ts.smoke",
        environment: "node",
        source: "export const total: number = (20 + 22);",
      },
      {
        project: "py-sample",
        language: "python",
        tool: "python.smoke",
        environment: "cpython",
        source: "def total():\n    return 20 + 22\nassert total() == 42\n",
      },
    ];
    const smoke = async (entry: (typeof projects)[number]) => {
      const directory = join(folder, entry.project);
      await mkdir(directory);
      const file = join(directory, entry.language === "typescript" ? "total.mts" : "total.py");
      await writeFile(file, entry.source);
      const script = `const fs = require("node:fs");const assert = require("node:assert/strict");
      const profile = ${JSON.stringify(entry)}; const file = ${JSON.stringify(file)};
      const payload = JSON.parse(fs.readFileSync(0,"utf8"));
      assert.equal(payload.adapter.language, profile.language);
      assert.equal(payload.adapter.environment, profile.environment);
      const binding = payload.adapter.bindings[payload.plan.stepTools[0].tool];
      if (binding === "ts.smoke") assert.equal(require("node:child_process").execFileSync(process.execPath,["--disable-warning=ExperimentalWarning","--experimental-strip-types","--input-type=module","-e", 'const result = await import(process.argv[1]); console.log(result.total);',file],{encoding:"utf8"}).trim(), "42");
      else if (binding === "python.smoke") require("node:child_process").execFileSync(${JSON.stringify(python)},[file]);
      else throw Error("unexpected tool");
      process.stdout.write(JSON.stringify({version: payload.version, plan: payload.plan}));`;
      return { entry, script };
    };
    const preparedProjects = await Promise.all(projects.map(smoke));
    const replays = projects.map(({ project, language, environment }) => ({
      project,
      language,
      environment,
      receipt: `${project}-passed`,
    }));
    await post("reviewer", "review", { ...portableReview, replays: [replays[0]] }, 422);
    await writeFile(
      capability,
      JSON.stringify({
        ...hostProfile,
        tools: projects.map(({ tool }) => tool),
        adapters: Object.fromEntries(
          projects.map(({ project, language, environment, tool }) => [
            project,
            [{ language, environment, bindings: { "project.smoke": tool } }],
          ]),
        ),
      }),
    );
    const reviewClient = { ...member, ANPA_TOKEN: tokens.reviewer };
    const replayArgs = (entry: (typeof projects)[number], script: string) => [
      "--language",
      entry.language,
      "--environment",
      entry.environment,
      entry.project,
      common.task,
      "Verify the same result",
      "--",
      process.execPath,
      "-e",
      script,
    ];
    for (const { entry, script } of preparedProjects) {
      const result = await native(reviewClient, "replay", commonId, ...replayArgs(entry, script));
      assert.deepEqual(JSON.parse(result.stdout), {
        version: commonId,
        plan: normalizePlan(portablePlan),
      });
      assert.equal(
        (await post("other", "sync", { project: entry.project, task: common.task }, 200)).prepared
          .version,
        null,
      );
    }
    await post("reviewer", "review", { ...portableReview, replays }, 200);
    for (const { entry, script } of preparedProjects) {
      const result = await native(
        member,
        "run",
        entry.project,
        common.task,
        "Verify the same result",
        "--",
        process.execPath,
        "-e",
        script,
      );
      assert.deepEqual(JSON.parse(result.stdout), {
        version: commonId,
        plan: normalizePlan(portablePlan),
      });
      assert.equal(
        (await post("other", "sync", { project: entry.project, task: common.task }, 200)).route,
        capabilityRoute(common),
      );
    }
    await post("other", "sync", common, 200);
    const commonItemHits = await post(
      "admin",
      "dashboard",
      { section: "item-hits", kind: "plan", name: common.project, version: common.task },
      200,
    );
    assert.ok(
      commonItemHits.entries.some(
        (entry: { username: string; uses: number }) =>
          entry.username === "other" && entry.uses >= 1,
      ),
    );
    const unconfigured = await native(
      member,
      "run",
      "unconfigured",
      common.task,
      "Verify",
      "--",
      process.execPath,
      "-e",
      "process.stdin.pipe(process.stdout)",
    );
    assert.deepEqual(JSON.parse(unconfigured.stdout), {
      goal: "Verify",
      revision: "0",
      version: null,
      plan: null,
    });
    assert.match(unconfigured.stderr, /"hostFallback":\{"status":"continue_in_host"/u);
    const policyFile = join(folder, "verification.json");
    const standard = {
      language: "typescript",
      environment: "node",
      tools: [],
      replay: {
        executable: process.execPath,
        args: [
          "-e",
          `
      const assert = require('node:assert/strict');
      const { plan } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      assert.equal(process.env.ANPA_TOKEN, undefined);
      process.stdout.write(JSON.stringify({ result: plan.steps[0] === 'Apply compatibility adapter.' ? 42 : 43 }));
    `,
        ],
      },
      accept: {
        executable: process.execPath,
        args: [
          "-e",
          `
      const assert = require('node:assert/strict');
      const payload = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      assert.equal(payload.plan, undefined);
      const passed = payload.result.result === 42;
      process.stdout.write(JSON.stringify({ checks: { 'old-fixture': passed, 'new-fixture': true, 'runtime-fixture': true } }));
    `,
        ],
      },
    };
    const stricter = {
      ...standard,
      accept: {
        executable: process.execPath,
        args: [
          "-e",
          `process.stdout.write(JSON.stringify({ checks: { 'old-fixture': true, 'new-fixture': true, 'runtime-fixture': false } }));`,
        ],
      },
    };
    await writeFile(
      policyFile,
      JSON.stringify({
        templates: { standard: { cases: [standard] }, stricter: { cases: [stricter] } },
        suites: [
          { ...grouped, template: "standard" },
          { ...overrideScope, template: "stricter" },
        ],
      }),
      { mode: 0o600 },
    );
    const preview = JSON.parse((await native({}, "verify-policy", policyFile)).stdout);
    assert.deepEqual(
      preview.suites.map(({ template }: { template: string }) => template),
      ["standard", "standard", "stricter"],
    );
    assert.deepEqual(
      preview.suites.map(({ cases }: { cases: { project: string }[] }) => cases[0]?.project),
      grouped.projects,
    );
    const propose = async (
      eventId: string,
      step: string,
      revision: string,
      version: string | null,
      target = autoScope,
      requires?: string[],
    ) => {
      const result = await post(
        "other",
        "finish",
        {
          ...target,
          eventId,
          sourceRef: eventId,
          consent: true,
          outcome: "passed",
          visiblePlan: { ...event.plan, steps: [step], ...(requires ? { requires } : {}) },
          evidence: completion.evidence,
          publication: { consent: true, revision, version },
        },
        202,
      );
      await native(env, "work", "--once");
      return result.id;
    };
    const verify = async () =>
      JSON.parse(
        (
          await native(
            { ...member, ANPA_TOKEN: tokens.verifier },
            "verify-queue",
            policyFile,
            "--once",
          )
        ).stdout,
      );
    const automatedId = await propose("auto-accepted", "Apply compatibility adapter.", "0", null);
    await post("owner", "verify-next", {}, 403);
    await post("reviewer", "review", { ...reviewed, id: automatedId }, 404);
    const queued = (await post("admin", "dashboard", { section: "plan-drafts", ...autoScope }, 200))
      .entries[0];
    assert.equal(queued.version, automatedId);
    assert.equal(queued.verification.queued, true);
    assert.equal(queued.verification.verifier, actors.verifier.user);
    assert.equal(queued.verification.claimedAt, undefined);
    assert.deepEqual(queued.verification.checks, []);
    await post("verifier", "verify-status", { id: automatedId, status: "checking" }, 409);
    assert.equal((await post("other", "sync", autoScope, 200)).prepared.version, null);
    const concurrent = await Promise.all([verify(), verify()]);
    assert.deepEqual(
      concurrent.find(({ status }) => status === "published"),
      {
        id: automatedId,
        reviewed: true,
        status: "published",
        revision: "1",
        version: automatedId,
      },
    );
    assert.ok(concurrent.some(({ status }) => status === "idle"));
    const published = (
      await post("admin", "dashboard", { section: "plan-versions", ...autoScope }, 200)
    ).entries[0];
    assert.equal(published.version, automatedId);
    assert.equal(published.verification.stage, "recording");
    assert.equal(published.verification.verdict, "approved");
    assert.ok(published.verification.claimedAt <= published.verification.reviewedAt);
    assert.deepEqual(
      published.verification.checks,
      event.plan.acceptance.map((name) => ({ name, passed: true })),
    );
    assert.ok(published.verification.decisionRecorded && published.verification.publishedAt);
    const rejectedId = await propose("auto-rejected", "Change the output.", "1", automatedId);
    assert.deepEqual(await verify(), {
      id: rejectedId,
      reviewed: false,
      status: "rejected",
    });
    const rejectedDraft = (
      await post("admin", "dashboard", { section: "plan-drafts", ...autoScope }, 200)
    ).entries.find(({ version }: { version: string }) => version === rejectedId);
    assert.equal(rejectedDraft?.blocker, "acceptance_failed");
    assert.equal(rejectedDraft?.verification.verdict, "rejected");
    assert.deepEqual(
      rejectedDraft?.verification.checks.find(
        ({ name }: { name: string }) => name === "old-fixture",
      ),
      { name: "old-fixture", passed: false },
    );
    assert.equal((await post("other", "sync", autoScope, 200)).prepared.version, automatedId);
    const audit = (await post("verifier", "candidate", { id: automatedId }, 200)).decision;
    assert.equal(audit.method, "automated");
    assert.match(audit.verification, /^[a-f0-9]{64}$/u);
    const siblingId = await propose(
      "auto-sibling",
      "Apply compatibility adapter.",
      "0",
      null,
      siblingScope,
    );
    assert.equal((await verify()).status, "published");
    assert.equal((await post("other", "sync", siblingScope, 200)).prepared.version, siblingId);
    const overrideId = await propose(
      "auto-override",
      "Apply compatibility adapter.",
      "0",
      null,
      overrideScope,
    );
    assert.deepEqual(await verify(), {
      id: overrideId,
      reviewed: false,
      status: "rejected",
    });
    assert.equal((await post("other", "sync", overrideScope, 200)).prepared.version, null);
    const outsidePolicyId = await propose(
      "auto-tool-outside-policy",
      "Apply compatibility adapter.",
      "1",
      automatedId,
      autoScope,
      ["unconfigured-fixture-tool"],
    );
    assert.deepEqual(await verify(), {
      id: outsidePolicyId,
      reviewed: false,
      status: "rejected",
    });
    const outsidePolicyDraft = (
      await post("admin", "dashboard", { section: "plan-drafts", ...autoScope }, 200)
    ).entries.find(({ version }: { version: string }) => version === outsidePolicyId);
    assert.equal(outsidePolicyDraft?.blocker, "policy_mismatch");
    assert.equal(outsidePolicyDraft?.verification.stage, "claimed");
    assert.deepEqual(outsidePolicyDraft?.verification.checks, []);
    assert.deepEqual(await verify(), { status: "idle" });

    const evidenceDirectory = join(folder, "trusted-evidence");
    await mkdir(join(evidenceDirectory, compareScope.project), { recursive: true });
    const addTrustedExample = (id: string) =>
      writeFile(
        join(evidenceDirectory, compareScope.project, `${id}.json`),
        JSON.stringify({ input: id, expected: 42 }),
      );
    await Promise.all(["contract-a", "contract-b", "contract-edge"].map(addTrustedExample));
    const comparative = {
      ...standard,
      evidence: { directory: evidenceDirectory },
      replay: {
        executable: process.execPath,
        args: [
          "-e",
          `
      const assert = require('node:assert/strict');
      const { plan, inputs } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      assert.ok(inputs.every(entry => !Object.hasOwn(entry, 'expected')));
      const step = plan?.steps[0];
      const outputs = Object.fromEntries(inputs.map(({ id }) => [id,
        !step || (step === 'Faster adapter' && id === 'contract-edge') ? 43 : 42]));
      process.stdout.write(JSON.stringify({ outputs, result: 42 }));
    `,
        ],
      },
    };
    await writeFile(
      policyFile,
      JSON.stringify({
        templates: { comparative: { cases: [comparative] } },
        suites: [{ ...compareScope, template: "comparative" }],
      }),
    );
    const reportEvidence = async (
      member: string,
      evidenceRef: string,
      revision: string,
      version: string | null,
      outcome = "passed",
    ) =>
      post(
        member,
        "feedback",
        {
          ...compareScope,
          consent: true,
          eventId: randomUUID(),
          evidenceRef,
          revision,
          version,
          outcome,
        },
        200,
      );
    const feedbackFile = join(folder, "feedback.json");
    await writeFile(
      feedbackFile,
      JSON.stringify({
        ...compareScope,
        revision: "0",
        version: null,
        eventId: "cli-evidence",
        evidenceRef: "contract-a",
        consent: true,
        outcome: "passed",
      }),
    );
    assert.deepEqual(JSON.parse((await native(client, "feedback", feedbackFile)).stdout), {
      status: "recorded",
    });
    const feedbackMcp = spawn(process.execPath, [cli, "native", "mcp"], { env: member });
    context.after(() => feedbackMcp.kill());
    const feedbackFrames = createInterface({ input: feedbackMcp.stdout })[Symbol.asyncIterator]();
    feedbackMcp.stdin.end(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "anpa_finish",
            arguments: {
              ...compareScope,
              eventId: "mcp-evidence",
              evidenceRef: "contract-b",
              consent: true,
              outcome: "passed",
              publication: { consent: true, revision: "0", version: null },
            },
          },
        },
      ]
        .map((message) => `${JSON.stringify(message)}\n`)
        .join(""),
    );
    assert.equal(JSON.parse(String((await feedbackFrames.next()).value)).id, 1);
    const feedbackReply = JSON.parse(String((await feedbackFrames.next()).value));
    assert.equal(feedbackReply.id, 2);
    assert.deepEqual(JSON.parse(feedbackReply.result.content[0].text), { status: "recorded" });
    await reportEvidence("owner", "contract-a", "0", null);
    const firstVersion = await propose("evidence-first", "Stable adapter", "0", null, compareScope);
    assert.deepEqual((await post("verifier", "candidate", { id: firstVersion }, 200)).references, [
      "contract-b",
      "contract-a",
    ]);
    assert.equal((await verify()).status, "published");
    const secondVersion = await propose(
      "evidence-next",
      "Faster adapter",
      "1",
      firstVersion,
      compareScope,
    );
    assert.equal((await verify()).version, secondVersion);
    await reportEvidence("other", "unverified-claim", "2", secondVersion, "failed");
    assert.equal((await verify()).status, "evidence_pending");
    assert.equal((await post("owner", "sync", compareScope, 200)).prepared.version, secondVersion);
    await addTrustedExample("unverified-claim");
    await database.execute(
      "UPDATE anpa_feedback SET available_at=UTC_TIMESTAMP(6) WHERE tenant=? AND evidence_ref=?",
      [tenant, "unverified-claim"],
    );
    assert.equal((await verify()).status, "retained");
    await reportEvidence("owner", "contract-edge", "2", secondVersion, "failed");
    await post("owner", "monitor-next", {}, 403);
    await post(
      "owner",
      "monitor-result",
      { ...compareScope, id: "1", regression: true, verification: digest("forged") },
      403,
    );
    assert.deepEqual(await verify(), {
      status: "rolled_back",
      version: firstVersion,
      revision: "3",
    });
    assert.equal((await post("other", "sync", compareScope, 200)).prepared.version, firstVersion);
    const regression = await propose(
      "evidence-regression",
      "Faster adapter",
      "3",
      firstVersion,
      compareScope,
    );
    assert.deepEqual(await verify(), { id: regression, reviewed: false, status: "rejected" });

    const discovery = {
      executable: process.execPath,
      args: [
        "-e",
        `
      const assert = require('node:assert/strict');
      const payload = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      assert.deepEqual(Object.keys(payload).sort(), ['profile', 'references', 'target']);
      assert.equal(payload.target.project, payload.profile.project);
      process.stdout.write(JSON.stringify({ cases: [{ id: 'contract-edge', input: 'contract-edge', expected: 42 }] }));
      `,
      ],
    };
    const { evidence: _evidence, ...discoveryOnly } = comparative;
    await writeFile(
      policyFile,
      JSON.stringify({
        templates: { discovery: { cases: [{ ...discoveryOnly, discover: discovery }] } },
        suites: [{ ...compareScope, template: "discovery" }],
      }),
    );
    await reportEvidence("other", "unverified-new-claim", "3", firstVersion, "failed");
    assert.equal((await verify()).status, "not_applicable");
    await reportEvidence("owner", "unrelated-success", "3", firstVersion);
    const bridged = await propose(
      "discovery-publish",
      "Portable adapter",
      "3",
      firstVersion,
      compareScope,
    );
    assert.equal((await verify()).version, bridged);
    const projectDiscovery = join(evidenceDirectory, compareScope.project, compareScope.project);
    await mkdir(projectDiscovery, { recursive: true });
    await writeFile(
      join(projectDiscovery, `${compareScope.task}.json`),
      JSON.stringify({ cases: [{ id: "contract-edge", input: "contract-edge", expected: 42 }] }),
    );
    await writeFile(
      policyFile,
      JSON.stringify({
        templates: {
          discovery: { cases: [{ ...discoveryOnly, discover: { directory: evidenceDirectory } }] },
        },
        suites: [{ ...compareScope, template: "discovery" }],
      }),
    );
    const discoveredRegression = await propose(
      "discovery-regression",
      "Faster adapter",
      "4",
      bridged,
      compareScope,
    );
    assert.deepEqual(await verify(), {
      id: discoveredRegression,
      reviewed: false,
      status: "rejected",
    });

    const prunedBaselineCandidate = await propose(
      "pruned-baseline-candidate",
      "Pending comparison",
      "2",
      secondVersion,
      compareScope,
    );
    await reportEvidence("owner", "pruned-baseline-feedback", "2", secondVersion, "failed");
    const retaining = openStore({ ...env, ANPA_RELEASE_RETENTION: "2" });
    try {
      assert.deepEqual(
        await retaining.release(
          { ...actors.maintainer, role: "maintainer" },
          {
            ...compareScope,
            visibility: "shared",
            revision: "4",
            version: bridged,
          },
        ),
        { revision: "5", version: bridged },
      );
    } finally {
      await retaining.close();
    }
    assert.equal(
      (await post("verifier", "candidate", { id: prunedBaselineCandidate }, 200)).status,
      "stale",
    );
    assert.deepEqual(await verify(), {
      id: prunedBaselineCandidate,
      reviewed: false,
      status: "rejected",
    });
    assert.equal((await verify()).status, "stale");
    assert.equal((await post("owner", "sync", compareScope, 200)).prepared.revision, "5");
    assert.deepEqual(await verify(), { status: "idle" });

    const capped = openStore({ ...env, ANPA_DATABASE_MAX_PAYLOAD_BYTES: "1" });
    try {
      const quotaEvent = { ...sample("quota-only", "reviewer"), eventId: "quota-event" };
      await assert.rejects(capped.submit({ ...actors.owner, role: "owner" }, quotaEvent), {
        status: 507,
      });
      const [unchanged] = await database.execute<RowDataPacket[]>(
        "SELECT event_id FROM anpa_signals WHERE tenant=? AND event_id=?",
        [tenant, quotaEvent.eventId],
      );
      assert.deepEqual(unchanged, []);
    } finally {
      await capped.close();
    }

    await context.test(
      "scenario routing uses only eligible active reviewed workflows",
      async () => {
        const operation = "artifact.review";
        const resources = [
          { ref: "fixture:image-a", type: "screenshot", role: "target" },
          { ref: "fixture:spec-a", type: "requirement", role: "reference" },
        ];
        const action = { kind: "action", capability: operation, local: "available", resources };
        const routed = (scope: { project?: string; scenario?: string } = {}) =>
          post("other", "route", { ...action, ...scope }, 200);
        const candidate = (
          target: typeof localWorkflow,
          eventId: string,
          scenario: string,
          bindsTarget = true,
        ) =>
          contribute(
            "owner",
            target,
            eventId,
            {
              ...event.plan,
              operation,
              scenario,
              targetInput: bindsTarget ? "selected" : null,
              resourcesInput: "materials",
              stepTools: [
                {
                  step: 1,
                  tool: operation,
                  inputs: bindsTarget ? ["selected", "materials"] : ["materials"],
                },
              ],
            },
            "0",
            null,
            completion.evidence,
          );
        const approveWorkflow = async (id: string, mode: "portable" | "manual" | "project") => {
          const approval = await post(
            mode === "manual" ? "reviewer" : "verifier",
            "review",
            {
              ...reviewed,
              id,
              ...(mode === "portable" ? { replays } : {}),
              ...(mode === "manual" ? {} : { verification: digest(id) }),
            },
            200,
          );
          assert.equal(approval.status, "published");
        };
        const assertRoute = (
          result: Record<string, unknown>,
          source: typeof localWorkflow,
          version: string,
        ) => {
          assert.equal(result.status, "workflow_ready");
          assert.equal(result.project, source.project);
          assert.equal(result.task, source.task);
          assert.equal(result.version, version);
          assert.deepEqual(result.executionInputs, {
            selected: "fixture:image-a",
            materials: resources,
          });
        };

        assert.deepEqual(await routed(), { status: "use_local" });
        const { steps, ...planMetadata } = event.plan;
        const evidenceRef = "route-portable-evidence";
        const observed = {
          eventId: "route-portable",
          evidenceRef,
          consent: true,
          outcome: "passed",
          workflow: {
            observation: {
              ...planMetadata,
              operation,
              scenario: portableWorkflow.task,
              targetInput: "selected",
              resourcesInput: "materials",
              actions: steps.map((step) => ({
                step,
                tool: operation,
                inputs: ["selected", "materials"],
              })),
            },
            evidence: Object.fromEntries(
              planMetadata.acceptance.map((check) => [check, evidenceRef]),
            ),
            publication: { consent: true, revision: "0", version: null },
          },
        };
        const skipped = { tools: { status: "skipped" }, workflow: { status: "skipped" } };
        assert.deepEqual(
          await post("owner", "observe", { ...observed, consent: false }, 200),
          skipped,
        );
        assert.deepEqual(
          await post("owner", "observe", { ...observed, outcome: "failed" }, 200),
          skipped,
        );
        const captured = await post("owner", "observe", observed, 200);
        assert.deepEqual(captured.tools, skipped.tools);
        assert.equal(captured.workflow.status, "queued");
        const commonVersion = captured.workflow.id;
        assert.equal(typeof commonVersion, "string");
        await native(env, "work", "--once");
        const queued = await post("verifier", "candidate", { id: commonVersion }, 200);
        assert.equal(queued.project, portableWorkflow.project);
        assert.equal(queued.task, portableWorkflow.task);
        assert.equal(queued.reviewed, false);
        assert.deepEqual(queued.origin, {
          sourceRef: evidenceRef,
          evidence: observed.workflow.evidence,
        });
        assert.equal(queued.plan.operation, operation);
        assert.equal(queued.plan.scenario, portableWorkflow.task);
        assert.deepEqual(await routed(), { status: "use_local" });
        await approveWorkflow(commonVersion, "portable");
        assertRoute(await routed(), portableWorkflow, commonVersion);
        const project = localWorkflow.project;
        const localVersion = await candidate(localWorkflow, "route-local", "inspect");
        assertRoute(await routed({ project }), portableWorkflow, commonVersion);
        await approveWorkflow(localVersion, "project");
        const unconfigured = { ...localWorkflow, task: "unconfigured-workflow" };
        await approveWorkflow(
          await candidate(unconfigured, "route-unconfigured", "inspect"),
          "manual",
        );
        assertRoute(await routed({ project }), localWorkflow, localVersion);
        assertRoute(
          await routed({ project: "different-project" }),
          portableWorkflow,
          commonVersion,
        );

        const alternativeVersion = await candidate(
          alternativeWorkflow,
          "route-alternative",
          "compare",
        );
        await approveWorkflow(alternativeVersion, "project");
        assert.deepEqual(await routed({ project }), {
          status: "clarification_required",
          field: "scenario",
        });
        assertRoute(
          await routed({ project, scenario: "compare" }),
          alternativeWorkflow,
          alternativeVersion,
        );
        assert.deepEqual(await routed({ project, scenario: "unknown" }), { status: "use_local" });
        assert.deepEqual(
          await post("foreignOwner", "route", { ...action, project, local: "missing" }, 200),
          { status: "continue_in_host" },
        );

        const resourceVersion = await candidate(
          resourceWorkflow,
          "route-resource",
          "audit-notes",
          false,
        );
        await approveWorkflow(resourceVersion, "project");
        const references = resources.filter(({ role }) => role === "reference");
        const resourceResult = await post(
          "other",
          "route",
          { ...action, project, scenario: "audit-notes", resources: references },
          200,
        );
        assert.equal(resourceResult.status, "workflow_ready");
        assert.equal(resourceResult.version, resourceVersion);
        assert.deepEqual(resourceResult.executionInputs, { materials: references });

        try {
          await writeFile(restrictionsPath, JSON.stringify({ [tenant]: [localWorkflow] }));
          assertRoute(
            await routed({ project, scenario: "inspect" }),
            portableWorkflow,
            commonVersion,
          );
          await writeFile(
            restrictionsPath,
            JSON.stringify({ [tenant]: [localWorkflow, portableWorkflow] }),
          );
          assert.deepEqual(await routed({ project, scenario: "inspect" }), { status: "use_local" });
        } finally {
          await writeFile(restrictionsPath, "{}");
        }
      },
    );
    await context.test(
      "dashboard projects approved browser steps for the exact stored publication",
      async () => {
        const publication = await readBrowserPublication(browserPolicy);
        const plan = browserPlan(publication.policy);
        const version = digest("legacy-browser-plan");
        const sourcePayload = (browser: string) =>
          JSON.stringify({ browser, evidence: "private-fixture-evidence" });
        const sourceKey = [tenant, "owner", "legacy-browser-report"];
        // Match the immutable plan and its origin written by the earlier publisher.
        await database.execute(
          "INSERT INTO anpa_plans(tenant,owner,project,task,id,payload,reviewer_id,receipt) VALUES(?,?,?,?,?,?,?,?)",
          [
            tenant,
            "owner",
            browserScope.project,
            browserScope.task,
            version,
            JSON.stringify(plan),
            "reviewer",
            "fixture",
          ],
        );
        await database.execute(
          "INSERT INTO anpa_signals(tenant,owner,event_id,id,payload,source_ref,pending) VALUES(?,?,?,?,?,?,FALSE)",
          [...sourceKey, version, sourcePayload(publication.id), "fixture-private-source"],
        );
        const [sources] = await database.execute<RowDataPacket[]>(
          "SELECT job_id FROM anpa_signals WHERE tenant=? AND owner=? AND event_id=?",
          sourceKey,
        );
        assert.ok(sources[0]);
        await database.execute("INSERT INTO anpa_plan_sources(tenant,id,job_id) VALUES(?,?,?)", [
          tenant,
          version,
          sources[0].job_id,
        ]);
        await database.execute(
          "INSERT INTO anpa_current(tenant,owner,project,task,version,revision) VALUES(?,?,?,?,?,?)",
          [tenant, "@shared", browserScope.project, browserScope.task, version, "1"],
        );
        const dashboardEntry = async () => {
          const result = await post("admin", "dashboard", {}, 200);
          const entry = result.plans.summary.details.entries.find(
            (entry: { version: string }) => entry.version === version,
          );
          assert.ok(entry);
          return entry;
        };
        const entry = await dashboardEntry();
        assert.deepEqual(entry.steps, plan.steps);
        assert.deepEqual(entry.acceptance, plan.acceptance);
        assert.deepEqual(entry.browserSteps, [
          { operation: "read", role: "textbox", name: "Account" },
          { operation: "read", role: "log", name: "Activity", expected: "Connection failed" },
          { operation: "select", role: "combobox", name: "Provider", value: "backup" },
          { operation: "click", role: "button", name: "Retry" },
          { operation: "read", role: "status", name: "Connection", expected: "Ready" },
        ]);
        assert.doesNotMatch(JSON.stringify(entry), /fixture-private|private-fixture|https:\/\//u);
        await database.execute(
          "UPDATE anpa_signals SET payload=? WHERE tenant=? AND owner=? AND event_id=?",
          [sourcePayload(digest("another-policy")), ...sourceKey],
        );
        assert.equal((await dashboardEntry()).browserSteps, undefined);
      },
    );
    await context.test(
      "dashboard attaches draft blockers without exposing private plan content",
      async () => {
        const publication = await readBrowserPublication(browserPolicy);
        const plan = browserPlan(publication.policy);
        for (const shared of [false, true]) {
          const version = digest(`dashboard-draft-${shared}`);
          const eventId = `dashboard-draft-${shared}`;
          await database.execute(
            "INSERT INTO anpa_plans(tenant,owner,project,task,id,payload,reviewer_id) VALUES(?,?,?,?,?,?,?)",
            [
              tenant,
              "owner",
              browserScope.project,
              browserScope.task,
              version,
              JSON.stringify(plan),
              shared ? "service-verifier" : unassignedReviewer,
            ],
          );
          await database.execute(
            "INSERT INTO anpa_signals(tenant,owner,event_id,id,payload,source_ref,pending) VALUES(?,?,?,?,?,?,FALSE)",
            [
              tenant,
              "owner",
              eventId,
              version,
              JSON.stringify({
                browser: publication.id,
                evidence: "private-fixture-evidence",
                ...(shared
                  ? { publication: { consent: true }, verificationBlock: "execution_failed" }
                  : { draftBlock: "awaiting_verifier" }),
              }),
              "fixture-private-source",
            ],
          );
          await database.execute(
            `INSERT INTO anpa_plan_sources(tenant,id,job_id)
           SELECT tenant,id,job_id FROM anpa_signals WHERE tenant=? AND owner=? AND event_id=?`,
            [tenant, "owner", eventId],
          );
        }
        const query = { section: "plan-drafts", ...browserScope };
        const { entries } = await post("admin", "dashboard", query, 200);
        const pending = entries.find(
          (entry: { phase: string }) => entry.phase === "awaiting_reviewer",
        );
        const blocked = entries.find(
          (entry: { blocker: string }) => entry.blocker === "execution_failed",
        );
        assert.equal(entries.length, 2);
        assert.ok(pending && blocked);
        assert.equal(pending.blocker, "awaiting_verifier");
        assert.equal(pending.steps, undefined);
        assert.equal(pending.browserSteps, undefined);
        assert.deepEqual(blocked.steps, plan.steps);
        assert.equal(blocked.revision, null);
        assert.doesNotMatch(JSON.stringify(entries), /private-fixture|fixture-private/u);
        assert.deepEqual(await post("foreignAdmin", "dashboard", query, 200), { entries: [] });
        await post("owner", "dashboard", query, 403);
      },
    );
    await context.test(
      "dashboard task groups and their retained runs paginate independently",
      async () => {
        const finished = Date.now();
        const scope = { project: "task-paging", task: "same-time" };
        const traceIds: string[] = Array.from({ length: 18 }, () => randomUUID());
        for (const [index, traceId] of traceIds.entries()) {
          const member = index % 2 === 0 ? "owner" : "other";
          await post(
            member,
            "task-metric",
            {
              ...scope,
              traceId,
              host: "fixture",
              started: finished - 20,
              finished,
              outcome: "completed",
            },
            200,
          );
          await database.execute("INSERT INTO anpa_accounts(tenant,username) VALUES(?,?)", [
            tenant,
            `page-member-${String(index).padStart(2, "0")}`,
          ]);
        }
        const groups = await post("admin", "dashboard", { section: "task-users" }, 200);
        assert.equal(groups.entries.length, 16);
        assert.ok(groups.next);
        const moreGroups = await post(
          "admin",
          "dashboard",
          { section: "task-users", after: groups.next },
          200,
        );
        assert.ok(moreGroups.entries.length > 0);
        const groupKeys = [...groups.entries, ...moreGroups.entries].map((entry) => entry.userKey);
        assert.equal(new Set(groupKeys).size, groupKeys.length);
        const user = await post(
          "admin",
          "dashboard",
          { section: "task-users", username: "owner" },
          200,
        );
        const query = { section: "task-runs", userKey: user.entries[0].userKey };
        const first = await post("admin", "dashboard", query, 200);
        assert.equal(first.entries.length, 16);
        assert.ok(first.next);
        const second = await post("admin", "dashboard", { ...query, after: first.next }, 200);
        const traces = [...first.entries, ...second.entries].map((entry) => entry.traceId);
        assert.equal(new Set(traces).size, traces.length);
        assert.ok(traceIds.every((traceId) => traces.includes(traceId)));
        try {
          await writeFile(restrictionsPath, JSON.stringify({ [tenant]: [scope] }));
          const visible = await post("admin", "dashboard", query, 200);
          assert.ok(
            visible.entries.every(
              (entry: { traceId: string }) => !traceIds.includes(entry.traceId),
            ),
          );
          const restricted = await post("admin", "task-trace", { traceId: traceIds[0] }, 200);
          assert.deepEqual(restricted.entries, []);
        } finally {
          await writeFile(restrictionsPath, "{}");
        }
      },
    );
    await context.test(
      "dashboard summaries and detail include the same business activity",
      async () => {
        const finished = Date.now();
        const traceId = randomUUID();
        await post(
          "admin",
          "task-metric",
          {
            project: "dashboard-accounts",
            task: "operator-activity",
            traceId,
            host: "fixture",
            started: finished - 20,
            finished,
            outcome: "completed",
          },
          200,
        );
        assert.equal(
          (await post("admin", "task-trace", { traceId }, 200)).entries[0].owner,
          "admin",
        );
        await post("owner", "whoami", {}, 200);
        await post("admin", "whoami", {}, 200);
        const direct = { section: "task-runs", userKey: "anpa-admin" };
        assert.deepEqual(await post("admin", "dashboard", direct, 200), { entries: [] });
        const before = await readFile(gitLabBindingsPath);
        try {
          const bindings = JSON.parse(before.toString("utf8"));
          bindings[tenant][actors.admin.user] = bindings[tenant][actors.owner.user];
          await writeFile(gitLabBindingsPath, JSON.stringify(bindings));
          const group = (
            await post(
              "admin",
              "dashboard",
              { section: "task-users", username: actors.owner.user },
              200,
            )
          ).entries[0];
          assert.ok(
            group.users.includes(actors.owner.user) && !group.users.includes(actors.admin.user),
          );
          const runs = await post(
            "admin",
            "dashboard",
            { section: "task-runs", userKey: group.userKey },
            200,
          );
          assert.ok(runs.entries.length);
          assert.ok(
            runs.entries.every((run: { owner: string }) => run.owner !== actors.admin.user),
          );
          assert.deepEqual(
            await post(
              "admin",
              "dashboard",
              { section: "task-users", username: actors.admin.user },
              200,
            ),
            { entries: [] },
          );
          let after: unknown;
          const visible = { runs: 0n, passed: 0n, failed: 0n, elapsedMs: 0n };
          do {
            const page = await post("admin", "dashboard", { section: "task-users", after }, 200);
            for (const entry of page.entries) {
              const groupTotals = { runs: 0n, passed: 0n, failed: 0n, elapsedMs: 0n };
              let nextRun: unknown;
              do {
                const result = await post(
                  "admin",
                  "dashboard",
                  { section: "task-runs", userKey: entry.userKey, after: nextRun },
                  200,
                );
                for (const run of result.entries) {
                  groupTotals.runs++;
                  groupTotals.passed += BigInt(run.outcome === "passed");
                  groupTotals.failed += BigInt(run.outcome === "failed");
                  groupTotals.elapsedMs += BigInt(run.elapsedMs);
                }
                nextRun = result.next;
              } while (nextRun);
              for (const key of ["runs", "passed", "failed", "elapsedMs"] as const) {
                assert.equal(String(groupTotals[key]), entry[key]);
                visible[key] += groupTotals[key];
              }
            }
            after = page.next;
          } while (after);
          assert.ok(visible.runs > 0n);
          let retainedCalls = 0;
          let callsAfter: unknown;
          const business = new Set<string>();
          do {
            const page = await post("admin", "users", { after: callsAfter }, 200);
            for (const entry of page.members) business.add(entry.username);
            callsAfter = page.next;
          } while (callsAfter);
          const totals = { succeeded: 0, failed: 0, throttled: 0 };
          const series = new Set<string>();
          do {
            const page = await post(
              "admin",
              "analytics",
              { view: "calls", kind: "operation", days: 7, byUser: true, after: callsAfter },
              200,
            );
            for (const row of page.rows) {
              if (!business.has(row.username)) {
                retainedCalls += row.calls;
                continue;
              }
              series.add(`${row.day}/${row.name}`);
              for (const key of ["succeeded", "failed", "throttled"] as const)
                totals[key] += row[key];
            }
            callsAfter = page.next;
          } while (callsAfter);
          assert.ok(retainedCalls > 0);
          const dashboard = await post("admin", "dashboard", {}, 200);
          assert.equal(dashboard.tasks.status, "available");
          for (const key of ["runs", "passed", "failed", "elapsedMs"] as const)
            assert.equal(dashboard.tasks.summary[key], String(visible[key]));
          assert.equal(dashboard.apiCalls.status, "available");
          assert.equal(dashboard.apiCalls.summary.dailySeries, String(series.size));
          const detailTotals = { succeeded: 0, failed: 0, throttled: 0 };
          const checkDay = new Date(finished).toISOString().slice(0, 10);
          const operationTotals = { succeeded: 0, failed: 0, throttled: 0 };
          const details = new Set<string>();
          do {
            const page = await post(
              "admin",
              "dashboard",
              { section: "api-calls", after: callsAfter },
              200,
            );
            for (const row of page.rows) {
              details.add(`${row.day}/${row.name}`);
              for (const key of ["succeeded", "failed", "throttled"] as const) {
                detailTotals[key] += row[key];
                if (row.name === "whoami" && row.day === checkDay) operationTotals[key] += row[key];
              }
            }
            callsAfter = page.next;
          } while (callsAfter);
          assert.deepEqual(details, series);
          assert.deepEqual(detailTotals, totals);
          for (const key of ["succeeded", "failed", "throttled"] as const)
            assert.equal(dashboard.apiCalls.summary[key], String(totals[key]));
          await post("owner", "dashboard", { section: "api-calls" }, 403);
          const callUsers = { section: "api-call-users", name: "whoami", day: checkDay };
          const callerTotals = { succeeded: 0, failed: 0, throttled: 0 };
          let ownerFound = false;
          do {
            const page = await post("admin", "dashboard", { ...callUsers, after: callsAfter }, 200);
            for (const row of page.rows) {
              assert.equal(row.name, callUsers.name);
              assert.equal(row.day, checkDay);
              assert.ok(business.has(row.username));
              if (row.username === actors.owner.user) {
                ownerFound = true;
                assert.deepEqual(row.gitLab, bindings[tenant][actors.owner.user]);
                assert.equal(typeof row.lastCallAt, "number");
                assert.equal(new Date(row.lastCallAt).toISOString().slice(0, 10), checkDay);
              }
              for (const key of ["succeeded", "failed", "throttled"] as const)
                callerTotals[key] += row[key];
            }
            callsAfter = page.next;
          } while (callsAfter);
          assert.ok(ownerFound);
          assert.deepEqual(callerTotals, operationTotals);
          await post("owner", "dashboard", callUsers, 403);
          await post("admin", "dashboard", { ...callUsers, day: "2026-02-30" }, 400);
        } finally {
          await writeFile(gitLabBindingsPath, before);
        }
      },
    );
  });
