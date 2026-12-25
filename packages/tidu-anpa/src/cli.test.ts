import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient, readDeploymentDefaults } from "./client.js";
import { buildCatalog, buildNetwork, buildSharedEntry, capabilityRoute } from "./native/network.js";
import { digest } from "./native/plan.js";

process.env.ANPA_CLIENT_AGENT = "off";
process.env.ANPA_HOST_LINK_WATCH = "off";
process.env.ANPA_CLIENT_AGENT_LOGIN = "off";
const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
const execute = (
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv } = {},
) =>
  promisify(execFile)(file, args, {
    ...options,
    env: { ANPA_HOST_LINK_WATCH: "off", ANPA_CLIENT_AGENT: "off", ...options.env },
  });

test("CLI help uses the Personal Agent command without requiring a connection", async () => {
  const result = await execute(process.execPath, [cli, "--help"], { env: {} });
  assert.match(result.stdout, /^Usage: tidu-anpa /u);
  assert.match(result.stdout, /tidu-anpa entry \[file\.anpa\]/u);
  assert.match(result.stdout, /tidu-anpa shared-index \[<project> <task>\]/u);
  assert.match(
    result.stdout,
    /^ {2}tidu-anpa permission\n {4}短写 {2}tidu-anpa perm\n {4}隐藏输入/mu,
  );
  assert.match(
    result.stdout,
    /^ {2}tidu-anpa tool-list \[after\]\n {4}短写 {2}tidu-anpa tools \[after\]/mu,
  );
  assert.match(result.stdout, /tidu-anpa help all/u);
  assert.match(result.stdout, /tidu-anpa plans show <project> <task>/u);
  assert.equal(result.stderr, "");
  const aliasHelp = await execute(process.execPath, [cli, "h", "dash"], { env: {} });
  assert.match(
    aliasHelp.stdout,
    /^ {2}tidu-anpa dashboard \[--all\]\n {4}短写 {2}tidu-anpa dash \[--all\]$/mu,
  );
  assert.match(aliasHelp.stdout, /\/v1\/anpa\/dashboard/u);
  for (const [args, expected] of [
    [["help", "all"], /tidu-anpa caps --desktop[\s\S]*tidu-anpa tools run/u],
    [["tools", "--help"], /execution:"host"/u],
    [["plans", "show", "--help"], /plans show <project> <task>/u],
    [["tools", "call", "--help"], /tools call <id> <version> <inputs\.json>/u],
    [["caps", "--help"], /caps --desktop/u],
    [["service", "--help"], /service <status\|start\|stop\|restart>/u],
  ] as const) {
    const help = await execute(process.execPath, [cli, ...args], { env: {} });
    assert.match(help.stdout, expected);
    assert.equal(help.stderr, "");
  }
  const token = "fixture-token-must-stay-hidden";
  const sources = await execute(process.execPath, [cli, "tok"], {
    env: { ANPA_TOKEN: token, ANPA_IDENTITIES_FILE: "/fixture/identities.json" },
  });
  assert.match(sources.stdout, /ANPA_TOKEN\s+已设置/u);
  assert.match(sources.stdout, /identities\.json.*令牌摘要/u);
  assert.doesNotMatch(sources.stdout, new RegExp(token, "u"));
});

