import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";

import { CONFIG_SCHEMA_VERSION } from "../config/index.js";
import {
  createEnterpriseControlPlane,
  createInMemoryEnterpriseStateRepository,
} from "../enterprise/index.js";
import { startLocalRuntime } from "../runtime/index.js";
import { runCli } from "./index.js";
import { supportsNodeVersion } from "./launcher.js";
import {
  createSafeDiagnosticReport,
  diagnoseEndpoint,
  formatConfiguration,
  loadConfiguration,
  normalizeManagementEndpoint,
  saveConfiguration,
} from "./management.js";

const packageVersion = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

const source = import.meta.url.endsWith(".ts");
const executableArguments = [
  ...(source ? ["--import", import.meta.resolve("tsx")] : []),
  fileURLToPath(new URL(`./index.${source ? "ts" : "js"}`, import.meta.url)),
];

const cliTestDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-cli-suite-"));
const originalCodexHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = join(cliTestDirectory, ".codex");
test.after(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  rmSync(cliTestDirectory, { force: true, recursive: true });
});

test("checks the minimum Node.js version before loading the CLI", () => {
  assert.equal(supportsNodeVersion("18.20.8"), false);
  assert.equal(supportsNodeVersion("22.13.1"), false);
  assert.equal(supportsNodeVersion("22.14.0"), true);
  assert.equal(supportsNodeVersion("22.22.3"), true);
  assert.equal(supportsNodeVersion("23.0.0"), true);
  assert.equal(supportsNodeVersion("invalid"), false);
});

test("shows concise help by default", () => {
  assert.match(runCli([]), /Usage \/ 用法:/u);
  assert.match(runCli([]), /九门赛博提督/);
  assert.match(runCli([]), /tidu doctor/u);
  assert.match(runCli([]), /tidu clients/u);
  assert.match(runCli([]), /tidu account/u);
  assert.match(runCli([]), /tidu channel/u);
  assert.match(runCli([]), /tidu config/u);
  assert.match(runCli([]), /tidu uninstall/u);
  assert.match(runCli([]), /tidu restore/u);
});

test("provides side-effect-free help for every command group", () => {
  const helpInvocations = [
    ["start", "--help"],
    ["setup", "verify", "--help"],
    ["mcp", "--help"],
    ["doctor", "--help"],
    ["clients", "--help"],
    ["clients", "connect", "codex", "--help"],
    ["clients", "rollback", "codex", "--help"],
    ["account", "--help"],
    ["account", "status", "--help"],
    ["account", "relogin", "--help"],
    ["account", "switch", "--help"],
    ["channel", "--help"],
    ["channel", "list", "--help"],
    ["channel", "run", "--help"],
    ["config", "--help"],
    ["config", "show", "--help"],
    ["config", "set", "--help"],
    ["uninstall", "--help"],
    ["restore", "--help"],
    ["version", "--help"],
    ["help", "config", "set"],
  ] as const;

  for (const invocation of helpInvocations) {
    assert.match(runCli(invocation), /Usage \/ 用法:/u, invocation.join(" "));
  }
});

