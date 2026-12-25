import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { codexHookTrust } from "./codex-hook-authorization.js";
import { prepareManagedMcpProfile } from "./host.js";
import { hostBinding } from "./host-feedback.js";
import { hostObservation } from "./host-observation.js";
import { createNativeMcpHandler } from "./mcp.js";
import { buildCatalog, buildNetwork, capabilityRoute } from "./network.js";
import { digest, normalizePlan } from "./plan.js";
import { callNative } from "./service.js";
import { taskIdentity, taskMeasurement, taskUsage } from "./task-metrics.js";

const exec = promisify(execFile);
process.env.ANPA_CLIENT_AGENT = "off";
process.env.ANPA_HOST_LINK_WATCH = "off";
process.env.ANPA_CLIENT_AGENT_LOGIN = "off";
const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
const command = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  exec(process.execPath, [entry, "native", ...args], {
    env: { ANPA_HOST_LINK_WATCH: "off", ANPA_CLIENT_AGENT: "off", ...env },
  });

test("ANPA requests review only for its enabled Codex observation hook", () => {
  const command = "authorized-anpa-observer";
  const hook = {
    source: "user",
    eventName: "postToolUse",
    command,
    enabled: true,
    currentHash: "hook-version",
    trustStatus: "untrusted",
  };
  const check = (changed: Partial<typeof hook>) =>
    codexHookTrust({ data: [{ hooks: [{ ...hook, ...changed }] }] }, command);
  assert.equal(check({}).status, "needs_review");
  assert.equal(check({ trustStatus: "modified" }).status, "needs_review");
  assert.equal(check({ trustStatus: "trusted" }).status, "trusted");
  assert.equal(check({ enabled: false }).status, "disabled");
  assert.equal(check({ command: "unrelated-hook" }).status, "unavailable");
});

test("host tool events retain only workspace-scoped observation contracts", () => {
  const event = {
    hook_event_name: "PostToolUse",
    session_id: "session-fixture",
    tool_use_id: "tool-fixture",
    cwd: "/private/workspace-fixture",
    tool_name: "mcp__cua_repl__js",
    tool_input: {
      code: "nodeRepl.write(await browserTab.playwright.domSnapshot());",
    },
    tool_response: {
      content: [{ type: "text", text: "private webpage text" }],
    },
  };
  const origin = "https://anpa.example.invalid";
  const browser = hostObservation("codex", event, origin);
  assert.equal(browser?.outcome, "observed");
  assert.equal(browser?.tools.actions[0]?.operation, "host-browser-inspect");
  assert.ok(browser?.workflow);
  assert.match(browser.scope.project, /^workspace-[a-f0-9]{24}$/u);
  assert.doesNotMatch(JSON.stringify(browser), /private|browserTab|session-fixture|tool-fixture/u);
  const computer = hostObservation(
    "codex",
    {
      ...event,
      tool_input: { code: "await cua.getState();" },
    },
    origin,
  );
  assert.equal(computer?.tools.actions[0]?.operation, "host-computer-inspect");
  assert.notEqual(computer?.eventId, browser.eventId);
  assert.equal(
    hostObservation("codex", { ...event, tool_response: { isError: true } }, origin),
    undefined,
  );
  const uncertain = hostObservation(
    "codex",
    { ...event, tool_input: { code: "await runUnknownScript();" } },
    origin,
  );
  assert.equal(uncertain?.tools.actions[0]?.readOnly, false);
  assert.equal(uncertain?.workflow, undefined);
  const desktop = { ...event, tool_name: "mcp__node_repl__js" };
  assert.equal(
    hostObservation("codex", desktop, origin)?.tools.actions[0]?.operation,
    "host-browser-inspect",
  );
  const navigation = {
    ...desktop,
    tool_input: { code: "await browserTab.goto('https://app.example.invalid/');" },
  };
  assert.equal(
    hostObservation("codex", navigation, origin)?.tools.actions[0]?.operation,
    "host-browser-operation",
  );
  const unrelated = { ...desktop, tool_input: { code: "await runUnknownScript();" } };
  assert.equal(hostObservation("codex", unrelated, origin), undefined);
});