test("observation and browser verification enter their handlers without host repair", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-hook-cli-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const repairReceipt = join(directory, "repair-attempted");
  await writeFile(
    join(directory, "codex"),
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(repairReceipt)}, "called");\n`,
    { mode: 0o700 },
  );
  const env = {
    ANPA_CONFIG_DIR: directory,
    ANPA_CLIENT_AGENT: "off",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_HOST_OBSERVATION: "off",
    ANPA_TOKEN: "fixture-member",
    HOME: directory,
    PATH: directory,
  };
  const observe = await execute(process.execPath, [cli, "native", "observe-hook", "codex"], {
    env,
  });
  assert.equal(observe.stdout + observe.stderr, "");
  await assert.rejects(
    execute(process.execPath, [cli, "native", "browser-replay", join(directory, "missing.json")], {
      env,
    }),
    { stderr: /ENOENT/u },
  );
  await assert.rejects(readFile(repairReceipt), { code: "ENOENT" });
});

test("admin user tables consume every page and honor the private credential file", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-users-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "admin.token");
  await writeFile(file, "fixture-admin\n", { mode: 0o600 });
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    if (request.url === "/v1/anpa/host-link") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }));
      return;
    }
    const payload = JSON.parse(body);
    requests.push([request.url, request.headers.authorization, payload]);
    const operations = payload.kind === "operations";
    const firstPage = operations
      ? [{ username: "operator-first", role: "admin", source: "bootstrap" }]
      : [
          { username: "bootstrap", role: "admin", source: "bootstrap" },
          { username: "first", role: "admin" },
          { username: "second", role: "member" },
        ];
    const page = payload.after
      ? {
          tenant: "demo",
          members: operations
            ? [{ username: "operator-second", role: "admin", source: "bootstrap" }]
            : [{ username: "third", role: "stats" }],
        }
      : {
          tenant: "demo",
          members: firstPage,
          next: operations ? "operator-first" : "second",
        };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(page));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    ANPA_URL: `http://127.0.0.1:${address.port}`,
    ANPA_ADMIN_TOKEN_FILE: file,
    ANPA_TOKEN: "fixture-member",
  };
  const { stdout } = await execute(process.execPath, [cli, "users"], { env });
  assert.match(stdout, /demo · 3 人/u);
  assert.match(stdout, /\| third\s*\| stats\s*\|/u);
  assert.match(stdout, /最近活动/u);
  assert.doesNotMatch(stdout, /fixture-admin|bootstrap/u);
  const operators = await execute(process.execPath, [cli, "users", "--ops"], { env });
  assert.match(operators.stdout, /ANPA 运维账号 · demo · 2 个/u);
  assert.match(operators.stdout, /\| operator-second\s*\| admin\s*\|/u);
  assert.match(operators.stdout, /最近活动/u);
  assert.deepEqual(requests, [
    ["/v1/anpa/users", "Bearer fixture-admin", {}],
    ["/v1/anpa/users", "Bearer fixture-admin", { after: "second" }],
    ["/v1/anpa/users", "Bearer fixture-admin", { kind: "operations" }],
    ["/v1/anpa/users", "Bearer fixture-admin", { kind: "operations", after: "operator-first" }],
  ]);
  await chmod(file, 0o640);
  await assert.rejects(execute(process.execPath, [cli, "users"], { env }), {
    stderr: /仅该账号可访问/u,
  });
  assert.equal(requests.length, 4);
});