test("keeps installed edition commands mutually exclusive", () => {
  const originalEdition = process.env.TIDU_EDITION;
  const originalNodeEnvironment = process.env.NODE_ENV;
  const originalDevelopmentEdition = process.env.TIDU_DEV_EDITION;
  try {
    delete process.env.NODE_ENV;
    delete process.env.TIDU_DEV_EDITION;
    delete process.env.TIDU_EDITION;
    assert.doesNotMatch(runCli([]), /tidu enterprise/u);
    assert.throws(() => runCli(["help", "enterprise"]), /not available in the personal edition/u);

    process.env.TIDU_EDITION = "enterprise";
    assert.match(runCli([]), /tidu enterprise/u);
    assert.doesNotMatch(runCli([]), /tidu setup/u);
    assert.throws(() => runCli(["help", "setup"]), /not available in the enterprise edition/u);

    process.env.TIDU_DEV_EDITION = "personal";
    assert.match(runCli([]), /tidu enterprise/u);
    assert.match(runCli([]), /tidu setup/u);
    assert.match(runCli(["enterprise", "recover-admin", "--help"]), /Usage \/ 用法:/u);
  } finally {
    if (originalEdition === undefined) delete process.env.TIDU_EDITION;
    else process.env.TIDU_EDITION = originalEdition;
    if (originalNodeEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnvironment;
    if (originalDevelopmentEdition === undefined) delete process.env.TIDU_DEV_EDITION;
    else process.env.TIDU_DEV_EDITION = originalDevelopmentEdition;
  }
});

test("prints subcommand help from the executable without starting the command", () => {
  const result = spawnSync(process.execPath, [...executableArguments, "start", "--help"], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /TIDU_PROVIDER/u);
  assert.doesNotMatch(result.stdout, /Running at/u);
});

test("reports local client discovery without credential data", () => {
  const output = runCli(["clients"]);
  assert.match(output, /Local clients/u);
  assert.match(output, /Codex/u);
  assert.match(output, /Cursor/u);
  assert.match(output, /No credentials/u);
});

test("prints the published package version", () => {
  assert.equal(runCli(["version"]), packageVersion);
});

test("rejects unsupported commands", () => {
  assert.throws(() => runCli(["unsupported"]), /Unknown command/);
});

test("runs as an executable entry point", () => {
  const result = spawnSync(process.execPath, [...executableArguments, "--version"], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim(), packageVersion);
});

test("configures and rolls back a dedicated Codex profile through the CLI", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-cli-codex-"));
  const codexHomeDirectory = join(temporaryDirectory, ".codex");
  const runtime = await startLocalRuntime({
    databasePath: ":memory:",
    port: 0,
    discoverHostProvider: false,
    provider: {
      descriptor: { type: "codex-host", model: "fixture" },
      execute: async (request) => ({
        kind: "json",
        statusCode: 200,
        body: { id: "fixture", object: "response", model: request.virtualModelId, output: [] },
      }),
    },
  });
  const runCommand = async (commandArguments: readonly string[]) => {
    const child = spawn(process.execPath, [...executableArguments, ...commandArguments], {
      env: { ...process.env, CODEX_HOME: codexHomeDirectory },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let standardOutput = "";
    let standardError = "";
    child.stdout.on("data", (chunk) => {
      standardOutput += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      standardError += chunk.toString();
    });
    const [exitCode] = (await once(child, "exit")) as [number | null];
    return { exitCode, standardOutput, standardError };
  };

  try {
    const configured = await runCommand([
      "clients",
      "connect",
      "codex",
      "--yes",
      "--endpoint",
      runtime.origin,
    ]);
    assert.equal(configured.exitCode, 0);
    assert.equal(configured.standardError, "");
    assert.match(configured.standardOutput, /configured and verified/u);
    assert.equal(existsSync(join(codexHomeDirectory, "ai-tidu9.config.toml")), true);

    const rolledBack = await runCommand(["clients", "rollback", "codex", "--yes"]);
    assert.equal(rolledBack.exitCode, 0);
    assert.equal(rolledBack.standardError, "");
    assert.match(rolledBack.standardOutput, /restored/u);
    assert.equal(existsSync(join(codexHomeDirectory, "ai-tidu9.config.toml")), false);
    const switched = await runCommand([
      "clients",
      "switch",
      "codex",
      "ai-tidu9",
      "--yes",
      "--endpoint",
      runtime.origin,
    ]);
    assert.equal(switched.exitCode, 0, switched.standardError);
    assert.match(
      readFileSync(join(codexHomeDirectory, "config.toml"), "utf8"),
      /model_provider = "ai_tidu9"/u,
    );
    const restored = await runCommand(["clients", "switch", "codex", "official", "--yes"]);
    assert.equal(restored.exitCode, 0, restored.standardError);
  } finally {
    await runtime.close();
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("setup preserves official Codex defaults without requiring a running runtime", () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-cli-setup-"));
  const codexHomeDirectory = join(temporaryDirectory, ".codex");
  const binaryDirectory = join(temporaryDirectory, "bin");
  try {
    mkdirSync(binaryDirectory, { recursive: true });
    const fakeCodex = join(binaryDirectory, "codex");
    writeFileSync(fakeCodex, '#!/bin/sh\nif [ "$2" = "get" ]; then exit 1; fi\nexit 0\n', {
      mode: 0o700,
    });
    writeFileSync(join(binaryDirectory, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const environment = {
      ...process.env,
      CODEX_HOME: codexHomeDirectory,
      HOME: temporaryDirectory,
      PATH: binaryDirectory,
    };
    const configured = spawnSync(
      process.execPath,
      [...executableArguments, "setup", "--endpoint", "http://127.0.0.1:9639", "--no-restart"],
      { encoding: "utf8", env: environment },
    );

    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /Codex AI-Tidu9 configuration prepared: ai-tidu9/u);
    assert.doesNotMatch(
      readFileSync(join(codexHomeDirectory, "config.toml"), "utf8"),
      /^\s*(model|model_provider|model_catalog_json)\s*=/mu,
    );
    assert.equal(existsSync(join(codexHomeDirectory, "ai-tidu9.config.toml")), true);
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("reuses, refreshes, and switches host-owned Codex and Cursor logins through the CLI", () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-cli-account-"));
  const codexHomeDirectory = join(temporaryDirectory, ".codex");
  const fakeBinDirectory = join(temporaryDirectory, "bin");
  const commandLogPath = join(temporaryDirectory, "commands.log");
  const cursorCommandLogPath = join(temporaryDirectory, "cursor-commands.log");
  try {
    mkdirSync(codexHomeDirectory, { mode: 0o700 });
    mkdirSync(fakeBinDirectory, { mode: 0o700 });
    writeFileSync(join(codexHomeDirectory, "auth.json"), "test-only", {
      mode: 0o600,
    });
    const fakeCodexPath = join(fakeBinDirectory, "codex");
    writeFileSync(
      fakeCodexPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
        '  printf "Logged in using ChatGPT\\n"',
        "  exit 0",
        "fi",
        'printf "%s\\n" "$*" >> "$CODEX_TEST_LOG"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const fakeCursorAgentPath = join(fakeBinDirectory, "agent");
    writeFileSync(
      fakeCursorAgentPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "status" ]; then',
        '  printf "Authenticated with Cursor\\n"',
        "  exit 0",
        "fi",
        'if [ "$1" = "acp" ] && [ "$2" = "--help" ]; then',
        '  printf "Start Agent Client Protocol server\\n"',
        "  exit 0",
        "fi",
        'if [ "$1" = "--list-models" ]; then',
        '  printf "auto - Auto (default)\\n"',
        "  exit 0",
        "fi",
        'printf "%s\\n" "$*" >> "$CURSOR_TEST_LOG"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const environment = {
      ...process.env,
      CODEX_HOME: codexHomeDirectory,
      CODEX_TEST_LOG: commandLogPath,
      CURSOR_TEST_LOG: cursorCommandLogPath,
      PATH: `${fakeBinDirectory}:${process.env.PATH ?? ""}`,
    };

    const status = spawnSync(process.execPath, [...executableArguments, "account"], {
      encoding: "utf8",
      env: environment,
    });
    assert.equal(status.status, 0);
    assert.match(status.stdout, /signed in · reusable/u);
    assert.match(status.stdout, /Cursor account: signed in/u);
    assert.match(status.stdout, /does not read, copy, store, or print tokens/u);

    const relogin = spawnSync(process.execPath, [...executableArguments, "account", "relogin"], {
      encoding: "utf8",
      env: environment,
    });
    assert.equal(relogin.status, 0);

    const switched = spawnSync(
      process.execPath,
      [...executableArguments, "account", "switch", "--yes"],
      {
        encoding: "utf8",
        env: environment,
      },
    );
    assert.equal(switched.status, 0);
    assert.deepEqual(readFileSync(commandLogPath, "utf8").trim().split("\n"), [
      "login",
      "logout",
      "login",
    ]);

    const cursorRelogin = spawnSync(
      process.execPath,
      [...executableArguments, "account", "relogin", "cursor"],
      { encoding: "utf8", env: environment },
    );
    assert.equal(cursorRelogin.status, 0);
    const cursorSwitched = spawnSync(
      process.execPath,
      [...executableArguments, "account", "switch", "cursor", "--yes"],
      { encoding: "utf8", env: environment },
    );
    assert.equal(cursorSwitched.status, 0);
    assert.deepEqual(readFileSync(cursorCommandLogPath, "utf8").trim().split("\n"), [
      "login",
      "logout",
      "login",
    ]);
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("refuses to remove a custom database path", () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-cli-uninstall-"));
  const databasePath = join(temporaryDirectory, "shared.db");
  writeFileSync(databasePath, "preserve-me", { mode: 0o600 });

  try {
    const result = spawnSync(process.execPath, [...executableArguments, "uninstall", "--yes"], {
      encoding: "utf8",
      env: {
        ...process.env,
        TIDU_DATABASE_PATH: databasePath,
        TIDU_PORT: "0",
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Custom database paths are preserved/u);
    assert.equal(existsSync(databasePath), true);
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("completely removes owned connectors, profiles, data, and snapshots", () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-cli-complete-uninstall-"));
  const binaryDirectory = join(temporaryDirectory, "bin");
  const cursorCommand = join(binaryDirectory, "cursor");
  const cursorConfiguration = join(temporaryDirectory, ".cursor", "mcp.json");
  const dataDirectory =
    process.platform === "darwin"
      ? join(temporaryDirectory, "Library", "Application Support", "AI-Tidu9")
      : process.platform === "win32"
        ? join(temporaryDirectory, "AppData", "Local", "AI-Tidu9")
        : join(temporaryDirectory, "data", "ai-tidu9");
  const snapshotDirectory = `${dataDirectory}.snapshot.test`;

  try {
    mkdirSync(binaryDirectory, { recursive: true });
    writeFileSync(cursorCommand, "", { mode: 0o700 });
    mkdirSync(join(temporaryDirectory, ".cursor"), { recursive: true });
    writeFileSync(
      cursorConfiguration,
      JSON.stringify({
        mcpServers: {
          "ai-tidu9": { command: "node", args: ["tidu", "mcp"] },
          preserved: { command: "preserved" },
        },
      }),
      { mode: 0o600 },
    );
    mkdirSync(dataDirectory, { recursive: true });
    mkdirSync(snapshotDirectory, { recursive: true });
    writeFileSync(join(dataDirectory, "tidu.db"), "test", { mode: 0o600 });

    const result = spawnSync(
      process.execPath,
      [...executableArguments, "uninstall", "--complete", "--confirm", "DELETE"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: join(temporaryDirectory, ".codex"),
          HOME: temporaryDirectory,
          LOCALAPPDATA: join(temporaryDirectory, "AppData", "Local"),
          PATH: binaryDirectory,
          TIDU_PORT: "0",
          XDG_DATA_HOME: join(temporaryDirectory, "data"),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Complete AI-Tidu9 cleanup finished/u);
    assert.equal(existsSync(dataDirectory), false);
    assert.equal(existsSync(snapshotDirectory), false);
    assert.deepEqual(JSON.parse(readFileSync(cursorConfiguration, "utf8")), {
      mcpServers: { preserved: { command: "preserved" } },
    });
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("starts the local runtime from the executable entry point", async () => {
  const child = spawn(process.execPath, [...executableArguments, "start"], {
    env: {
      ...process.env,
      TIDU_DATABASE_PATH: ":memory:",
      TIDU_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let healthVerified = false;

  try {
    let output = "";
    for await (const chunk of child.stdout) {
      output += chunk.toString();
      const origin = output.match(/Running at (http:\/\/127\.0\.0\.1:\d+)/u)?.[1];
      if (origin !== undefined) {
        const response = await fetch(`${origin}/health`);
        assert.equal(response.status, 200);
        healthVerified = true;
        break;
      }
    }
    assert.equal(healthVerified, true);
  } finally {
    if (child.exitCode === null) {
      const exitPromise = once(child, "exit");
      child.kill("SIGTERM");
      await exitPromise;
    }
  }
});

test("starts and stops the local runtime automatically with the MCP host session", async () => {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (address === null || typeof address === "string") {
    assert.fail("Expected a TCP listener address.");
  }
  const port = address.port;
  reservation.close();
  await once(reservation, "close");

  const child = spawn(
    process.execPath,
    [...executableArguments, "mcp", "--endpoint", `http://127.0.0.1:${port}`],
    {
      env: { ...process.env, TIDU_DATABASE_PATH: ":memory:" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let standardOutput = "";
  let standardError = "";
  child.stdout.on("data", (chunk) => {
    standardOutput += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    standardError += chunk.toString();
  });
  child.stdin.end(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
  );
  const [exitCode] = (await once(child, "exit")) as [number | null];

  assert.equal(exitCode, 0, standardError);
  assert.match(standardOutput, /AI-Tidu9 is an Agent runtime/u);
});

test("normalizes safe management endpoints and rejects embedded credentials", () => {
  assert.equal(normalizeManagementEndpoint(), "http://127.0.0.1:9639");
  assert.equal(
    normalizeManagementEndpoint("https://tidu.example.com/"),
    "https://tidu.example.com",
  );
  assert.throws(
    () => normalizeManagementEndpoint("https://admin:secret@tidu.example.com"),
    /cannot contain credentials/u,
  );
});

test("diagnoses and configures a running runtime through the public API", async () => {
  const runtime = await startLocalRuntime({
    databasePath: ":memory:",
    discoverHostProvider: false,
    port: 0,
  });
  let frontend: ViteDevServer | undefined;
  const originalNodeEnvironment = process.env.NODE_ENV;
  try {
    let endpoint = runtime.origin;
    if (source) {
      frontend = await createViteServer({
        configFile: false,
        root: fileURLToPath(new URL("../../ui/", import.meta.url)),
        logLevel: "silent",
        optimizeDeps: { noDiscovery: true, include: [] },
        server: {
          host: "127.0.0.1",
          port: 0,
          watch: null,
          ws: false,
          proxy: { "/api": runtime.origin, "/health": runtime.origin },
        },
      });
      await frontend.listen();
      const address = frontend.httpServer?.address();
      assert.ok(address !== undefined && address !== null && typeof address !== "string");
      endpoint = `http://127.0.0.1:${address.port}`;
    }
    const report = await diagnoseEndpoint(endpoint);
    assert.equal(report.healthy, true);
    assert.deepEqual(
      report.checks.map((check) => check.name),
      ["runtime", "configuration", "page"],
    );
    const safeReport = createSafeDiagnosticReport(report, packageVersion);
    assert.equal(safeReport.endpointScope, "local");
    assert.equal(safeReport.productVersion, packageVersion);
    assert.equal("endpoint" in safeReport, false);
    assert.doesNotMatch(JSON.stringify(safeReport), /127\.0\.0\.1/u);

    const doctorProcess = spawn(
      process.execPath,
      [...executableArguments, "doctor", "--json", "--endpoint", endpoint],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let doctorOutput = "";
    let doctorError = "";
    doctorProcess.stdout.on("data", (chunk) => {
      doctorOutput += chunk.toString();
    });
    doctorProcess.stderr.on("data", (chunk) => {
      doctorError += chunk.toString();
    });
    const [doctorExitCode] = (await once(doctorProcess, "exit")) as [number | null];
    assert.equal(doctorExitCode, 0);
    assert.equal(doctorError, "");
    const doctorReport = JSON.parse(doctorOutput) as {
      endpointScope: string;
      healthy: boolean;
      schemaVersion: string;
    };
    assert.equal(doctorReport.endpointScope, "local");
    assert.equal(doctorReport.healthy, true);
    assert.equal(doctorReport.schemaVersion, "tidu-diagnostic/1");
    assert.doesNotMatch(doctorOutput, /127\.0\.0\.1/u);

    const saved = await saveConfiguration(runtime.origin, {
      mode: "expert",
      activeProfileId: "expert-cli",
      virtualModelName: "CLI专家入口",
      activate: false,
    });
    assert.equal(saved.configuration.workspace.active.configuration.activeMode, "managed");
    assert.equal(
      saved.configuration.workspace.drafts.expert.configuration.schemaVersion,
      CONFIG_SCHEMA_VERSION,
    );
    assert.match(formatConfiguration(saved), /Expert draft: r2 · expert-cli · CLI专家入口/u);

    const activated = await saveConfiguration(runtime.origin, {
      mode: "expert",
      virtualModelName: "CLI专家入口",
      activate: true,
    });
    assert.equal(activated.configuration.workspace.active.configuration.activeMode, "expert");
    assert.equal(
      (await loadConfiguration(runtime.origin)).configuration.workspace.active.configuration
        .virtualModelName,
      "CLI专家入口",
    );
  } finally {
    if (originalNodeEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnvironment;
    await Promise.all([frontend?.close(), runtime.close()]);
  }
});

test("uses an administrator session for an enterprise configuration change from the CLI", async () => {
  const enterpriseControlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(),
  );
  const administrator = await enterpriseControlPlane.initializeAdministratorKey();
  const runtime = await startLocalRuntime({
    enterpriseControlPlane,
    discoverHostProvider: false,
    databasePath: ":memory:",
    port: 0,
  });
  try {
    const child = spawn(
      process.execPath,
      [
        ...executableArguments,
        "config",
        "set",
        "--mode",
        "managed",
        "--name",
        "Enterprise CLI fixture",
        "--activate",
        "--endpoint",
        runtime.origin,
      ],
      {
        env: {
          ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
          NODE_ENV: "production",
          TIDU_EDITION: "enterprise",
          TIDU_ENTERPRISE_ADMIN_KEY: administrator.key,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    const [exitCode] = (await once(child, "close")) as [number | null];
    assert.equal(exitCode, 0);
    assert.match(output, /Configuration saved and activated/u);
    assert.equal(output.includes(administrator.key), false);
    assert.equal(
      (await loadConfiguration(runtime.origin)).configuration.workspace.active.configuration
        .virtualModelName,
      "Enterprise CLI fixture",
    );
  } finally {
    await runtime.close();
  }
});

test("uses the originally loaded active revision when activating a saved CLI draft", async (context) => {
  const workspace = (activeRevision: number, draftRevision: number) => ({
    configuration: {
      workspace: {
        active: { revision: activeRevision },
        drafts: {
          managed: {
            revision: draftRevision,
            configuration: {
              activeProfileId: "fixture",
              virtualModelName: "Fixture model",
              modelSelection: { source: "official", model: null },
              capabilityCompletion: {},
            },
          },
        },
      },
    },
  });
  context.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    if (init?.method === "PUT") return Response.json(workspace(4, 7));
    if (init?.method === "POST") {
      assert.equal(typeof init.body, "string");
      assert.deepEqual(JSON.parse(String(init.body)), {
        expectedDraftRevision: 7,
        expectedActiveRevision: 3,
      });
      return Response.json(
        { message: "Configuration changed after it was loaded." },
        { status: 409 },
      );
    }
    return Response.json(workspace(3, 6));
  });
  await assert.rejects(
    saveConfiguration("http://127.0.0.1:9639", { mode: "managed", activate: true }),
    /Configuration changed after it was loaded/u,
  );
});

test("offers a simple interactive configuration fallback", async () => {
  const runtime = await startLocalRuntime({
    databasePath: ":memory:",
    port: 0,
  });
  const child = spawn(
    process.execPath,
    [...executableArguments, "config", "--endpoint", runtime.origin],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  try {
    let standardOutput = "";
    let standardError = "";
    let promptIndex = 0;
    const promptMarkers = [
      "Mode [managed/expert]",
      "Profile ID",
      "Virtual model name",
      "Activate after saving?",
      "Configure detected clients now?",
    ];
    const promptAnswers = ["\n", "cli-personal\n", "CLI个人入口\n", "y\n", "n\n"];
    child.stdout.on("data", (chunk) => {
      standardOutput += chunk.toString();
      const promptMarker = promptMarkers[promptIndex];
      const promptAnswer = promptAnswers[promptIndex];
      if (
        promptMarker !== undefined &&
        promptAnswer !== undefined &&
        standardOutput.includes(promptMarker)
      ) {
        promptIndex += 1;
        child.stdin.write(promptAnswer);
        if (promptIndex === promptAnswers.length) {
          child.stdin.end();
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      standardError += chunk.toString();
    });
    const [exitCode] = (await once(child, "exit")) as [number | null];
    assert.equal(exitCode, 0, standardError);
    assert.equal(standardError, "");
    assert.match(standardOutput, /\[5\/5\] Clients/u);
    assert.match(standardOutput, /Configuration saved and activated/u);
    assert.match(standardOutput, /cli-personal · CLI个人入口/u);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
    }
    await runtime.close();
  }
});