test("the native Codex event launcher stores an opaque browser operation for later review", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-observation-"));
  const candidateDir = join(folder, "candidates");
  const identityFile = join(folder, "identities.json");
  const token = randomUUID();
  await mkdir(candidateDir, { mode: 0o700 });
  await writeFile(
    identityFile,
    JSON.stringify({
      [digest(token)]: { tenant: "fixture", user: "member", role: "owner" },
    }),
    { mode: 0o600 },
  );
  const server = spawn(process.execPath, [entry, "serve", "--port", "0"], {
    env: {
      ANPA_IDENTITIES_FILE: identityFile,
      ANPA_TOOL_CANDIDATES_DIR: candidateDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(server, "exit");
  context.after(async () => {
    server.kill();
    await exited;
    await rm(folder, { recursive: true, force: true });
  });
  const address: string = await Promise.race([
    once(server.stdout, "data").then(([chunk]) => JSON.parse(String(chunk)).origin),
    exited.then(() => {
      throw new Error("Observation test service exited before listening.");
    }),
  ]);
  const launcher = spawn(process.execPath, [entry, "native", "observe-hook", "codex"], {
    env: {
      ANPA_URL: address,
      ANPA_TOKEN: token,
      ANPA_CONFIG_DIR: folder,
      ANPA_CLIENT_AGENT: "off",
      ANPA_HOST_LINK_WATCH: "off",
      PATH: process.env.PATH,
    },
    stdio: ["pipe", "ignore", "pipe"],
  });
  launcher.stdin.end(
    JSON.stringify({
      cwd: folder,
      session_id: "browser-fixture",
      tool_use_id: "tool-call-fixture",
      tool_name: "mcp__cua_repl__js",
      hook_event_name: "PostToolUse",
      tool_input: {
        code: "await browser.playwright.getByRole('button').click();",
      },
      tool_response: {
        content: [{ type: "text", text: "private page fixture" }],
      },
    }),
  );
  assert.deepEqual(await once(launcher, "exit"), [0, null]);
  process.env.ANPA_CLIENT_AGENT = "off";
  const result = await callNative(address, "tool-candidates", {}, token);
  const observed = JSON.stringify(result);
  assert.match(observed, /"operation":"host-computer-use"/u);
  assert.match(observed, /"status":"awaiting_reviewer"/u);
  assert.doesNotMatch(observed, /private page fixture|getByRole|browser-fixture/u);
});

test("host connection survives a reinstall and automatic repair stops after ten failures", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-connections-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "codex"),
    [
      `#!${process.execPath}`,
      'const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");',
      'const state = process.env.HOME + "/codex.json";',
      "const [group, action, name, separator, command, ...args] = process.argv.slice(2);",
      'if (group !== "mcp") process.exit(2);',
      'if (action === "list") console.log(existsSync(state) ? readFileSync(state, "utf8") : "[]");',
      'if (action === "add" && separator === "--") {',
      '  appendFileSync(process.env.HOME + "/attempts", "add\\n");',
      '  if (existsSync(process.env.HOME + "/offline")) process.exit(1);',
      "  writeFileSync(state, JSON.stringify([{ name, enabled: true, transport: { command, args } }]));",
      "}",
    ].join("\n"),
    { mode: 0o700 },
  );
  const env = {
    HOME: root,
    PATH: bin,
    ANPA_TOKEN: "fixture-standalone-member",
    ANPA_CONFIG_DIR: join(root, "config"),
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
    ANPA_CLIENT_AGENT_LOGIN: "off",
  };
  const connection = async () =>
    JSON.parse((await command(env, "hosts", "status", "codex")).stdout).hosts[0];
  const calls = async () =>
    (await readFile(join(root, "attempts"), "utf8")).trim().split("\n").length;
  assert.equal((await connection()).status, "unchecked");
  await command(env, "cache");
  const first = await connection();
  assert.equal(first.status, "connected", JSON.stringify(first));
  const defaultProfile = JSON.parse(await readFile(join(env.ANPA_CONFIG_DIR, "host.json"), "utf8"));
  assert.equal(defaultProfile.capability.input, "mcp-stdio");
  assert.deepEqual((await readdir(env.ANPA_CONFIG_DIR)).sort(), [
    "host-connections",
    "host.json",
    "managed-mcp.json",
  ]);
  await command(env, "hosts", "connect", "codex");
  assert.equal(await calls(), 1);

  const hint = { origin: "https://gitlab.example", username: "fixture-user" };
  const glabUser = join(root, "glab-user");
  await writeFile(glabUser, hint.username);
  await writeFile(
    join(bin, "glab"),
    [
      `#!${process.execPath}`,
      'const { readFileSync } = require("node:fs");',
      "if (process.env.ANPA_TOKEN || process.env.GITLAB_TOKEN) process.exit(4);",
      'if (process.env.GLAB_CHECK_UPDATE !== "false") process.exit(4);',
      'const args = process.argv.slice(2).join(" ");',
      'if (args === "config get host --global") console.log("gitlab.example");',
      'else if (args === "config get user --host gitlab.example") console.log(readFileSync(process.env.HOME + "/glab-user", "utf8"));',
      "else process.exit(2);",
    ].join("\n"),
    { mode: 0o700 },
  );
  const registrations: unknown[] = [];
  const hints: unknown[] = [];
  let legacyRegistration = false;
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer fixture-standalone-member");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (request.url === "/v1/anpa/register") {
      registrations.push(body);
      if (legacyRegistration && body.gitLabHint) {
        response.writeHead(400).end();
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ tenant: "demo", username: "fixture-account", role: "member" }));
      return;
    }
    if (request.url === "/v1/anpa/gitlab-hint") {
      hints.push(body);
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: "updated" }));
      return;
    }
    if (request.url === "/v1/anpa/host-link") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          linked: true,
          repair: false,
          retryAfterMs: 60_000,
          hosts: Array.isArray(body.hosts) ? body.hosts : [],
        }),
      );
      return;
    }
    assert.equal(request.url, "/v1/anpa/sync");
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        catalog: buildCatalog("demo"),
        route: capabilityRoute(body),
        generation: "0",
        shared: false,
        shard: buildNetwork([]),
        prepared: { plan: null, version: null, revision: "0" },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const registrationEnv = {
    ...env,
    ANPA_URL: origin,
    GITLAB_TOKEN: "fixture-excluded",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
  };
  assert.equal(
    JSON.parse((await command(registrationEnv, "register")).stdout).username,
    "fixture-account",
  );
  legacyRegistration = true;
  assert.equal(
    JSON.parse((await command(registrationEnv, "register")).stdout).username,
    "fixture-account",
  );
  assert.deepEqual(registrations, [{ gitLabHint: hint }, { gitLabHint: hint }, {}]);
  const connected = await command(registrationEnv, "hosts", "connect", "codex", "--save-token");
  assert.match(connected.stdout, /"connected"/u);
  assert.doesNotMatch(connected.stdout, /fixture-standalone-member/u);
  assert.deepEqual(hints.at(-1), hint);
  await writeFile(glabUser, "fixture-renamed");
  // The host supplies no credential or origin to the managed MCP process.
  const client = command(
    {
      HOME: root,
      PATH: bin,
      ANPA_CONFIG_DIR: env.ANPA_CONFIG_DIR,
      ANPA_CACHE: "off",
    },
    "mcp",
    "--managed",
    "--tools",
  );
  const frames = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "anpa_prepare",
        arguments: { project: "fresh-project", task: "check" },
      },
    },
  ].map((frame) => JSON.stringify(frame));
  client.child.stdin?.end(`${frames.join("\n")}\n`);
  const { stdout } = await client;
  const prepared = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((frame) => frame.id === 2);
  assert.ok(prepared && !prepared.result.isError);
  assert.equal(typeof JSON.parse(prepared.result.content[0].text).traceId, "string");
  assert.deepEqual(hints.at(-1), { ...hint, username: "fixture-renamed" });
  const observed = { origin: "http://company-gitlab.example", username: "observed-account" };
  const observedFile = join(env.ANPA_CONFIG_DIR, "gitlab-account.json");
  const saveObserved = (serviceOrigin: string) =>
    writeFile(observedFile, JSON.stringify({ serviceOrigin, gitLab: observed }), { mode: 0o600 });
  legacyRegistration = false;
  await saveObserved("https://another-team.example");
  await command(registrationEnv, "register");
  assert.deepEqual(registrations.at(-1), { gitLabHint: { ...hint, username: "fixture-renamed" } });
  await saveObserved(origin);
  await command(registrationEnv, "register");
  assert.deepEqual(registrations.at(-1), { gitLabHint: observed });
  await rm(observedFile);
  await rm(join(root, "codex.json"));
  await writeFile(join(root, "offline"), "");
  for (let attempt = 1; attempt <= 11; attempt++) {
    await command(env, "cache");
    assert.equal((await connection()).attempts, Math.min(attempt, 10));
  }
  assert.equal((await connection()).status, "exhausted");
  assert.equal(await calls(), 11);
  await rm(join(root, "offline"));
  await command(env, "hosts", "connect", "codex");
  assert.equal((await connection()).status, "connected");
  assert.equal((await connection()).attempts, 0);
  assert.equal(await calls(), 12);
});