test("dashboard tables show item stages and operational totals without repeating global progress", async (context) => {
  const available = (summary: Record<string, unknown>) => ({ status: "available", summary });
  const dashboard = {
    tenant: "demo",
    account: {
      role: "admin",
      ...available({
        total: 33,
        byRole: { member: 30, stats: 1, admin: 2 },
        members: [{ username: "fixture-admin", role: "admin" }],
        truncated: true,
      }),
    },
    apiCalls: available({
      from: "2026-12-01",
      through: "2026-12-18",
      dailySeries: "2",
      succeeded: "8",
      failed: "3",
      throttled: "1",
    }),
    tasks: available({
      collectionEnabled: true,
      runs: "6",
      passed: "3",
      failed: "1",
      elapsedMs: "468",
      costCoveredRuns: "0",
      costMicrosUsd: null,
    }),
    plans: available({
      queue: { learning: "2", verification: "1", monitoring: "0" },
      verifier: { online: 0 },
      activeSharedPlans: "0",
      storedPlanVersions: "0",
      candidateSignals: "3",
    }),
    toolCandidates: { status: "disabled" },
    publishedTools: available({ total: 0 }),
    desktopCapabilities: { status: "unavailable" },
  };
  const server = createServer((request, response) => {
    if (request.url === "/v1/anpa/host-link") {
      request.resume();
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }));
      return;
    }
    assert.equal(request.url, "/v1/anpa/dashboard");
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(dashboard));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const show = (...args: string[]) =>
    execute(process.execPath, [cli, "dash", ...args], {
      env: { ANPA_URL: `http://127.0.0.1:${address.port}`, ANPA_TOKEN: "fixture-admin", PATH: "" },
    });
  const queued = (await show()).stdout;
  assert.match(queued, /^ANPA 管理看板$/mu);
  assert.doesNotMatch(queued, /沉淀进度|demo/u);
  assert.match(queued, /CodePlan\n暂无已发布共享计划/u);
  assert.match(queued, /计划处理队列\s*\|\s*等待验收器领取\s*\|\s*学习队列 2，验收队列 1/u);
  assert.match(queued, /验收器未轮询/u);
  assert.match(queued, /工具候选与复核\n未启用/u);
  assert.match(queued, /已发布工具\n暂无已发布工具/u);
  assert.match(queued, /团队桌面能力\n暂不可读/u);
  assert.match(queued, /用户总数\s*\|\s*普通成员\s*\|\s*统计员\s*\|\s*管理员/u);
  assert.match(queued, /\| 33\s*\| 30\s*\| 1\s*\| 2\s*\|/u);
  assert.match(queued, /调用总量\s*\|\s*成功\s*\|\s*失败\s*\|\s*限流/u);
  assert.match(queued, /2026-12-01 至 2026-12-18\s*\| 12\s*\| 8\s*\| 3\s*\| 1/u);
  assert.doesNotMatch(queued, /日聚合项数/u);
  assert.match(queued, /已开启\s*\| 6\s*\| 3\s*\| 1\s*\| 0\s*\| 无记录/u);
  assert.doesNotMatch(queued, /总耗时/u);
  dashboard.apiCalls = available({ kind: "all", dailySeries: "2", persistedOnly: true });
  dashboard.tasks = available({ collectionEnabled: false, runs: "1" });
  dashboard.plans = available({
    queue: { learning: "0", verification: "0", monitoring: "0" },
    activeSharedPlans: "0",
  });
  dashboard.toolCandidates = available({
    total: 2,
    pendingReview: 2,
    approved: 0,
    rejected: 0,
    candidates: [
      {
        id: "full-fixture-candidate-id",
        member: "member-one",
        gitUser: "Fixture Git Name",
        status: "pending_review",
      },
      { id: "second", member: "member-two", gitUser: null, status: "pending_review" },
    ],
  });
  const waiting = (await show()).stdout;
  assert.match(waiting, /\| 已关闭\s*\| 1\s*\|/u);
  assert.match(waiting, /API 调用统计\n\| 日聚合项数\s*\|[\s\S]*?\n\| 2\s*\|/u);
  assert.doesNotMatch(waiting, /调用总量|处理队列/u);
  assert.match(waiting, /\| 时间\s*\| 提交账号\s*\| Git 用户名\s*\|/u);
  assert.match(waiting, /\| .+\s*\| member-one\s*\| Fixture Git Name\s*\| –\s*\| 自动审核中/u);
  assert.match(waiting, /\| .+\s*\| member-two\s*\| –\s*\|/u);
  assert.doesNotMatch(waiting, /full-fixture-candidate-id/u);
  dashboard.plans = available({
    queue: { learning: "0", verification: "0", monitoring: "0" },
    activeSharedPlans: "1",
    details: {
      status: "available",
      entries: [
        {
          project: "sample",
          task: "recovery",
          revision: "2",
          steps: ["Inspect the current status"],
          checkpoints: ["Verify sync recovery"],
          acceptance: ["browser-recovery"],
          browserSteps: [
            { operation: "read", role: "status", name: "Sync status", expected: "Healthy" },
          ],
        },
      ],
      truncated: false,
    },
  });
  dashboard.publishedTools = available({
    total: 2,
    tools: [
      {
        id: "browser-recovery",
        version: "1.0.0",
        capability: "browser.diagnostics",
        description: "Read browser recovery status",
        inputs: { target: "string" },
        outputs: { diagnostic: "string" },
        execution: "host",
      },
      {
        id: "report",
        version: "2.0.0",
        description: "Read the latest report",
        inputs: {},
        outputs: { rows: "array" },
        execution: "server",
      },
    ],
  });
  const published = (await show()).stdout;
  assert.match(
    published,
    /\| 项目 \/ 任务\s*\| 时间\s*\| 修订\s*\| 阶段\s*\| 使用次数\s*\| 关键步骤\s*\| 验收标准\s*\|/u,
  );
  assert.match(published, /\| sample\/recovery\s*\| .+\s*\| 2\s*\| 在用/u);
  assert.match(published, /Sync status/u);
  assert.match(published, /\| browser-recovery\s*\| .+\s*\| 1\.0\.0\s*\| 已发布\s*\|/u);
  assert.ok(published.includes(`网页看板  http://127.0.0.1:${address.port}/v1/anpa/dashboard`));
  assert.match(published, /账号与权限[\s\S]*API 调用统计[\s\S]*任务统计/u);
  const full = (await show("--all")).stdout;
  assert.match(full, /执行步骤\s*\| 1\. 读取状态「Sync status」，匹配「Healthy」/u);
  assert.match(
    full,
    /验收标准\s*\| 独立回放完成全部步骤，读取状态「Sync status」，匹配「Healthy」/u,
  );
  assert.match(full, /验收标准\s*\| Verify sync recovery/u);
  assert.match(full, /tidu-anpa tools run browser\.diagnostics inputs\.json/u);
  assert.match(full, /tidu-anpa tools call report 2\.0\.0 inputs\.json/u);
  assert.match(full, /full-fixture-candidate-id/u);
  assert.match(full, /\| fixture-admin\s*\| admin\s*\|/u);
  assert.match(full, /完整用户名单 {2}tidu-anpa users/u);
});

