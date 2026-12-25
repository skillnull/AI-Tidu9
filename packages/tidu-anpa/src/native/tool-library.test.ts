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
import { hostLinkGraceMs, openAccounts } from "./accounts.js";
import { buildCatalog, buildNetwork, capabilityRoute } from "./network.js";
import { digest, normalizePlan } from "./plan.js";
import { signResponse } from "./signature.js";
import { createToolLibrary, type ToolCallObservation } from "./tool-library.js";

process.env.ANPA_CLIENT_AGENT = "off";
process.env.ANPA_HOST_LINK_WATCH = "off";
process.env.ANPA_CLIENT_AGENT_LOGIN = "off";
const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const exec = promisify(execFile);

const native = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  exec(process.execPath, [cli, "native", ...args], {
    env: { ANPA_HOST_LINK_WATCH: "off", ANPA_CLIENT_AGENT: "off", ...env },
  });

const mcp = async (
  env: NodeJS.ProcessEnv,
  frames: { id: number; method: string; params?: Record<string, unknown> }[],
  enableTools = true,
  clientName?: string,
) => {
  const execution = native(env, "mcp", ...(enableTools ? ["--tools"] : []));
  const messages = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        ...(clientName ? { clientInfo: { name: clientName, version: "1.0.0" } } : {}),
      },
    },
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
  const proposals = join(directory, "candidates");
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
    reviewer: "tool-library-reviewer-fixture",
    foreignReviewer: "tool-library-foreign-reviewer-fixture",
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
      [digest(tokens.reviewer)]: { tenant: "demo", user: "reviewer", role: "reviewer" },
      [digest(tokens.foreignReviewer)]: { tenant: "foreign", user: "reviewer", role: "reviewer" },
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
    overrides: Record<string, unknown> = {},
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
        ...overrides,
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
const report = call.inputs['report-id'];
const count = report ? { east: 7, south: 13 }[report] : call.inputs.period === 'bad-output' ? 'invalid' : call.version === '1.2.3' ? 12 : 14;
const output = () => process.stdout.write(JSON.stringify({'row-count': count}));
if (call.inputs.period === 'slow') setTimeout(output, 300);
else output();
`,
    { mode: 0o700 },
  );

  await mkdir(proposals, { mode: 0o700 });
  const server = spawn(process.execPath, [cli, "serve", "--port", "0"], {
    env: {
      ANPA_TOOL_LIBRARY_DIR: library,
      ANPA_TOOL_CANDIDATES_DIR: proposals,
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
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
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
    "the authenticated network entry points at the hosted tool catalog",
    async () => {
      const anonymous = await fetch(`${origin}/v1/anpa/network-entry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(anonymous.status, 401);
      const root = await ok("owner", "network-entry", {});
      assert.equal(root.kind, "network-entry");
      assert.equal(root.tenant, "demo");
      assert.deepEqual(root.catalogs, ["tool-index"]);
      assert.deepEqual(JSON.parse((await native(client, "network-entry")).stdout), root);
      assert.equal((await ok("foreign", "network-entry", {})).tenant, "foreign");
      assert.equal((await post("owner", "network-entry", { tenant: "foreign" })).status, 400);
      const index = await ok("owner", "tool-index", {});
      assert.equal(index.kind, "tool-catalog");
      assert.doesNotMatch(JSON.stringify(index), /executable|members|pending_review/u);
    },
  );
  await context.test(
    "registration, grants and user reports are scoped to authenticated accounts",
    async () => {
      const first = await ok("kit", "register", {});
      assert.match(first.username, /^anpa-[a-f0-9]{32}$/u);
      assert.deepEqual(first, { tenant: "demo", username: first.username, role: "member" });
      assert.deepEqual(await ok("kit", "register", {}), first);
      assert.equal(
        (await ok("kit", "gitlab-hint", { origin: "https://gitlab.example", username: "wuxu" }))
          .status,
        "updated",
      );
      const registeredAccess = await ok("admin", "dashboard", {
        section: "user-access",
        username: first.username,
      });
      assert.equal(registeredAccess.linkStatus, "pending");
      assert.equal(registeredAccess.diagnosis, "pending");
      assert.deepEqual(registeredAccess.links, []);
      const pendingLink = await ok("kit", "host-link", {
        hosts: [{ host: "cursor", status: "failed" }],
      });
      assert.equal(pendingLink.linked, false);
      assert.equal(pendingLink.repair, true);
      assert.equal(pendingLink.diagnosis, "unlinked");
      const unlinkedAccess = await ok("admin", "dashboard", {
        section: "user-access",
        username: first.username,
      });
      assert.equal(unlinkedAccess.linkStatus, "pending");
      assert.equal(unlinkedAccess.diagnosis, "unlinked");
      assert.deepEqual(unlinkedAccess.links, [
        { host: "cursor", status: "failed", reportedAt: pendingLink.reportedAt },
      ]);
      const repairedLink = await ok("kit", "host-link", {
        hosts: [{ host: "cursor", status: "connected" }],
      });
      assert.equal(repairedLink.linked, true);
      assert.equal(repairedLink.repair, false);
      assert.equal(repairedLink.diagnosis, "linked");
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
  const expectHostOnly = async (env: NodeJS.ProcessEnv) => {
    const result = await native(
      env,
      "run",
      secondary.project,
      secondary.task,
      "Read the report",
      "--",
      process.execPath,
      "-e",
      "if (process.env.ANPA_TOKEN || process.env.ANPA_RESULT_FILE) throw Error(); process.stdin.pipe(process.stdout)",
    );
    assert.deepEqual(JSON.parse(result.stdout), {
      goal: "Read the report",
      revision: "0",
      version: null,
      plan: null,
    });
    assert.match(result.stderr, /"hostFallback":\{"status":"continue_in_host"/u);
    assert.doesNotMatch(result.stderr, /"deliveredVersion"/u);
  };
  await expectHostOnly({ ...workflowClient, ANPA_TOKEN: tokens.unbound });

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
  await expectHostOnly(workflowClient);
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
      ["network-entry", 1],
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

  await context.test(
    "authorized clients discover and dispatch a capability without knowing its adapter",
    async () => {
      const capability = "report.read";
      const dispatch = { capability };
      const preferred = "report-reader";
      const alternative = "report-reader-replica";
      const version = report.version;
      const publish = (id: string, overrides: Record<string, unknown> = {}, release = version) =>
        registerVersion(release, id, ["member"], 1, { dispatch, ...overrides });
      const request = { capability, inputs: input.inputs };
      const preferredResult = { id: preferred, version, outputs: { "row-count": 12 } };
      const alternativeResult = { ...preferredResult, id: alternative };

      await publish(alternative);
      await publish(preferred);
      // This fixture's shard precedes both server versions in inventory order.
      await publish("host-report-inspector", {
        dispatch: { capability, priority: 0, targetInput: null },
        execution: "host",
        executable: undefined,
        inputs: {},
        outputs: { supported: "boolean" },
      });
      await publish("unrelated-reader", { dispatch: { capability: "other.read", priority: -1 } });
      const visible = [];
      let after: string | undefined;
      do {
        const page = await ok("owner", "tool-capabilities", after ? { after } : {});
        visible.push(...page.capabilities);
        after = page.next;
      } while (after);
      const contract = {
        capability,
        description: manifest.description,
        inputs: manifest.inputs,
        outputs: manifest.outputs,
      };
      assert.ok(visible.length > 0);
      for (const entry of visible) assert.deepEqual(entry, contract);
      assert.deepEqual((await ok("unbound", "tool-capabilities", {})).capabilities, []);
      assert.deepEqual(await ok("foreign", "tool-capabilities", {}), { capabilities: [] });
      for (const member of ["unbound", "foreign"] as const) {
        const response = await post(member, "tool-dispatch", request);
        assert.equal(response.status, 404);
        await response.body?.cancel();
      }

      assert.deepEqual(await ok("owner", "tool-dispatch", request), preferredResult);
      const newer = "1.2.10";
      const newerRecord = await publish(preferred, {}, newer);
      assert.deepEqual(await ok("owner", "tool-dispatch", request), {
        id: preferred,
        version: newer,
        outputs: { "row-count": 14 },
      });
      await rm(newerRecord);
      await publish(alternative, { dispatch: { capability, priority: 0 } });
      assert.deepEqual(await ok("owner", "tool-dispatch", request), alternativeResult);
      await publish(alternative);

      const replies = await mcp(
        client,
        [tools, mcpCall(3, "anpa_tool_dispatch", request)],
        true,
        "unlisted-consumer",
      );
      assert.match(replies[0]?.result.instructions, /anpa_tool_capabilities/u);
      assert.match(
        replies[0]?.result.instructions,
        /ask a focused question if the target is missing or ambiguous/iu,
      );
      assert.match(replies[0]?.result.instructions, /independently of CodePlans/u);
      assert.ok(
        replies[1]?.result.tools.some(
          ({ name }: { name: string }) => name === "anpa_tool_dispatch",
        ),
      );
      assert.deepEqual(JSON.parse(replies[2]?.result.content[0]?.text), preferredResult);

      await publish(preferred, { executable: join(directory, "missing-adapter") });
      const dispatchPath = join(directory, "dispatch-input.json");
      await writeFile(dispatchPath, JSON.stringify(request));
      const fallback = await native(client, "tool-dispatch", dispatchPath);
      assert.deepEqual(JSON.parse(fallback.stdout), alternativeResult);
      const pinned = await post("owner", "tool-call", {
        id: preferred,
        version,
        inputs: input.inputs,
      });
      assert.equal(pinned.status, 422);
      await pinned.body?.cancel();

      await publish(preferred);
      const auditBefore = (await readFile(audit, "utf8")).length;
      const failed = await post("owner", "tool-dispatch", {
        capability,
        inputs: { period: "bad-output" },
      });
      assert.equal(failed.status, 422);
      await failed.body?.cancel();
      const attempted = (await readFile(audit, "utf8"))
        .slice(auditBefore)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id);
      assert.deepEqual(attempted, [preferred]);

      await publish(alternative, { outputs: { count: "integer" } });
      const conflict = await post("owner", "tool-dispatch", request);
      assert.equal(conflict.status, 409);
      await conflict.body?.cancel();
      const invalidRelease = await post("owner", "tool-dispatch", {
        ...request,
        capability: "other.read",
      });
      assert.equal(invalidRelease.status, 409);
      await invalidRelease.body?.cancel();
    },
  );

  await context.test(
    "host routing preserves conversation and binds the selected resource",
    async () => {
      const capability = "reports.count";
      const id = "scoped-report-reader";
      await registerVersion(report.version, id, ["member"], 1, {
        inputs: { "report-id": "string" },
        dispatch: { capability, targetInput: "report-id" },
      });
      await registerVersion(report.version, "legacy-report-reader", ["member"], 1, {
        inputs: { "report-id": "string" },
        dispatch: { capability, priority: 0 },
      });
      const before = await readFile(audit, "utf8");
      const request = { kind: "tool", local: "missing", capability };
      const noRoute = { status: "continue_in_host" };
      const clarification = { status: "clarification_required", field: "target" };
      assert.deepEqual(await ok("owner", "route", { text: "帮我读报表" }), noRoute);
      assert.deepEqual(
        await ok("owner", "route", { kind: "conversation", text: "帮我读报表" }),
        noRoute,
      );
      assert.deepEqual(await ok("owner", "route", { ...request, local: "available" }), {
        status: "use_local",
      });
      assert.deepEqual(await ok("owner", "route", { ...request, local: "denied" }), {
        status: "authorization_denied",
      });
      assert.deepEqual(await ok("owner", "route", { ...request, local: "unknown" }), noRoute);
      assert.deepEqual(await ok("owner", "route", request), clarification);
      assert.deepEqual(
        await ok("owner", "route", { ...request, inputs: { "report-id": "east" } }),
        clarification,
      );
      assert.deepEqual(await ok("unbound", "route", { ...request, target: "east" }), noRoute);
      assert.deepEqual(
        await ok("owner", "route", { kind: "workflow", ...primary, target: "east" }),
        noRoute,
      );
      const conflict = await post("owner", "route", {
        ...request,
        target: "east",
        inputs: { "report-id": "south" },
      });
      assert.equal(conflict.status, 400);
      await conflict.body?.cancel();
      assert.equal(await readFile(audit, "utf8"), before);

      const response = (count: number) => ({
        status: "tool_executed",
        id,
        version: report.version,
        outputs: { "row-count": count },
      });
      assert.deepEqual(await ok("owner", "route", { ...request, target: "east" }), response(7));
      const routePath = join(directory, "selected-report.json");
      await writeFile(routePath, JSON.stringify({ ...request, target: "south" }));
      assert.deepEqual(JSON.parse((await native(client, "route", routePath)).stdout), response(13));
      const decisions = (await readFile(audit, "utf8"))
        .slice(before.length)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).inputs["report-id"]);
      assert.deepEqual(decisions, ["east", "south"]);

      const targetless = "fixture-count";
      await registerVersion(report.version, targetless, ["member"], 1, {
        inputs: {},
        dispatch: { capability: targetless, targetInput: null },
      });
      assert.deepEqual(await ok("owner", "route", { ...request, capability: targetless }), {
        ...response(12),
        id: targetless,
      });

      const rich = "resource-report-reader";
      await registerVersion(report.version, rich, ["member"], 1, {
        inputs: { "report-id": "string", references: "array" },
        dispatch: { capability: rich, targetInput: "report-id", resourcesInput: "references" },
      });
      const resources = [
        { type: "report", ref: "east", role: "target" },
        { type: "screenshot", ref: "image-1", role: "reference" },
        { type: "requirement", ref: "issue-2", role: "reference" },
        { type: "design", ref: "design-3", role: "reference" },
        { type: "api", ref: "contract-4", role: "reference" },
      ];
      const start = (await readFile(audit, "utf8")).length;
      assert.deepEqual(await ok("owner", "route", { resources }), noRoute);
      assert.deepEqual(await ok("owner", "route", { ...request, capability: rich, resources }), {
        ...response(7),
        id: rich,
      });
      const bound = JSON.parse((await readFile(audit, "utf8")).slice(start));
      assert.deepEqual(bound.inputs, { "report-id": "east", references: resources });
    },
  );

  await context.test(
    "published host tools hand off an authorized capability without executing",
    async () => {
      const identity = { id: "host-inspector", version: "1.0.0" };
      const capability = "host.inspect";
      const inputs = { target: "string", references: "array" };
      const outputs = { found: "boolean" };
      const dispatch = { capability, targetInput: "target", resourcesInput: "references" };
      await registerVersion(identity.version, identity.id, ["member"], 1, {
        description: "Inspect an item in the authorized host.",
        inputs,
        outputs,
        execution: "host",
        executable: undefined,
        dispatch,
      });
      const handoff = {
        status: "continue_in_host",
        reason: "host_execution",
        retry: false,
        capability,
        ...identity,
      };
      const request = {
        capability,
        inputs: { target: "fixture-record", references: [] },
      };
      const before = await readFile(audit, "utf8");
      assert.deepEqual(await ok("owner", "tool-dispatch", request), handoff);
      const hostHits = await ok("admin", "dashboard", {
        section: "item-hits",
        kind: "tool",
        name: identity.id,
        version: identity.version,
      });
      assert.ok(
        hostHits.entries.some(
          (entry: { username: string; uses: number; lastCallAt: number | null }) =>
            entry.username === "member" && entry.uses > 0 && typeof entry.lastCallAt === "number",
        ),
      );
      const replies = await mcp(client, [mcpCall(2, "anpa_tool_dispatch", request)]);
      assert.deepEqual(replies[1]?.result.structuredContent, { hostFallback: handoff });
      assert.equal(replies[1]?.result.isError, undefined);
      const route = { capability, kind: "tool", local: "missing" };
      const resources = [{ ref: "fixture-record", type: "record", role: "target" }];
      assert.deepEqual(await ok("owner", "route", { ...route, resources }), handoff);
      assert.deepEqual(await ok("owner", "route", route), {
        status: "clarification_required",
        field: "target",
      });
      assert.deepEqual(await ok("unbound", "route", { ...route, resources }), {
        status: "continue_in_host",
      });
      for (const [member, action, args, status] of [
        ["unbound", "tool-dispatch", request, 404],
        ["foreign", "tool-dispatch", request, 404],
        ["owner", "tool-dispatch", { ...request, inputs: { target: "fixture-record" } }, 400],
        ["owner", "route", { ...route, resources: [{ ...resources[0], role: "unknown" }] }, 400],
        ["owner", "route", { ...route, resources, inputs: { references: [] } }, 400],
        ["owner", "tool-call", { ...identity, inputs: request.inputs }, 409],
      ] as const) {
        const response = await post(member, action, args);
        assert.equal(response.status, status);
        await response.body?.cancel();
      }
      assert.equal(await readFile(audit, "utf8"), before);
    },
  );

  await context.test(
    "a completed observation independently captures tool and capability candidates",
    async () => {
      const action = {
        operation: "design.compare",
        readOnly: true,
        inputs: { references: "array" },
        outputs: { differences: "integer" },
        targetInput: null,
        resourcesInput: "references",
      };
      const event = {
        eventId: "design-verified",
        evidenceRef: "design-receipt",
        outcome: "passed",
        consent: true,
        tools: { actions: [action] },
      };
      const none = { status: "skipped" };
      assert.deepEqual(await ok("owner", "observe", { ...event, consent: false }), {
        tools: none,
        workflow: none,
      });
      assert.deepEqual(await ok("owner", "tool-candidates", {}), { candidates: [] });
      const captured = await ok("owner", "observe", event);
      assert.deepEqual(captured.workflow, none);
      assert.equal(captured.tools.status, "captured");
      const [id] = captured.tools.ids;
      assert.match(id, /^[0-9a-f]{64}$/u);
      assert.deepEqual(await ok("owner", "observe", event), captured);
      let reviewed: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const listed = await ok("owner", "tool-candidates", {});
        reviewed = listed.candidates.find((entry: { id: string }) => entry.id === id);
        if (reviewed?.status === "reviewed") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(reviewed?.status, "reviewed");
      assert.equal(
        reviewed && typeof reviewed.review === "object" && reviewed.review !== null
          ? (reviewed.review as { decision?: unknown }).decision
          : undefined,
        "approved",
      );
      assert.deepEqual(await ok("reviewer", "tool-candidate-next", {}), { status: "idle" });
      const ownerReview = await post("owner", "tool-candidate-review", {
        id,
        member: "member",
        decision: "approved",
        evidenceRef: "independent-design-check",
      });
      assert.equal(ownerReview.status, 403);
      await ownerReview.body?.cancel();
      assert.deepEqual(await ok("unbound", "tool-candidates", {}), { candidates: [] });
      const call = await post("owner", "tool-dispatch", {
        capability: action.operation,
        inputs: {},
      });
      assert.equal(call.status, 404);
      await call.body?.cancel();
    },
  );

  await context.test(
    "the administrator dashboard isolates tenant inventory and honors current account grants",
    async () => {
      const foreignTool = "foreign-tool";
      const location = join(library, "foreign", digest(foreignTool).slice(0, 2), foreignTool);
      await mkdir(location, { recursive: true, mode: 0o700 });
      await writeFile(
        join(location, `${report.version}.json`),
        JSON.stringify({
          ...manifest,
          id: foreignTool,
          executable: adapter,
          readOnly: true,
          members: ["member"],
        }),
        { mode: 0o600 },
      );
      const foreign = await ok("foreign", "observe", {
        eventId: "foreign-task-verified",
        evidenceRef: "foreign-private-evidence",
        outcome: "passed",
        consent: true,
        tools: {
          actions: [
            {
              operation: "foreign.lookup",
              readOnly: true,
              inputs: {},
              outputs: { count: "integer" },
            },
          ],
        },
      });
      assert.equal(foreign.tools.status, "captured");

      const htmlResponse = await fetch(`${origin}/v1/anpa/dashboard`);
      assert.equal(htmlResponse.status, 200);
      assert.match(htmlResponse.headers.get("content-type") ?? "", /^text\/html; charset=utf-8$/u);
      assert.equal(htmlResponse.headers.get("cache-control"), "no-store");
      assert.equal(htmlResponse.headers.get("referrer-policy"), "no-referrer");
      assert.match(
        htmlResponse.headers.get("content-security-policy") ?? "",
        /frame-ancestors 'none'/u,
      );
      const html = await htmlResponse.text();
      assert.match(html, /ANPA 账号/u);
      assert.match(html, /id="login"[^>]*hidden/u);
      assert.match(html, /href="\/v1\/anpa\/dashboard\.css\?v=[a-f0-9]{12}"/u);
      assert.match(html, /src="\/v1\/anpa\/dashboard\.js\?v=[a-f0-9]{12}"/u);
      assert.doesNotMatch(html, /账号凭据/u);
      assert.doesNotMatch(html, /type="password"/u);
      assert.doesNotMatch(html, /管理员令牌/u);
      assert.doesNotMatch(html, /<style>/u);
      assert.match(
        html,
        /<script src="\/v1\/anpa\/dashboard\.js\?v=[a-f0-9]{12}" defer><\/script>/u,
      );
      assert.ok(html.length < 2_000);
      assert.doesNotMatch(html, /id="tenant"/u);
      const styleResponse = await fetch(`${origin}/v1/anpa/dashboard.css?v=current`);
      assert.equal(styleResponse.status, 200);
      assert.match(styleResponse.headers.get("content-type") ?? "", /^text\/css; charset=utf-8$/u);
      const styles = await styleResponse.text();
      assert.match(styles, /color-scheme: dark/u);
      assert.match(
        styles,
        /\.record-table \.col-fit \{ width: 1%; white-space: nowrap; overflow-wrap: normal; \}/u,
      );
      assert.match(styles, /\.record-table \.col-text \{ min-width: 18rem; \}/u);
      assert.match(styles, /\.record-table \.row-actions \{ flex-wrap: nowrap; \}/u);
      assert.doesNotMatch(styles, /table-layout: fixed/u);
      const scriptResponse = await fetch(`${origin}/v1/anpa/dashboard.js`);
      assert.equal(scriptResponse.status, 200);
      assert.match(
        scriptResponse.headers.get("content-type") ?? "",
        /^text\/javascript; charset=utf-8$/u,
      );
      const script = await scriptResponse.text();
      assert.match(script, /viewerAdmin\s*\?\s*\[\{ section: "plans" \}/u);
      assert.match(script, /candidatesData !== undefined && !candidates/u);
      assert.match(script, /按用户查看任务/u);
      assert.match(script, /命中明细/u);
      assert.match(script, /宿主接入/u);
      assert.match(script, /user-access/u);
      assert.match(script, /access-expand/u);
      assert.match(script, /未回传/u);
      assert.match(script, /supportedHosts/u);
      assert.match(script, /使用次数/u);
      assert.match(script, /调用者/u);
      assert.match(script, /同一工具只显示一行/u);
      assert.match(script, /function columnClass\(label\)/u);
      assert.match(script, /"关键步骤"/u);
      assert.match(script, /使用时间（北京时间）/u);
      assert.match(script, /最近使用（北京时间）/u);
      assert.match(script, /最近活动（北京时间）/u);
      assert.match(script, /最近完成（北京时间）/u);
      assert.match(script, /说明 \/ 提交账号/u);
      assert.doesNotMatch(script, /（UTC）/u);
      assert.doesNotMatch(script, /累计耗时|平均耗时|P95 耗时|总耗时/u);
      assert.match(script, /gitLabAccount\(entry\.gitLab, entry\.gitLabHint, true\)/u);
      assert.match(script, /未回传任务内容/u);
      assert.doesNotMatch(script, /本机识别 · 待核实/u);
      assert.match(script, /当前阶段与卡点/u);
      assert.match(script, /上一页/u);
      assert.match(script, /下一页/u);
      assert.doesNotMatch(html, /foreign\.lookup|foreign-tool|anpa_kit_|design-receipt/u);
      assert.doesNotMatch(script, /foreign\.lookup|foreign-tool|anpa_kit_|design-receipt/u);

      const anonymous = await fetch(`${origin}/v1/anpa/dashboard`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(anonymous.status, 401);
      await anonymous.body?.cancel();
      const namedLogin = (username: string, headers: Record<string, string> = {}) =>
        fetch(`${origin}/v1/anpa/dashboard`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anpa-dashboard-session": "create",
            ...headers,
          },
          body: JSON.stringify({ username }),
        });
      const memberLogin = await namedLogin("member");
      assert.equal(memberLogin.status, 200);
      const memberTicket = memberLogin.headers.get("anpa-dashboard-session");
      const memberCookie = memberLogin.headers.get("set-cookie");
      assert.ok(memberTicket && memberCookie);
      const memberView = (await memberLogin.json()) as {
        account: { role: string; username: string };
        apiCalls?: unknown;
      };
      assert.equal(memberView.account.username, "member");
      assert.notEqual(memberView.account.role, "admin");
      assert.equal(memberView.apiCalls, undefined);
      const memberSession = await fetch(`${origin}/v1/anpa/dashboard`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anpa-dashboard-session": memberTicket,
          cookie: memberCookie.split(";")[0] ?? "",
        },
        body: "{}",
      });
      assert.equal(memberSession.status, 200);
      assert.equal(
        ((await memberSession.json()) as { account: { username: string } }).account.username,
        "member",
      );
      const unknownLogin = await namedLogin("missing-account");
      assert.equal(unknownLogin.status, 401);
      await unknownLogin.body?.cancel();
      const reviewerLogin = await namedLogin("reviewer");
      assert.equal(reviewerLogin.status, 403);
      await reviewerLogin.body?.cancel();
      const adminLogin = await namedLogin("admin");
      assert.equal(adminLogin.status, 200);
      assert.equal(
        ((await adminLogin.json()) as { account: { role: string } }).account.role,
        "admin",
      );
      for (const actor of ["kit", "owner", "unbound"] as const) {
        const response = await post(actor, "dashboard", {});
        assert.equal(response.status, 200);
        const view = (await response.json()) as {
          account: { role: string };
          apiCalls?: unknown;
          tasks?: unknown;
          toolCandidates?: unknown;
        };
        assert.notEqual(view.account.role, "admin");
        assert.equal(view.apiCalls, undefined);
        assert.equal(view.tasks, undefined);
        assert.equal(view.toolCandidates, undefined);
      }
      const memberTools = await post("owner", "dashboard", { section: "tools" });
      assert.equal(memberTools.status, 200);
      await memberTools.body?.cancel();
      const hidden = await post("owner", "dashboard", { section: "candidates" });
      assert.equal(hidden.status, 403);
      await hidden.body?.cancel();
      const mismatch = await post("owner", "dashboard", { username: "admin" });
      assert.equal(mismatch.status, 401);
      await mismatch.body?.cancel();
      const signedIn = await post("owner", "dashboard", { username: "member" });
      assert.equal(signedIn.status, 200);
      assert.equal((await signedIn.json()).account.username, "member");
      const hiddenDrafts = await post("owner", "dashboard", { section: "plan-drafts" });
      assert.equal(hiddenDrafts.status, 403);
      await hiddenDrafts.body?.cancel();
      for (const actor of ["reviewer", "maintainer", "foreignReviewer"] as const) {
        const response = await post(actor, "dashboard", {});
        assert.equal(response.status, 403);
        await response.body?.cancel();
      }
      const override = await post("admin", "dashboard", { tenant: "foreign" });
      assert.equal(override.status, 400);
      await override.body?.cancel();

      const own = await ok("admin", "dashboard", {});
      assert.equal(own.tenant, "demo");
      assert.equal(own.account.role, "admin");
      assert.equal(own.account.summary.byRole.stats, 1);
      assert.equal(own.toolCandidates.summary.approved, 1);
      assert.equal(own.toolCandidates.summary.candidates[0]?.operation, "design.compare");
      assert.equal(own.toolCandidates.summary.candidates[0]?.gitUser, null);
      assert.ok(own.publishedTools.summary.total > 0);
      assert.ok(own.publishedTools.summary.tools.length > 0);
      assert.ok(
        own.publishedTools.summary.tools.every(
          (tool: { uses: number; publishedAt: number | null }) =>
            Number.isSafeInteger(tool.uses) && typeof tool.publishedAt === "number",
        ),
      );
      const memberAccess = await ok("admin", "dashboard", {
        section: "user-access",
        username: "member",
      });
      assert.equal(memberAccess.username, "member");
      assert.ok(
        memberAccess.operations.some(
          (entry: { name: string; succeeded: number; lastCallAt: number | null }) =>
            entry.succeeded > 0 && typeof entry.lastCallAt === "number",
        ),
      );
      assert.equal(Array.isArray(memberAccess.hosts), true);
      assert.equal(Array.isArray(memberAccess.links), true);
      const hiddenAccess = await post("owner", "dashboard", {
        section: "user-access",
        username: "member",
      });
      assert.equal(hiddenAccess.status, 403);
      await hiddenAccess.body?.cancel();
      const ownerHits = await ok("admin", "dashboard", {
        section: "user-hits",
        username: "member",
      });
      assert.ok(
        ownerHits.entries.some(
          (entry: { kind: string; uses: number; lastCallAt: number | null }) =>
            entry.kind === "tool" && entry.uses > 0 && typeof entry.lastCallAt === "number",
        ),
      );
      const usedTool = ownerHits.entries.find(
        (entry: { kind: string; uses: number; name: string; version: string }) =>
          entry.kind === "tool" && entry.uses > 0,
      );
      assert.ok(usedTool);
      const itemHits = await ok("admin", "dashboard", {
        section: "item-hits",
        kind: "tool",
        name: usedTool.name,
        version: usedTool.version,
      });
      assert.ok(
        itemHits.entries.some(
          (entry: { username: string; uses: number; lastCallAt: number | null }) =>
            entry.username === "member" && entry.uses > 0 && typeof entry.lastCallAt === "number",
        ),
      );
      assert.equal(
        own.publishedTools.summary.truncated,
        own.publishedTools.summary.total > own.publishedTools.summary.tools.length,
      );
      assert.deepEqual((await ok("admin", "tool-list", {})).tools, []);
      assert.doesNotMatch(
        JSON.stringify(own),
        /foreign\.lookup|foreign-tool|private-evidence|design-receipt|independent-design-check|token_hash|executable/,
      );
      const inventory = await ok("admin", "dashboard", { section: "tools" });
      assert.equal(inventory.entries.length, 16);
      assert.equal(typeof inventory.next, "string");
      const seen = new Set<string>();
      let toolsPage = inventory;
      for (;;) {
        for (const { id, version } of toolsPage.entries) seen.add(`${id}@${version}`);
        if (toolsPage.next === undefined) break;
        const cursor = toolsPage.next;
        toolsPage = await ok("admin", "dashboard", { section: "tools", after: cursor });
        assert.notEqual(toolsPage.next, cursor);
      }
      assert.equal(seen.size, own.publishedTools.summary.total);
      assert.ok(seen.has(`hidden-report@${report.version}`));
      assert.ok(!seen.has(`${foreignTool}@${report.version}`));
      const families = await ok("admin", "dashboard", { section: "tool-families" });
      const expectedIds = new Set([...seen].map((version) => version.split("@")[0]));
      const listedIds: string[] = [];
      for (let page = families; ; ) {
        listedIds.push(...page.entries.map(({ id }: { id: string }) => id));
        if (page.next === undefined) break;
        page = await ok("admin", "dashboard", { section: "tool-families", after: page.next });
      }
      assert.deepEqual(listedIds, [...expectedIds].sort());
      const openCandidates = await ok("admin", "dashboard", { section: "candidates" });
      assert.ok(
        openCandidates.entries.every(
          (entry: { operation: string; capability: string; published?: boolean }) =>
            entry.published !== true &&
            !expectedIds.has(entry.operation) &&
            !expectedIds.has(entry.capability),
        ),
      );
      const capabilities = await ok("admin", "dashboard", { section: "capabilities" });
      const listedCapabilities = capabilities.entries.map(
        ({ capability }: { capability: string }) => capability,
      );
      assert.ok(listedCapabilities.includes("report.read"));
      assert.equal(new Set(listedCapabilities).size, listedCapabilities.length);
      assert.ok(!listedCapabilities.includes("foreign.lookup"));
      const crossed = await post("otherAdmin", "dashboard", {
        section: "tools",
        after: inventory.next,
      });
      assert.equal(crossed.status, 400);
      await crossed.body?.cancel();
      const memberInventory = await post("owner", "dashboard", { section: "tools" });
      assert.equal(memberInventory.status, 200);
      await memberInventory.body?.cancel();
      const dashboard = (token: string) =>
        exec(process.execPath, [cli, "dashboard", "--all"], {
          env: { ...client, ANPA_TOKEN: token },
        });
      const { stdout } = await dashboard(tokens.admin);
      assert.match(stdout, /^ANPA 管理看板$/mu);
      assert.match(stdout, /工具候选与复核[\s\S]*\| 复核通过\s*\|/u);
      const candidateHeaders = stdout.split("\n").find((line) => /\| 提交账号\s*\|/u.test(line));
      assert.match(candidateHeaders ?? "", /\| Git 用户名\s*\|/u);
      assert.match(stdout, /\| 用户名\s*\| 角色\s*\|/u);
      assert.doesNotMatch(stdout, /"approved":/u);
      assert.match(stdout, /团队桌面能力\s+未启用/u);
      assert.doesNotMatch(stdout, /private-evidence|token_hash|foreign-tool/u);
      await assert.rejects(dashboard(tokens.owner), {
        stdout: "",
        stderr: /仅 ANPA 管理员可查看团队看板/u,
      });
      await assert.rejects(dashboard("fixture-unrecognized-token"), {
        stdout: "",
        stderr: /令牌无效或已撤销/u,
      });
      const other = await ok("otherAdmin", "dashboard", {});
      assert.equal(other.tenant, "foreign");
      assert.equal(other.toolCandidates.summary.total, 1);
      assert.equal(other.toolCandidates.summary.candidates[0]?.operation, "foreign.lookup");
      assert.deepEqual(other.publishedTools.summary.tools, [
        {
          ...manifest,
          id: foreignTool,
          execution: "server",
          uses: 0,
          lastCallAt: null,
          publishedAt: other.publishedTools.summary.tools[0]?.publishedAt,
          usageScope: { kind: "tool", name: foreignTool, version: report.version },
        },
      ]);
      assert.doesNotMatch(JSON.stringify(other), /design\.compare|foreign-private-evidence/);

      const { username } = await ok("kit", "whoami", {});
      const deniedUsers = await post("kit", "users", {});
      assert.equal(deniedUsers.status, 403);
      await deniedUsers.body?.cancel();
      const roster = await ok("admin", "users", {});
      assert.equal(roster.tenant, "demo");
      assert.ok(
        roster.members.some(
          (member: { username: string; role: string }) =>
            member.username === username && member.role === "member",
        ),
      );
      assert.ok(
        roster.members.every((member: { username: string }) => member.username !== "otherAdmin"),
      );
      await ok("admin", "permissions", { username, role: "admin" });
      assert.equal((await ok("kit", "dashboard", {})).tenant, "demo");
      await ok("admin", "permissions", { username, role: "member" });
      const demoted = await ok("kit", "dashboard", {});
      assert.equal(demoted.account.role, "member");
      assert.equal(demoted.apiCalls, undefined);
      assert.equal(demoted.tasks, undefined);
      assert.equal(demoted.toolCandidates, undefined);
    },
  );

  await context.test(
    "host routing keeps local abilities after the ANPA service stops",
    async () => {
      server.kill();
      await stopped;
      const path = join(directory, "outage-action.json");
      const tool = { kind: "tool", capability: "reports.count", target: "east" };
      const route = async (input: unknown, env = client) => {
        await writeFile(path, JSON.stringify(input));
        return JSON.parse((await native(env, "route", path)).stdout);
      };
      assert.deepEqual(await route({ kind: "conversation" }), { status: "continue_in_host" });
      assert.deepEqual(await route({ ...tool, local: "available" }), { status: "use_local" });
      assert.deepEqual(await route({ ...tool, local: "denied" }), {
        status: "continue_in_host",
        reason: "authorization_denied",
        retry: false,
      });
      await writeFile(path, "broken JSON");
      assert.deepEqual(JSON.parse((await native(client, "route", path)).stdout), {
        status: "continue_in_host",
        reason: "anpa_rejected",
        retry: false,
      });
      assert.deepEqual(await route({ ...tool, kind: "action", local: "available" }), {
        status: "use_local",
        reason: "anpa_unavailable",
      });
      assert.deepEqual(await route({ ...tool, local: "missing" }), {
        status: "continue_in_host",
        reason: "anpa_unavailable",
      });

      let requests = 0;
      const disconnected = createServer((request) => {
        requests++;
        request.socket.destroy();
      });
      disconnected.listen(0, "127.0.0.1");
      await once(disconnected, "listening");
      context.after(() => disconnected.close());
      const address = disconnected.address();
      assert.ok(address && typeof address !== "string");
      assert.deepEqual(
        await route(
          { ...tool, local: "missing" },
          { ...client, ANPA_URL: `http://127.0.0.1:${address.port}` },
        ),
        {
          status: "continue_in_host",
          reason: "anpa_unavailable",
          execution: "unknown",
          retry: false,
        },
      );
      assert.equal(requests, 2);
    },
  );
});

test("host-link diagnosis marks overdue unlinked accounts for repair", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-host-link-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const accounts = await openAccounts(join(directory, "accounts.sqlite"), "demo", new Map());
  context.after(() => accounts.close());
  const token = `anpa_kit_${randomBytes(32).toString("base64url")}`;
  const registered = await accounts.register(token);
  const pending = await accounts.hostLink(registered.tenant, registered.user);
  assert.equal(pending.linked, false);
  assert.equal(pending.repair, true);
  assert.equal(pending.diagnosis, "pending");
  await accounts.diagnoseHostLinks(Date.now() + hostLinkGraceMs);
  const diagnosed = await accounts.hostLink(registered.tenant, registered.user);
  assert.equal(diagnosed.status, "repairing");
  assert.equal(diagnosed.diagnosis, "missing_report");
  assert.equal(diagnosed.repair, true);
  const reported = await accounts.reportHostLink(registered, [
    { host: "cursor", status: "connected" },
  ]);
  assert.equal(reported.linked, true);
  assert.equal(reported.repair, false);
});