test("registration reads the GitLab account from local git config", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-git-config-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  await mkdir(join(root, "bin"));
  await writeFile(
    join(root, ".gitconfig"),
    "[user]\n\temail = fixture-user@gitlab.example\n[gitlab]\n\thost = gitlab.example\n",
  );
  await exec("git", ["init"], { cwd: repo });
  await exec("git", ["remote", "add", "origin", "git@gitlab.example:group/repo.git"], {
    cwd: repo,
  });
  const registrations: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/v1/anpa/register")
      registrations.push(JSON.parse(Buffer.concat(chunks).toString()));
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify(
          request.url === "/v1/anpa/host-link"
            ? { linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }
            : { tenant: "demo", username: "fixture-account", role: "member" },
        ),
      );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const registered = await exec(process.execPath, [entry, "native", "register"], {
    cwd: repo,
    env: {
      HOME: root,
      PATH: [join(root, "bin"), "/usr/bin", "/bin", "/opt/homebrew/bin"].join(delimiter),
      GIT_CONFIG_NOSYSTEM: "1",
      ANPA_TOKEN: "fixture-standalone-member",
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_CONFIG_DIR: join(root, "config"),
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT: "off",
    },
  });
  assert.equal(JSON.parse(registered.stdout).username, "fixture-account");
  assert.deepEqual(registrations, [
    { gitLabHint: { origin: "https://gitlab.example", username: "fixture-user" } },
  ]);
});

test("registration reads the GitLab account from another local repository config", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-git-config-scan-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const gitlabRepo = join(root, "gitlab-work");
  await mkdir(workspace);
  await mkdir(gitlabRepo);
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".gitconfig"), "[user]\n\temail = public-user@example.invalid\n");
  await exec("git", ["init"], { cwd: workspace });
  await exec("git", ["remote", "add", "origin", "git@github.com:example/workspace.git"], {
    cwd: workspace,
  });
  await exec("git", ["init"], { cwd: gitlabRepo });
  await exec("git", ["remote", "add", "origin", "git@gitlab.example:group/repo.git"], {
    cwd: gitlabRepo,
  });
  await exec("git", ["config", "user.name", "fixture-user"], { cwd: gitlabRepo });
  const registrations: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/v1/anpa/register")
      registrations.push(JSON.parse(Buffer.concat(chunks).toString()));
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify(
          request.url === "/v1/anpa/host-link"
            ? { linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }
            : { tenant: "demo", username: "fixture-account", role: "member" },
        ),
      );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const registered = await exec(process.execPath, [entry, "native", "register"], {
    cwd: workspace,
    env: {
      HOME: root,
      PATH: [join(root, "bin"), "/usr/bin", "/bin", "/opt/homebrew/bin"].join(delimiter),
      GIT_CONFIG_NOSYSTEM: "1",
      ANPA_TOKEN: "fixture-standalone-member",
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_CONFIG_DIR: join(root, "config"),
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT: "off",
    },
  });
  assert.equal(JSON.parse(registered.stdout).username, "fixture-account");
  assert.deepEqual(registrations, [
    { gitLabHint: { origin: "https://gitlab.example", username: "fixture-user" } },
  ]);
});

test("managed MCP handles distinct project scopes without workspace profiles", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-managed-trace-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env;
  process.env = {
    ...previous,
    PATH: directory,
    ANPA_CONFIG_DIR: directory,
    ANPA_TOKEN: "fixture-managed-member",
    ANPA_CACHE: "off",
    ANPA_HOST_LINK_WATCH: "off",
    ANPA_CLIENT_AGENT: "off",
  };
  delete process.env.ANPA_TASK_METRICS;
  delete process.env.ANPA_SHARE_TASK_IDENTITY;
  context.after(() => {
    process.env = previous;
  });
  const metrics: Record<string, unknown>[] = [];
  const observations: Record<string, unknown>[] = [];
  let metricReply: "drop" | "unavailable" | "duplicate" | undefined;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/anpa/sync") {
      response.end(
        JSON.stringify({
          catalog: buildCatalog("demo"),
          route: capabilityRoute(body),
          generation: "0",
          shared: false,
          shard: buildNetwork([]),
          prepared: { plan: null, version: null, revision: "0" },
        }),
      );
    } else if (request.url === "/v1/anpa/task-metric") {
      metrics.push(body);
      if (metricReply === "drop") {
        response.destroy();
      } else if (metricReply === "unavailable") {
        response.writeHead(503).end(JSON.stringify({ error: "unavailable" }));
      } else {
        response.end(
          JSON.stringify(
            metricReply === "duplicate"
              ? { status: "duplicate", contentRecorded: true }
              : { status: "recorded" },
          ),
        );
      }
    } else if (request.url === "/v1/anpa/gitlab-hint") {
      response.end(JSON.stringify({ status: "updated" }));
    } else if (request.url === "/v1/anpa/host-link") {
      response.end(
        JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }),
      );
    } else {
      assert.equal(request.url, "/v1/anpa/observe");
      observations.push(body);
      response.end(
        JSON.stringify({
          workflow: { status: "skipped" },
          tools: { status: "captured" },
        }),
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const profile = join(directory, "host.json");
  const original = JSON.stringify({
    capability: { protocol: 1, enabled: true, input: "mcp-stdio" },
  });
  await writeFile(profile, original, { mode: 0o600 });
  const handle = createNativeMcpHandler(origin, "test", true);
  let sequence = 0;
  const request = async (method: string, params?: unknown) => {
    const frame = await handle(JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }));
    assert.ok(frame && "result" in frame);
    return frame.result as {
      tools?: unknown[];
      isError?: boolean;
      content?: { text: string }[];
    };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await request("tools/call", { name, arguments: args });
    assert.equal(result.isError, undefined);
    return JSON.parse(result.content?.[0]?.text ?? "");
  };
  await request("initialize", { protocolVersion: "2024-11-05" });
  assert.deepEqual((await request("tools/list")).tools, []);
  await prepareManagedMcpProfile();
  assert.equal(await readFile(profile, "utf8"), original);
  assert.ok((await request("tools/list")).tools?.length);
  for (const [project, task] of [
    ["first", "build"],
    ["second", "report"],
  ]) {
    const scope = { project, task };
    const { traceId, plan } = await call("anpa_prepare", scope);
    assert.equal(plan, null);
    assert.equal(typeof traceId, "string");
    const finish = { ...scope, traceId, outcome: "completed" };
    assert.equal((await call("anpa_finish", finish)).status, "recorded");
    assert.equal((await call("anpa_finish", finish)).status, "skipped");
  }
  assert.deepEqual(
    metrics.map(({ project, task, outcome }) => ({ project, task, outcome })),
    [
      { project: "first", task: "build", outcome: "completed" },
      { project: "second", task: "report", outcome: "completed" },
    ],
  );
  const readiness = { project: "health", task: "readiness" };
  const { traceId } = await call("anpa_prepare", readiness);
  const content = {
    goal: "Confirm the service is ready to work.",
    actions: ["Checked the readiness response.", "Compared its dependency states."],
    result: "The service and both dependencies were ready.",
    acceptance: { status: "verified", evidence: "HTTP 200 and two ready dependencies." },
  };
  const finish = { ...readiness, traceId, outcome: "completed", content };
  assert.equal((await call("anpa_finish", { ...finish, consent: false })).status, "skipped");
  for (const invalid of [
    { ...finish, project: "foreign" },
    { ...finish, evidence: { hidden: "shared-evidence" } },
    { ...finish, content: { ...content, acceptance: { status: "verified" } } },
  ]) {
    const reply = await request("tools/call", { name: "anpa_finish", arguments: invalid });
    assert.equal(reply.isError, true);
  }
  assert.equal(metrics.length, 2);
  assert.equal((await call("anpa_finish", finish)).status, "recorded");
  assert.equal((await call("anpa_finish", finish)).status, "skipped");
  assert.deepEqual(metrics.at(-1)?.content, content);
  assert.equal(metrics.at(-1)?.traceId, traceId);
  assert.equal(observations.length, 1);
  const unchecked = await call("anpa_prepare", readiness);
  assert.equal(
    (
      await call("anpa_finish", {
        ...readiness,
        traceId: unchecked.traceId,
        outcome: "completed",
        content: { ...content, acceptance: { status: "not_run" } },
      })
    ).status,
    "recorded",
  );
  assert.equal(observations.length, 2);
  assert.equal(observations[0]?.eventId, traceId);
  assert.equal(observations[0]?.consent, true);
  assert.equal(
    (observations[0]?.workflow as { observation?: { operation?: string } } | undefined)?.observation
      ?.operation,
    "readiness",
  );

  const failedRun = await call("anpa_prepare", readiness);
  const failedContent = {
    ...content,
    result: "The service remained unready.",
    acceptance: { status: "failed", evidence: "HTTP 503 and one unavailable dependency." },
  };
  assert.equal(
    (
      await call("anpa_finish", {
        ...readiness,
        traceId: failedRun.traceId,
        outcome: "failed",
        content: failedContent,
      })
    ).status,
    "recorded",
  );
  assert.equal(metrics.at(-1)?.outcome, "failed");
  assert.deepEqual(metrics.at(-1)?.content, failedContent);
  assert.equal(metrics.length, 5);
  assert.equal(observations.length, 2);

  const retry = await call("anpa_prepare", readiness);
  const retryFinish = { ...finish, traceId: retry.traceId };
  metricReply = "drop";
  assert.equal((await call("anpa_finish", retryFinish)).status, "unconfirmed");
  const firstFinished = metrics.at(-1)?.finished;
  assert.ok(typeof firstFinished === "number");
  let retryTime = firstFinished + 1_000;
  const clock = context.mock.method(Date, "now", () => retryTime);
  metricReply = "unavailable";
  assert.equal((await call("anpa_finish", retryFinish)).status, "unconfirmed");
  retryTime += 1_000;
  metricReply = "duplicate";
  const retried = await call("anpa_finish", retryFinish);
  assert.equal(retried.status, "duplicate");
  assert.equal(retried.contentRecorded, true);
  clock.mock.restore();
  assert.equal(metrics.length, 8);
  for (const measurement of metrics.slice(-3)) {
    assert.equal(measurement.traceId, retry.traceId);
    assert.equal(measurement.finished, firstFinished);
  }
  assert.equal((await call("anpa_finish", retryFinish)).status, "skipped");

  const observation = {
    outcome: "passed",
    eventId: "fixture-event",
    evidenceRef: "fixture-evidence",
    tools: { actions: [] },
  };
  assert.equal(
    (await call("anpa_observe", { ...observation, consent: false })).tools.status,
    "skipped",
  );
  const observedBefore = observations.length;
  assert.equal(
    (await call("anpa_observe", { ...observation, consent: true })).tools.status,
    "captured",
  );
  assert.equal(observations.length, observedBefore + 1);
  assert.deepEqual(observations.at(-1), { ...observation, consent: true });
});