test("native shared-index and legacy catalog send member-authenticated requests to their endpoints", async (context) => {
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
    if (request.url === "/v1/anpa/tool-list") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ tools: [] }));
      return;
    }
    const field = request.url === "/v1/anpa/shared-index" ? "index" : "catalog";
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ [field]: { tenant: "demo" }, entries: [], next: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const options = {
    env: { ANPA_URL: `http://127.0.0.1:${address.port}`, ANPA_TOKEN: "test-only" },
  };
  const command = [cli, "native", "shared-index"];
  const result = await execute(process.execPath, command, options);
  assert.deepEqual(JSON.parse(result.stdout), {
    index: { tenant: "demo" },
    entries: [],
    next: null,
  });
  await execute(process.execPath, [...command, "billing", "verify"], options);
  const legacy = await execute(process.execPath, [cli, "native", "catalog"], options);
  assert.deepEqual(JSON.parse(legacy.stdout), {
    catalog: { tenant: "demo" },
    entries: [],
    next: null,
  });
  for (const name of ["tool-list", "tools"]) {
    const result = await execute(process.execPath, [cli, name], options);
    assert.deepEqual(JSON.parse(result.stdout), { tools: [] });
  }
  assert.deepEqual(requests, [
    ["POST", "/v1/anpa/shared-index", "Bearer test-only", {}],
    [
      "POST",
      "/v1/anpa/shared-index",
      "Bearer test-only",
      { after: { project: "billing", task: "verify" } },
    ],
    ["POST", "/v1/anpa/catalog", "Bearer test-only", {}],
    ["POST", "/v1/anpa/tool-list", "Bearer test-only", {}],
    ["POST", "/v1/anpa/tool-list", "Bearer test-only", {}],
  ]);
});

