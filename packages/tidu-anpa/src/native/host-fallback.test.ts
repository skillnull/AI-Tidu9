import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { capability } from "./desktop/recipe.js";
import { routeWithHostFallback } from "./host-route.js";
import { NativeRequestError } from "./plan.js";

const request = { kind: "action", local: "missing", capability, target: "fixture" };
const receipt = {
  status: "tool_executed",
  id: capability,
  version: "1.0.0",
  outputs: { verified: true, actions: 1 },
};
const handoff = (reason: string) => ({ status: "continue_in_host", reason, retry: false });

test("route preserves denials, leaves the host usable and checks each new request", async () => {
  const unreachable = async () => assert.fail("A local denial cannot start a remote request");
  assert.deepEqual(
    await routeWithHostFallback({ ...request, local: "denied" }, unreachable),
    handoff("authorization_denied"),
  );
  assert.deepEqual(
    await routeWithHostFallback({ ...request, kind: "invalid" }, unreachable),
    handoff("anpa_rejected"),
  );
  assert.deepEqual(
    await routeWithHostFallback(request, async () => ({ status: "authorization_denied" })),
    handoff("authorization_denied"),
  );
  for (const [status, reason] of [
    [400, "anpa_rejected"],
    [401, "authorization_denied"],
    [403, "authorization_denied"],
    [409, "anpa_rejected"],
    [429, "anpa_limited"],
  ] as const) {
    let attempts = 0;
    const remote = async () => {
      attempts++;
      if (attempts === 1) throw new NativeRequestError(status, "fixture");
      return receipt;
    };
    assert.deepEqual(
      await routeWithHostFallback({ ...request, local: "available" }, remote),
      handoff(reason),
    );
    assert.equal(attempts, 1);
    assert.deepEqual(await routeWithHostFallback(request, remote), receipt);
    assert.equal(attempts, 2);
  }
});

test("route never replays a lost or unverified application result", async () => {
  for (const outputs of [
    { verified: false, actions: 1 },
    { actions: 1 },
    { actions: 0, verified: true },
  ]) {
    const unverified = { ...receipt, outputs };
    let calls = 0;
    const response = await routeWithHostFallback(request, async () => {
      calls++;
      return unverified;
    });
    assert.equal(calls, 1);
    assert.deepEqual(response, {
      ...handoff("unverified_result"),
      execution: "unknown",
      receipt: unverified,
    });
  }
  for (const result of [{}, { status: "use_local" }, { ...receipt, version: "invalid" }])
    assert.deepEqual(await routeWithHostFallback(request, async () => result), {
      ...handoff("anpa_unavailable"),
      execution: "unknown",
    });
  assert.deepEqual(
    await routeWithHostFallback(request, async () => {
      throw new NativeRequestError(422, "Application response was not verifiable.");
    }),
    { ...handoff("anpa_rejected"), execution: "unknown" },
  );
});

test("one MCP session keeps handling requests after denial, rate limit and lost execution replies", async (context) => {
  const requests: string[] = [];
  const replies = [403, 429, 0, 200, 200];
  const server = createServer((incoming, response) => {
    requests.push(incoming.url ?? "");
    incoming.resume();
    const status = replies.shift();
    if (!status) return incoming.socket.destroy();
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(status === 200 ? { tools: [] } : { text: "private fixture" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const session = promisify(execFile)(process.execPath, [cli, "native", "mcp", "--tools"], {
    env: { ANPA_URL: `http://127.0.0.1:${address.port}`, ANPA_TOKEN: "fixture-only" },
  });
  const frames = [
    { method: "initialize", params: { protocolVersion: "2025-11-25" } },
    ...[
      "anpa_tool_resolve",
      "anpa_tool_call",
      "anpa_tool_dispatch",
      "anpa_tool_call",
      "anpa_tool_list",
    ].map((name) => ({
      method: "tools/call",
      params: { name, arguments: {} },
    })),
  ];
  const lines = frames.map((frame, id) => `${JSON.stringify({ jsonrpc: "2.0", id, ...frame })}\n`);
  lines.splice(1, 0, `${" ".repeat(131_072)}${lines[2]}`);
  session.child.stdin?.end(lines.join(""));
  const { stdout } = await session;
  assert.doesNotMatch(stdout, /private fixture|retry later|fixture-only/u);
  const messages = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(messages[1].error.code, -32600);
  const [initialize, , denied, limited, lost, malformed, recovered] = messages.map(
    (message) => message.result,
  );
  assert.match(initialize.instructions, /hostFallback/u);
  for (const [reply, expected] of [
    [denied, handoff("authorization_denied")],
    [limited, handoff("anpa_limited")],
    [lost, { ...handoff("anpa_unavailable"), execution: "unknown" }],
    [malformed, { ...handoff("anpa_unavailable"), execution: "unknown" }],
  ]) {
    assert.equal(reply.isError, true);
    assert.deepEqual(reply.structuredContent, { hostFallback: expected });
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
  }
  assert.deepEqual(JSON.parse(recovered.content[0].text), { tools: [] });
  assert.deepEqual(
    requests,
    ["tool-resolve", "tool-call", "tool-dispatch", "tool-call", "tool-list"].map(
      (name) => `/v1/anpa/${name}`,
    ),
  );
});