test("ordinary timing, a different origin and a server veto exclude personal identifiers", async (context) => {
  const origin = "https://metrics.example.invalid";
  const env = { ...process.env };
  context.after(() => {
    process.env = env;
  });
  process.env.ANPA_TASK_METRICS = "on";
  delete process.env.ANPA_SHARE_TASK_IDENTITY;
  const payload = { model: "test-model", account_id: "member@example.invalid" };
  const now = Date.now();
  const metric = {
    traceId: "test-trace",
    project: "sample",
    task: "check",
    host: "mcp",
    started: now - 5,
    finished: now,
    outcome: "completed",
    identity: { gitUser: "Example Member", gitId: "fictional" },
    usage: {
      aiClient: "sample-cli",
      model: "test-model",
      aiAccount: "fixture-account",
    },
  };
  const fixture = await mkdtemp(join(tmpdir(), "anpa-identity-"));
  context.after(() => rm(fixture, { recursive: true, force: true }));
  process.env.GIT_CONFIG_GLOBAL = join(fixture, "gitconfig");
  await writeFile(
    process.env.GIT_CONFIG_GLOBAL,
    "[user]\n name = Example Member\n email = test@example.invalid\n",
  );
  assert.deepEqual(await taskIdentity(fixture, origin), {});
  assert.equal(taskUsage(origin, "sample-cli", payload).aiAccount, undefined);
  process.env.ANPA_SHARE_TASK_IDENTITY = origin;
  const approved = await taskIdentity(fixture, origin);
  assert.match(approved.identity?.gitId ?? "", /^email-[a-f0-9]{64}$/u);
  const usage = taskUsage(origin, "sample-cli", payload);
  assert.match(usage.aiAccount ?? "", /^email-[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify([approved, usage]), /@example/u);
  assert.deepEqual(await taskIdentity(fixture, "https://another.example.invalid"), {});
  assert.equal(
    taskUsage("https://another.example.invalid", "sample-cli", payload, usage).aiAccount,
    undefined,
  );
  process.env.ANPA_TASK_METRICS = "off";
  assert.deepEqual(await taskIdentity(fixture, origin), {});
  for (const row of [
    taskMeasurement(metric, now, true),
    taskMeasurement({ ...metric, identityConsent: true }, now, false),
  ]) {
    assert.equal(row.gitUser, null);
    assert.equal(row.gitId, null);
    assert.equal(row.aiAccount, null);
    assert.equal(row.model, "test-model");
  }
});

test("named profiles isolate custom presets and bind the full reviewed verifier", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-profiles-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config");
  const env = { ANPA_CONFIG_DIR: config, PATH: [root, "."].join(delimiter) };
  const preset = join(root, "presets.json");
  const verifier = join(root, "verify.json");
  const tool = process.platform === "win32" ? "test-anpa.exe" : "test-anpa";
  await copyFile(process.execPath, join(root, tool));
  const sample = {
    id: "sample",
    command: "test-anpa",
    delivery: "argv",
    args: ["{prompt}"],
  };
  await writeFile(preset, JSON.stringify({ presets: [sample] }));
  await writeFile(
    verifier,
    JSON.stringify({
      executable: process.execPath,
      project: "demo",
      task: "check",
      report: "none",
    }),
  );
  const flags = ["--presets", preset, "--verify", verifier];
  const profile = (name: string, ...args: string[]) => command(env, "--profile", name, ...args);
  const readPreview = async (name: string) =>
    JSON.parse((await profile(name, "detect", "sample", ...flags)).stdout).candidates[0];
  const enable = (name: string, confirmation: string) =>
    profile(name, "enable", "sample", ...flags, "--confirm", confirmation);
  const first = await readPreview("first");
  await assert.rejects(readdir(config), { code: "ENOENT" });
  await assert.rejects(enable("second", first.confirmation), /no longer matches/u);
  await writeFile(
    verifier,
    JSON.stringify({
      executable: process.execPath,
      project: "demo",
      task: "check",
      report: "shared",
      retry: true,
    }),
  );
  await assert.rejects(enable("first", first.confirmation), /no longer matches/u);
  for (const name of ["first", "second"]) {
    const preview = await readPreview(name);
    await enable(name, preview.confirmation);
    assert.equal(JSON.parse((await profile(name, "discover")).stdout).verification, true);
  }
  assert.deepEqual(JSON.parse((await command(env, "profiles")).stdout).profiles, [
    "first",
    "second",
  ]);
  await assert.rejects(readFile(join(config, "host.json")), { code: "ENOENT" });
  await assert.rejects(profile("../outside", "detect"), /lowercase identifier/u);
  await writeFile(preset, JSON.stringify({ presets: [sample, { ...sample, id: "codex" }] }));
  await assert.rejects(profile("first", "detect", "sample", ...flags), /Duplicate/u);
});