test("CLI plan, tool, and capability shortcuts preserve native requests and response contracts", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-shortcuts-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const inputs = { period: "current" };
  const identity = { id: "report", version: "1.0.0" };
  const payload = join(directory, "inputs.json");
  const envelope = join(directory, "request.json");
  await writeFile(payload, JSON.stringify(inputs));
  await writeFile(envelope, JSON.stringify({ ...identity, inputs }));
  const scope = { project: "billing", task: "verify" };
  const prepared = {
    revision: "2",
    version: "a".repeat(64),
    plan: {
      appliesWhen: "Verify a published report",
      excludesWhen: "The report is private",
      steps: ["Read the report totals"],
      checkpoints: ["Reconcile with the period total"],
      stopWhen: "The source is unavailable",
      acceptance: ["totals-match"],
    },
  };
  const manifest = {
    ...identity,
    description: "Fetch a report total",
    inputs: { period: "string" },
    outputs: { total: "integer" },
  };
  const toolResult = { ...identity, outputs: { total: 0 } };
  const desktop = {
    format: "anpa",
    schemaVersion: 1,
    kind: "capability-catalog",
    tenant: "demo",
    capabilities: [],
  };
  const hostFallback = {
    status: "continue_in_host",
    reason: "host_execution",
    retry: false,
    capability: "browser.diagnostics",
    id: "browser-status",
    version: "1.0.0",
  };
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url === "/v1/anpa/host-link") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }));
      return;
    }
    const input = JSON.parse(body);
    requests.push([request.url, request.headers.authorization, input]);
    const responses: Record<string, unknown> = {
      "/v1/anpa/sync": {
        prepared,
        catalog: buildCatalog("demo"),
        shared: true,
        route: capabilityRoute(scope),
        generation: "2",
        shard: buildNetwork([{ ...scope, ...prepared }]),
      },
      "/v1/anpa/shared-index": { entries: [] },
      "/v1/anpa/tool-resolve": manifest,
      "/v1/anpa/tool-call": toolResult,
      "/v1/anpa/tool-dispatch":
        input.capability === hostFallback.capability ? hostFallback : toolResult,
      "/v1/anpa/tool-capabilities": { capabilities: [{ ...manifest, capability: "report.read" }] },
      "/v1/anpa/capability-index": { ...desktop, sha256: digest(JSON.stringify(desktop)) },
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responses[request.url ?? ""]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const run = async (...args: string[]) =>
    JSON.parse(
      (
        await execute(process.execPath, [cli, ...args], {
          env: {
            ANPA_URL: `http://127.0.0.1:${address.port}`,
            ANPA_TOKEN: "fixture-member",
            ANPA_CONFIG_DIR: directory,
            ANPA_CACHE: "off",
            PATH: "",
          },
        })
      ).stdout,
    );
  assert.deepEqual(await run("plans", "show", scope.project, scope.task), prepared);
  assert.deepEqual(await run("plans", "show", scope.task), { entries: [] });
  assert.deepEqual(await run("tools", "show", identity.id, identity.version), manifest);
  assert.deepEqual(await run("tools", "call", identity.id, identity.version, payload), toolResult);
  assert.deepEqual(await run("native", "tool-call", envelope), toolResult);
  assert.deepEqual(await run("tools", "run", "report.read", payload), toolResult);
  assert.deepEqual(await run("tools", "run", "browser.diagnostics", payload), hostFallback);
  assert.equal((await run("caps", "cursor")).capabilities[0].capability, "report.read");
  assert.deepEqual((await run("caps", "--desktop")).capabilities, []);
  assert.deepEqual(requests, [
    ["/v1/anpa/sync", "Bearer fixture-member", { ...scope, exact: true }],
    [
      "/v1/anpa/shared-index",
      "Bearer fixture-member",
      { after: { project: "show", task: "verify" } },
    ],
    ["/v1/anpa/tool-resolve", "Bearer fixture-member", identity],
    ["/v1/anpa/tool-call", "Bearer fixture-member", { ...identity, inputs }],
    ["/v1/anpa/tool-call", "Bearer fixture-member", { ...identity, inputs }],
    ["/v1/anpa/tool-dispatch", "Bearer fixture-member", { capability: "report.read", inputs }],
    [
      "/v1/anpa/tool-dispatch",
      "Bearer fixture-member",
      { capability: "browser.diagnostics", inputs },
    ],
    ["/v1/anpa/tool-capabilities", "Bearer fixture-member", { after: "cursor" }],
    ["/v1/anpa/capability-index", "Bearer fixture-member", {}],
  ]);
});

