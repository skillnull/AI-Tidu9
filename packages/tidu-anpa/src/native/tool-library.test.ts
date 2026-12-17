import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildCatalog, buildNetwork, capabilityRoute } from "./network.js";
import { digest, normalizePlan } from "./plan.js";
import { signResponse } from "./signature.js";
import { createToolLibrary, type ToolCallObservation } from "./tool-library.js";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const exec = promisify(execFile);

const native = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  exec(process.execPath, [cli, "native", ...args], { env });

const mcp = async (
  env: NodeJS.ProcessEnv,
  frames: { id: number; method: string; params?: Record<string, unknown> }[],
  enableTools = true,
) => {
  const execution = native(env, "mcp", ...(enableTools ? ["--tools"] : []));
  const messages = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    ...frames,
  ];
  execution.child.stdin?.end(
    messages.map((frame) => `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`).join(""),
  );
  const { stdout } = await execution;
  return stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
};

const mcpCall = (id: number, name: string, args: Record<string, unknown>) => ({
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

test("library tools run independently and keep the same version in two workflows", {
  timeout: 30_000,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-tool-library-test-"));
  const library = join(directory, "library");
  const identityFile = join(directory, "identities.json");
  const audit = join(directory, "adapter-runs.jsonl");
  const adapter = join(directory, "report-adapter.cjs");
  const config = join(directory, "host.json");
  const report = { id: "report-summary", version: "1.2.3" };
  const update = { ...report, version: "1.2.4" };
  const tool = `library.${report.id}.v${report.version}`;
  const primary = { project: "weekly-report", task: "summarize" };
  const secondary = { project: "report-audit", task: "cross-check" };
  const manifest = {
    ...report,
    description: "Read the row count of an existing report.",
    inputs: { period: "string" },
    outputs: { "row-count": "integer" },
  };
  const tokens = {
    admin: "fixture-admin",
    otherAdmin: "fixture-other-admin",
    kit: `anpa_kit_${randomBytes(32).toString("base64url")}`,
    secondKit: `anpa_kit_${randomBytes(32).toString("base64url")}`,
    owner: "tool-library-owner-fixture",
    unbound: "tool-library-unbound-fixture",
    foreign: "tool-library-foreign-tenant-fixture",
    maintainer: "tool-library-maintainer-fixture",
    foreignMaintainer: "tool-library-foreign-maintainer-fixture",
  };
  const signer = generateKeyPairSync("ed25519");
  const privateFile = join(directory, "signer.pem");
  const publicFile = join(directory, "verify.pem");

  await writeFile(
    identityFile,
    JSON.stringify({
      [digest(tokens.admin)]: { tenant: "demo", user: "admin", role: "admin" },
      [digest(tokens.otherAdmin)]: { tenant: "foreign", user: "admin", role: "admin" },
      [digest(tokens.owner)]: { tenant: "demo", user: "member", role: "owner" },
      [digest(tokens.unbound)]: { tenant: "demo", user: "unbound", role: "owner" },
      [digest(tokens.foreign)]: { tenant: "foreign", user: "member", role: "owner" },
      [digest(tokens.maintainer)]: { tenant: "demo", user: "operator", role: "maintainer" },
      [digest(tokens.foreignMaintainer)]: {
        tenant: "foreign",
        user: "operator",
        role: "maintainer",
      },
    }),
    { mode: 0o600 },
  );
  const registerVersion = async (
    version: string,
    id = report.id,
    members = ["member"],
    schemaVersion?: number,
  ) => {
    const location = join(library, "demo", digest(id).slice(0, 2), id);
    await mkdir(location, { recursive: true, mode: 0o700 });
    const path = join(location, `${version}.json`);
    const next = join(location, `${version}.next`);
    await writeFile(
      next,
      JSON.stringify({
        ...manifest,
        id,
        version,
        executable: adapter,
        readOnly: true,
        members,
        ...(schemaVersion === undefined ? {} : { schemaVersion }),
      }),
      { mode: 0o600 },
    );
    await rename(next, path);
    return path;
  };
  const originalRecord = await registerVersion(report.version);
  await writeFile(privateFile, signer.privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
  });
  await writeFile(publicFile, signer.publicKey.export({ type: "spki", format: "pem" }));
  await writeFile(
    adapter,
    `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const call = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.deepEqual(Object.keys(call).sort(), ['id', 'inputs', 'version']);
assert.equal(process.env.ANPA_TOKEN, undefined);
fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify(call) + '\\n');
const count = call.inputs.period === 'bad-output' ? 'invalid' : call.version === '1.2.3' ? 12 : 14;
const output = () => process.stdout.write(JSON.stringify({'row-count': count}));
if (call.inputs.period === 'slow') setTimeout(output, 300);
else output();
`,
    { mode: 0o700 },
  );

  const server = spawn(process.execPath, [cli, "serve", "--port", "0"], {
    env: {
      ANPA_TOOL_LIBRARY_DIR: library,
      ANPA_TOOL_CALL_CONCURRENCY: "2",
      ANPA_ANALYTICS_FILE: join(directory, "analytics.sqlite"),
      ANPA_ACCOUNTS_FILE: join(directory, "accounts.sqlite"),
      ANPA_REGISTRATION_TENANT: "demo",
      ANPA_IDENTITIES_FILE: identityFile,
      ANPA_SIGNING_KEY_FILE: privateFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stopped = once(server, "close");
  context.after(async () => {
    server.kill();
    await stopped;
    await rm(directory, { recursive: true, force: true });
  });
  let diagnostics = "";
  server.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics += chunk;
  });
  const lines = createInterface({ input: server.stdout });
  let startup = "";
  for await (const line of lines) {
    startup += line;
    if (line === "}") break;
  }
  assert.ok(startup, diagnostics || "ANPA exited before reporting its listening address");
  const { origin } = JSON.parse(startup);
  assert.equal(typeof origin, "string");
  const client = {
    ANPA_URL: origin,
    ANPA_TOKEN: tokens.owner,
    ANPA_VERIFY_KEY_FILE: publicFile,
    ANPA_CONFIG_DIR: join(directory, "settings"),
    ANPA_CACHE: "off",
  };
  const post = (actor: keyof typeof tokens, action: string, data: Record<string, unknown>) =>
    fetch(`${origin}/v1/anpa/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens[actor]}` },
      body: JSON.stringify(data),
    });
  const ok = async (actor: keyof typeof tokens, action: string, data: Record<string, unknown>) => {
    const response = await post(actor, action, data);
    const result = await response.json();
    assert.ok(response.ok, `${action} returned ${response.status}: ${JSON.stringify(result)}`);
    return result;
  };
  const denied = async (
    actor: keyof typeof tokens,
    action: string,
    data: Record<string, unknown>,
  ) => {
    const response = await post(actor, action, data);
    const body = await response.text();
    assert.ok(!response.ok, `${action} unexpectedly succeeded: ${body}`);
  };
  const input = { ...report, inputs: { period: "current" } };
  await context.test(
    "registration, grants and user reports are scoped to authenticated accounts",
    async () => {
      const first = await ok("kit", "register", {});
      assert.match(first.username, /^anpa-[a-f0-9]{32}$/u);
      assert.deepEqual(first, { tenant: "demo", username: first.username, role: "member" });
      assert.deepEqual(await ok("kit", "register", {}), first);
      assert.notEqual((await ok("secondKit", "register", {})).username, first.username);
      await denied("kit", "register", { username: "admin", role: "admin" });
      await denied("kit", "whoami", { username: "admin" });
      const grant = { username: first.username, role: "stats" };
      const calls = { view: "calls", username: first.username };
      for (const principal of ["kit", "owner", "maintainer"] as const)
        assert.equal((await post(principal, "permissions", grant)).status, 403);
      assert.equal((await post("otherAdmin", "permissions", grant)).status, 404);
      await denied("admin", "permissions", { ...grant, tenant: "foreign" });
      await denied("admin", "permissions", { ...grant, role: "maintainer" });
      await denied("admin", "permissions", { username: "admin", role: "member" });
      await denied("kit", "analytics", calls);
      const elevated = JSON.parse(
        (
          await native(
            { ...client, ANPA_TOKEN: tokens.admin },
            "permissions",
            first.username,
            "stats",
          )
        ).stdout,
      );
      assert.deepEqual(elevated, { ...first, role: "stats" });
      assert.deepEqual(
        JSON.parse((await native({ ...client, ANPA_TOKEN: tokens.kit }, "whoami")).stdout),
        elevated,
      );
      assert.deepEqual((await ok("kit", "tool-list", {})).tools, []);
      const totals = await ok("kit", "analytics", { view: "calls" });
      assert.ok(totals.rows.length > 0);
      assert.doesNotMatch(
        JSON.stringify(totals.rows),
        /username|gitUser|gitId|aiClient|aiAccount/u,
      );
      for (const principal of ["kit", "maintainer"] as const) {
        for (const query of [calls, { view: "calls", byUser: true }, { view: "users" }])
          assert.equal((await post(principal, "analytics", query)).status, 403);
      }
      await denied("kit", "analytics", { view: "storage" });
      await denied("kit", "permissions", { ...grant, role: "admin" });
      await ok("admin", "permissions", { ...grant, role: "admin" });
      assert.ok(
        (await ok("kit", "analytics", calls)).rows.some(
          (row: { name: string; username: string }) =>
            row.name === "tool-list" && row.username === first.username,
        ),
      );
      await ok("kit", "permissions", { ...grant, username: "unbound" });
      assert.equal((await ok("unbound", "whoami", {})).role, "stats");
      await ok("admin", "permissions", { ...grant, role: "member" });
      assert.deepEqual(await ok("kit", "whoami", {}), first);
      await denied("kit", "analytics", calls);
      await denied("kit", "permissions", grant);
      assert.equal((await ok("secondKit", "whoami", {})).role, "member");
      assert.equal(
        (await readFile(join(directory, "accounts.sqlite"))).includes(tokens.kit),
        false,
      );
    },
  );
  const inputPath = join(directory, "tool-input.json");
  await writeFile(inputPath, JSON.stringify(input));

  assert.deepEqual((await ok("owner", "tool-list", {})).tools, [manifest]);
  assert.deepEqual((await ok("unbound", "tool-list", {})).tools, []);
  assert.deepEqual((await ok("foreign", "tool-list", {})).tools, []);
  await denied("unbound", "tool-call", input);
  await denied("foreign", "tool-call", input);
  await denied("owner", "tool-resolve", update);
  await denied("owner", "tool-call", { ...input, ...update });
  await denied("owner", "tool-call", { ...input, inputs: { period: 0 } });
  await denied("owner", "tool-call", { ...input, inputs: { period: "current", extra: true } });
  await assert.rejects(readFile(audit), { code: "ENOENT" });

  const resolved = await native(client, "tool-resolve", report.id, report.version);
  assert.deepEqual(JSON.parse(resolved.stdout), manifest);
  const cliCall = await native(client, "tool-call", inputPath);
  assert.deepEqual(JSON.parse(cliCall.stdout), { ...report, outputs: { "row-count": 12 } });
  const tools = { id: 2, method: "tools/list" };
  const legacy = await mcp(client, [tools], false);
  assert.ok(
    !legacy[1]?.result.tools.some(({ name }: { name: string }) => name === "anpa_tool_call"),
  );
  const standalone = await mcp(client, [
    tools,
    mcpCall(3, "anpa_tool_call", input),
    mcpCall(4, "anpa_tool_index", {}),
  ]);
  assert.ok(
    standalone[1]?.result.tools.some(({ name }: { name: string }) => name === "anpa_tool_call"),
  );
  assert.deepEqual(JSON.parse(standalone[2]?.result.content[0]?.text), {
    ...report,
    outputs: { "row-count": 12 },
  });
  const indexPath = join(directory, "tools.anpa");
  await native(client, "tool-index", indexPath);
  const indexBody = {
    format: "anpa",
    schemaVersion: 1,
    kind: "tool-catalog",
    tenant: "demo",
    tools: [manifest],
  };
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert.deepEqual(index, { ...indexBody, sha256: digest(JSON.stringify(indexBody)) });
  assert.deepEqual(JSON.parse(standalone[3]?.result.content[0]?.text), index);
  assert.deepEqual((await ok("unbound", "tool-index", {})).tools, []);
  assert.deepEqual((await ok("foreign", "tool-index", {})).tools, []);
  const offline = { ANPA_URL: "http://127.0.0.1:1" };
  const fromIndex = await native(offline, "tool-resolve", report.id, report.version, indexPath);
  assert.deepEqual(JSON.parse(fromIndex.stdout), manifest);
  const tamperedIndex = join(directory, "tampered.anpa");
  await writeFile(tamperedIndex, JSON.stringify({ ...index, tenant: "altered" }));
  await assert.rejects(
    native(offline, "tool-resolve", report.id, report.version, tamperedIndex),
    /digest/u,
  );

  const workflows = [primary, secondary].map((scope) => ({
    ...scope,
    revision: "1",
    version: digest(scope.project),
    plan: normalizePlan({
      appliesWhen: "The report is available.",
      excludesWhen: "The report has not been generated.",
      steps: [`Read the report for ${scope.task}.`],
      checkpoints: ["Read the row count."],
      stopWhen: "The report is unavailable.",
      acceptance: ["row-count"],
      stepTools: [{ step: 1, tool, inputs: ["period"], outputs: ["row-count"] }],
    }),
  }));
  const gateway = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const path = request.url;
    if (path?.startsWith("/v1/anpa/tool-")) {
      const result = await fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: String(request.headers.authorization),
          "anpa-nonce": String(request.headers["anpa-nonce"]),
        },
        body,
      });
      const signature = result.headers.get("anpa-signature");
      response.writeHead(result.status, {
        "content-type": "application/json",
        ...(signature ? { "anpa-signature": signature } : {}),
      });
      response.end(Buffer.from(await result.arrayBuffer()));
      return;
    }
    const { project, task } = JSON.parse(body);
    const workflow = workflows.find((scope) => scope.project === project && scope.task === task);
    if (path !== "/v1/anpa/sync" || !workflow) {
      response.writeHead(404, { "content-type": "application/json" }).end("{}");
      return;
    }
    const { project: _project, task: _task, ...prepared } = workflow;
    const bytes = Buffer.from(
      JSON.stringify({
        catalog: buildCatalog("demo"),
        route: capabilityRoute(workflow),
        generation: "1",
        shared: true,
        shard: buildNetwork([workflow]),
        prepared,
      }),
    );
    response.writeHead(200, {
      "content-type": "application/json",
      "anpa-signature": signResponse(
        signer.privateKey,
        path,
        200,
        String(request.headers["anpa-nonce"]),
        bytes,
      ),
    });
    response.end(bytes);
  });
  context.after(() => gateway.close());
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address();
  assert.ok(address && typeof address === "object");
  const workflowClient = { ...client, ANPA_URL: `http://127.0.0.1:${address.port}` };
  const primaryPolicy = join(directory, "primary-policy.json");
  const secondaryPolicy = join(directory, "secondary-policy.json");
  const inputsPath = join(directory, "workflow-input.json");
  await writeFile(primaryPolicy, JSON.stringify({ ...primary, tools: [tool] }));
  await writeFile(secondaryPolicy, JSON.stringify({ ...secondary, tools: [tool] }));
  await writeFile(inputsPath, JSON.stringify(input.inputs));
  await writeFile(
    config,
    JSON.stringify({
      protocol: 1,
      enabled: true,
      input: "stdin-json",
      tools: [tool],
      execution: [{ ...secondary, policy: secondaryPolicy, approval: "allow" }],
    }),
  );
  await native(workflowClient, "setup", config);
  const guidance = (env: NodeJS.ProcessEnv) =>
    native(
      env,
      "run",
      secondary.project,
      secondary.task,
      "Read the report",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('host started')",
    );
  await assert.rejects(guidance({ ...workflowClient, ANPA_TOKEN: tokens.unbound }), {
    code: 1,
    stdout: "",
  });

  const first = async () => {
    const result = await native(
      workflowClient,
      "execute",
      primary.project,
      primary.task,
      primaryPolicy,
      inputsPath,
    );
    return JSON.parse(result.stdout);
  };
  const second = async () => {
    const result = await mcp(workflowClient, [
      mcpCall(2, "anpa_execute", {
        ...secondary,
        version: digest(secondary.project),
        revision: "1",
        executionInputs: input.inputs,
      }),
    ]);
    return JSON.parse(result[1]?.result.content[0]?.text).execution;
  };
  const matches = await Promise.all([first(), second()]);
  assert.deepEqual(
    matches.map(({ outputs }) => outputs),
    [{ "row-count": 12 }, { "row-count": 12 }],
  );

  const updatedRecord = await registerVersion(update.version, report.id, ["member"], 1);
  assert.deepEqual((await ok("owner", "tool-list", {})).tools, [
    manifest,
    { ...manifest, ...update },
  ]);
  assert.deepEqual((await ok("owner", "tool-index", {})).tools, [
    manifest,
    { ...manifest, ...update },
  ]);
  assert.deepEqual((await first()).outputs, { "row-count": 12 });
  assert.deepEqual((await second()).outputs, { "row-count": 12 });
  assert.deepEqual(await ok("owner", "tool-call", { ...input, ...update }), {
    ...update,
    outputs: { "row-count": 14 },
  });

  await denied("owner", "tool-call", { ...input, inputs: { period: "bad-output" } });
  const calls = async () =>
    (await readFile(audit, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const beforeRevoke = await calls();
  assert.deepEqual(beforeRevoke, [
    ...Array(6).fill(input),
    { ...input, ...update },
    { ...input, inputs: { period: "bad-output" } },
  ]);
  await rm(originalRecord);
  await denied("owner", "tool-call", input);
  await assert.rejects(first());
  await assert.rejects(guidance(workflowClient), { code: 1, stdout: "" });
  assert.deepEqual(await calls(), beforeRevoke);

  const additionalIds = Array.from({ length: 38 }, (_, index) => `supplement-${index}`);
  const additionalRecords = await Promise.all(
    additionalIds.map((id) => registerVersion(report.version, id)),
  );
  const firstIndex = await ok("owner", "tool-index", {});
  assert.equal(firstIndex.tools.length, 16);
  assert.equal(typeof firstIndex.next, "string");
  const lastIndex = join(directory, "tools-next-page.anpa");
  await native(client, "tool-index", lastIndex, "--after", firstIndex.next);
  const secondIndex = JSON.parse(await readFile(lastIndex, "utf8"));
  assert.equal(secondIndex.tools.length, 16);
  const thirdIndex = await ok("owner", "tool-index", { after: secondIndex.next });
  assert.equal(thirdIndex.tools.length, 7);
  const advertised = [...firstIndex.tools, ...secondIndex.tools, ...thirdIndex.tools].map(
    ({ id }) => id,
  );
  assert.equal(advertised.length, 39);
  assert.deepEqual(new Set(advertised), new Set([report.id, ...additionalIds]));

  const burst = await Promise.all(
    Array.from({ length: 8 }, () =>
      post("owner", "tool-call", {
        ...update,
        inputs: { period: "slow" },
      }),
    ),
  );
  const statuses = burst.map(({ status }) => status);
  await Promise.all(burst.map((response) => response.arrayBuffer()));
  assert.ok(statuses.includes(200));
  assert.ok(statuses.includes(429));
  assert.ok(statuses.every((status) => [200, 429].includes(status)));
  assert.deepEqual(await ok("owner", "tool-call", { ...input, ...update }), {
    ...update,
    outputs: { "row-count": 14 },
  });

  const access = await post("owner", "analytics", { view: "calls" });
  assert.equal(access.status, 403);
  await access.body?.cancel();
  const query = { view: "calls", kind: "tool", name: update.id, version: update.version };
  const analytics = await ok("maintainer", "analytics", query);
  assert.deepEqual((await ok("admin", "analytics", { ...query, username: "unbound" })).rows, []);
  const perUser = await ok("admin", "analytics", { ...query, byUser: true });
  assert.ok(
    perUser.rows.length > 0 &&
      perUser.rows.every((row: { username: string }) => row.username === "member"),
  );
  assert.equal(analytics.view, "calls");
  const measured = analytics.rows.filter(
    ({ kind, name, version }: { kind: string; name: string; version: string }) =>
      kind === "tool" && name === update.id && version === update.version,
  );
  const sumMetric = (key: string) =>
    measured.reduce((sum: number, row: Record<string, unknown>) => sum + Number(row[key]), 0);
  assert.equal(sumMetric("calls"), 10);
  assert.equal(sumMetric("failed"), 0);
  assert.equal(sumMetric("throttled"), statuses.filter((status) => status === 429).length);
  assert.equal(sumMetric("succeeded"), statuses.filter((status) => status === 200).length + 2);
  for (const row of measured) {
    assert.match(row.day, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok(row.elapsedMs >= 0 && row.averageMs >= 0 && row.p95Ms >= 0);
  }
  const historical = await ok("maintainer", "analytics", { ...query, version: report.version });
  assert.ok(
    historical.rows.every(({ version }: { version: string }) => version === report.version),
  );
  assert.equal(
    historical.rows.reduce((sum: number, row: { failed: number }) => sum + row.failed, 0),
    3,
  );
  assert.deepEqual((await ok("foreignMaintainer", "analytics", query)).rows, []);
  const foreignOperations = await ok("foreignMaintainer", "analytics", {
    view: "calls",
    kind: "operation",
  });
  assert.deepEqual(
    foreignOperations.rows
      .map(({ name, calls }: { name: string; calls: number }) => [name, calls])
      .sort(),
    [
      ["permissions", 1],
      ["tool-call", 1],
      ["tool-index", 1],
      ["tool-list", 1],
    ],
  );
  const missingTasks = await post("maintainer", "analytics", { view: "tasks" });
  assert.equal(missingTasks.status, 404);
  await missingTasks.body?.cancel();

  const observations: ToolCallObservation[] = [];
  const monitored = createToolLibrary(library, "1", (observation) => {
    observations.push(observation);
    if (observation.status === 200)
      return Promise.reject(new Error("Unavailable fixture reporter"));
  });
  const hidden = await registerVersion(report.version, "hidden-report", []);
  const storedRecords = [updatedRecord, hidden, ...additionalRecords];
  const compactBytes = await Promise.all(
    storedRecords.map(async (path) =>
      Buffer.byteLength(JSON.stringify(JSON.parse(await readFile(path, "utf8")))),
    ),
  );
  const storedFirst = await monitored.storage("demo", {});
  assert.ok(storedFirst.next);
  const storedSecond = await monitored.storage("demo", { after: storedFirst.next });
  assert.ok(storedSecond.next);
  const storedLast = await monitored.storage("demo", { after: storedSecond.next });
  const storedPages = [storedFirst, storedSecond, storedLast];
  assert.deepEqual(
    storedPages.map(({ toolVersions }) => toolVersions),
    [16, 16, 8],
  );
  assert.equal(
    storedPages.reduce((sum, page) => sum + page.recordBytes, 0),
    compactBytes.reduce((sum, bytes) => sum + bytes, 0),
  );
  assert.deepEqual(await monitored.storage("foreign", {}), { toolVersions: 0, recordBytes: 0 });
  await assert.rejects(monitored.storage("foreign", { after: storedFirst.next }), { status: 400 });
  assert.equal(storedLast.next, undefined);
  const apiStorage = await ok("maintainer", "analytics", { view: "storage" });
  assert.equal(apiStorage.view, "storage");
  assert.equal(apiStorage.plans, null);
  assert.deepEqual(apiStorage.tools, storedFirst);
  assert.ok(apiStorage.callMetrics.dailySeries > 0);
  assert.deepEqual(await ok("foreignMaintainer", "analytics", { view: "storage" }), {
    view: "storage",
    plans: null,
    tools: { toolVersions: 0, recordBytes: 0 },
    callMetrics: { dailySeries: foreignOperations.rows.length },
  });
  const cliStorage = await native(
    { ...client, ANPA_TOKEN: tokens.maintainer },
    "analytics",
    "storage",
  );
  assert.deepEqual(JSON.parse(cliStorage.stdout), apiStorage);

  const actor = { tenant: "demo", user: "member", role: "owner" };
  const valid = { ...update, inputs: input.inputs };
  await monitored.run("tool-resolve", actor, update);
  await assert.rejects(monitored.run("tool-call", { ...actor, user: "unbound" }, valid), {
    status: 404,
  });
  await assert.rejects(monitored.run("tool-call", actor, input), { status: 404 });
  await assert.rejects(monitored.run("tool-call", actor, { ...valid, inputs: {} }), {
    status: 400,
  });
  await assert.rejects(
    monitored.run("tool-call", actor, { ...valid, inputs: { period: "bad-output" } }),
    { status: 422 },
  );
  const execution = await Promise.allSettled([
    monitored.run("tool-call", actor, { ...valid, inputs: { period: "slow" } }),
    monitored.run("tool-call", actor, { ...valid, inputs: { period: "slow" } }),
  ]);
  assert.equal(execution.filter(({ status }) => status === "fulfilled").length, 1);
  assert.deepEqual(
    observations.map(({ status }) => status),
    [400, 422, 429, 200],
  );
  for (const { elapsedMs, ...observation } of observations) {
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
    assert.deepEqual(observation, {
      tenant: actor.tenant,
      username: actor.user,
      kind: "tool",
      name: update.id,
      version: update.version,
      status: observation.status,
    });
  }

  const future = { id: update.id, version: "2.0.0" };
  await registerVersion(future.version, future.id, ["member"], 2);
  await assert.rejects(monitored.run("tool-resolve", actor, future), { status: 409 });
  await assert.rejects(monitored.run("tool-call", actor, { ...future, inputs: input.inputs }), {
    status: 409,
  });
  assert.deepEqual(await monitored.run("tool-resolve", actor, update), { ...manifest, ...update });
  const inventoryWithFutureVersion = await monitored.storage("demo", { after: storedSecond.next });
  assert.deepEqual(inventoryWithFutureVersion, storedLast);
});