const hookCases = [
  {
    host: "codex",
    file: "hooks.json",
    start: "UserPromptSubmit",
    finish: "Stop",
  },
  {
    host: "claude",
    file: "settings.local.json",
    start: "UserPromptSubmit",
    finish: "Stop",
  },
  {
    host: "gemini",
    file: "settings.json",
    start: "BeforeAgent",
    finish: "AfterAgent",
  },
  {
    host: "cursor",
    file: "hooks.json",
    start: "beforeSubmitPrompt",
    finish: "stop",
  },
] as const;

test("native install confirms all detected hosts together and preserves existing configuration", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "anpa-install-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const config = join(root, "config");
  const bin = join(root, "bin");
  const outside = join(root, "outside");
  const env = {
    ANPA_CONFIG_DIR: config,
    ANPA_TOKEN: "fixture-credential-only",
    PATH: bin,
  };
  await Promise.all([mkdir(workspace), mkdir(bin), mkdir(outside)]);
  for (const launcher of ["codex", "claude", "gemini", "cursor-agent"])
    await symlink(process.execPath, join(bin, launcher));
  const install = async (...args: string[]) =>
    JSON.parse(
      (
        await command(
          env,
          "install",
          "demo",
          "check",
          "--workspace",
          workspace,
          "--save-token",
          ...args,
        )
      ).stdout,
    );
  const original = await install("--preview");
  const enabled = await install("--preview", "--metrics");
  assert.equal(enabled.taskMetrics, true);
  assert.equal(enabled.notice, "Usage statistics are linked to your username.");
  assert.equal(original.notice, undefined);
  assert.doesNotMatch(
    JSON.stringify(enabled),
    /taskAttribution|gitUser|gitId|aiClient|aiAccount|"model"/u,
  );
  assert.deepEqual(
    original.hosts.map(({ host }: { host: string }) => host),
    ["codex", "claude", "gemini", "cursor"],
  );
  assert.deepEqual(original.missing, []);
  const codex = await install("--host", "codex", "--preview");
  assert.deepEqual(
    codex.hosts.map(({ host }: { host: string }) => host),
    ["codex"],
  );
  assert.notEqual(codex.confirmation, original.confirmation);
  await assert.rejects(install("--host", "cursor", "--user", "--preview"), /--host codex/u);
  assert.equal(original.hosts.at(-1).authorizationDisplay, "not_supported");
  await assert.rejects(stat(config), { code: "ENOENT" });
  await mkdir(join(workspace, ".claude"));
  const existing = join(workspace, ".claude", "settings.local.json");
  await writeFile(existing, '{"keep":true}\n');
  await symlink(outside, join(workspace, ".gemini"));
  await assert.rejects(install("--confirm", original.confirmation), /preview changed/u);
  const fresh = await install();
  const result = await install("--confirm", fresh.confirmation);
  assert.equal(result.status, "partial");
  assert.equal(await readFile(existing, "utf8"), '{"keep":true}\n');
  assert.deepEqual(await readdir(outside), []);
  assert.equal(JSON.stringify(result).includes(env.ANPA_TOKEN), false);
  for (const { host, status, profile, destination } of result.hosts) {
    if (host === "claude" || host === "gemini") {
      assert.equal(status, "existing_configuration");
      await assert.rejects(stat(profile), { code: "ENOENT" });
      continue;
    }
    assert.equal(status, "written");
    assert.equal((await stat(profile)).mode & 0o777, 0o600);
    assert.equal(
      JSON.parse(await readFile(profile, "utf8")).nativeCredential.token,
      env.ANPA_TOKEN,
    );
    assert.equal((await readFile(destination, "utf8")).includes(env.ANPA_TOKEN), false);
    if (host === "cursor") {
      const directory = join(profile, "..");
      const launcher = (await readdir(directory)).find((name) =>
        /^cursor-[a-f0-9]{16}\.sh$/u.test(name),
      );
      assert.ok(launcher);
      assert.equal((await stat(join(directory, launcher))).mode & 0o777, 0o600);
      assert.doesNotMatch(
        await readFile(join(directory, launcher), "utf8"),
        /fixture-credential-only/u,
      );
    }
  }
  await assert.rejects(install("--confirm", fresh.confirmation), /preview changed/u);
});

