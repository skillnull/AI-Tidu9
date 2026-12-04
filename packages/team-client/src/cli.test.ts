import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient } from "./client.js";

const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
const execute = promisify(execFile);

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