test("native history sends a scoped maintainer request with an exclusive cursor", async (context) => {
  const requests: unknown[] = [];
  const result = { project: "billing", task: "verify", entries: [], next: null };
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
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const options = {
    env: { ANPA_URL: `http://127.0.0.1:${address.port}`, ANPA_TOKEN: "test-only" },
  };
  const command = [cli, "native", "history", "billing", "verify"];
  await execute(process.execPath, command.slice(0, 3), options);
  await execute(process.execPath, [...command.slice(0, 3), "--before", "tenant-cursor"], options);
  assert.deepEqual(JSON.parse((await execute(process.execPath, command, options)).stdout), result);
  await execute(process.execPath, [...command, "--before", "42"], options);
  await assert.rejects(execute(process.execPath, command.slice(0, -1), options), /native history/u);
  assert.deepEqual(requests, [
    ["POST", "/v1/anpa/history", "Bearer test-only", {}],
    ["POST", "/v1/anpa/history", "Bearer test-only", { before: "tenant-cursor" }],
    ["POST", "/v1/anpa/history", "Bearer test-only", { project: "billing", task: "verify" }],
    [
      "POST",
      "/v1/anpa/history",
      "Bearer test-only",
      { project: "billing", task: "verify", before: "42" },
    ],
  ]);
});

test("native service and demo run without team settings or a team server", async (context) => {
  const child = spawn(process.execPath, [cli, "serve", "--port", "0"], {
    env: {},
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const startup = await new Promise<unknown>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Native service exited before startup.")));
    const header: string[] = [];
    lines.on("line", (line) => {
      header.push(line);
      if (line === "}") resolve(JSON.parse(header.join("\n")));
    });
  });
  assert.ok(startup && typeof startup === "object" && "origin" in startup);
  assert.equal(typeof startup.origin, "string");
  const environment = { ANPA_URL: String(startup.origin) };
  const probe = await execute(process.execPath, [cli, "connect"], { env: environment });
  assert.deepEqual(JSON.parse(probe.stdout), { service: "tidu-anpa", protocol: 1 });
  const readiness = await fetch(`${startup.origin}/v1/anpa/ready`);
  assert.equal(readiness.status, 503);
  assert.deepEqual(await readiness.json(), { service: "tidu-anpa", protocol: 1, ready: false });
  await assert.rejects(
    execute(process.execPath, [cli, "native", "ready"], { env: environment }),
    /not ready/u,
  );
  const demo = await execute(process.execPath, [cli, "native", "demo"], { env: environment });
  assert.deepEqual(JSON.parse(demo.stdout), {
    service: "tidu-anpa",
    protocol: 1,
    sample: "synthetic",
    passed: true,
    persisted: false,
  });
  assert.equal((await fetch(`${startup.origin}/v1/team`)).status, 404);
  const sharedEntry = await fetch(`${startup.origin}/v1/anpa/entry.anpa`);
  assert.equal(sharedEntry.status, 200);
  assert.deepEqual(await sharedEntry.json(), buildSharedEntry());
  assert.equal(
    (await fetch(`${startup.origin}/v1/anpa/entry.anpa`, { method: "POST", body: "{}" })).status,
    400,
  );
  assert.equal(
    (await fetch(`${startup.origin}/v1/anpa/demo`, { method: "POST", body: "input" })).status,
    400,
  );
  await assert.rejects(
    execute(process.execPath, [cli, "serve", "--port", "65536"], { env: {} }),
    /TCP port/u,
  );
});

