import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient, readDeploymentDefaults } from "./client.js";
import { buildSharedEntry } from "./native/network.js";

const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
const execute = promisify(execFile);

test("CLI help uses the Personal Agent command without requiring a connection", async () => {
  const result = await execute(process.execPath, [cli, "--help"], { env: {} });
  assert.match(result.stdout, /^Usage: tidu-anpa /u);
  assert.match(result.stdout, /native entry \[file\.anpa\]/u);
  assert.match(result.stdout, /native shared-index \[<project> <task>\]/u);
  assert.equal(result.stderr, "");
});

test("native shared-index and legacy catalog send member-authenticated requests to their endpoints", async (context) => {
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let payload = "";
    for await (const chunk of request) payload += chunk;
    requests.push([
      request.method,
      request.url,
      request.headers.authorization,
      JSON.parse(payload),
    ]);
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
  assert.deepEqual(requests, [
    ["POST", "/v1/anpa/shared-index", "Bearer test-only", {}],
    [
      "POST",
      "/v1/anpa/shared-index",
      "Bearer test-only",
      { after: { project: "billing", task: "verify" } },
    ],
    ["POST", "/v1/anpa/catalog", "Bearer test-only", {}],
  ]);
});

test("native history sends a scoped maintainer request with an exclusive cursor", async (context) => {
  const requests: unknown[] = [];
  const result = { project: "billing", task: "verify", entries: [], next: null };
  const server = createServer(async (request, response) => {
    let payload = "";
    for await (const chunk of request) payload += chunk;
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
