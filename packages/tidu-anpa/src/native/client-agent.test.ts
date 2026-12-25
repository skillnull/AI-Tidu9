import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  clientAgentTiming,
  newerClientVersion,
  parseClientAgentPlan,
} from "./client-agent-plan.js";
import { digest } from "./plan.js";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const execute = promisify(execFile);

const waitFor = async (probe: () => Promise<boolean>, timeoutMs = 8_000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await probe()) return;
    await delay(50);
  }
  throw new Error("Timed out waiting for the resident service.");
};

test("client agent plan keeps host repair and clamps short intervals", () => {
  const plan = parseClientAgentPlan({
    intervalMs: 1_000,
    capabilities: [{ id: "extra-scan", kind: "cli", command: "hosts", args: ["status"] }],
  });
  assert.equal(plan.intervalMs, clientAgentTiming.hostMs);
  assert.equal(plan.capabilities[0]?.kind, "host-link");
  assert.equal(plan.capabilities[1]?.id, "extra-scan");
  assert.equal(newerClientVersion("2.0.1", "2.0.0"), true);
  assert.equal(newerClientVersion("2.0.0", "2.0.0"), false);
});

test("one API call starts the resident service and reports host status", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-client-agent-"));
  const identityFile = join(directory, "identities.json");
  const kit = `anpa_kit_${randomBytes(32).toString("base64url")}`;
  await writeFile(
    identityFile,
    JSON.stringify({
      [digest("fixture-admin")]: { tenant: "demo", user: "admin", role: "admin" },
    }),
    { mode: 0o600 },
  );
  const server = spawn(process.execPath, [cli, "serve", "--port", "0"], {
    env: {
      ANPA_ACCOUNTS_FILE: join(directory, "accounts.sqlite"),
      ANPA_ANALYTICS_FILE: join(directory, "analytics.sqlite"),
      ANPA_REGISTRATION_TENANT: "demo",
      ANPA_IDENTITIES_FILE: identityFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stopped = once(server, "close");
  let agentPid = 0;
  context.after(async () => {
    if (agentPid > 0) {
      try {
        process.kill(agentPid, "SIGTERM");
      } catch {
        // The resident service may already have exited.
      }
    }
    server.kill();
    await stopped;
    await rm(directory, { recursive: true, force: true });
  });
  const lines = createInterface({ input: server.stdout });
  let startup = "";
  for await (const line of lines) {
    startup += line;
    if (line === "}") break;
  }
  const { origin } = JSON.parse(startup) as { origin: string };
  const registered = await fetch(`${origin}/v1/anpa/register`, {
    method: "POST",
    headers: { authorization: `Bearer ${kit}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(registered.status, 200);
  const account = (await registered.json()) as { username: string };
  const hinted = await fetch(`${origin}/v1/anpa/gitlab-hint`, {
    method: "POST",
    headers: { authorization: `Bearer ${kit}`, "content-type": "application/json" },
    body: JSON.stringify({ origin: "https://gitlab.example", username: "member" }),
  });
  assert.equal(hinted.status, 200);
  await hinted.body?.cancel();

  const previous = {
    ANPA_CLIENT_AGENT: process.env.ANPA_CLIENT_AGENT,
    ANPA_HOST_LINK_WATCH: process.env.ANPA_HOST_LINK_WATCH,
    ANPA_CLIENT_AGENT_LOGIN: process.env.ANPA_CLIENT_AGENT_LOGIN,
    ANPA_CONFIG_DIR: process.env.ANPA_CONFIG_DIR,
    ANPA_TOKEN: process.env.ANPA_TOKEN,
    ANPA_URL: process.env.ANPA_URL,
    HOME: process.env.HOME,
    PATH: process.env.PATH,
  };
  process.env.ANPA_CLIENT_AGENT = "";
  process.env.ANPA_HOST_LINK_WATCH = "on";
  process.env.ANPA_CLIENT_AGENT_LOGIN = "off";
  process.env.ANPA_CONFIG_DIR = join(directory, "config");
  process.env.ANPA_TOKEN = kit;
  process.env.ANPA_URL = origin;
  process.env.HOME = directory;
  process.env.PATH = join(directory, "bin");
  await mkdir(process.env.ANPA_CONFIG_DIR, { recursive: true, mode: 0o700 });
  await mkdir(process.env.PATH, { recursive: true, mode: 0o700 });
  const hostLauncher = join(process.env.PATH, "codex");
  await writeFile(
    hostLauncher,
    [
      `#!${process.execPath}`,
      'const { existsSync, readFileSync, writeFileSync } = require("node:fs");',
      'const state = process.env.HOME + "/codex.json";',
      "const [group, action, name, separator, command, ...args] = process.argv.slice(2);",
      'if (group !== "mcp") process.exit(2);',
      'if (action === "list") console.log(existsSync(state) ? readFileSync(state, "utf8") : "[]");',
      'if (action === "add" && separator === "--") {',
      "  writeFileSync(state, JSON.stringify([{ name, enabled: true, transport: { command, args } }]));",
      "}",
    ].join("\n"),
  );
  await chmod(hostLauncher, 0o700);
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  await execute(process.execPath, [cli, "native", "whoami"], {
    env: {
      ANPA_URL: origin,
      ANPA_TOKEN: kit,
      ANPA_CONFIG_DIR: process.env.ANPA_CONFIG_DIR,
      ANPA_CLIENT_AGENT: "",
      ANPA_HOST_LINK_WATCH: "on",
      ANPA_CLIENT_AGENT_LOGIN: "off",
      HOME: directory,
      PATH: process.env.PATH,
    },
  });
  await waitFor(async () => {
    const current = await readFile(join(directory, "config", "client-agent.json"), "utf8").catch(
      () => "",
    );
    if (!current) return false;
    const parsed = JSON.parse(current) as { pid?: number };
    if (typeof parsed.pid !== "number" || parsed.pid <= 0) return false;
    agentPid = parsed.pid;
    return true;
  });
  await waitFor(async () => {
    const access = await fetch(`${origin}/v1/anpa/dashboard`, {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        section: "user-access",
        username: account.username,
      }),
    });
    if (access.status !== 200) {
      await access.body?.cancel();
      return false;
    }
    const body = (await access.json()) as {
      diagnosis?: unknown;
      links?: { host?: unknown; status?: unknown }[];
    };
    return (
      body.diagnosis !== "pending" &&
      Array.isArray(body.links) &&
      body.links.some((entry) => entry.host === "codex")
    );
  }, 15_000);

  const firstPid = agentPid;
  await execute(process.execPath, [cli, "native", "whoami"], {
    env: {
      ANPA_URL: origin,
      ANPA_TOKEN: kit,
      ANPA_CONFIG_DIR: process.env.ANPA_CONFIG_DIR,
      ANPA_CLIENT_AGENT: "",
      ANPA_HOST_LINK_WATCH: "on",
      ANPA_CLIENT_AGENT_LOGIN: "off",
      HOME: directory,
      PATH: process.env.PATH,
    },
  });
  await delay(200);
  const again = JSON.parse(
    await readFile(join(directory, "config", "client-agent.json"), "utf8"),
  ) as { pid?: number };
  assert.equal(again.pid, firstPid);
});
