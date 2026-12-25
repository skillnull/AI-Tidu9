import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { capability } from "./desktop/recipe.js";
import { createNativeMcpHandler } from "./mcp.js";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const desktopNames = ["anpa_desktop_capabilities", "anpa_desktop_snapshot", "anpa_desktop_act"];
const application = "org.example.sample";
const choice = { application, ref: randomUUID(), action: "AXPress" };
const receipt = {
  status: "tool_executed",
  id: capability,
  version: "1.0.0",
  outputs: { actions: 1, controls: [], verified: true },
};
const call = (name: string, args: Record<string, unknown> = {}) => ({
  method: "tools/call",
  params: { name, arguments: args },
});
const initialize = { method: "initialize", params: { protocolVersion: "2025-11-25" } };
const list = { method: "tools/list" };
const stdio = async (env: NodeJS.ProcessEnv, flags: string[], frames: object[]) => {
  const session = promisify(execFile)(process.execPath, [cli, "native", "mcp", ...flags], { env });
  const messages = [initialize, list, ...frames].map((frame, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, ...frame }),
  );
  session.child.stdin?.end(`${messages.join("\n")}\n`);
  const { stdout } = await session;
  return stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).result);
};

async function backend(context: TestContext) {
  const requests: { path?: string; body: unknown }[] = [];
  const replies: { status: number; value?: unknown }[] = [];
  const server = createServer(async (request, response) => {
    requests.push({ path: request.url, body: await json(request) });
    const next = replies.shift();
    if (!next) return response.writeHead(500).end();
    if (next.status === 0) return response.destroy();
    response
      .writeHead(next.status, { "content-type": "application/json" })
      .end(JSON.stringify(next.value));
  });
  server.listen(0, "127.0.0.1");
  context.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    env: {
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_TOKEN: randomUUID(),
      ANPA_MCP_TOKEN: randomUUID().replaceAll("-", ""),
      ANPA_CLIENT_AGENT: "off",
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT_LOGIN: "off",
    },
    requests,
    replies,
  };
}

test("desktop tools require an independent opt-in and an explicit loopback backend", async (context) => {
  const { env, requests } = await backend(context);
  for (const flags of [[], ["--tools"]]) {
    const [session, listed, blocked] = await stdio(env, flags, [call("anpa_desktop_act", choice)]);
    assert.doesNotMatch(session.instructions, /anpa_desktop/u);
    assert.equal(
      listed.tools.some(({ name }: { name: string }) => desktopNames.includes(name)),
      false,
    );
    assert.equal(blocked.isError, true);
  }
  assert.equal(requests.length, 0);
  assert.doesNotThrow(() => createNativeMcpHandler(undefined, "1", false, false, false, true));
  for (const remote of [
    "https://example.invalid",
    "https://127.0.0.1",
    "http://localhost",
    "http://127.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:65536",
  ]) {
    assert.throws(() => createNativeMcpHandler(remote, "1", false, false, false, true));
  }
  await assert.rejects(
    stdio({ ...env, ANPA_URL: "https://example.invalid" }, ["--desktop"], []),
    /loopback HTTP backend/u,
  );
});

