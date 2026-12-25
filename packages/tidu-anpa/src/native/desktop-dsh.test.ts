import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { apply, inject, name } from "./desktop/dsh.js";
import { desktopTools } from "./desktop/mcp-tools.js";

type Context = Parameters<typeof apply>[0];
type Definition = Parameters<Context["tools"]["register"]>[0];

async function listen(context: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function host(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "anpa-dsh-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const connectionFile = join(directory, "bridge.json");
  const tools = new Map<string, Definition>();
  const roots = [{ id: randomUUID() }, { id: randomUUID() }];
  const ctx: Context = {
    agents: { roots: () => roots },
    tools: {
      schemas: () => [...tools.values()],
      register(definition) {
        assert.equal(tools.has(definition.name), false);
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
  };
  apply(ctx, { connectionFile });
  apply(ctx, { connectionFile });
  const invoke = (
    operation: (typeof desktopTools)[number]["operation"],
    args: object = {},
    agent = roots[0],
  ) => {
    const toolName = desktopTools.find((item) => item.operation === operation)?.name;
    const tool = toolName && tools.get(toolName);
    assert.ok(tool);
    return tool.execute(args, { agent, signal: new AbortController().signal });
  };
  return { connectionFile, ctx, tools, invoke, roots };
}

test("DSH registers only desktop tools and recovers from failed discovery without restarting", async (context) => {
  const { connectionFile, ctx, tools, invoke } = await host(context);
  assert.equal(name, "anpa-desktop");
  assert.deepEqual(inject, ["tools", "agents"]);
  assert.deepEqual(
    [...tools.keys()],
    desktopTools.map((tool) => tool.name),
  );
  for (const tool of tools.values()) {
    assert.equal(tool.isConcurrencySafe(), false);
    assert.deepEqual(tool.output.render({}, "receipt"), [{ type: "text", text: "receipt" }]);
    assert.doesNotMatch(JSON.stringify(tool.parameters), /minLength|maxLength/u);
  }
  await assert.rejects(invoke("desktop-capabilities"), /anpa_unavailable/u);
  const token = randomUUID();
  const methods: string[] = [];
  let expose = false;
  let denied = false;
  const service = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers["mcp-protocol-version"], "2025-06-18");
    const frame = (await json(request)) as { method: string; id?: string };
    methods.push(frame.method);
    if (denied) return response.writeHead(401).end();
    if (frame.method === "notifications/initialized") return response.writeHead(202).end();
    const result =
      frame.method === "initialize"
        ? { protocolVersion: "2025-06-18" }
        : frame.method === "tools/list"
          ? { tools: expose ? [...desktopTools, { name: "unrelated" }] : [] }
          : { structuredContent: { capabilities: [] } };
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
  });
  const origin = await listen(context, service);
  await writeFile(connectionFile, JSON.stringify({ url: "https://example.invalid/mcp", token }), {
    mode: 0o600,
  });
  await assert.rejects(invoke("desktop-capabilities"), /anpa_unavailable/u);
  await writeFile(connectionFile, JSON.stringify({ url: `${origin}/mcp`, token }), { mode: 0o600 });
  await chmod(connectionFile, 0o644);
  await assert.rejects(invoke("desktop-capabilities"), /anpa_unavailable/u);
  await chmod(connectionFile, 0o600);
  const link = join(connectionFile, "..", "link.json");
  await symlink(connectionFile, link);
  const linked = new Map<string, Definition>();
  apply(
    {
      ...ctx,
      tools: {
        schemas: () => [],
        register(tool) {
          linked.set(tool.name, tool);
          return () => linked.delete(tool.name);
        },
      },
    },
    { connectionFile: link },
  );
  const first = linked.get(desktopTools[0].name);
  assert.ok(first);
  await assert.rejects(
    first.execute({}, { agent: ctx.agents.roots()[0], signal: AbortSignal.timeout(2000) }),
    /anpa_unavailable/u,
  );
  const discover = tools.get(desktopTools[0].name);
  assert.ok(discover);
  await assert.rejects(
    discover.execute({}, { agent: ctx.agents.roots()[0], signal: AbortSignal.abort() }),
    /anpa_rejected/u,
  );
  assert.deepEqual(methods, []);
  await assert.rejects(invoke("desktop-capabilities"), /anpa_unavailable/u);
  expose = true;
  const pending = invoke("desktop-capabilities");
  await assert.rejects(invoke("desktop-capabilities"), /anpa_rejected/u);
  assert.deepEqual(JSON.parse(await pending), { capabilities: [] });
  assert.deepEqual(JSON.parse(await invoke("desktop-capabilities")), { capabilities: [] });
  const handshake = ["initialize", "notifications/initialized", "tools/list"];
  assert.deepEqual(methods, [...handshake, ...handshake, "tools/call", "tools/call"]);
  denied = true;
  await assert.rejects(invoke("desktop-capabilities"), /authorization_denied/u);
  denied = false;
  assert.deepEqual(JSON.parse(await invoke("desktop-capabilities")), { capabilities: [] });
  assert.deepEqual(methods.slice(-5), ["tools/call", ...handshake, "tools/call"]);
});