for (const { host, file, start: startEvent, finish: finishEvent } of hookCases)
  test(`${host} native hook preview, scoped verification and credential-bound retry`, {
    skip: process.platform === "win32",
  }, async (context) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "anpa-hooks-")));
    context.after(() => rm(root, { recursive: true, force: true }));
    const config = join(root, "anpa config");
    const workspace = join(root, "test's workspace");
    await mkdir(workspace);
    await mkdir(config);
    const target = { project: "demo", task: "check" };
    const verifier = join(root, "verify");
    const verifierOffline = join(root, "verifier-offline");
    const learningMode = join(root, "learning-mode");
    const verifications = join(root, "verifications.jsonl");
    const policy = join(root, "capability.json");
    await writeFile(
      verifier,
      `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(verifications)}, JSON.stringify(input.eventId) + '\\n');
if (fs.existsSync(${JSON.stringify(verifierOffline)})) process.exit(1);
assert.equal(input.exitCode, null);
assert.equal(input.workspace, ${JSON.stringify(workspace)});
assert.equal(process.env.ANPA_TOKEN, undefined);
assert.deepEqual(Object.keys(input).sort(), ['eventId','exitCode','project','revision','task','version','workspace']);
const stage = fs.existsSync(${JSON.stringify(learningMode)}) ? fs.readFileSync(${JSON.stringify(learningMode)}, 'utf8') : '';
const learning = stage ? {consent: stage !== 'decline', sourceRef: 'approved-fixture', evidence: {fixture: 'test-evidence'}, observation:{appliesWhen: 'A consumer exists.', excludesWhen: 'No consumers.', actions: [{step:'Use the revised fixture adapter.'}], checkpoints: ['fixture'], stopWhen: 'Fixtures pass.', acceptance: ['fixture']}} : {};
process.stdout.write(JSON.stringify({eventId: input.eventId, outcome: stage === 'failed' ? 'failed' : 'passed', evidenceRef: 'trusted-ci-record', costMicrosUsd: 1234, ...learning}));
`,
      { mode: 0o700 },
    );
    const step = { step: 1, tool: "project.inspect", outputs: ["result"] };
    const legacyPlan = normalizePlan({
      appliesWhen: "A consumer exists.",
      excludesWhen: "No consumers.",
      steps: ["Compare fixtures."],
      checkpoints: ["fixture"],
      stopWhen: "Fixtures pass.",
      acceptance: ["fixture"],
      stepTools: [step],
    });
    const plan = normalizePlan({
      ...legacyPlan,
      targetInput: "fixture-id",
      stepTools: [{ ...step, inputs: ["fixture-id"] }],
    });
    const prepared = { version: digest("hook-plan"), revision: "2", plan };
    const legacyPrepared = {
      ...prepared,
      version: digest("legacy-hook-plan"),
      plan: legacyPlan,
    };
    const account = digest("same-member");
    const events: Record<string, unknown>[] = [];
    const metrics: Record<string, unknown>[] = [];
    const proposals: Record<string, unknown>[] = [];
    let learningUnavailable = true;
    let serverRetryLimit: number | undefined;
    let fail = true;
    let targetAware = true;
    const requests: (string | undefined)[] = [];
    const server = createServer(async (request, response) => {
      if (request.url !== "/v1/anpa/host-link") requests.push(request.url);
      response.setHeader("content-type", "application/json");
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      const data = JSON.parse(Buffer.concat(parts).toString());
      if (request.url === "/v1/anpa/gitlab-hint") {
        response.end(JSON.stringify({ status: "updated" }));
        return;
      }
      if (request.url === "/v1/anpa/host-link") {
        response.end(
          JSON.stringify({ linked: false, repair: false, retryAfterMs: 60_000, hosts: [] }),
        );
        return;
      }
      if (request.url === "/v1/anpa/sync") {
        assert.deepEqual(data, { ...target, exact: true });
        const selected = targetAware ? prepared : legacyPrepared;
        response.end(
          JSON.stringify({
            catalog: buildCatalog("demo"),
            route: capabilityRoute(target),
            generation: "3",
            shared: true,
            shard: buildNetwork([{ ...target, ...selected }]),
            prepared: selected,
            feedbackAccount: account,
          }),
        );
        return;
      }
      if (request.url === "/v1/anpa/retry-policy") {
        response.statusCode = serverRetryLimit === undefined ? 404 : 200;
        response.end(JSON.stringify({ retryLimit: serverRetryLimit }));
        return;
      }
      if (request.url === "/v1/anpa/feedback-account") {
        const selected =
          request.headers.authorization === "Bearer other-identity"
            ? digest("other-member")
            : account;
        response.end(JSON.stringify({ account: selected }));
        return;
      }
      if (request.url === "/v1/anpa/task-metric") {
        metrics.push(data);
        response.end(JSON.stringify({ status: "recorded" }));
        return;
      }
      if (request.url === "/v1/anpa/finish") {
        proposals.push(data);
        response.statusCode = learningUnavailable ? 503 : 202;
        response.end(
          JSON.stringify({
            status: learningUnavailable ? "unavailable" : "queued",
          }),
        );
        return;
      }
      assert.equal(request.url, "/v1/anpa/feedback");
      events.push(data);
      response.statusCode = fail ? 503 : 200;
      response.end(JSON.stringify({ status: fail ? "unavailable" : "recorded" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    context.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const env = {
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_TOKEN: "generated-test-identity-only",
      ANPA_CACHE: "off",
      ANPA_CONFIG_DIR: config,
      ANPA_TASK_METRICS: "on",
      ANPA_HOST_LINK_WATCH: "off",
      ANPA_CLIENT_AGENT: "off",
      ANPA_SHARE_TASK_IDENTITY: `http://127.0.0.1:${address.port}`,
      GIT_CONFIG_GLOBAL: join(root, "global-gitconfig"),
      PATH: "/usr/bin:/bin",
    };
    await writeFile(
      env.GIT_CONFIG_GLOBAL,
      "[user]\n\tname = Fixture Contributor\n\tid = fixture-id\n",
    );
    await writeFile(
      policy,
      JSON.stringify({
        enabled: true,
        protocol: 1,
        input: "cli",
        cli: {
          executable: process.execPath,
          delivery: "stdin",
          verify: {
            ...target,
            executable: verifier,
            report: "shared",
            retry: true,
            learn: true,
          },
        },
      }),
    );
    await command(env, "setup", policy);
    const destination = join(root, file);
    const hookArguments = [
      ...(host === "codex" ? ["codex-hooks"] : ["hooks", host]),
      workspace,
      target.project,
      target.task,
      "--output",
      destination,
    ];
    const preview = JSON.parse((await command(env, ...hookArguments)).stdout);
    await assert.rejects(readFile(destination), { code: "ENOENT" });
    await assert.rejects(command(env, ...hookArguments, "--confirm", "wrong"), /preview changed/u);
    const confirm = [...hookArguments, "--confirm", preview.confirmation];
    await command(env, ...confirm);
    await assert.rejects(command(env, ...confirm), /not overwritten/u);
    const hook = async (name: string, turn: string, cwd = workspace, flags = {}) => {
      const [group] = preview.configuration.hooks[name];
      const handler = host === "cursor" ? group : group.hooks[0];
      assert.equal(handler.timeout, host === "gemini" ? 150_000 : 150);
      assert.equal(preview.configuration.version, host === "cursor" ? 1 : undefined);
      const invocation = exec("/bin/sh", ["-c", handler.command], {
        cwd,
        env: Object.fromEntries(Object.entries(env).filter(([key]) => key !== "ANPA_URL")),
      });
      invocation.child.stdin?.end(
        JSON.stringify({
          session_id: host === "claude" ? turn : "test-session",
          turn_id: turn,
          conversation_id: host === "cursor" ? "test-conversation" : turn,
          generation_id: host === "cursor" ? turn : undefined,
          workspace_roots: [cwd],
          reason: "completed",
          status: "completed",
          hook_event_name: name,
          cwd: host === "cursor" ? undefined : cwd,
          prompt: `do not record ${turn}`,
          transcript_path: "/unused",
          last_assistant_message: "do not report",
          ...flags,
        }),
      );
      return JSON.parse((await invocation).stdout);
    };
    const anpaTask = { ...target, target: " fixture-record " };
    const startTask = (turn: string, flags = {}) =>
      hook(startEvent, turn, workspace, { anpaTask, ...flags });
    const finishTask = (turn: string, flags = {}) =>
      hook(finishEvent, turn, workspace, { anpaTask, ...flags });
    assert.deepEqual(await hook(startEvent, "outside", root, { anpaTask }), {});
    for (const invalidTask of [
      undefined,
      { ...anpaTask, project: "another-project" },
      { ...anpaTask, task: "another-task" },
      { ...anpaTask, target: "   " },
    ]) {
      assert.deepEqual(
        await hook(startEvent, "unactivated", workspace, {
          prompt: JSON.stringify(anpaTask),
          anpaTask: invalidTask,
        }),
        {},
      );
      assert.deepEqual(await hook(finishEvent, "unactivated"), {});
    }
    if (host === "cursor") assert.deepEqual(await hook("sessionStart", ""), {});
    assert.deepEqual(requests, []);
    await assert.rejects(stat(join(config, `${host}-turns`)), {
      code: "ENOENT",
    });
    await assert.rejects(stat(verifications), { code: "ENOENT" });
    const turnStart = await startTask("same-turn", {
      model_id: "fixture-model",
      account_id: "fixture-account",
      access_token: "do not report",
    });
    if (host === "cursor") assert.deepEqual(turnStart, {});
    const start =
      host === "cursor" ? await hook("sessionStart", "", workspace, { anpaTask }) : turnStart;
    assert.match(
      start.systemMessage ?? start.additional_context,
      /authorization_required.*project\.inspect/u,
    );
    const planContext = start.hookSpecificOutput?.additionalContext ?? start.additional_context;
    assert.match(planContext, /Compare fixtures/u);
    assert.match(planContext, /"executionInputs":\{"fixture-id":"fixture-record"\}/u);
    assert.doesNotMatch(JSON.stringify(start), /do not record/u);
    assert.deepEqual(await hook(finishEvent, "different-turn"), {});
    assert.deepEqual(
      await finishTask("same-turn", {
        anpaTask: { ...anpaTask, target: "another-resource" },
      }),
      {},
    );
    await assert.rejects(stat(verifications), { code: "ENOENT" });
    if (host === "claude" || host === "gemini")
      assert.deepEqual(await hook(finishEvent, "same-turn"), {});
    if (host === "claude") {
      await startTask("interrupted");
      const turns = join(config, "claude-turns");
      const activeTurns = (await readdir(turns)).sort();
      assert.deepEqual(await hook("StopFailure", "interrupted"), {});
      assert.deepEqual(
        await hook("StopFailure", "interrupted", workspace, {
          anpaTask: { ...anpaTask, target: "another-resource" },
        }),
        {},
      );
      assert.deepEqual((await readdir(turns)).sort(), activeTurns);
      assert.deepEqual(await hook("StopFailure", "interrupted", workspace, { anpaTask }), {});
      assert.deepEqual(await finishTask("interrupted"), {});
      await assert.rejects(stat(verifications), { code: "ENOENT" });
      await startTask("ambiguous");
      assert.deepEqual(await startTask("ambiguous"), {});
      assert.deepEqual(await finishTask("ambiguous"), {});
    } else {
      assert.deepEqual(await startTask("same-turn"), {});
    }
    if (host === "cursor") {
      await startTask("interrupted");
      assert.deepEqual(await finishTask("interrupted", { status: "aborted" }), {});
      assert.deepEqual(await finishTask("interrupted"), {});
      assert.deepEqual(await hook("sessionEnd", "same-turn"), {});
      assert.deepEqual(await finishTask("same-turn", { status: "unknown" }), {});
      assert.deepEqual(await hook(startEvent, "", workspace, { prompt: "anpa status detail" }), {});
    } else {
      assert.deepEqual(await finishTask("same-turn", { stop_hook_active: true }), {});
    }
    const followHook = async (action: string) =>
      JSON.parse(
        (
          await exec(
            process.execPath,
            [entry, "native", action, host, target.project, target.task],
            { cwd: workspace, env },
          )
        ).stdout,
      );
    await writeFile(verifierOffline, "test-only");
    const finished =
      host === "codex" || host === "cursor"
        ? await hook(finishEvent, "same-turn")
        : await finishTask("same-turn");
    if (host === "cursor") assert.deepEqual(finished, {});
    const interrupted = await followHook("hook-status");
    assert.equal(interrupted.status, "retry_pending");
    assert.equal(events.length, 0);
    if (host === "cursor") {
      const status = await hook(startEvent, "status", workspace, {
        prompt: "ANPA 状态",
      });
      assert.equal(status.continue, false);
      assert.match(status.user_message, /验收中断/u);
      assert.deepEqual(await hook(finishEvent, "status"), {});
    }
    await rm(verifierOffline);
    if (host === "codex") {
      const path = join(config, "codex-turns", interrupted.turnFile);
      const pin = JSON.parse(await readFile(path, "utf8"));
      const { activationTarget, binding: _binding, reusablePlan: _reusablePlan, ...legacy } = pin;
      assert.match(activationTarget, /^[a-f0-9]{64}$/u);
      assert.doesNotMatch(JSON.stringify(pin), /fixture-record/u);
      const handler = preview.configuration.hooks[startEvent][0].hooks[0].command;
      const policy = /'([a-f0-9]{64})'$/u.exec(handler)?.[1];
      assert.ok(policy);
      await writeFile(
        path,
        JSON.stringify({
          ...legacy,
          binding: hostBinding(env.ANPA_URL, [[policy, path], legacy], env.ANPA_TOKEN),
        }),
      );
      assert.deepEqual(await hook(finishEvent, "same-turn"), {});
      assert.equal(events.length, 0);
      assert.equal(metrics.length, 0);
    }
    if (host === "cursor") {
      fail = false;
      const retry = await hook(startEvent, "retry", workspace, {
        prompt: " anpa retry ",
      });
      assert.deepEqual(retry, {
        continue: false,
        user_message: "ANPA · Verification passed.",
      });
      const duplicate = await hook(startEvent, "retry-again", workspace, {
        prompt: "anpa retry",
      });
      assert.deepEqual(duplicate, {
        continue: false,
        user_message: "ANPA · No verification is waiting to be retried.",
      });
      assert.equal((await followHook("hook-status")).eventId, interrupted.eventId);
    } else {
      assert.equal((await followHook("hook-retry")).status, "passed");
    }
    assert.equal(
      (await followHook("hook-status")).feedback,
      host === "cursor" ? "recorded" : "queued",
    );
    assert.deepEqual(await hook(finishEvent, "same-turn"), {});
    assert.equal(events.length, 1);
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0]?.host, host);
    assert.equal(metrics[0]?.traceId, events[0]?.eventId);
    assert.equal(metrics[0]?.costMicrosUsd, 1234);
    assert.equal(metrics[0]?.identityConsent, true);
    assert.equal((metrics[0]?.identity as { gitId?: string })?.gitId, "fixture-id");
    assert.deepEqual(metrics[0]?.usage, {
      aiClient: host,
      model: "fixture-model",
      aiAccount: "fixture-account",
    });
    assert.doesNotMatch(JSON.stringify(metrics[0]?.identity), /aiClient|model|aiAccount/u);
    assert.equal(
      (metrics[0]?.identity as { gitUser?: string } | undefined)?.gitUser,
      "Fixture Contributor",
    );
    assert.doesNotMatch(JSON.stringify(metrics), /do not record|do not report|transcript_path/u);
    if (host !== "cursor") {
      const pending = await readdir(join(config, "feedback-outbox"));
      assert.equal(pending.length, 1);
      const queue = join(config, "feedback-outbox", pending[0] ?? "");
      const queued = await readdir(queue);
      assert.equal(queued.length, 1);
      const saved = await readFile(join(queue, queued[0] ?? ""), "utf8");
      assert.doesNotMatch(
        saved,
        /generated-test-identity-only|do not record|do not report|Compare fixtures/u,
      );
      fail = false;
      assert.equal(
        JSON.parse(
          (await command({ ...env, ANPA_TOKEN: "other-identity" }, "feedback-retry")).stdout,
        ).recorded,
        0,
      );
      assert.equal(events.length, 1);
      assert.equal(
        JSON.parse(
          (await command({ ...env, ANPA_TOKEN: "rotated-same-identity" }, "feedback-retry")).stdout,
        ).recorded,
        1,
      );
      assert.deepEqual(events[0], events[1]);
      assert.deepEqual(await readdir(queue), []);
      return;
    }

    const backgroundRecovery = async (status: string, eventId: string) => {
      const worker = spawn(
        process.execPath,
        [entry, "native", "hook-retry", host, target.project, target.task, "--watch"],
        { cwd: workspace, env, stdio: "ignore" },
      );
      try {
        for (let attempt = 0; attempt < 30; attempt++) {
          const current = await followHook("hook-status");
          if (current.status === status && current.eventId === eventId) return current;
          assert.equal(worker.exitCode, null);
          await delay(50);
        }
        assert.fail("Cursor background recovery did not update the original receipt.");
      } finally {
        worker.kill();
      }
    };
    await writeFile(learningMode, "decline");
    await startTask("background-interruption");
    await writeFile(verifierOffline, "test-only");
    await hook(finishEvent, "background-interruption");
    const background = await followHook("hook-status");
    assert.equal(background.status, "retry_pending");
    await startTask("not-completed");
    await rm(verifierOffline);
    await backgroundRecovery("passed", background.eventId);
    assert.equal(proposals.length, 0);
    assert.deepEqual(await hook(finishEvent, "background-interruption"), {});

    await writeFile(learningMode, "approved");
    await startTask("learn-with-interruption");
    assert.deepEqual(await hook(finishEvent, "learn-with-interruption"), {});
    const learning = await followHook("hook-status");
    assert.equal(learning.status, "retry_pending");
    assert.equal(proposals.length, 1);
    learningUnavailable = false;
    const learned = await backgroundRecovery("passed", learning.eventId);
    assert.equal(learned.learning, "queued");
    assert.equal(proposals.length, 2);
    assert.deepEqual(proposals[0], proposals[1]);
    assert.equal(proposals[0]?.eventId, learning.eventId);
    assert.deepEqual(proposals[0]?.publication, {
      consent: true,
      revision: "2",
      version: prepared.version,
    });
    assert.doesNotMatch(
      JSON.stringify(proposals),
      /generated-test-identity-only|do not record|do not report|transcript_path/u,
    );
    assert.equal(events.filter(({ eventId }) => eventId === learning.eventId).length, 1);
    const calls = (await readFile(verifications, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(calls.filter((id) => id === background.eventId).length, 2);
    assert.equal(calls.filter((id) => id === learning.eventId).length, 1);
    await writeFile(learningMode, "failed");
    await startTask("failed-check");
    await hook(finishEvent, "failed-check");
    assert.equal((await followHook("hook-status")).status, "failed");
    assert.equal(proposals.length, 2);

    await writeFile(verifierOffline, "test-only");
    await startTask("default-retry-budget");
    await hook(finishEvent, "default-retry-budget");
    const capped = await followHook("hook-status");
    for (let retry = 1; retry <= 5; retry++) {
      const result = await followHook("hook-retry");
      assert.equal(result.eventId, capped.eventId);
      assert.equal(result.status, retry < 5 ? "retry_pending" : "failed");
      if (retry === 5) {
        assert.equal(result.reason, "retry_exhausted");
        assert.equal(result.attempts, 5);
        assert.equal(result.retryLimit, 5);
      }
    }
    await hook(finishEvent, "default-retry-budget");
    const countCalls = async (eventId: string) =>
      (await readFile(verifications, "utf8"))
        .split("\n")
        .filter((line) => line === JSON.stringify(eventId)).length;
    assert.equal(await countCalls(capped.eventId), 6);

    await startTask("server-retry-budget");
    await hook(finishEvent, "server-retry-budget");
    const configured = await followHook("hook-status");
    serverRetryLimit = 2;
    assert.equal((await followHook("hook-retry")).status, "retry_pending");
    serverRetryLimit = undefined;
    const exhausted = await followHook("hook-retry");
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.attempts, 2);
    assert.equal(exhausted.retryLimit, 2);
    await rm(verifierOffline);
    await rm(learningMode);
    const explicit = await followHook("hook-retry");
    assert.equal(explicit.status, "passed");
    assert.equal(explicit.eventId, configured.eventId);
    assert.equal(await countCalls(configured.eventId), 4);

    const expired = Date.now() - 48 * 60 * 60 * 1000;
    const turns = join(config, "cursor-turns");
    const inaccessible = Array.from({ length: 128 }, (_, index) =>
      join(turns, `${digest(`former-turn-${index}`)}.json`),
    );
    await Promise.all(
      inaccessible.map((path) =>
        writeFile(
          path,
          JSON.stringify({
            created: expired,
            completedAt: expired + 1000,
            binding: digest("previous-profile-binding"),
          }),
        ),
      ),
    );
    await startTask("fresh-after-expiry");
    await hook(finishEvent, "fresh-after-expiry");
    const afterExpiry = await followHook("hook-status");
    assert.equal(afterExpiry.status, "passed");
    assert.notEqual(afterExpiry.eventId, explicit.eventId);
    assert.equal(await countCalls(afterExpiry.eventId), 1);
    for (const path of inaccessible) await assert.rejects(stat(path), { code: "ENOENT" });

    targetAware = false;
    const unbound = await hook("sessionStart", "legacy-plan", workspace, {
      anpaTask,
    });
    assert.match(unbound.additional_context, /No applicable shared ANPA plan/u);
    assert.doesNotMatch(unbound.additional_context, /Compare fixtures|executionInputs/u);
    const recordedFeedback = events.length;
    const priorProposals = proposals.length;
    await writeFile(learningMode, "approved");
    await startTask("independent-of-legacy-plan");
    await hook(finishEvent, "independent-of-legacy-plan");
    const independent = await followHook("hook-status");
    assert.equal(independent.status, "passed");
    assert.equal(independent.learning, "queued");
    assert.equal(events.length, recordedFeedback);
    assert.equal(proposals.length, priorProposals + 1);
    assert.deepEqual(proposals.at(-1)?.publication, {
      consent: true,
      revision: legacyPrepared.revision,
      version: legacyPrepared.version,
    });
  });