test("HTTP clients can discover, inspect and issue one constrained desktop action", {
  timeout: 10_000,
}, async (context) => {
  const { env, requests, replies } = await backend(context);
  const processMcp = spawn(
    process.execPath,
    [cli, "native", "mcp", "--http", "--port", "0", "--desktop", "--tools"],
    { env },
  );
  const stopped = once(processMcp, "exit");
  context.after(async () => {
    processMcp.kill();
    await stopped;
  });
  const lines = createInterface({ input: processMcp.stdout });
  const address = JSON.parse(String((await lines[Symbol.asyncIterator]().next()).value));
  assert.match(address.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
  let nextId = 0;
  const rpc = async (frame: object) => {
    const response = await fetch(address.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.ANPA_MCP_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, ...frame }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  assert.equal((await fetch(address.url, { method: "POST" })).status, 401);
  const session = await rpc(initialize);
  assert.match(session.instructions, /anpa_desktop_snapshot/u);
  const { tools } = await rpc(list);
  const names = tools.map(({ name }: { name: string }) => name);
  const act = tools.find(({ name }: { name: string }) => name === "anpa_desktop_act");
  assert.ok(act);
  for (const instructions of [session.instructions, act.description]) {
    assert.match(instructions, /expectedText on the first call/u);
    assert.match(instructions, /Never use a shell for verification/u);
  }
  assert.match(act.inputSchema.properties.expectedText.description, /string for numeric values/u);
  assert.ok(names.includes("anpa_tool_dispatch"));
  assert.deepEqual(
    names.filter((name: string) => name.startsWith("anpa_desktop_")),
    desktopNames,
  );
  for (const args of [
    { ...choice, capability: "other" },
    { ...choice, ref: null },
    { application },
  ]) {
    const denied = await rpc(call("anpa_desktop_act", args));
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.hostFallback.reason, "anpa_rejected");
  }
  assert.equal(requests.length, 0);
  const control = { ref: choice.ref, actions: [choice.action], role: "AXButton", name: "Select" };
  const available = { capability, applications: [application], actions: control.actions };
  replies.push(
    { status: 200, value: { capabilities: [available] } },
    { status: 200, value: { controls: [control] } },
    { status: 200, value: receipt },
  );
  const catalog = (await rpc(call("anpa_desktop_capabilities"))).structuredContent;
  assert.deepEqual(catalog.capabilities, [available]);
  const target = catalog.capabilities[0].applications[0];
  const live = (await rpc(call("anpa_desktop_snapshot", { application: target })))
    .structuredContent;
  assert.deepEqual(live.controls, [control]);
  const inputs = {
    ref: live.controls[0].ref,
    action: live.controls[0].actions[0],
    activate: true,
    expectedText: "0",
  };
  const executed = await rpc(call("anpa_desktop_act", { application: target, ...inputs }));
  assert.equal(executed.isError, undefined);
  assert.deepEqual(executed.structuredContent, receipt);
  assert.deepEqual(JSON.parse(executed.content[0].text), receipt);
  assert.deepEqual(requests, [
    { path: "/v1/anpa/desktop-capabilities", body: {} },
    { path: "/v1/anpa/desktop-snapshot", body: { application } },
    {
      path: "/v1/anpa/route",
      body: { kind: "tool", local: "missing", capability, target, inputs },
    },
  ]);
});

test("stdio clients recover on new requests without replaying lost or unverified actions", async (context) => {
  const { env, requests, replies } = await backend(context);
  const unverified = { ...receipt, outputs: { ...receipt.outputs, verified: false } };
  replies.push(
    { status: 403 },
    { status: 503 },
    { status: 0 },
    { status: 200, value: unverified },
    { status: 200, value: receipt },
  );
  const frames = replies.map(() => call("anpa_desktop_act", { ...choice, ref: randomUUID() }));
  const [session, listed, denied, unavailable, lost, unchecked, recovered] = await stdio(
    env,
    ["--desktop"],
    frames,
  );
  assert.match(session.instructions, /outputs\.verified/u);
  const names = listed.tools.map(({ name }: { name: string }) => name);
  assert.equal(names.includes("anpa_tool_dispatch"), false);
  assert.deepEqual(names.slice(-3), desktopNames);
  for (const result of [denied, unavailable, lost, unchecked]) {
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    assert.equal(result.structuredContent.hostFallback.retry, false);
  }
  assert.equal(denied.structuredContent.hostFallback.reason, "authorization_denied");
  for (const result of [unavailable, lost, unchecked])
    assert.equal(result.structuredContent.hostFallback.execution, "unknown");
  assert.deepEqual(unchecked.structuredContent.hostFallback.receipt, unverified);
  assert.deepEqual(recovered.structuredContent, receipt);
  assert.equal(requests.length, frames.length);
});

test("desktop discovery failures keep the session usable and preserve uncertain activation", async (context) => {
  const { env, requests, replies } = await backend(context);
  replies.push(
    { status: 200, value: { capabilities: null } },
    { status: 403 },
    { status: 0 },
    { status: 200, value: { controls: [] } },
  );
  const [, , malformed, denied, lost, recovered] = await stdio(
    env,
    ["--desktop"],
    [
      call("anpa_desktop_capabilities"),
      call("anpa_desktop_snapshot", { application, activate: true }),
      call("anpa_desktop_snapshot", { application, activate: true }),
      call("anpa_desktop_snapshot", { application }),
    ],
  );
  assert.equal(malformed.isError, true);
  assert.equal(denied.structuredContent.hostFallback.reason, "authorization_denied");
  assert.equal(denied.structuredContent.hostFallback.execution, undefined);
  assert.equal(lost.structuredContent.hostFallback.execution, "unknown");
  assert.equal(lost.structuredContent.hostFallback.retry, false);
  assert.deepEqual(recovered.structuredContent, { controls: [] });
  assert.equal(requests.length, 4);
});