test("DSH uses the regular desktop MCP bridge, binds live refs to one root agent and never repeats a write", {
  timeout: 10000,
}, async (context) => {
  const { connectionFile, invoke, roots } = await host(context);
  const application = "org.example.fixture";
  const ref = randomUUID();
  const action = "AXPress";
  const input = { application, ref, action };
  const methods: string[] = [];
  let verified = false;
  const backend = createServer(async (request, response) => {
    const method = request.url?.split("/").at(-1) ?? "";
    methods.push(method);
    const body = await json(request);
    if (method === "route")
      assert.deepEqual(body, {
        kind: "tool",
        local: "missing",
        capability: "desktop.control",
        target: application,
        inputs: { ref, action },
      });
    const value =
      method === "desktop-capabilities"
        ? { capabilities: [{ applications: [application], actions: [action] }] }
        : method === "desktop-snapshot"
          ? { controls: [{ ref, actions: [action] }] }
          : {
              status: "tool_executed",
              id: "desktop.control",
              version: "1.0.0",
              outputs: { actions: 1, verified },
            };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  });
  const origin = await listen(context, backend);
  const token = randomUUID();
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const bridge = spawn(
    process.execPath,
    [cli, "native", "mcp", "--http", "--port", "0", "--desktop"],
    {
      env: {
        ANPA_URL: origin,
        ANPA_TOKEN: randomUUID(),
        ANPA_MCP_TOKEN: token,
        ANPA_CLIENT_AGENT: "off",
        ANPA_HOST_LINK_WATCH: "off",
        ANPA_CLIENT_AGENT_LOGIN: "off",
      },
    },
  );
  const stopped = once(bridge, "exit");
  context.after(async () => {
    bridge.kill();
    await stopped;
  });
  const lines = createInterface({ input: bridge.stdout });
  const address = JSON.parse(String((await lines[Symbol.asyncIterator]().next()).value));
  await writeFile(connectionFile, JSON.stringify({ url: address.url, token }), { mode: 0o600 });
  await assert.rejects(
    invoke("desktop-capabilities", {}, { id: randomUUID() }),
    /authorization_denied/u,
  );
  const available = JSON.parse(await invoke("desktop-capabilities"));
  assert.deepEqual(available.capabilities[0].applications, [application]);
  const snapshot = JSON.parse(await invoke("desktop-snapshot", { application }));
  assert.equal(snapshot.controls[0].ref, ref);
  await assert.rejects(invoke("route", input, roots[1]), /authorization_denied/u);
  await assert.rejects(
    invoke("route", input),
    /"reason":"unverified_result","retry":false,"execution":"unknown"/u,
  );
  await assert.rejects(invoke("route", input), /authorization_denied/u);
  verified = true;
  await invoke("desktop-snapshot", { application });
  assert.deepEqual(JSON.parse(await invoke("route", input)), {
    status: "tool_executed",
    outputs: { actions: 1, verified: true },
  });
  assert.deepEqual(methods, [
    "desktop-capabilities",
    "desktop-snapshot",
    "route",
    "desktop-snapshot",
    "route",
  ]);
});