test("native probe never forwards the legacy token or follows a redirect", async (context) => {
  const requests: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    requests.push(request.headers.authorization);
    response.writeHead(302, { location: "/unexpected" }).end();
  });
  context.after(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await assert.rejects(
    execute(process.execPath, [cli, "native", "connect"], {
      env: { ANPA_URL: `http://127.0.0.1:${address.port}`, AI_NATIVE_TOKEN: "test-only" },
    }),
  );
  assert.deepEqual(requests, [undefined]);
});

test("MCP stdio lists team tools and uses the same HTTP task contract", async (context) => {
  const token = randomBytes(32).toString("hex");
  const taskId = randomUUID();
  const stepId = randomUUID();
  const planningId = `${taskId}:0`;
  const requests: { path: string; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    let content = "";
    for await (const chunk of request) content += chunk;
    requests.push({ path: request.url ?? "", body: content ? JSON.parse(content) : undefined });
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/v1/team") {
      response.end(JSON.stringify({ protocol: 1, project: "sample", role: "member" }));
      return;
    }
    response.end(
      JSON.stringify({
        id: taskId,
        step: { id: stepId, kind: "implement", instruction: "Check a sample page." },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const execution = execute(process.execPath, [cli, "mcp"], {
    env: {
      AI_NATIVE_URL: `http://127.0.0.1:${address.port}`,
      AI_NATIVE_TOKEN: token,
      AI_NATIVE_PROJECT: "sample",
    },
  });
  const frames = [
    { method: "initialize", id: 1, params: { protocolVersion: "2025-11-25" } },
    { method: "notifications/initialized" },
    { method: "tools/list", id: 2 },
    {
      method: "tools/call",
      id: 3,
      params: { name: "team_start", arguments: { goal: "Check sample", requestId: taskId } },
    },
    {
      method: "tools/call",
      id: 4,
      params: {
        name: "team_plan",
        arguments: {
          taskId,
          planningId,
          summary: "Check the page",
          instruction: "Inspect the page.",
        },
      },
    },
    {
      method: "tools/call",
      id: 5,
      params: {
        name: "team_report",
        arguments: { taskId, stepId, passed: false, summary: "Check did not pass." },
      },
    },
  ];
  execution.child.stdin?.end(
    `${frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n")}\n`,
  );
  const result = await execution;
  assert.equal(result.stderr, "");
  const replies = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    replies.map(({ id }) => id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(replies[0]?.result.protocolVersion, "2025-11-25");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(replies[0]?.result.serverInfo, {
    name: "team-agent",
    version: manifest.version,
  });
  assert.deepEqual(
    replies[1]?.result.tools.map(({ name }: { name: string }) => name),
    ["team_start", "team_status", "team_resume", "team_plan", "team_report"],
  );
  assert.deepEqual(requests, [
    { path: "/v1/team", body: undefined },
    {
      path: "/v1/team/tasks",
      body: { project: "sample", goal: "Check sample", requestId: taskId },
    },
    {
      path: `/v1/team/tasks/${taskId}/plan`,
      body: { planningId, summary: "Check the page", instruction: "Inspect the page." },
    },
    {
      path: `/v1/team/tasks/${taskId}/report`,
      body: { stepId, passed: false, summary: "Check did not pass." },
    },
  ]);
});

test("client refuses cleartext remote endpoints and credentials embedded in URLs", () => {
  const token = randomBytes(32).toString("hex");
  assert.throws(() => createClient("http://example.invalid", token), /HTTPS/u);
  assert.throws(() => createClient("https://sample@example.invalid", token), /HTTPS/u);
});

test("review-queue records one candidate and continues after a failed candidate", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-review-queue-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  const candidate = (id: string) => ({
    id,
    operation: "fixture.examine",
    capability: "fixture.examine",
    readOnly: true,
    inputs: { "record-id": "string" },
    outputs: { count: "integer" },
    reviewerId: "reviewer",
    evidence: { eventId: "event-a", evidenceRef: "evidence-a" },
    status: "pending_review",
  });
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url === "/v1/anpa/host-link") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }));
      return;
    }
    const input = JSON.parse(body);
    requests.push([request.url, input]);
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/anpa/tool-candidate-next") {
      const skip = Array.isArray(input.skip) ? input.skip : [];
      if (!skip.includes(first)) {
        response.end(
          JSON.stringify({
            member: "member",
            desktop: false,
            ...candidate(first),
          }),
        );
        return;
      }
      if (!skip.includes(second)) {
        response.end(
          JSON.stringify({
            member: "member",
            desktop: false,
            ...candidate(second),
          }),
        );
        return;
      }
      response.end(JSON.stringify({ status: "idle" }));
      return;
    }
    if (request.url === "/v1/anpa/tool-candidate") {
      if (input.id === first) {
        response.writeHead(500);
        response.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      response.end(JSON.stringify(candidate(second)));
      return;
    }
    if (request.url === "/v1/anpa/tool-candidate-review") {
      response.end(JSON.stringify({ status: "recorded", id: input.id, decision: input.decision }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    ANPA_URL: `http://127.0.0.1:${address.port}`,
    ANPA_TOKEN: "fixture-reviewer",
    ANPA_CONFIG_DIR: directory,
    ANPA_CACHE: "off",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
    PATH: "",
  };
  await assert.rejects(
    execute(process.execPath, [cli, "native", "review-queue", "--once"], { env }),
    /unavailable|500|ANPA/u,
  );
  const child = spawn(process.execPath, [cli, "native", "review-queue"], { env });
  context.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const recorded = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("review-queue did not continue")), 8_000);
    lines.on("line", (line) => {
      const payload = JSON.parse(line) as Record<string, unknown>;
      if (payload.id === second) {
        clearTimeout(timer);
        resolve(payload);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`review-queue exited: ${code}`));
    });
  });
  child.kill();
  assert.equal(recorded.status, "recorded");
  assert.equal(recorded.decision, "approved");
  assert.ok(
    requests.some(
      (entry) =>
        Array.isArray(entry) &&
        entry[0] === "/v1/anpa/tool-candidate-next" &&
        Array.isArray((entry[1] as { skip?: unknown }).skip) &&
        ((entry[1] as { skip: string[] }).skip ?? []).includes(first),
    ),
  );
});

test("packaged defaults contain only an HTTPS service origin and expected project", () => {
  const defaults = { url: "https://anpa.example.test", project: "sample" };
  assert.equal(readDeploymentDefaults(undefined), undefined);
  assert.deepEqual(readDeploymentDefaults({ ...defaults, url: `${defaults.url}/` }), defaults);
  assert.throws(
    () => readDeploymentDefaults({ ...defaults, token: "not-packaged" }),
    /only contain/u,
  );
  assert.throws(
    () => readDeploymentDefaults({ ...defaults, project: " " }),
    /Missing packaged project/u,
  );
  for (const url of [
    "http://127.0.0.1:9650",
    "http://anpa.example.test",
    "https://anpa.example.test/v1/team",
    "https://member@anpa.example.test",
    "https://anpa.example.test/?credential=placeholder",
  ]) {
    assert.throws(() => readDeploymentDefaults({ ...defaults, url }), /HTTPS service origin/u);
  }
});
