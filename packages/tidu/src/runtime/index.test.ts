import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as requestHttp } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { createAgentKernel, createInMemoryTaskCapsuleStore } from "../agent/index.js";
import { CONFIG_SCHEMA_VERSION, DEFAULT_VIRTUAL_MODEL_ID } from "../config/index.js";
import type { ConfigCenterBootstrap } from "../config-center/index.js";
import { PRODUCT } from "../core/index.js";
import {
  CAPABILITY_PROVIDER_PROTOCOL_VERSION,
  createCapabilityRuntime,
  defineCapabilityProvider,
} from "../ecosystem/index.js";
import {
  createEmptyEnterpriseState,
  createEnterpriseControlPlane,
  createInMemoryEnterpriseStateRepository,
} from "../enterprise/index.js";
import type { ModelProvider } from "../providers/index.js";
import { createScalingControlPlane } from "../scaling/index.js";
import { IN_MEMORY_DATABASE_PATH, STORAGE_SCHEMA_VERSION } from "../storage/index.js";
import { evaluateCapabilityCompletionDiagnostic, startLocalRuntime } from "./index.js";

test("exposes bounded Agent task creation and control through the local API", async () => {
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Deliver", kind: "reason" }],
      }),
    },
    worker: { execute: async () => ({ summary: "Delivered" }) },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });

  try {
    const createResponse = await fetch(`${runtime.origin}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "Complete a controlled task" }),
    });
    assert.equal(createResponse.status, 201);
    const created = (await createResponse.json()) as {
      task: { taskId: string; status: string; createdAt: string };
    };
    assert.equal(created.task.status, "created");

    const listResponse = await fetch(`${runtime.origin}/api/tasks`);
    assert.equal(listResponse.status, 200);
    const list = (await listResponse.json()) as {
      available: boolean;
      tasks: Array<{ taskId: string; createdAt: string }>;
    };
    assert.equal(list.available, true);
    assert.deepEqual(
      list.tasks.map((task) => task.taskId),
      [created.task.taskId],
    );
    assert.equal(list.tasks[0]?.createdAt, created.task.createdAt);

    const resumeResponse = await fetch(
      `${runtime.origin}/api/tasks/${created.task.taskId}/control`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "resume" }),
      },
    );
    assert.equal(resumeResponse.status, 200);
    assert.equal(
      ((await resumeResponse.json()) as { task: { status: string } }).task.status,
      "completed",
    );
    const completedTaskResponse = await fetch(`${runtime.origin}/api/tasks/${created.task.taskId}`);
    assert.equal(completedTaskResponse.status, 404);

    const cancellableResponse = await fetch(`${runtime.origin}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "Cancel a controlled task" }),
    });
    const cancellable = (await cancellableResponse.json()) as {
      task: { taskId: string };
    };
    const cancelResponse = await fetch(
      `${runtime.origin}/api/tasks/${cancellable.task.taskId}/control`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "cancel" }),
      },
    );
    assert.equal(cancelResponse.status, 200);
    assert.equal(
      ((await cancelResponse.json()) as { task: { status: string } }).task.status,
      "cancelled",
    );
    const cancelledTaskResponse = await fetch(
      `${runtime.origin}/api/tasks/${cancellable.task.taskId}`,
    );
    assert.equal(cancelledTaskResponse.status, 404);
  } finally {
    await runtime.close();
  }
});

test("acquires the runtime data lock before creating or opening SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-runtime-lock-"));
  const firstPath = join(directory, "nested", "first.db");
  const secondPath = join(directory, "nested", "second.db");
  try {
    const first = await startLocalRuntime({
      databasePath: firstPath,
      discoverHostProvider: false,
      port: 0,
    });
    try {
      await assert.rejects(
        startLocalRuntime({ databasePath: secondPath, discoverHostProvider: false, port: 0 }),
        { code: "CONFIGURATION_CONFLICT" },
      );
      assert.equal(existsSync(secondPath), false);
    } finally {
      await first.close();
    }
    const second = await startLocalRuntime({
      databasePath: secondPath,
      discoverHostProvider: false,
      port: 0,
    });
    await second.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects non-loopback browser origins on a loopback runtime", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });
  try {
    const response = await new Promise<{ body: unknown; status: number }>((resolve, reject) => {
      const outgoing = requestHttp(
        `${runtime.origin}/api/enterprise/admin/initialize`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "untrusted.example",
            origin: "http://untrusted.example",
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.once("end", () => {
            resolve({
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
              status: incoming.statusCode ?? 0,
            });
          });
        },
      );
      outgoing.once("error", reject);
      outgoing.end("{}");
    });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, {
      error: "CONFIGURATION_INVALID",
      message: "Local configuration writes require the runtime loopback origin.",
    });
  } finally {
    await runtime.close();
  }
});

test("accepts matching external origins for an enterprise runtime behind its gateway", async () => {
  const enterpriseBootstrapKey = "bootstrap-fixture-".repeat(3);
  const enterpriseControlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(),
  );
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    deployment: "enterprise",
    enterpriseControlPlane,
    enterpriseBootstrapKey,
    port: 0,
  });
  try {
    const response = await new Promise<{ body: unknown; status: number }>((resolve, reject) => {
      const outgoing = requestHttp(
        `${runtime.origin}/api/enterprise/admin/initialize`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "gateway.example",
            origin: "https://gateway.example",
            "x-tidu-enterprise-bootstrap-key": enterpriseBootstrapKey,
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.once("end", () => {
            resolve({
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
              status: incoming.statusCode ?? 0,
            });
          });
        },
      );
      outgoing.once("error", reject);
      outgoing.end("{}");
    });
    assert.equal(response.status, 201);
    assert.equal(typeof (response.body as { key?: unknown }).key, "string");
  } finally {
    await runtime.close();
  }
});

test("routes Responses and Chat Completions hosts through the same Agent kernel", async () => {
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [
          {
            id: "deliver",
            title: "Deliver through the Agent kernel",
            kind: "reason",
          },
        ],
      }),
    },
    worker: {
      execute: async ({ task }) => ({
        summary: `Agent completed: ${task.goal.objective}`,
        evidence: [
          {
            kind: "model",
            integrity: "reported",
            summary: "The shared Agent worker completed the goal.",
            supportsCriteria: [0],
          },
        ],
      }),
    },
    verifier: {
      verify: async ({ evidence }) => ({
        summary: "Shared Agent result verified.",
        criteria: [
          {
            criterionIndex: 0,
            accepted: true,
            reason: "The shared Agent emitted completion evidence.",
            evidenceIds: evidence.map((item) => item.id),
          },
        ],
      }),
    },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });

  try {
    const responsesResponse = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Responses host goal",
      }),
    });
    assert.equal(responsesResponse.status, 200);
    assert.match(await responsesResponse.text(), /Agent completed: Responses host goal/u);

    const chatResponse = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "Chat host goal" }],
      }),
    });
    assert.equal(chatResponse.status, 200);
    assert.match(await chatResponse.text(), /Agent completed: Chat host goal/u);

    const cursorResponse = await fetch(`${runtime.origin}/v1/hosts/cursor/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Cursor host goal",
      }),
    });
    assert.equal(cursorResponse.status, 200);
    assert.match(await cursorResponse.text(), /Agent completed: Cursor host goal/u);

    const taskList = (await (await fetch(`${runtime.origin}/api/tasks`)).json()) as {
      tasks: Array<{ objective: string; originHost?: string }>;
    };
    assert.deepEqual(taskList.tasks, []);
  } finally {
    await runtime.close();
  }
});

test("exposes the shared capability-completion policy and bounded usage status", async () => {
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "main-model" },
    execute: async () => ({
      kind: "json",
      statusCode: 200,
      body: { choices: [{ message: { content: "{}" } }] },
    }),
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
    discoverHostProvider: false,
  });
  try {
    const response = await fetch(`${runtime.origin}/api/capability-completion`);
    assert.equal(response.status, 200);
    const status = (await response.json()) as {
      activeHost: string | null;
      available: boolean;
      codexReasoningEffortSupported: boolean;
      operational: boolean;
      configuration: { enabled: boolean; specialists: unknown[] };
      hosts: string[];
      records: unknown[];
    };
    assert.equal(status.activeHost, "openai-compatible");
    assert.equal(status.available, true);
    assert.equal(status.codexReasoningEffortSupported, false);
    assert.equal(status.operational, false);
    assert.equal(status.configuration.enabled, false);
    assert.deepEqual(status.configuration.specialists, []);
    assert.deepEqual(status.hosts, ["codex", "cursor", "cli", "ollama", "openai-compatible"]);
    assert.deepEqual(status.records, []);
  } finally {
    await runtime.close();
  }
});

const createCapabilityDiagnosticRecord = (secondaryOutcome: "failed" | "succeeded") => ({
  outcome: secondaryOutcome,
  mainResult: {
    modelId: "main:codex:official",
    host: "codex" as const,
    model: "primary-model",
    role: "main" as const,
    capabilities: ["text"],
    outcome: "succeeded" as const,
    executedModel: "primary-model",
    statusCode: 200,
    durationMilliseconds: 12,
    message: "",
  },
  secondaryResults: [
    {
      modelId: "specialist-0:cursor:official",
      host: "cursor" as const,
      model: "secondary-model",
      role: "secondary" as const,
      capabilities: ["code"],
      outcome: secondaryOutcome,
      executedModel: "secondary-model",
      statusCode: secondaryOutcome === "succeeded" ? 200 : 503,
      durationMilliseconds: 18,
      message: secondaryOutcome === "succeeded" ? "" : "Secondary model unavailable.",
    },
  ],
});

test("fails the capability-completion diagnostic when a selected secondary invocation fails", () => {
  const result = evaluateCapabilityCompletionDiagnostic(
    createCapabilityDiagnosticRecord("failed"),
    200,
  );

  assert.equal(result.httpStatus, 502);
  assert.equal(result.passed, false);
  assert.equal(result.mainInvoked, true);
  assert.equal(result.secondaryInvoked, true);
  assert.equal(result.allSelectedInvocationsSucceeded, false);
  assert.match(result.message, /secondary invocation failed/iu);
  assert.doesNotMatch(result.message, /completed successfully/iu);
});

test("passes the capability-completion diagnostic only after primary and secondary success", () => {
  const result = evaluateCapabilityCompletionDiagnostic(
    createCapabilityDiagnosticRecord("succeeded"),
    200,
  );

  assert.equal(result.httpStatus, 200);
  assert.equal(result.passed, true);
  assert.equal(result.mainInvoked, true);
  assert.equal(result.secondaryInvoked, true);
  assert.equal(result.allSelectedInvocationsSucceeded, true);
  assert.match(result.message, /completed successfully/iu);
});

test("passes the capability-completion diagnostic when a zero-capability primary is correctly skipped", () => {
  const record = createCapabilityDiagnosticRecord("succeeded");
  const result = evaluateCapabilityCompletionDiagnostic(
    {
      ...record,
      mainResult: {
        ...record.mainResult,
        outcome: "not-run",
        executedModel: null,
        skipReason: "not-selected",
        statusCode: null,
        durationMilliseconds: null,
      },
    },
    200,
  );

  assert.equal(result.httpStatus, 200);
  assert.equal(result.passed, true);
  assert.equal(result.mainInvoked, false);
  assert.equal(result.secondaryInvoked, true);
  assert.equal(result.allSelectedInvocationsSucceeded, true);
});

test("fails the capability-completion diagnostic without model execution receipts", () => {
  const record = createCapabilityDiagnosticRecord("succeeded");
  const result = evaluateCapabilityCompletionDiagnostic(
    {
      ...record,
      secondaryResults: record.secondaryResults.map((secondary) => ({
        ...secondary,
        executedModel: null,
      })),
    },
    200,
  );

  assert.equal(result.passed, false);
  assert.equal(result.httpStatus, 502);
  assert.match(result.message, /no execution receipt/iu);
});

test("starts a loopback runtime with a verifiable health endpoint", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      product: PRODUCT.name,
      runtimeMode: "installed",
      scaling: { status: "disabled" },
      status: "ok",
      storage: {
        provider: "sqlite",
        schemaVersion: STORAGE_SCHEMA_VERSION,
        status: "ok",
      },
      version: PRODUCT.version,
    });
    const services = (await (await fetch(`${runtime.origin}/api/services`)).json()) as {
      mode: string;
      services: Array<{
        actions: string[];
        command: string;
        configurationPath: string;
        endpoint: string;
        id: string;
        lifecycle: string;
        logLocation: string;
        processId: number | null;
        proxyConfigurationPath: string | null;
        status: string;
        version: string;
      }>;
    };
    assert.equal(services.mode, "installed");
    assert.deepEqual(
      services.services.map(({ id, status }) => [id, status]),
      [["tidu:runtime-p", "running"]],
    );
    assert.deepEqual(services.services[0]?.actions, ["refresh", "restart", "stop"]);
    assert.equal(services.services[0]?.configurationPath, IN_MEMORY_DATABASE_PATH);
    assert.match(services.services[0]?.logLocation ?? "", /logs\/runtime\.log$/u);
    assert.equal(services.services[0]?.proxyConfigurationPath, null);
    assert.deepEqual(
      services.services.map(({ command, endpoint, lifecycle, processId, version }) => ({
        command,
        endpoint,
        lifecycle,
        processId,
        version,
      })),
      [
        {
          command: "tidu service start tidu:runtime-p",
          endpoint: runtime.origin,
          lifecycle: "managed",
          processId: process.pid,
          version: PRODUCT.version,
        },
      ],
    );
  } finally {
    await runtime.close();
  }
});

test("restores the native macOS launch on manual switch, shutdown, and offline startup", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-native-launch-"));
  const codexHome = join(directory, ".codex");
  const launcher = join(codexHome, ".ai-tidu9-codex-client");
  const official = join(directory, "official's codex");
  const override = join(directory, "launch-environment");
  const originalEnvironment = {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
  };
  const launchEnvironment = {
    HOME: directory,
    CODEX_HOME: codexHome,
    PATH: `${directory}:${process.env.PATH ?? ""}`,
    TIDU_TEST_LAUNCH_ENVIRONMENT: override,
  };
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "config.toml"), 'model = "fixture-official"\n');
  writeFileSync(override, official);
  writeFileSync(
    join(directory, "launchctl"),
    '#!/bin/sh\ncase "$1:$2" in\ngetenv:CODEX_CLI_PATH) /bin/cat "$TIDU_TEST_LAUNCH_ENVIRONMENT";;\nsetenv:CODEX_CLI_PATH) printf %s "$3" > "$TIDU_TEST_LAUNCH_ENVIRONMENT";;\nunsetenv:CODEX_CLI_PATH) : > "$TIDU_TEST_LAUNCH_ENVIRONMENT";;\n*) exit 1;;\nesac\n',
    { mode: 0o700 },
  );
  writeFileSync(official, '#!/bin/sh\nprintf "%s\\n" "$$" "$CODEX_CLI_PATH" "$@"\n', {
    mode: 0o700,
  });
  Object.assign(process.env, launchEnvironment);
  context.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.TIDU_TEST_LAUNCH_ENVIRONMENT;
    rmSync(directory, { recursive: true, force: true });
  });

  const reserved = createServer();
  await new Promise<void>((resolveListening) => reserved.listen(0, "127.0.0.1", resolveListening));
  const address = reserved.address();
  await new Promise<void>((resolveClose) => reserved.close(() => resolveClose()));
  assert.ok(address !== null && typeof address === "object");

  const appServerArgs = ["app-server", "--print-startup-config", "argument with spaces"];
  const runExecutable = promisify(execFile);
  const assertNativeLaunch = async (expectedOverride: string, useRelay: boolean) => {
    assert.equal(readFileSync(override, "utf8"), expectedOverride);
    const { stdout } = await runExecutable(
      "/bin/sh",
      ["-c", 'printf "%s\\n" "$$"; exec "$@"', "launch-test", launcher, ...appServerArgs],
      { env: { ...launchEnvironment, CODEX_CLI_PATH: launcher }, timeout: 15_000 },
    );
    const [launchPid, nativePid, inheritedOverride, ...receivedArgs] = stdout.trimEnd().split("\n");
    assert.deepEqual(receivedArgs, appServerArgs);
    if (useRelay) assert.notEqual(nativePid, launchPid);
    else {
      assert.equal(nativePid, launchPid);
      assert.equal(inheritedOverride, official);
    }
  };

  for (const exit of ["managed-shutdown", "offline-startup"]) {
    const runtime = await startLocalRuntime({
      databasePath: IN_MEMORY_DATABASE_PATH,
      discoverHostProvider: false,
      host: "127.0.0.1",
      port: exit === "managed-shutdown" ? address.port : 0,
      provider: {
        descriptor: { type: "codex-host", model: "fixture-official" },
        execute: async (request) => ({
          kind: "json",
          statusCode: 200,
          body: { id: "verified", object: "response", model: request.virtualModelId, output: [] },
        }),
      },
    });
    try {
      const send = (path: string, body: object) =>
        fetch(`${runtime.origin}/api/clients/codex/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const prepared = await send("connect", {});
      assert.equal(prepared.status, 200);
      await assertNativeLaunch(official, false);
      const switchMode = async (mode: "official" | "ai-tidu9") => {
        const response = await send("configuration", { mode });
        assert.deepEqual(await response.json(), {
          activeMode: mode,
          endpoint: runtime.origin,
          installed: true,
          model: "ai-tidu9-config",
          requiresAppRestart: true,
        });
        assert.equal(response.status, 200);
      };
      if (exit === "managed-shutdown") {
        writeFileSync(override, launcher);
        const stale = await fetch(`${runtime.origin}/api/clients/codex/configuration`);
        assert.equal(stale.status, 200);
        assert.deepEqual(await stale.json(), {
          activeMode: "official",
          endpoint: runtime.origin,
          installed: true,
          model: "ai-tidu9-config",
          needsOfficialLaunchRestore: true,
        });
        await switchMode("official");
        await assertNativeLaunch(official, false);
      }
      await switchMode("ai-tidu9");
      await assertNativeLaunch(launcher, true);
      await switchMode("official");
      await assertNativeLaunch(official, false);
      assert.equal((await fetch(`${runtime.origin}/health`)).status, 200);
      await switchMode("ai-tidu9");
    } finally {
      await runtime.close();
    }
    await assertNativeLaunch(exit === "managed-shutdown" ? official : launcher, false);
    assert.equal(readFileSync(override, "utf8"), official);
    assert.match(
      readFileSync(join(codexHome, "config.toml"), "utf8"),
      /^model = "fixture-official"/u,
    );
  }
});

test("configures the complete Codex dual-channel entry through the browser development proxy", async () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "tidu-runtime-codex-"));
  const executableDirectory = join(temporaryRoot, "bin");
  const codexHomeDirectory = join(temporaryRoot, "codex-home");
  const codexExecutable = join(executableDirectory, "codex");
  const originalEnvironment = {
    codexHome: process.env.CODEX_HOME,
    executablePath: process.env.PATH,
    nodeEnvironment: process.env.NODE_ENV,
    runtimePort: process.env.TIDU_RUNTIME_PORT,
  };
  mkdirSync(executableDirectory, { recursive: true });
  mkdirSync(codexHomeDirectory, { recursive: true });
  writeFileSync(join(codexHomeDirectory, "config.toml"), 'model = "official-test"\n', {
    mode: 0o600,
  });
  writeFileSync(
    join(codexHomeDirectory, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "official-test",
          display_name: "Official Test",
          visibility: "list",
          supported_in_api: true,
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    codexExecutable,
    '#!/bin/sh\nif [ "$2" = "get" ]; then exit 1; fi\nif [ "$2" = "add" ]; then exit 0; fi\nexit 1\n',
  );
  chmodSync(codexExecutable, 0o700);
  process.env.CODEX_HOME = codexHomeDirectory;
  process.env.PATH = `${executableDirectory}:${originalEnvironment.executablePath ?? ""}`;
  let providerFailure: Error | undefined;
  let pauseProbe: ((signal?: AbortSignal) => Promise<void>) | undefined;
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "official-test" },
    execute: async (request) => {
      if (providerFailure !== undefined) throw providerFailure;
      await pauseProbe?.(request.signal);
      return {
        kind: "json",
        statusCode: 200,
        body: {
          id: "verified",
          object: "response",
          model: request.virtualModelId,
          output: [],
        },
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
    provider,
  });
  let frontend: ViteDevServer | undefined;

  try {
    process.env.TIDU_RUNTIME_PORT = new URL(runtime.origin).port;
    frontend = await createViteServer({
      configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { host: "127.0.0.1", port: 0, watch: null, ws: false },
    });
    await frontend.listen();
    const address = frontend.httpServer?.address();
    assert.ok(address !== undefined && address !== null && typeof address !== "string");
    const browserOrigin = `http://127.0.0.1:${address.port}`;
    const browserHeaders = { "content-type": "application/json", origin: browserOrigin };
    const response = await fetch(`${browserOrigin}/api/clients/codex/connect`, {
      method: "POST",
      headers: browserHeaders,
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      activeMode: "official",
      connected: true,
      model: "ai-tidu9-config",
      profile: "ai-tidu9",
    });
    const statusResponse = await fetch(`${browserOrigin}/api/clients/codex/configuration`);
    assert.equal(statusResponse.status, 200);
    assert.deepEqual(await statusResponse.json(), {
      activeMode: "official",
      endpoint: runtime.origin,
      installed: true,
      model: "ai-tidu9-config",
    });
    const modelSelectionResponse = await fetch(`${browserOrigin}/api/clients/codex/configuration`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ model: "ai-tidu9-config" }),
    });
    assert.equal(modelSelectionResponse.status, 422);
    assert.match(
      JSON.stringify(await modelSelectionResponse.json()),
      /configuration mode must be official or ai-tidu9/iu,
    );
    const tiduModeResponse = await fetch(`${browserOrigin}/api/clients/codex/configuration`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ mode: "ai-tidu9" }),
    });
    assert.equal(tiduModeResponse.status, 200);
    assert.equal(
      ((await tiduModeResponse.json()) as { activeMode: string }).activeMode,
      "ai-tidu9",
    );
    const tiduConfiguration = readFileSync(join(codexHomeDirectory, "config.toml"), "utf8");
    assert.match(tiduConfiguration, /model = "ai-tidu9-config"/u);
    assert.match(tiduConfiguration, /model_provider = "ai_tidu9"/u);
    const catalog = JSON.parse(
      readFileSync(join(codexHomeDirectory, ".ai-tidu9-model-catalog.json"), "utf8"),
    ) as { models: { slug: string }[] };
    assert.deepEqual(
      catalog.models.map(({ slug }) => slug),
      ["ai-tidu9-config"],
    );
    const officialModeResponse = await fetch(`${browserOrigin}/api/clients/codex/configuration`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ mode: "official" }),
    });
    assert.equal(officialModeResponse.status, 200);
    const officialConfiguration = readFileSync(join(codexHomeDirectory, "config.toml"), "utf8");
    assert.match(officialConfiguration, /^model = "official-test"/u);
    assert.match(officialConfiguration, /\[model_providers\.ai_tidu9\]/u);
    assert.doesNotMatch(officialConfiguration, /AI-Tidu9 managed default:start/u);
    for (const cancellation of ["superseded", "disconnect"]) {
      let markStarted: (() => void) | undefined;
      let markAborted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const aborted = new Promise<void>((resolve) => {
        markAborted = resolve;
      });
      pauseProbe = (signal) =>
        new Promise<void>((_resolve, reject) => {
          const abort = () => {
            markAborted?.();
            reject(new Error("fixture cancelled"));
          };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
          markStarted?.();
        });
      const controller = new AbortController();
      const pending = fetch(`${browserOrigin}/api/clients/codex/configuration`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({ mode: "ai-tidu9" }),
        signal: controller.signal,
      }).then(
        (response) => response.status,
        () => "disconnected",
      );
      await started;
      if (cancellation === "disconnect") controller.abort();
      else {
        const restored = await fetch(`${browserOrigin}/api/clients/codex/configuration`, {
          method: "POST",
          headers: browserHeaders,
          body: JSON.stringify({ mode: "official" }),
        });
        assert.equal(restored.status, 200);
      }
      assert.notEqual(await pending, 200);
      await aborted;
      pauseProbe = undefined;
      const configurationStatus = await fetch(`${browserOrigin}/api/clients/codex/configuration`);
      assert.equal(
        ((await configurationStatus.json()) as { activeMode: string }).activeMode,
        "official",
      );
    }
    for (const browserRequest of [
      { origin: browserOrigin, headers: new Headers({ "content-type": "application/json" }) },
      {
        origin: `http://localhost:${address.port}`,
        headers: new Headers({
          "content-type": "application/json",
          origin: `http://localhost:${address.port}`,
        }),
      },
    ]) {
      const repeatedOfficialResponse = await fetch(
        `${browserRequest.origin}/api/clients/codex/configuration`,
        {
          method: "POST",
          headers: browserRequest.headers,
          body: JSON.stringify({ mode: "official" }),
        },
      );
      const repeatedOfficialBody = await repeatedOfficialResponse.text();
      assert.equal(repeatedOfficialResponse.status, 200, repeatedOfficialBody);
    }
    providerFailure = new Error("official session expired");
    const failedSwitchResponse = await fetch(`${browserOrigin}/api/clients/codex/configuration`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ mode: "ai-tidu9" }),
    });
    assert.equal(failedSwitchResponse.status, 503);
    const failedSwitch = (await failedSwitchResponse.json()) as {
      failureSource: string;
      nextSteps: string[];
      reason: string;
      reasonCode: string;
    };
    assert.equal(failedSwitch.failureSource, "official-codex");
    assert.equal(failedSwitch.reasonCode, "provider_request_failed");
    assert.match(failedSwitch.reason, /official session expired/u);
    assert.equal(
      failedSwitch.nextSteps.some((step) => step.includes("codex login status")),
      true,
    );
    const retainedConfiguration = readFileSync(join(codexHomeDirectory, "config.toml"), "utf8");
    assert.match(retainedConfiguration, /^model = "official-test"/u);
    assert.match(retainedConfiguration, /\[model_providers\.ai_tidu9\]/u);
    assert.doesNotMatch(retainedConfiguration, /AI-Tidu9 managed default:start/u);
    for (const origin of [
      "https://untrusted.example",
      runtime.origin,
      browserOrigin.replace("127.0.0.1", "untrusted.example"),
      browserOrigin.replace("http:", "https:"),
      "null",
    ]) {
      const deniedResponse = await fetch(`${browserOrigin}/api/clients/codex/configuration`, {
        method: "POST",
        headers: { ...browserHeaders, origin },
        body: JSON.stringify({ mode: "ai-tidu9" }),
      });
      assert.equal(deniedResponse.status, 422, origin);
      assert.match(JSON.stringify(await deniedResponse.json()), /origin/iu);
    }
    assert.equal(
      (
        (await (await fetch(`${browserOrigin}/api/clients/codex/configuration`)).json()) as {
          activeMode: string;
        }
      ).activeMode,
      "official",
    );
  } finally {
    await frontend?.close();
    await runtime.close();
    if (originalEnvironment.codexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = originalEnvironment.codexHome;
    }
    if (originalEnvironment.runtimePort === undefined) delete process.env.TIDU_RUNTIME_PORT;
    else process.env.TIDU_RUNTIME_PORT = originalEnvironment.runtimePort;
    if (originalEnvironment.nodeEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment.nodeEnvironment;
    process.env.PATH = originalEnvironment.executablePath;
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test("rejects local Codex client configuration in enterprise deployments", async () => {
  const enterpriseControlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(),
  );
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    enterpriseControlPlane,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/api/clients/codex/connect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "PERSONAL_EDITION_ONLY" });
  } finally {
    await runtime.close();
  }
});

test("exposes capability providers through one bounded SDK API", async () => {
  const provider = defineCapabilityProvider({
    manifest: {
      id: "company.reviewer",
      name: "Company reviewer",
      version: "1.0.0",
      protocolVersion: CAPABILITY_PROVIDER_PROTOCOL_VERSION,
      kind: "agent",
      source: "enterprise",
      capabilities: ["code.review"],
      permissions: ["agent.delegate"],
      trust: "trusted",
    },
    invoke: async ({ input }) => ({ output: { reviewed: input } }),
  });
  const runtime = await startLocalRuntime({
    capabilityProviders: [provider],
    capabilityRuntime: createCapabilityRuntime({
      grantedPermissions: ["agent.delegate"],
    }),
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });

  try {
    const listResponse = await fetch(`${runtime.origin}/v1/ecosystem/providers`);
    assert.equal(listResponse.status, 200);
    assert.equal(
      ((await listResponse.json()) as { providers: Array<{ id: string }> }).providers[0]?.id,
      "company.reviewer",
    );

    const invokeResponse = await fetch(
      `${runtime.origin}/v1/ecosystem/providers/company.reviewer/invoke`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operation: "agent.delegate", input: "change" }),
      },
    );
    assert.equal(invokeResponse.status, 200);
    assert.deepEqual(await invokeResponse.json(), {
      output: { reviewed: "change" },
    });
  } finally {
    await runtime.close();
  }
});

test("prevents concurrent runtimes from owning the same persistent data", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-runtime-lock-"));
  const databasePath = join(temporaryDirectory, "AI-Tidu9", "tidu.db");
  const firstRuntime = await startLocalRuntime({ databasePath, port: 0 });

  try {
    await assert.rejects(
      startLocalRuntime({ databasePath, port: 0 }),
      (error) => error instanceof Error && error.message.includes("running personal runtime"),
    );
    await firstRuntime.close();
    const restartedRuntime = await startLocalRuntime({ databasePath, port: 0 });
    await restartedRuntime.close();
  } finally {
    await firstRuntime.close();
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("reads account usage without starting an inactive host model session", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-usage-metadata-"));
  const previousPath = process.env.PATH;
  const callsPath = join(directory, "host-calls.jsonl");
  const command = join(directory, "agent");
  writeFileSync(
    command,
    `#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(callsPath)},JSON.stringify(args)+'\\n');
if(args[0]==='status'){console.log('Authenticated');process.exit(0)}
if(args[0]==='acp'&&args[1]==='--help'){console.log('Agent Client Protocol ACP');process.exit(0)}
process.exit(1);
`,
  );
  chmodSync(command, 0o700);
  const codex = join(directory, "codex");
  writeFileSync(codex, "#!/bin/sh\nprintf 'Not logged in\\n'\nexit 1\n");
  chmodSync(codex, 0o700);
  process.env.PATH = directory;
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });
  try {
    const response = await fetch(`${runtime.origin}/api/host-usage`);
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as {
      cursor: { agentStatus: string; model: string | null };
    };
    assert.equal(snapshot.cursor.agentStatus, "authenticated");
    assert.equal(snapshot.cursor.model, null);
    assert.deepEqual(
      readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [["status"], ["acp", "--help"], ["--list-models"]],
    );
  } finally {
    await runtime.close();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("serves the local configuration center and its bootstrap API", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const pageResponse = await fetch(runtime.origin);
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get("content-type") ?? "", /^text\/html/u);
    assert.match(pageResponse.headers.get("content-security-policy") ?? "", /default-src 'self'/u);
    assert.equal(pageResponse.headers.get("x-frame-options"), "DENY");
    const page = await pageResponse.text();
    assert.match(page, /九门赛博提督/u);

    const assetPath = page.match(/src="(\/assets\/[^"]+\.js)"/u)?.[1];
    assert.notEqual(assetPath, undefined);
    const assetResponse = await fetch(`${runtime.origin}${assetPath}`);
    assert.equal(assetResponse.status, 200);
    assert.match(assetResponse.headers.get("content-type") ?? "", /^text\/javascript/u);
    assert.match(await assetResponse.text(), /安装与使用指南/u);

    const bootstrapResponse = await fetch(`${runtime.origin}/api/config-center`);
    assert.equal(bootstrapResponse.status, 200);
    const bootstrap = (await bootstrapResponse.json()) as ConfigCenterBootstrap;
    assert.equal(bootstrap.product.name, PRODUCT.name);
    assert.equal(bootstrap.storage.provider, "sqlite");
    assert.deepEqual(bootstrap.runtime.provider, {
      configured: false,
      type: null,
      model: null,
    });
    assert.equal(
      bootstrap.configuration.workspace.active.configuration.schemaVersion,
      CONFIG_SCHEMA_VERSION,
    );
    assert.equal(bootstrap.configuration.workspace.active.configuration.activeMode, "managed");
    assert.equal(bootstrap.configuration.editable, true);
    assert.equal(bootstrap.clients.privacy, "metadata-only");
  } finally {
    await runtime.close();
  }
});

test("routes ordinary inference through one Agent model call and preserves reasoning strength", async () => {
  const requests: Array<{
    protocol: string;
    model: unknown;
    virtualModelId: string;
    reasoning: unknown;
    reasoningEffort: unknown;
    role: unknown;
    toolChoice: unknown;
    tools: unknown;
  }> = [];
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "upstream-test-model" },
    execute: async (request) => {
      requests.push({
        protocol: request.protocol,
        model: request.body.model,
        virtualModelId: request.virtualModelId,
        reasoning: request.body.reasoning,
        reasoningEffort: request.body.reasoning_effort,
        role: request.routing?.role,
        toolChoice: request.body.tool_choice,
        tools: request.body.tools,
      });
      return {
        kind: "json",
        statusCode: 200,
        upstreamModel: "upstream-test-model",
        body:
          request.protocol === "chat-completions"
            ? {
                id: "chatcmpl-test",
                object: "chat.completion",
                model: request.virtualModelId,
                choices: [{ message: { content: "hello from chat" } }],
                usage: {
                  prompt_tokens: 12,
                  completion_tokens: 5,
                  total_tokens: 17,
                },
              }
            : {
                id: "resp-test",
                object: "response",
                model: request.virtualModelId,
                status: "completed",
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "hello from responses" }],
                  },
                ],
                usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
              },
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
  });

  try {
    const bootstrapResponse = await fetch(`${runtime.origin}/api/config-center`);
    const bootstrap = (await bootstrapResponse.json()) as ConfigCenterBootstrap;
    assert.deepEqual(bootstrap.runtime.provider, {
      configured: true,
      type: "openai-compatible",
      model: "upstream-test-model",
    });

    const chatResponse = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    assert.equal(chatResponse.status, 200);
    assert.equal(chatResponse.headers.get("x-ai-tidu9"), "true");
    const chatBody = (await chatResponse.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
    };
    assert.equal(chatBody.model, "ai-tidu9-config");
    const chatText = chatBody.choices[0]?.message.content ?? "";
    assert.equal(chatText, "hello from chat");
    assert.deepEqual(chatBody.usage, {
      prompt_tokens: 12,
      completion_tokens: 5,
      total_tokens: 17,
    });

    const responsesResponse = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "hello",
        reasoning: { effort: "high" },
        tools: [
          {
            type: "function",
            name: "read_file",
            parameters: { type: "object" },
          },
        ],
        tool_choice: "auto",
      }),
    });
    assert.equal(responsesResponse.status, 200);
    const responsesBody = (await responsesResponse.json()) as {
      model: string;
      output: Array<{ content?: Array<{ text?: string }> }>;
      usage: {
        input_tokens: number;
        output_tokens: number;
        total_tokens: number;
      };
    };
    assert.equal(responsesBody.model, "ai-tidu9-config");
    const responsesText = responsesBody.output
      .flatMap((item) => item.content ?? [])
      .map((content) => content.text ?? "")
      .join("");
    assert.equal(responsesText, "hello from responses");
    assert.deepEqual(responsesBody.usage, {
      input_tokens: 20,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 8,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 28,
    });
    const imageOnlyResponse = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_image",
                image_url:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              },
            ],
          },
        ],
        tools: [],
        tool_choice: "none",
      }),
    });
    assert.equal(imageOnlyResponse.status, 200);
    const streamedChatResponse = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "stream usage" }],
        stream: true,
      }),
    });
    assert.equal(streamedChatResponse.status, 200);
    assert.match(
      await streamedChatResponse.text(),
      /"usage":\{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17\}/u,
    );
    assert.deepEqual(requests, [
      {
        protocol: "chat-completions",
        model: "ai-tidu9-config",
        virtualModelId: "ai-tidu9-config",
        reasoning: undefined,
        reasoningEffort: undefined,
        role: "worker",
        toolChoice: undefined,
        tools: undefined,
      },
      {
        protocol: "responses",
        model: "ai-tidu9-config",
        virtualModelId: "ai-tidu9-config",
        reasoning: { effort: "high" },
        reasoningEffort: undefined,
        role: "worker",
        toolChoice: "auto",
        tools: [
          {
            type: "function",
            name: "read_file",
            parameters: { type: "object" },
          },
        ],
      },
      {
        protocol: "responses",
        model: "ai-tidu9-config",
        virtualModelId: "ai-tidu9-config",
        reasoning: undefined,
        reasoningEffort: undefined,
        role: "worker",
        toolChoice: "none",
        tools: [],
      },
      {
        protocol: "chat-completions",
        model: "ai-tidu9-config",
        virtualModelId: "ai-tidu9-config",
        reasoning: undefined,
        reasoningEffort: undefined,
        role: "worker",
        toolChoice: undefined,
        tools: undefined,
      },
    ]);
  } finally {
    await runtime.close();
  }
});

test("makes Codex history portable before a managed request reaches another provider", async () => {
  let receivedInput: unknown;
  let receivedPreviousResponse: unknown;
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "portable-history-model" },
    execute: async (request) => {
      receivedInput = request.body.input;
      receivedPreviousResponse = request.body.previous_response_id;
      const unsafeItems = (Array.isArray(receivedInput) ? receivedInput : []).filter(
        (item) => item.type !== "message",
      );
      if (unsafeItems.length > 0 || receivedPreviousResponse !== null)
        throw new Error(
          "Persisted response contains hosted-tool, compaction, or unverifiable hidden reasoning state that Rustponses cannot replay.",
        );
      return {
        kind: "json",
        statusCode: 200,
        upstreamModel: "portable-history-model",
        body: {
          id: "portable-history-response",
          object: "response",
          model: request.virtualModelId,
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "continued safely" }],
            },
          ],
        },
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
    discoverHostProvider: false,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "official-model-alias",
        previous_response_id: "response-owned-by-another-provider",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "first question" }],
          },
          {
            type: "reasoning",
            id: "rs-provider-private",
            summary: [{ type: "summary_text", text: "Reusable public summary" }],
            encrypted_content: "provider-private-ciphertext",
          },
          { type: "compaction", encrypted_content: "provider-private-compaction" },
          {
            type: "file_search_call",
            id: "old-search",
            results: [{ text: "Public retrieved evidence" }],
          },
          { type: "computer_call", id: "old-computer", action: { type: "screenshot" } },
          {
            type: "code_interpreter_call",
            id: "old-code",
            code: "print(42)",
            outputs: [{ type: "logs", logs: "42" }],
          },
          { type: "mcp_call", id: "old-tool", name: "inspect", output: "Public tool result" },
          {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            encrypted_content: "provider-private-message",
            content: [
              { type: "output_text", text: "first answer" },
              { type: "compaction", encrypted_content: "provider-private-part" },
            ],
          },
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "follow-up question" }],
          },
        ],
      }),
    });

    assert.equal(response.status, 200);
    assert.match(await response.text(), /continued safely/u);
    assert.equal(receivedPreviousResponse, null);
    assert.doesNotMatch(
      JSON.stringify(receivedInput),
      /encrypted_content|provider-private-ciphertext|provider-private-compaction|"type":"compaction"/u,
    );
    assert.match(JSON.stringify(receivedInput), /Reusable public summary/u);
    assert.match(JSON.stringify(receivedInput), /first answer/u);
    assert.match(JSON.stringify(receivedInput), /follow-up question/u);
    assert.match(JSON.stringify(receivedInput), /Public retrieved evidence/u);
    assert.match(JSON.stringify(receivedInput), /Public tool result/u);
  } finally {
    await runtime.close();
  }
});

test("routes the standard OpenAI endpoint through the configured host adapter", async () => {
  const routedHosts: Array<string | undefined> = [];
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "gpt-test" },
    execute: async (request) => {
      routedHosts.push(request.routing?.host);
      request.onExecutionReceipt?.({
        host: "codex",
        model: "gpt-test",
        role: request.routing?.role ?? "main",
        capabilities: request.routing?.availableCapabilities ?? ["text"],
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      });
      return {
        kind: "json",
        statusCode: 200,
        upstreamModel: "gpt-test",
        body: {
          id: "resp-host-route",
          object: "response",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "ok" }],
            },
          ],
          usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        },
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "ai-tidu9-config", input: "hello" }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      usage?: { total_tokens?: number };
    };
    assert.equal(body.usage?.total_tokens, 6);
    assert.deepEqual(routedHosts, ["codex"]);
  } finally {
    await runtime.close();
  }
});

test("streams real upstream output deltas through the Agent Responses lifecycle", async () => {
  const encoder = new TextEncoder();
  let upstreamStreamRequested = false;
  let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "upstream-test-model" },
    execute: async (request) => {
      upstreamStreamRequested = request.body.stream === true;
      return {
        kind: "stream",
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            upstreamController = controller;
            controller.enqueue(
              encoder.encode(
                'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"upstream-commentary","type":"message","status":"in_progress","role":"assistant","phase":"commentary","content":[]}}\n\nevent: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"upstream-commentary","output_index":0,"content_index":0,"delta":"checking source"}\n\nevent: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"upstream-commentary","type":"message","status":"completed","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"checking source"}]}}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"verifying config\\n\\n"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: response.reasoning_brief.delta\ndata: {"type":"response.reasoning_brief.delta","delta":"; future summary"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello "}\n\n',
              ),
            );
          },
        }),
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "hello",
        stream: true,
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(upstreamStreamRequested, true);
    const reader = response.body?.getReader();
    assert.notEqual(reader, undefined);
    const decoder = new TextDecoder();
    let events = "";
    while (!events.includes('"delta":"hello "')) {
      const chunk = await reader?.read();
      assert.equal(chunk?.done, false);
      events += decoder.decode(chunk?.value, { stream: true });
    }
    assert.doesNotMatch(events, /event: response\.completed/u);
    assert.match(events, /"type":"reasoning"/u);
    assert.match(events, /checking source/u);
    assert.match(events, /verifying config/u);
    assert.match(events, /future summary/u);
    assert.match(events, /"phase":"final_answer"/u);
    assert.doesNotMatch(events, /执行路径已确认/u);
    assert.doesNotMatch(events, /Request: Codex|Execution task:|Codex · .* · text/u);
    upstreamController?.enqueue(
      encoder.encode(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}\n\n',
      ),
    );
    upstreamController?.enqueue(
      encoder.encode(
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"checking source"}]},{"type":"message","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"hello world"}]}],"usage":{"input_tokens":30,"input_tokens_details":{"cached_tokens":7,"cache_write_tokens":2},"output_tokens":12,"output_tokens_details":{"reasoning_tokens":3},"total_tokens":42}}}\n\n',
      ),
    );
    upstreamController?.enqueue(encoder.encode("data: [DONE]\n\n"));
    upstreamController?.close();
    while (true) {
      const chunk = await reader?.read();
      if (chunk?.done !== false) break;
      events += decoder.decode(chunk.value, { stream: true });
    }
    events += decoder.decode();
    assert.match(events, /"delta":"hello "/u);
    assert.match(events, /"delta":"world"/u);
    assert.match(events, /"text":"hello world/u);
    assert.match(events, /event: response\.completed/u);
    assert.match(events, /"input_tokens_details":\{"cached_tokens":7,"cache_write_tokens":2\}/u);
    assert.match(events, /"output_tokens_details":\{"reasoning_tokens":3\}/u);
    assert.match(events, /data: \[DONE\]/u);
    const responseEvents = events
      .split(/\r?\n\r?\n/u)
      .flatMap((eventBlock): Record<string, unknown>[] => {
        const dataLine = eventBlock.split(/\r?\n/u).find((line) => line.startsWith("data: "));
        if (dataLine === undefined || dataLine === "data: [DONE]") return [];
        return [JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>];
      });
    const reasoningItems = responseEvents.filter((event) => {
      if (event.type !== "response.output_item.added") return false;
      const item = event.item;
      return (
        typeof item === "object" && item !== null && "type" in item && item.type === "reasoning"
      );
    });
    assert.equal(reasoningItems.length, 2);
    const addedItems = responseEvents.filter(
      (event) => event.type === "response.output_item.added",
    );
    const commentaryItem = addedItems[0]?.item as Record<string, unknown>;
    assert.equal(commentaryItem.id, "upstream-commentary");
    assert.equal(commentaryItem.type, "message");
    assert.equal(commentaryItem.phase, "commentary");
    assert.deepEqual(
      addedItems.map((event) => event.output_index),
      addedItems.map((_, index) => index),
    );
    const finalMessageItems = responseEvents.filter((event) => {
      if (event.type !== "response.output_item.added") return false;
      const item = event.item;
      return (
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        item.type === "message" &&
        "phase" in item &&
        item.phase === "final_answer"
      );
    });
    assert.deepEqual(
      finalMessageItems.map((event) => event.output_index),
      [reasoningItems.length + 1],
    );
    const createdEvent = responseEvents.find((event) => event.type === "response.created");
    const completedEvent = responseEvents.find((event) => event.type === "response.completed");
    const createdResponse = createdEvent?.response as Record<string, unknown> | undefined;
    const completedResponse = completedEvent?.response as Record<string, unknown> | undefined;
    assert.equal(typeof createdResponse?.created_at, "number");
    assert.equal(typeof completedResponse?.completed_at, "number");
    assert.ok(
      (completedResponse?.completed_at as number) >= (createdResponse?.created_at as number),
    );
    assert.deepEqual(completedResponse?.usage, {
      input_tokens: 30,
      input_tokens_details: { cached_tokens: 7, cache_write_tokens: 2 },
      output_tokens: 12,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 42,
    });
    const terminalOutput = completedResponse?.output as Record<string, unknown>[] | undefined;
    assert.equal(terminalOutput?.at(-1)?.type, "message");
    assert.equal(terminalOutput?.at(-1)?.phase, "final_answer");
    assert.equal(terminalOutput?.at(-1)?.status, "completed");
    assert.equal(terminalOutput?.[0]?.type, "message");
    assert.equal(terminalOutput?.[0]?.phase, "commentary");
    assert.ok(terminalOutput?.slice(1, -1).every((item) => item.type === "reasoning"));
  } finally {
    await runtime.close();
  }
});

test("preserves the Codex process lifecycle when the host turn only emits a final answer", async () => {
  const encoder = new TextEncoder();
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "gpt-test" },
    execute: async () => ({
      kind: "stream",
      statusCode: 200,
      upstreamModel: "gpt-test",
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n',
            ),
          );
          controller.enqueue(
            encoder.encode(
              'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hello"}]}]}}\n\n',
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
    }),
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "hello",
        stream: true,
      }),
    });
    assert.equal(response.status, 200);
    const events = await response.text();
    const processStartedAt = events.indexOf(
      '"type":"response.output_item.added","sequence_number":2,"output_index":0,"item":{"id":"',
    );
    const finalMessageStartedAt = events.indexOf('"phase":"final_answer"');
    assert.notEqual(processStartedAt, -1);
    assert.ok(processStartedAt < finalMessageStartedAt);
    assert.doesNotMatch(events, /Starting the task execution environment/u);
    assert.doesNotMatch(events, /Working on the request|正在处理请求/u);
    assert.match(events, /"type":"reasoning","summary":\[\],"encrypted_content":null/u);
    assert.match(events, /response\.content_part\.added/u);
    assert.match(events, /response\.content_part\.done/u);
    assert.match(events, /"output_index":1/u);
    assert.match(events, /event: response\.completed/u);
    assert.match(events, /data: \[DONE\]/u);
  } finally {
    await runtime.close();
  }
});

test("fails the public stream when Agent execution fails without hiding it behind a direct call", async () => {
  let providerCalls = 0;
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "upstream-test-model" },
    execute: async (request) => {
      providerCalls += 1;
      assert.equal(request.body.stream, false);
      return {
        kind: "json",
        statusCode: 200,
        body: {
          id: "resp-fallback",
          object: "response",
          model: request.virtualModelId,
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "fallback OK" }],
            },
          ],
        },
      };
    },
  };
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Deliver", kind: "reason" }],
      }),
    },
    worker: {
      execute: async () => {
        throw new Error("Agent orchestration failed before delivery.");
      },
    },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
    provider,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Reply with OK",
        stream: true,
      }),
    });
    const events = await response.text();

    assert.equal(response.status, 200);
    assert.equal(providerCalls, 0);
    assert.doesNotMatch(events, /fallback OK/u);
    assert.doesNotMatch(events, /event: response\.completed/u);
    assert.doesNotMatch(events, /reasoning_summary/u);
    assert.doesNotMatch(events, /event: response\.output_text\.delta/u);
    assert.doesNotMatch(events, /Request failed:/u);
    assert.match(events, /event: response\.failed/u);
    assert.match(events, /Agent orchestration failed before delivery/u);
    assert.match(events, /data: \[DONE\]/u);
  } finally {
    await runtime.close();
  }
});

test("Codex terminal responses show reported usage without generating a failure answer", async () => {
  for (const failed of [false, true]) {
    for (const reported of [false, true]) {
      const provider: ModelProvider = {
        descriptor: { type: "codex-host", model: "fixture" },
        execute: async (request) => {
          const response = {
            status: failed ? "failed" : "completed",
            ...(failed
              ? { error: { code: "fixture_failed", message: "Fixture failed" } }
              : {
                  output: [
                    {
                      type: "message",
                      content: [{ type: "output_text", text: "Fixture answer" }],
                    },
                  ],
                }),
            ...(reported
              ? {
                  usage: {
                    input_tokens: 12,
                    output_tokens: 3,
                    total_tokens: 15,
                  },
                }
              : {}),
          };
          request.onExecutionReceipt?.({
            host: "codex",
            model: "fixture",
            role: "worker",
            capabilities: ["text"],
            usage: reported ? { inputTokens: 12, outputTokens: 3, totalTokens: 15 } : null,
          });
          if (request.body.stream !== true)
            return {
              kind: "json",
              statusCode: failed ? 502 : 200,
              body: response,
            };
          return {
            kind: "stream",
            statusCode: 200,
            stream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ type: failed ? "response.failed" : "response.completed", response })}\n\ndata: [DONE]\n\n`,
                  ),
                );
                controller.close();
              },
            }),
          };
        },
      };
      const runtime = await startLocalRuntime({
        databasePath: IN_MEMORY_DATABASE_PATH,
        port: 0,
        discoverHostProvider: false,
        provider,
      });
      try {
        for (const stream of [false, true]) {
          const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "ai-tidu9-config",
              input: "检查结果",
              stream,
            }),
          });
          const body = await response.text();
          assert.equal(response.status, failed && !stream ? 502 : 200, body);
          if (failed) {
            assert.match(body, /Codex：Fixture failed/u);
            assert.doesNotMatch(body, /未获取到|response\.output_text\.delta/u);
            if (reported) {
              assert.match(body, /Codex：入 12 · 出 3 · 合 15/u);
              assert.equal([...body.matchAll(/总：入 12 · 出 3 · 合 15/gu)].length, 1);
              if (stream) assert.match(body, /"total_tokens":15/u);
            } else {
              assert.doesNotMatch(body, /总：/u);
            }
          } else {
            assert.match(body, reported ? /总：入 12 · 出 3 · 合 15/u : /总：未获取到/u);
            assert.match(body, reported ? /Codex：入 12 · 出 3 · 合 15/u : /Codex：未获取到/u);
          }
          if (stream)
            assert.match(body, failed ? /event: response.failed/u : /event: response.completed/u);
        }
      } finally {
        await runtime.close();
      }
    }
  }
});

test("Codex tool continuation failure includes reported usage from earlier batches", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    discoverHostProvider: false,
    provider: {
      descriptor: { type: "codex-host", model: "fixture" },
      execute: async (request) => {
        if (Array.isArray(request.body.input)) throw new Error("Fixture continuation failed.");
        request.onExecutionReceipt?.({
          host: "codex",
          model: "fixture",
          role: "worker",
          capabilities: ["text"],
          usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        });
        return {
          kind: "json",
          statusCode: 200,
          body: {
            output: [
              { type: "function_call", call_id: "inspect_once", name: "inspect", arguments: "{}" },
            ],
          },
        };
      },
    },
  });
  const post = (input: unknown, stream: boolean) =>
    fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "ai-tidu9-config", input, stream }),
    });
  try {
    assert.match(await (await post("Inspect.", false)).text(), /inspect_once/u);
    const input = [{ type: "function_call_output", call_id: "inspect_once", output: "Done" }];
    const failed = await (await post(input, true)).text();
    assert.match(failed, /event: response\.failed/u);
    assert.match(failed, /Fixture continuation failed\./u);
    assert.equal(
      [...failed.matchAll(/Total: input 12 · output 3 · total 15 \(partial\)/gu)].length,
      1,
    );
    assert.doesNotMatch(failed, /"total_tokens":15|response\.output_text\.delta/u);
  } finally {
    await runtime.close();
  }
});

test("streams native progress and shows both host totals on Codex image turns and follow-ups", async () => {
  let releaseWriter: (() => void) | undefined;
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    discoverHostProvider: false,
    provider: {
      descriptor: { type: "codex-host", model: "reader" },
      execute: async (request) => {
        if (request.body.stream === true) {
          const item = {
            id: "msg_image_process",
            type: "message",
            role: "assistant",
            phase: "commentary",
            content: [{ type: "output_text", text: "正在核对图中数值。" }],
          };
          request.onProcessEvent?.({
            type: "response.output_item.added",
            item: { ...item, content: [], status: "in_progress" },
          });
          request.onProcessEvent?.({
            type: "response.output_item.done",
            item: { ...item, status: "completed" },
          });
          await new Promise<void>((resolve) => {
            releaseWriter = resolve;
          });
        }
        request.onExecutionReceipt?.({
          host: "codex",
          role: "specialist",
          model: "reader",
          capabilities: ["vision", "reasoning"],
          usage: { inputTokens: 25, outputTokens: 5, totalTokens: 30 },
        });
        const writerReceipt = {
          host: "cursor" as const,
          role: "worker" as const,
          model: "writer",
          capabilities: ["text"],
          usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
          attemptId: Symbol(),
        };
        request.onExecutionReceipt?.({
          ...writerReceipt,
          usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
          attemptId: Symbol(),
        });
        request.onExecutionReceipt?.(writerReceipt);
        request.onExecutionReceipt?.(writerReceipt);
        return {
          kind: "json",
          statusCode: 200,
          body: { output_text: "P95 上升" },
        };
      },
    },
  });
  try {
    const image = {
      role: "user",
      content: [
        { type: "input_text", text: "读图" },
        { type: "input_image", image_url: "data:image/png;base64,AQ==" },
      ],
    };
    const followUp = [
      { role: "assistant", content: "P95 上升" },
      { role: "user", content: "只返回标题" },
    ];
    const finalText = [
      "P95 上升\n",
      "Codex：入 25 · 出 5 · 合 30  ",
      "Cursor：入 16 · 出 4 · 合 20  ",
      "总：入 41 · 出 9 · 合 50",
    ].join("\n");
    for (const input of [[image], [image, ...followUp]]) {
      for (const stream of [true, false]) {
        const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "ai-tidu9-config", stream, input }),
          signal: AbortSignal.timeout(5_000),
        });
        let wire: string;
        if (stream) {
          const reader = response.body?.getReader();
          assert.ok(reader);
          const decoder = new TextDecoder();
          wire = "";
          try {
            while (!wire.includes("正在核对图中数值。")) {
              const chunk = await reader.read();
              assert.equal(chunk.done, false);
              wire += decoder.decode(chunk.value, { stream: true });
            }
            assert.match(wire, /"id":"msg_image_process".*"phase":"commentary"/u);
            assert.doesNotMatch(wire, /P95 上升|event: response\.completed/u);
            releaseWriter?.();
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              wire += decoder.decode(chunk.value, { stream: true });
            }
            wire += decoder.decode();
          } finally {
            reader.releaseLock();
          }
        } else {
          wire = await response.text();
        }
        assert.equal(response.status, 200, wire);
        assert.ok(wire.includes(`"text":${JSON.stringify(finalText)}`), wire);
        assert.match(wire, /"total_tokens":50/u);
      }
    }
  } finally {
    releaseWriter?.();
    await runtime.close();
  }
});

test("hides confirmed zero token consumption in streamed and JSON Codex success and failure results", async () => {
  for (const failed of [false, true]) {
    const provider: ModelProvider = {
      descriptor: { type: "codex-host", model: "fixture" },
      execute: async (request) => {
        request.onExecutionReceipt?.({
          host: "codex",
          model: "fixture",
          role: "worker",
          capabilities: ["text"],
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        });
        return {
          kind: "json",
          statusCode: failed ? 502 : 200,
          body: failed
            ? {
                error: {
                  code: "zero_fixture",
                  message: "Zero fixture failure",
                },
              }
            : {
                output_text: "Fixture answer",
                usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
              },
        };
      },
    };
    const runtime = await startLocalRuntime({
      databasePath: IN_MEMORY_DATABASE_PATH,
      port: 0,
      discoverHostProvider: false,
      provider,
    });
    try {
      for (const stream of [false, true]) {
        const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "ai-tidu9-config",
            input: "检查结果",
            stream,
          }),
        });
        assert.equal(response.status, failed && !stream ? 502 : 200);
        assert.doesNotMatch(await response.text(), /Tokens?[:：]|未获取到|待确认|待补齐/u);
      }
    } finally {
      await runtime.close();
    }
  }
});

test("streams provider events through the virtual-model endpoint without buffering", async () => {
  const encoder = new TextEncoder();
  let receivedTools = false;
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "upstream-test-model" },
    execute: async (request) => {
      receivedTools = Array.isArray(request.body.tools);
      return {
        kind: "stream",
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(
              encoder.encode(
                'data: {"id":"chatcmpl-test","model":"ai-tidu9-config","choices":[{"delta":{"content":"hello"}}]}\n\n',
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
        metadata: { ai_tidu9_probe: true },
        stream: true,
        tools: [
          {
            type: "function",
            function: { name: "lookup", parameters: { type: "object" } },
          },
        ],
      }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/u);
    assert.equal(response.headers.get("x-ai-tidu9"), "true");
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    assert.equal(receivedTools, true);
    assert.match(await response.text(), /data: \[DONE\]/u);
  } finally {
    await runtime.close();
  }
});

test("completes the Agent Responses stream with explicit lifecycle events", async () => {
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Deliver", kind: "reason" }],
      }),
    },
    worker: {
      execute: async () => ({
        summary: "OK",
        evidence: [
          {
            kind: "model",
            integrity: "reported",
            summary: "The Agent returned OK.",
            supportsCriteria: [0],
          },
        ],
      }),
    },
    verifier: {
      verify: async ({ evidence }) => ({
        summary: "OK",
        criteria: [
          {
            criterionIndex: 0,
            accepted: true,
            reason: "The Agent response was produced.",
            evidenceIds: evidence.map((item) => item.id),
          },
        ],
      }),
    },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Reply with OK",
        stream: true,
      }),
    });
    const events = await response.text();

    assert.equal(response.status, 200);
    assert.match(events, /event: response\.created/u);
    assert.match(events, /event: response\.output_item\.added/u);
    assert.match(events, /event: response\.content_part\.added/u);
    assert.match(events, /"type":"reasoning","summary":\[\],"encrypted_content":null/u);
    assert.doesNotMatch(events, /event: response\.reasoning_summary/u);
    assert.doesNotMatch(events, /Working on the request|正在处理请求/u);
    assert.doesNotMatch(events, /Request: Codex|Execution task:/u);
    assert.doesNotMatch(events, /configured model route/u);
    assert.doesNotMatch(events, /执行路径已确认/u);
    assert.match(events, /event: response\.output_text\.delta/u);
    assert.match(events, /event: response\.output_text\.done/u);
    assert.match(events, /event: response\.content_part\.done/u);
    assert.match(events, /event: response\.output_item\.done/u);
    assert.match(events, /event: response\.completed/u);
    assert.match(events, /"created_at":\d+/u);
    assert.match(events, /"completed_at":\d+/u);
    assert.ok(
      events.indexOf("event: response.output_text.done") <
        events.indexOf("event: response.completed"),
    );
    assert.equal(events.match(/event: response\.in_progress/gu)?.length, 1);
    assert.match(events, /data: \[DONE\]/u);
  } finally {
    await runtime.close();
  }
});

test("opens a native reasoning lifecycle before work without injecting placeholder text", async () => {
  let releaseWorker: (() => void) | undefined;
  const workerGate = new Promise<void>((resolveWorker) => {
    releaseWorker = resolveWorker;
  });
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Deliver", kind: "reason" }],
      }),
    },
    worker: {
      execute: async () => {
        await workerGate;
        return { summary: "OK" };
      },
    },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Reply with OK",
        stream: true,
      }),
    });
    const reader = response.body?.getReader();
    assert.notEqual(reader, undefined);
    const decoder = new TextDecoder();
    let initialEvents = "";
    while (!initialEvents.includes("event: response.output_item.added")) {
      const chunk = await reader?.read();
      assert.equal(chunk?.done, false);
      initialEvents += decoder.decode(chunk?.value, { stream: true });
    }
    assert.match(initialEvents, /"type":"reasoning","summary":\[\],"encrypted_content":null/u);
    assert.doesNotMatch(initialEvents, /Working on the request|正在处理请求/u);
    assert.doesNotMatch(initialEvents, /response\.output_item\.done/u);
    assert.doesNotMatch(initialEvents, /"phase":"final_answer"/u);
    assert.doesNotMatch(initialEvents, /Request: Codex|Execution task:/u);

    releaseWorker?.();
    let completedEvents = initialEvents;
    while (true) {
      const chunk = await reader?.read();
      if (chunk?.done !== false) break;
      completedEvents += decoder.decode(chunk.value, { stream: true });
    }
    completedEvents += decoder.decode();
    assert.match(completedEvents, /event: response\.content_part\.added/u);
    assert.match(completedEvents, /event: response\.output_item\.done/u);
    assert.match(completedEvents, /event: response\.output_text\.delta/u);
    assert.match(completedEvents, /event: response\.completed/u);
  } finally {
    releaseWorker?.();
    await runtime.close();
  }
});

test("reports Agent stream failures as terminal events instead of disconnecting", async () => {
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Deliver", kind: "reason" }],
      }),
    },
    worker: {
      execute: async (input) => {
        input.modelRequest?.onExecutionReceipt?.({
          host: "codex",
          model: "gpt-test",
          role: "worker",
          capabilities: ["text"],
          usage: { inputTokens: 19, outputTokens: 3, totalTokens: 22 },
        });
        throw new Error("routing unavailable");
      },
    },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Reply with OK",
        metadata: { ai_tidu9_agent: true },
        stream: true,
      }),
    });
    const events = await response.text();

    assert.equal(response.status, 200);
    assert.match(events, /event: response\.failed/u);
    assert.match(events, /routing unavailable/u);
    assert.match(
      events,
      /"usage":\{"input_tokens":19,"input_tokens_details":\{"cached_tokens":0,"cache_write_tokens":0\},"output_tokens":3,"output_tokens_details":\{"reasoning_tokens":0\},"total_tokens":22\}/u,
    );
    assert.match(events, /data: \[DONE\]/u);
  } finally {
    await runtime.close();
  }
});

test("forwards public progress without provider-private encrypted state", async () => {
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "fixture" },
    execute: async () => {
      const reasoningItem = {
        id: "rs_fixture_private",
        type: "reasoning",
        summary: [
          { type: "summary_text", text: "Checked the visible process.\n\nKept its paragraphs." },
          { type: "summary_text", text: "Verified the result." },
        ],
        content: [{ type: "reasoning_text", text: "private reasoning text" }],
        encrypted_content: "provider-private-ciphertext",
        internal_chat_message_metadata_passthrough: { private: true },
      };
      const messageItem = {
        id: "msg_fixture_answer",
        type: "message",
        status: "completed",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Visible answer" }],
      };
      const encoder = new TextEncoder();
      return {
        kind: "stream" as const,
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            const events = [
              {
                type: "response.output_item.added",
                output_index: 0,
                item: { ...reasoningItem, summary: [] },
              },
              ...reasoningItem.summary.flatMap((part, summaryIndex) => {
                const identity = {
                  item_id: reasoningItem.id,
                  output_index: 0,
                  summary_index: summaryIndex,
                };
                return [
                  {
                    type: "response.reasoning_summary_part.added",
                    ...identity,
                    part: { type: "summary_text", text: "" },
                  },
                  { type: "response.reasoning_summary_text.delta", ...identity, delta: part.text },
                  { type: "response.reasoning_summary_text.done", ...identity, text: part.text },
                  { type: "response.reasoning_summary_part.done", ...identity, part },
                ];
              }),
              {
                type: "response.output_item.done",
                output_index: 0,
                item: reasoningItem,
              },
              {
                type: "response.completed",
                response: {
                  status: "completed",
                  output: [reasoningItem, reasoningItem, messageItem],
                },
              },
            ];
            for (const event of events) {
              controller.enqueue(
                encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
              );
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
    provider,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "检查过程",
        stream: true,
      }),
    });
    const events = await response.text();
    assert.equal(response.status, 200);
    assert.match(events, /Checked the visible process\./u);
    assert.match(events, /Visible answer/u);
    assert.doesNotMatch(
      events,
      /provider-private-ciphertext|private reasoning text|metadata_passthrough/u,
    );
    assert.match(events, /"encrypted_content":null/u);
    const responseEvents = events.split(/\r?\n\r?\n/u).flatMap((frame) => {
      const data = frame
        .split(/\r?\n/u)
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
      return data === undefined || data === "[DONE]"
        ? []
        : [JSON.parse(data) as Record<string, unknown>];
    });
    for (const eventType of ["response.output_item.added", "response.output_item.done"]) {
      const reasoningEvents = responseEvents.filter(
        (event) =>
          event.type === eventType &&
          (event.item as Record<string, unknown> | undefined)?.type === "reasoning",
      );
      assert.equal(reasoningEvents.length, 1);
      const reasoningEvent = reasoningEvents[0];
      assert.ok(reasoningEvent);
      assert.equal((reasoningEvent.item as Record<string, unknown>).id, "rs_fixture_private");
      assert.equal(reasoningEvents[0]?.output_index, 0);
    }
    assert.deepEqual(
      responseEvents
        .filter((event) => event.type === "response.reasoning_summary_text.delta")
        .map((event) => [event.item_id, event.summary_index, event.delta]),
      [
        ["rs_fixture_private", 0, "Checked the visible process.\n\nKept its paragraphs."],
        ["rs_fixture_private", 1, "Verified the result."],
      ],
    );
    const terminal = responseEvents.find((event) => event.type === "response.completed");
    assert.ok(terminal);
    const output = (terminal.response as Record<string, unknown>).output as Record<
      string,
      unknown
    >[];
    assert.equal(output.filter((item) => item.type === "reasoning").length, 1);
    assert.deepEqual(output[0]?.summary, [
      { type: "summary_text", text: "Checked the visible process.\n\nKept its paragraphs." },
      { type: "summary_text", text: "Verified the result." },
    ]);
  } finally {
    await runtime.close();
  }
});

test("forwards failed upstream terminal usage through the Agent stream", async () => {
  const encoder = new TextEncoder();
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider: {
      descriptor: { type: "openai-compatible", model: "fixture" },
      execute: async () => ({
        kind: "stream",
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: "response.failed",
                  response: {
                    status: "failed",
                    error: {
                      code: "fixture_failure",
                      message: "Fixture failed",
                    },
                    usage: {
                      input_tokens: 12,
                      output_tokens: 3,
                      total_tokens: 15,
                    },
                  },
                })}\n\n`,
              ),
            );
            controller.close();
          },
        }),
      }),
    },
  });
  try {
    const response = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "fixture",
        stream: true,
      }),
    });
    const events = await response.text();
    assert.match(events, /event: response\.failed/u);
    assert.match(events, /"total_tokens":15/u);
    assert.match(events, /Fixture failed/u);
  } finally {
    await runtime.close();
  }
});

test("preserves Chat tool calls and finish reasons through JSON and streamed inference", async () => {
  const tools = [
    { id: "call_color", type: "function", function: { name: "get_color", arguments: '{"id":1}' } },
    { id: "call_shape", type: "function", function: { name: "get_shape", arguments: '{"id":2}' } },
  ];
  const encoder = new TextEncoder();
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "fixture-model" },
    execute: async ({ body }) => {
      const content = body.tool_choice === "required" ? null : "Checking the catalog.";
      if (body.stream !== true)
        return {
          kind: "json",
          statusCode: 200,
          body: {
            choices: [
              {
                message: { role: "assistant", content, tool_calls: tools },
                finish_reason: "tool_calls",
              },
            ],
          },
        };
      const frames = [
        { delta: { role: "assistant", content } },
        {
          delta: {
            tool_calls: tools.map(({ id, type, function: fn }, index) => ({
              index,
              id,
              type,
              function: { name: fn.name, arguments: '{"id":' },
            })),
          },
        },
        {
          delta: {
            tool_calls: [
              { index: 1, function: { arguments: "2}" } },
              { index: 0, function: { arguments: "1}" } },
            ],
          },
        },
        { delta: {}, finish_reason: "tool_calls" },
      ];
      const bytes = encoder.encode(
        `${frames
          .map((frame) => `data: ${JSON.stringify({ choices: [{ index: 0, ...frame }] })}\n\n`)
          .join("")}data: [DONE]\n\n`,
      );
      return {
        kind: "stream",
        statusCode: 200,
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
  };
  const runtime = await startLocalRuntime({
    provider,
    discoverHostProvider: false,
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });
  try {
    for (const stream of [false, true]) {
      for (const toolChoice of ["auto", "required"]) {
        const response = await fetch(`${runtime.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "ai-tidu9-config",
            stream,
            tool_choice: toolChoice,
            messages: [{ role: "user", content: "Identify the color and shape of the sample." }],
            tools: tools.map(({ type, function: fn }) => ({ type, function: { name: fn.name } })),
          }),
        });
        assert.equal(response.status, 200);
        const expected = toolChoice === "required" ? null : "Checking the catalog.";
        if (stream) {
          const chunks = (await response.text())
            .split("\n")
            .filter((line) => line.startsWith("data: {"))
            .flatMap((line) => JSON.parse(line.slice(6)).choices) as Array<{
            delta: { content?: string; tool_calls?: unknown };
            finish_reason: string | null;
          }>;
          assert.deepEqual(chunks.at(-1)?.finish_reason, "tool_calls");
          assert.deepEqual(
            chunks.map((chunk) => chunk.delta.content ?? "").join(""),
            expected ?? "",
          );
          assert.deepEqual(
            chunks.find((chunk) => chunk.delta.tool_calls)?.delta.tool_calls,
            tools.map((tool, index) => ({ ...tool, index })),
          );
        } else {
          const payload = (await response.json()) as {
            choices: Array<{
              message: { content: unknown; tool_calls: unknown };
              finish_reason: string;
            }>;
          };
          assert.equal(payload.choices[0]?.finish_reason, "tool_calls");
          assert.equal(payload.choices[0]?.message.content, expected);
          assert.deepEqual(payload.choices[0]?.message.tool_calls, tools);
        }
      }
    }
  } finally {
    await runtime.close();
  }
});

test("preserves upstream Responses failure, incompleteness and cancellation in both formats", async () => {
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "fixture-model" },
    execute: async ({ body }) => {
      const status = String(body.input);
      const upstream = {
        object: "response",
        status,
        error:
          status === "failed" ? { code: "fixture_failed", message: "The source stopped." } : null,
        incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
        output_text: "Partial reply",
        usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
      };
      if (body.stream !== true) return { kind: "json", statusCode: 200, body: upstream };
      const source = new Response(
        `data: ${JSON.stringify({ type: `response.${status}`, response: upstream })}\n\n`,
      ).body;
      assert.ok(source);
      return {
        kind: "stream",
        statusCode: 200,
        stream: source,
      };
    },
  };
  const runtime = await startLocalRuntime({
    provider,
    discoverHostProvider: false,
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });
  try {
    for (const stream of [false, true]) {
      for (const status of ["incomplete", "failed", "cancelled"]) {
        const response = await fetch(`${runtime.origin}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "ai-tidu9-config", stream, input: status }),
        });
        assert.equal(response.status, !stream && status === "failed" ? 502 : 200);
        const wire = await response.text();
        const enclosing = stream
          ? JSON.parse(
              wire
                .split("\n")
                .find((line) => line.startsWith(`data: {"type":"response.${status}"`))
                ?.slice(6) ?? "null",
            )?.response
          : JSON.parse(wire);
        assert.ok(enclosing, wire);
        assert.equal(enclosing.status, status);
        assert.equal(enclosing.error?.code, status === "failed" ? "fixture_failed" : undefined);
        assert.equal(
          enclosing.incomplete_details?.reason,
          status === "incomplete" ? "max_output_tokens" : undefined,
        );
        assert.equal(enclosing.usage.total_tokens, 10);
        assert.match(JSON.stringify(enclosing.output), /Partial reply/u);
        assert.doesNotMatch(wire, /"status":"completed"/u);
      }
    }
  } finally {
    await runtime.close();
  }
});

test("rejects malformed success terminals and error envelopes without inventing completion", async () => {
  let upstream: Record<string, unknown> = {};
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "fixture-model" },
    execute: async ({ protocol, body }) => {
      if (body.stream !== true) return { kind: "json", statusCode: 200, body: upstream };
      const frames =
        protocol === "responses"
          ? [upstream]
          : [
              { choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: null }] },
              upstream,
            ];
      const source = new Response(
        `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
      ).body;
      assert.ok(source);
      return { kind: "stream", statusCode: 200, stream: source };
    },
  };
  const runtime = await startLocalRuntime({
    provider,
    discoverHostProvider: false,
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });
  try {
    const check = async (
      protocol: "responses" | "chat",
      stream: boolean,
      body: Record<string, unknown>,
    ) => {
      upstream = body;
      const response = await fetch(
        `${runtime.origin}/v1/${protocol === "responses" ? "responses" : "chat/completions"}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "ai-tidu9-config",
            stream,
            ...(protocol === "responses"
              ? { input: "Write a response." }
              : { messages: [{ role: "user", content: "Write a response." }] }),
          }),
        },
      );
      const wire = await response.text();
      assert.doesNotMatch(wire, /"status":"completed"|"finish_reason":"stop"/u);
      return { statusCode: response.status, wire };
    };
    const queued = await check("responses", false, { status: "queued", output_text: "Partial" });
    assert.equal(queued.statusCode, 200);
    assert.match(queued.wire, /"status":"incomplete".*"upstream_response_not_terminal"/u);
    for (const stream of [true, false]) {
      const responseBody = { status: "completed", output_text: "Partial", error: {} };
      const emptyError = await check(
        "responses",
        stream,
        stream ? { type: "response.completed", response: responseBody } : responseBody,
      );
      assert.equal(emptyError.statusCode, stream ? 200 : 502);
      assert.match(emptyError.wire, /"status":"failed"/u);
      const badChoice = await check("chat", stream, {
        choices: [{ index: 0, message: { content: "Partial" }, finish_reason: 1 }],
      });
      assert.equal(badChoice.statusCode, stream ? 200 : 502);
      assert.match(badChoice.wire, /agent_model_invalid_chat_terminal/u);
      const readOutcome = async () => {
        const response = await fetch(`${runtime.origin}/api/capability-completion`);
        const body = (await response.json()) as {
          records: Array<{ outcome: string; mainResult: { outcome: string } }>;
        };
        return body.records[0];
      };
      assert.equal((await readOutcome())?.mainResult.outcome, "failed");
      const emptyChatError = await check("chat", stream, {
        choices: [{ index: 0, message: { content: "Partial" }, finish_reason: "stop" }],
        error: "",
      });
      assert.equal(emptyChatError.statusCode, stream ? 200 : 502);
      assert.match(emptyChatError.wire, /"error":\{/u);
      assert.equal((await readOutcome())?.outcome, "failed");
      for (const reason of ["length", "content_filter"]) {
        const accepted = await check("chat", stream, {
          choices: [{ index: 0, message: { content: null }, finish_reason: reason }],
        });
        assert.equal(accepted.statusCode, 200);
        assert.ok(accepted.wire.includes(`"finish_reason":"${reason}"`));
        assert.equal((await readOutcome())?.outcome, "succeeded");
      }
    }
  } finally {
    await runtime.close();
  }
});

test("publishes Responses caller tools only after a successful upstream terminal", async () => {
  const functionCall = {
    type: "function_call",
    id: "fc_color_fixture",
    call_id: "call_color_fixture",
    name: "get_color",
    arguments: "{}",
    status: "completed",
  };
  let outcome: "completed" | "failed" | "eof" = "failed";
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "fixture-model" },
    execute: async () => {
      const events = [
        { type: "response.output_item.done", item: functionCall },
        ...(outcome === "eof"
          ? []
          : [
              {
                type: `response.${outcome}`,
                response: { status: outcome, output: [functionCall] },
              },
            ]),
      ];
      const stream = new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      ).body;
      assert.ok(stream);
      return { kind: "stream", statusCode: 200, stream };
    },
  };
  const runtime = await startLocalRuntime({
    provider,
    discoverHostProvider: false,
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });
  try {
    for (const terminal of ["failed", "eof", "completed"] as const) {
      outcome = terminal;
      const response = await fetch(`${runtime.origin}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "ai-tidu9-config",
          input: "Identify the sample color.",
          stream: true,
          tools: [{ type: "function", name: "get_color" }],
        }),
      });
      const wire = await response.text();
      if (terminal === "completed") {
        assert.match(wire, /event: response.completed/u);
        const doneEvents = wire
          .split("\n")
          .filter(
            (line) =>
              line.startsWith('data: {"type":"response.output_item.done"') &&
              line.includes('"call_id":"call_color_fixture"'),
          );
        assert.equal(doneEvents.length, 1);
      } else {
        assert.match(wire, /event: response.failed/u);
        assert.doesNotMatch(wire, /call_color_fixture/u);
      }
    }
  } finally {
    await runtime.close();
  }
});

test("reports Agent Chat stream failures as terminal data instead of disconnecting", async () => {
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Deliver", kind: "reason" }],
      }),
    },
    worker: {
      execute: async () => {
        throw new Error("chat routing unavailable");
      },
    },
  });
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "Reply with OK" }],
        metadata: { ai_tidu9_agent: true },
        stream: true,
      }),
    });
    const events = await response.text();

    assert.equal(response.status, 200);
    assert.match(events, /"code":"agent_task_failed"/u);
    assert.match(events, /chat routing unavailable/u);
    assert.match(events, /data: \[DONE\]/u);
  } finally {
    await runtime.close();
  }
});

test("preserves bounded provider error details across Agent response formats", async () => {
  const upstreamSecret = "provider-secret-value";
  const upstreamMessage = `The Codex text bridge does not support image input. Authorization: Bearer ${upstreamSecret} ${"diagnostic".repeat(40)}`;
  let providerCalls = 0;
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "codex-test-model" },
    execute: async () => {
      providerCalls += 1;
      return {
        kind: "json",
        statusCode: 400,
        body: {
          error: {
            code: "host_bridge_image_unsupported",
            message: upstreamMessage,
            type: "invalid_request_error",
          },
          privateDiagnostic: upstreamSecret,
        },
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
    provider,
  });
  const requests = [
    {
      path: "/v1/hosts/codex/responses",
      body: {
        model: "ai-tidu9-config",
        input: "Inspect the image",
        stream: true,
      },
      stream: true,
    },
    {
      path: "/v1/hosts/codex/chat/completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "Inspect the image" }],
        stream: true,
      },
      stream: true,
    },
    {
      path: "/v1/hosts/codex/responses",
      body: { model: "ai-tidu9-config", input: "Inspect the image" },
      stream: false,
    },
    {
      path: "/v1/hosts/codex/chat/completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "Inspect the image" }],
      },
      stream: false,
    },
  ] as const;

  try {
    for (const request of requests) {
      const response = await fetch(`${runtime.origin}${request.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request.body),
      });
      const responseText = await response.text();

      assert.equal(response.status, request.stream ? 200 : 502);
      assert.match(responseText, /host_bridge_image_unsupported/u);
      assert.match(responseText, /does not support image input/u);
      assert.doesNotMatch(responseText, new RegExp(upstreamSecret, "u"));
      assert.doesNotMatch(responseText, /privateDiagnostic/u);
      if (request.stream) assert.match(responseText, /data: \[DONE\]/u);
      const errorMessage = request.stream
        ? /"message":"([^"]*)"/u.exec(responseText)?.[1]
        : ((JSON.parse(responseText) as { error: { message: string } }).error.message ?? "");
      assert.ok((errorMessage?.split("\n\nToken")[0]?.length ?? 0) <= 240);
    }
    assert.equal(providerCalls, requests.length);
  } finally {
    await runtime.close();
  }
});

test("preserves the upstream retry category on the direct diagnostic path", async () => {
  let providerCalls = 0;
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    discoverHostProvider: false,
    provider: {
      descriptor: { type: "codex-host", model: "fixture" },
      execute: async () => {
        providerCalls += 1;
        return {
          kind: "json",
          statusCode: 503,
          body: {
            error: {
              code: "server_is_overloaded",
              type: "service_unavailable_error",
              message: "Fixture capacity failure",
            },
          },
        };
      },
    },
  });
  try {
    const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "Probe",
        metadata: { ai_tidu9_probe: true },
      }),
    });
    assert.equal(response.status, 503);
    const failure = (await response.json()) as { error: { code: string; type: string } };
    assert.equal(failure.error.code, "server_is_overloaded");
    assert.equal(failure.error.type, "service_unavailable_error");
    assert.equal(providerCalls, 1);
  } finally {
    await runtime.close();
  }
});

test("cancels upstream streaming work when the client disconnects", async () => {
  const encoder = new TextEncoder();
  let resolveAbort: (() => void) | undefined;
  const abortObserved = new Promise<void>((resolve) => {
    resolveAbort = resolve;
  });
  const provider: ModelProvider = {
    descriptor: { type: "openai-compatible", model: "upstream-test-model" },
    execute: async (request) => {
      request.signal?.addEventListener("abort", () => resolveAbort?.(), {
        once: true,
      });
      return {
        kind: "stream",
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(
              encoder.encode(
                'data: {"id":"chatcmpl-test","model":"ai-tidu9-config","choices":[{"delta":{"content":"hello"}}]}\n\n',
              ),
            );
          },
        }),
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider,
  });
  const clientController = new AbortController();

  try {
    const response = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
        metadata: { ai_tidu9_probe: true },
        stream: true,
      }),
      signal: clientController.signal,
    });
    const reader = response.body?.getReader();
    await reader?.read();
    clientController.abort();
    let cancellationTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        abortObserved,
        new Promise<never>((_resolve, reject) => {
          cancellationTimeout = setTimeout(
            () => reject(new Error("Provider cancellation was not observed.")),
            1_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(cancellationTimeout);
    }
  } finally {
    clientController.abort();
    await runtime.close();
  }
});

for (const stream of [false, true])
  for (const kind of ["function", "custom", "search"])
    for (const history of ["full", "outputs-only"])
      for (const termination of ["cancel", "complete"])
        test(`HTTP caller lifecycle matrix: stream=${stream} kind=${kind} history=${history} termination=${termination}`, {
          timeout: 4000,
        }, async () => {
          const output =
            kind === "search"
              ? { type: "tool_search_output", call_id: "pending-call", tools: [] }
              : {
                  type: kind === "custom" ? "custom_tool_call_output" : "function_call_output",
                  call_id: "pending-call",
                  output:
                    kind === "custom"
                      ? [{ type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" }]
                      : "completed result",
                };
          const input =
            history === "full"
              ? [{ role: "user", content: "inspect the result" }, output]
              : [output];
          let started: (() => void) | undefined;
          let cancelled: (() => void) | undefined;
          let release: (() => void) | undefined;
          let providerSignal: AbortSignal | undefined;
          const providerStarted = new Promise<void>((resolve) => {
            started = resolve;
          });
          const providerCancelled = new Promise<void>((resolve) => {
            cancelled = resolve;
          });
          const provider: ModelProvider = {
            descriptor: { type: "codex-host", model: "fixture-model" },
            execute: async (request) => {
              providerSignal = request.signal;
              const items = request.body.input as Record<string, unknown>[];
              assert.deepEqual(
                items.filter((item) => item.type === output.type),
                [output],
              );
              assert.equal(
                items.filter((item) => item.role === "user").length,
                history === "full" ? 1 : 0,
              );
              started?.();
              return new Promise((resolve, reject) => {
                release = () =>
                  resolve({
                    kind: "json",
                    statusCode: 200,
                    body: { output_text: "completed" },
                  });
                const abort = () => {
                  cancelled?.();
                  reject(new DOMException("Fixture cancelled.", "AbortError"));
                };
                if (request.signal?.aborted) abort();
                else request.signal?.addEventListener("abort", abort, { once: true });
              });
            },
          };
          const runtime = await startLocalRuntime({
            databasePath: IN_MEMORY_DATABASE_PATH,
            port: 0,
            provider,
            discoverHostProvider: false,
          });
          const controller = new AbortController();
          const response = fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "ai-tidu9-config", stream, input }),
            signal: controller.signal,
          }).catch(() => undefined);
          const withinDeadline = async (operation: Promise<void>, label: string) => {
            let timeout: NodeJS.Timeout | undefined;
            try {
              await Promise.race([
                operation,
                new Promise<never>((_resolve, reject) => {
                  timeout = setTimeout(() => reject(new Error(label)), 800);
                }),
              ]);
            } finally {
              clearTimeout(timeout);
            }
          };
          try {
            await withinDeadline(
              providerStarted,
              "Caller continuation did not reach the provider.",
            );
            if (termination === "cancel") {
              controller.abort();
              await withinDeadline(providerCancelled, "Caller continuation cancellation was lost.");
            } else {
              release?.();
              const completed = await response;
              assert.equal(completed?.status, 200);
              await completed?.text();
              await new Promise<void>((resolve) => setImmediate(resolve));
              assert.equal(providerSignal?.aborted, false);
            }
          } finally {
            controller.abort();
            release?.();
            await response;
            await runtime.close();
          }
        });

for (const stream of [false, true])
  for (const name of ["bootstrap_tool", "", undefined])
    test(`HTTP named bootstrap-only: stream=${stream} name=${String(name)}`, async () => {
      const input = [
        {
          type: "function_call_output",
          ...(name === undefined ? {} : { name }),
          output: "bootstrap result",
        },
      ];
      let providerCalls = 0;
      const runtime = await startLocalRuntime({
        databasePath: IN_MEMORY_DATABASE_PATH,
        discoverHostProvider: false,
        port: 0,
        provider: {
          descriptor: { type: "codex-host", model: "fixture-model" },
          execute: async (request) => {
            providerCalls += 1;
            assert.deepEqual(request.body.input, input);
            return { kind: "json", statusCode: 200, body: { output_text: "bootstrap complete" } };
          },
        },
      });
      try {
        const response = await fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "ai-tidu9-config", input, stream }),
        });
        const body = await response.text();
        if (name === "bootstrap_tool") {
          assert.equal(response.status, 200);
          assert.match(body, /bootstrap complete/u);
          assert.equal(providerCalls, 1);
          if (stream) assert.match(body, /event: response\.completed/u);
        } else {
          assert.equal(response.status, stream ? 200 : 502);
          assert.match(body, /does not contain a usable goal/u);
          assert.equal(providerCalls, 0);
          if (stream) assert.match(body, /event: response\.failed/u);
        }
      } finally {
        await runtime.close();
      }
    });

for (const stream of [false, true])
  test(`keeps shared caller usage when a concurrent HTTP continuation cancels: stream=${stream}`, {
    timeout: 4000,
  }, async () => {
    let firstStarted: (() => void) | undefined;
    let secondStarted: (() => void) | undefined;
    let cancelled: (() => void) | undefined;
    let releaseSuccess: (() => void) | undefined;
    const firstReady = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const secondReady = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const abortObserved = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const successGate = new Promise<void>((resolve) => {
      releaseSuccess = resolve;
    });
    let continuationRequests = 0;
    const provider: ModelProvider = {
      descriptor: { type: "codex-host", model: "fixture" },
      execute: async (request) => {
        const input = Array.isArray(request.body.input)
          ? (request.body.input as Record<string, unknown>[])
          : [];
        const isContinuation = input.some((item) => item.call_id === "first");
        if (isContinuation) {
          continuationRequests += 1;
          if (continuationRequests === 1) {
            firstStarted?.();
            return new Promise((_resolve, reject) => {
              const abort = () => {
                cancelled?.();
                reject(new DOMException("Fixture request cancelled.", "AbortError"));
              };
              if (request.signal?.aborted) abort();
              else request.signal?.addEventListener("abort", abort, { once: true });
            });
          }
          secondStarted?.();
          await successGate;
        }
        request.onExecutionReceipt?.({
          host: "codex",
          model: "fixture",
          role: "worker",
          capabilities: ["text"],
          usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
        });
        const final = input.some((item) => item.call_id === "second");
        return {
          kind: "json",
          statusCode: 200,
          body: {
            output: final
              ? [{ type: "message", content: [{ type: "output_text", text: "结果完成" }] }]
              : [
                  {
                    type: "function_call",
                    call_id: isContinuation ? "second" : "first",
                    name: "inspect",
                    arguments: "{}",
                  },
                ],
          },
        };
      },
    };
    const runtime = await startLocalRuntime({
      databasePath: IN_MEMORY_DATABASE_PATH,
      discoverHostProvider: false,
      port: 0,
      provider,
    });
    const cancelController = new AbortController();
    const post = (input: unknown, signal?: AbortSignal) =>
      fetch(`${runtime.origin}/v1/hosts/codex/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "ai-tidu9-config", input, stream }),
        signal,
      });
    try {
      await (await post([{ role: "user", content: "检查结果" }])).text();
      const firstOutput = [{ type: "function_call_output", call_id: "first", output: "第一步" }];
      const cancelledResponse = post(firstOutput, cancelController.signal).catch(() => undefined);
      await firstReady;
      const successfulResponse = post(firstOutput);
      await secondReady;
      cancelController.abort();
      await abortObserved;
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseSuccess?.();
      await cancelledResponse;
      await (await successfulResponse).text();
      const response = await post([
        { type: "function_call_output", call_id: "second", output: "第二步" },
      ]);
      const body = await response.text();
      assert.equal(response.status, 200);
      assert.match(body, /Total: input 21 · output 9 · total 30/u);
      assert.match(body, /"total_tokens":10/u);
      assert.doesNotMatch(body, /partial|部分统计/u);
      assert.equal(continuationRequests, 2);
    } finally {
      cancelController.abort();
      releaseSuccess?.();
      await runtime.close();
    }
  });

test("stops a runtime with an unfinished upstream stream without waiting for its client", {
  timeout: 5000,
}, async () => {
  let providerClosed = false;
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
    provider: {
      descriptor: { type: "openai-compatible", model: "fixture" },
      execute: async () => ({
        kind: "stream",
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"waiting"}}]}\n\n'),
            );
          },
        }),
      }),
      close: async () => {
        providerClosed = true;
      },
    },
  });
  const controller = new AbortController();
  try {
    const response = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
        metadata: { ai_tidu9_probe: true },
        stream: true,
      }),
      signal: controller.signal,
    });
    await response.body?.getReader().read();
    await runtime.close();
    assert.equal(providerClosed, true);
    await assert.rejects(fetch(`${runtime.origin}/health`));
  } finally {
    controller.abort();
    await runtime.close();
  }
});

test("keeps mode drafts isolated until a valid draft is explicitly activated", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const initialResponse = await fetch(`${runtime.origin}/api/config-center`);
    const initial = (await initialResponse.json()) as ConfigCenterBootstrap;
    const initialExpertDraft = initial.configuration.workspace.drafts.expert;
    const expertRevision = initialExpertDraft.revision;
    const selectedCapabilityCompletion = {
      enabled: true,
      mainCapabilities: ["vision"],
      specialists: [
        {
          host: "cursor" as const,
          source: "official" as const,
          model: "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
          capabilities: ["code"],
          inputCostPerMillionTokens: null,
          outputCostPerMillionTokens: null,
        },
      ],
      maximumSpecialists: 1,
      hostPolicies: {
        codex: {
          mainModel: { source: "official" as const, model: "gpt-5.6-sol" },
          mainCapabilities: ["reasoning"],
          specialists: [
            {
              host: "cursor" as const,
              source: "official" as const,
              model: "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
              capabilities: ["code"],
              inputCostPerMillionTokens: null,
              outputCostPerMillionTokens: null,
            },
          ],
          maximumSpecialists: 1,
        },
      },
    };

    const invalidResponse = await fetch(`${runtime.origin}/api/configuration/drafts/expert`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: expertRevision,
        configuration: {
          schemaVersion: CONFIG_SCHEMA_VERSION,
          activeMode: "expert",
          activeProfileId: "INVALID PROFILE",
          virtualModelName: "",
        },
      }),
    });
    assert.equal(invalidResponse.status, 422);

    const invalidModelSelectionResponse = await fetch(
      `${runtime.origin}/api/configuration/drafts/expert`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: expertRevision,
          configuration: {
            ...initialExpertDraft.configuration,
            modelSelection: { source: "official" },
          },
        }),
      },
    );
    assert.equal(invalidModelSelectionResponse.status, 422);

    const invalidCapabilityCompletionResponse = await fetch(
      `${runtime.origin}/api/configuration/drafts/expert`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: expertRevision,
          configuration: {
            ...initialExpertDraft.configuration,
            capabilityCompletion: {
              enabled: true,
              mainCapabilities: ["text"],
              specialists: "not-an-array",
              maximumSpecialists: 1,
            },
          },
        }),
      },
    );
    assert.equal(invalidCapabilityCompletionResponse.status, 422);

    const saveResponse = await fetch(`${runtime.origin}/api/configuration/drafts/expert`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: expertRevision,
        configuration: {
          ...initialExpertDraft.configuration,
          activeProfileId: "expert-local",
          virtualModelName: "本地专家入口",
          modelSelection: { source: "official", model: "gpt-5.6-sol" },
          capabilityCompletion: selectedCapabilityCompletion,
        },
      }),
    });
    assert.equal(saveResponse.status, 200);
    const saved = (await saveResponse.json()) as ConfigCenterBootstrap;
    assert.equal(saved.configuration.workspace.active.configuration.activeMode, "managed");
    assert.equal(
      saved.configuration.workspace.drafts.expert.configuration.virtualModelName,
      "本地专家入口",
    );
    assert.deepEqual(
      saved.configuration.workspace.drafts.expert.configuration.capabilityCompletion,
      selectedCapabilityCompletion,
    );

    const activateResponse = await fetch(
      `${runtime.origin}/api/configuration/drafts/expert/activate`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedDraftRevision: saved.configuration.workspace.drafts.expert.revision,
        }),
      },
    );
    assert.equal(activateResponse.status, 200);
    const activated = (await activateResponse.json()) as ConfigCenterBootstrap;
    assert.equal(activated.configuration.workspace.active.configuration.activeMode, "expert");
    assert.equal(
      activated.configuration.workspace.active.configuration.virtualModelName,
      "本地专家入口",
    );
    assert.deepEqual(
      activated.configuration.workspace.active.configuration.capabilityCompletion,
      selectedCapabilityCompletion,
    );
  } finally {
    await runtime.close();
  }
});

test("saves a managed draft with zero capability assignments", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const initial = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    const managedDraft = initial.configuration.workspace.drafts.managed;
    const capabilityCompletion = {
      ...managedDraft.configuration.capabilityCompletion,
      enabled: true,
      mainCapabilities: [],
      specialists: [
        {
          host: "cursor" as const,
          source: "official" as const,
          model: "secondary-model",
          capabilities: [],
          inputCostPerMillionTokens: null,
          outputCostPerMillionTokens: null,
        },
      ],
      maximumSpecialists: 1,
    };
    const saveResponse = await fetch(`${runtime.origin}/api/configuration/drafts/managed`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: managedDraft.revision,
        configuration: {
          ...managedDraft.configuration,
          capabilityCompletion,
        },
      }),
    });

    assert.equal(saveResponse.status, 200);
    const saved = (await saveResponse.json()) as ConfigCenterBootstrap;
    assert.deepEqual(
      saved.configuration.workspace.drafts.managed.configuration.capabilityCompletion,
      capabilityCompletion,
    );
  } finally {
    await runtime.close();
  }
});

test("publishes Codex reasoning strength only for a reusable Codex host and policy", async () => {
  const cases = [
    {
      expected: true,
      hostCapabilities: undefined,
      providerType: "codex-host",
    },
    {
      expected: false,
      hostCapabilities: ["text"],
      providerType: "codex-host",
    },
    {
      expected: false,
      hostCapabilities: undefined,
      providerType: "cursor-host",
    },
    {
      expected: false,
      hostCapabilities: ["reasoning"],
      providerType: "cursor-host",
    },
  ] as const;
  for (const { expected, hostCapabilities, providerType } of cases) {
    const provider: ModelProvider = {
      descriptor: { type: providerType, model: `${providerType}-model` },
      execute: async () => ({
        kind: "json",
        statusCode: 200,
        body: { output: [] },
      }),
    };
    const runtime = await startLocalRuntime({
      codexClientModelCatalogRefresh: async () => undefined,
      databasePath: IN_MEMORY_DATABASE_PATH,
      port: 0,
      provider,
    });

    try {
      const initial = (await (
        await fetch(`${runtime.origin}/api/config-center`)
      ).json()) as ConfigCenterBootstrap;
      const managedDraft = initial.configuration.workspace.drafts.managed;
      const saveResponse = await fetch(`${runtime.origin}/api/configuration/drafts/managed`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: managedDraft.revision,
          configuration: {
            ...managedDraft.configuration,
            modelSelection: {
              source: "official",
              model: `${providerType}-model`,
            },
            capabilityCompletion: {
              ...managedDraft.configuration.capabilityCompletion,
              mainCapabilities: ["reasoning"],
              hostPolicies:
                hostCapabilities === undefined
                  ? undefined
                  : {
                      codex: {
                        mainModel: {
                          source: "official",
                          model: `${providerType}-model`,
                        },
                        mainCapabilities: [...hostCapabilities],
                        specialists: [],
                        maximumSpecialists: 2,
                      },
                    },
            },
          },
        }),
      });
      assert.equal(saveResponse.status, 200);
      const saved = (await saveResponse.json()) as ConfigCenterBootstrap;
      const activationResponse = await fetch(
        `${runtime.origin}/api/configuration/drafts/managed/activate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedDraftRevision: saved.configuration.workspace.drafts.managed.revision,
            expectedActiveRevision: initial.configuration.workspace.active.revision,
          }),
        },
      );
      assert.equal(activationResponse.status, 200);
      const staleResponse = await fetch(
        `${runtime.origin}/api/configuration/drafts/managed/activate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedDraftRevision: saved.configuration.workspace.drafts.managed.revision,
            expectedActiveRevision: initial.configuration.workspace.active.revision,
          }),
        },
      );
      assert.equal(staleResponse.status, 409);

      const status = (await (
        await fetch(`${runtime.origin}/api/capability-completion`)
      ).json()) as {
        activeHost: string | null;
        codexReasoningEffortSupported: boolean;
      };
      assert.equal(status.activeHost, providerType === "codex-host" ? "codex" : "cursor");
      assert.equal(status.codexReasoningEffortSupported, expected);
    } finally {
      await runtime.close();
    }
  }
});

test("keeps the original revision live while a rejected Codex catalog probe is in flight", async () => {
  let refreshCount = 0;
  let continueProbe: () => void = () => undefined;
  const pendingProbe = new Promise<void>((resolveProbe) => {
    continueProbe = resolveProbe;
  });
  let markProbeStarted: () => void = () => undefined;
  const probeStarted = new Promise<void>((markStarted) => {
    markProbeStarted = markStarted;
  });
  const runtime = await startLocalRuntime({
    codexClientModelCatalogRefresh: async () => {
      refreshCount += 1;
      markProbeStarted();
      await pendingProbe;
      throw new Error("simulated catalog refresh failure");
    },
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const initial = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    const managedDraft = initial.configuration.workspace.drafts.managed;
    const originalActiveName =
      initial.configuration.workspace.active.configuration.virtualModelName;
    const saveResponse = await fetch(`${runtime.origin}/api/configuration/drafts/managed`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: managedDraft.revision,
        configuration: {
          ...managedDraft.configuration,
          virtualModelName: "Catalog refresh candidate",
        },
      }),
    });
    assert.equal(saveResponse.status, 200);
    const saved = (await saveResponse.json()) as ConfigCenterBootstrap;

    const activation = fetch(`${runtime.origin}/api/configuration/drafts/managed/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedDraftRevision: saved.configuration.workspace.drafts.managed.revision,
      }),
    });
    await probeStarted;
    const duringProbe = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    assert.deepEqual(
      duringProbe.configuration.workspace.active,
      initial.configuration.workspace.active,
    );
    continueProbe();
    const activationResponse = await activation;
    assert.equal(activationResponse.status, 422);
    assert.deepEqual(await activationResponse.json(), {
      error: "CONFIGURATION_HEALTH_CHECK_FAILED",
      message: "Configuration failed its health probe. The active configuration was preserved.",
    });
    assert.equal(refreshCount, 1);

    const afterFailure = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    assert.equal(
      afterFailure.configuration.workspace.active.configuration.virtualModelName,
      originalActiveName,
    );
    assert.equal(
      afterFailure.configuration.workspace.active.revision,
      initial.configuration.workspace.active.revision,
    );
    assert.equal(
      afterFailure.configuration.workspace.drafts.managed.configuration.virtualModelName,
      "Catalog refresh candidate",
    );
  } finally {
    continueProbe();
    await runtime.close();
  }
});

test("restores the Codex catalog and previous revision together on manual rollback", async () => {
  const published: string[] = [];
  let failPublication = false;
  const runtime = await startLocalRuntime({
    codexClientModelCatalogRefresh: async (configuration) => () => {
      if (failPublication) throw new Error("simulated catalog error");
      published.push(configuration.virtualModelName);
    },
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });
  const configurationRequest = (path: string, method: string, body: unknown): Promise<Response> =>
    fetch(`${runtime.origin}/api/configuration/${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const initial = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    const managed = initial.configuration.workspace.drafts.managed;
    const nextName = "Prepared catalog name";
    const save = await configurationRequest("drafts/managed", "PUT", {
      expectedRevision: managed.revision,
      configuration: { ...managed.configuration, virtualModelName: nextName },
    });
    assert.equal(save.status, 200);
    const saved = (await save.json()) as ConfigCenterBootstrap;
    const activation = await configurationRequest("drafts/managed/activate", "POST", {
      expectedDraftRevision: saved.configuration.workspace.drafts.managed.revision,
    });
    assert.equal(activation.status, 200);
    const activated = (await activation.json()) as ConfigCenterBootstrap;
    const expectedActiveRevision = activated.configuration.workspace.active.revision;
    assert.deepEqual(published, [nextName]);

    failPublication = true;
    assert.equal(
      (await configurationRequest("rollback", "POST", { expectedActiveRevision })).ok,
      false,
    );
    const stillActive = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    assert.deepEqual(
      stillActive.configuration.workspace.active,
      activated.configuration.workspace.active,
    );

    failPublication = false;
    const rollback = await configurationRequest("rollback", "POST", { expectedActiveRevision });
    assert.equal(rollback.status, 200);
    const restored = (await rollback.json()) as ConfigCenterBootstrap;
    assert.deepEqual(
      restored.configuration.workspace.active.configuration,
      initial.configuration.workspace.active.configuration,
    );
    assert.deepEqual(published, [
      nextName,
      initial.configuration.workspace.active.configuration.virtualModelName,
    ]);
  } finally {
    await runtime.close();
  }
});

test("exposes the active virtual model through OpenAI-compatible discovery", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });

  try {
    const modelsResponse = await fetch(`${runtime.origin}/v1/models`);
    assert.equal(modelsResponse.status, 200);
    assert.equal(modelsResponse.headers.get("x-ai-tidu9"), "true");
    assert.notEqual(modelsResponse.headers.get("x-request-id"), null);
    const models = (await modelsResponse.json()) as {
      object: string;
      data: Array<{
        id: string;
        object: string;
        owned_by: string;
        created: number;
      }>;
    };
    assert.equal(models.object, "list");
    assert.equal(models.data.length, 1);
    assert.equal(models.data[0]?.id, "ai-tidu9-config");
    assert.equal(models.data[0]?.object, "model");
    assert.equal(models.data[0]?.owned_by, "AI-Tidu9");
    assert.equal(Number.isInteger(models.data[0]?.created), true);
  } finally {
    await runtime.close();
  }
});

test("publishes company models only through the upstream-selection API", async () => {
  let catalogRevision = 1;
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
    provider: {
      descriptor: { type: "openai-compatible", model: "company-model/v2" },
      listModels: async () =>
        catalogRevision === 1
          ? [
              {
                id: "company-model/v2",
                name: "Company Model V2",
                capabilities: ["text", "vision"],
                capabilitySource: "company-published" as const,
              },
              {
                id: "company-model/v3",
                name: "Company Model V3",
                capabilities: ["text", "reasoning", "tool-use"],
                capabilitySource: "company-published" as const,
              },
            ]
          : [
              {
                id: "company-model/v3",
                name: "Company Model V3",
                capabilities: ["text", "long-context"],
                capabilitySource: "company-published" as const,
              },
            ],
      execute: async () => ({
        kind: "json",
        statusCode: 200,
        body: { output: [] },
      }),
    },
  });

  try {
    const response = await fetch(`${runtime.origin}/v1/models`);
    const models = (await response.json()) as {
      data: Array<{ id: string; display_name: string; owned_by: string }>;
    };
    assert.deepEqual(
      models.data.map(({ id }) => id),
      ["ai-tidu9-config"],
    );
    assert.equal((await fetch(`${runtime.origin}/v1/models/company-company-model-v2`)).status, 404);
    const upstreams = (await (await fetch(`${runtime.origin}/api/models/upstreams`)).json()) as {
      companyConfigured: boolean;
      companyProviderType: string | null;
      company: Array<{
        id: string;
        name: string;
        capabilities: readonly string[];
        capabilitySource: string;
      }>;
    };
    assert.equal(upstreams.companyConfigured, true);
    assert.equal(upstreams.companyProviderType, "openai-compatible");
    assert.deepEqual(upstreams.company, [
      {
        id: "company-model/v2",
        name: "Company Model V2",
        capabilities: ["text", "vision"],
        capabilitySource: "company-published",
      },
      {
        id: "company-model/v3",
        name: "Company Model V3",
        capabilities: ["text", "reasoning", "tool-use"],
        capabilitySource: "company-published",
      },
    ]);
    catalogRevision = 2;
    const refreshedUpstreams = (await (
      await fetch(`${runtime.origin}/api/models/upstreams`)
    ).json()) as {
      company: Array<{ id: string; capabilities: readonly string[] }>;
    };
    assert.deepEqual(refreshedUpstreams.company, [
      {
        id: "company-model/v3",
        name: "Company Model V3",
        capabilities: ["text", "long-context"],
        capabilitySource: "company-published",
      },
    ]);
    const providerDetection = await fetch(`${runtime.origin}/api/provider/detect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai-compatible" }),
    });
    assert.equal(providerDetection.status, 200);
    assert.deepEqual(await providerDetection.json(), {
      detected: true,
      matchesRuntime: true,
      model: "company-model/v2",
      provider: "openai-compatible",
      account: null,
      reason: null,
    });
  } finally {
    await runtime.close();
  }
});

test("does not publish Cursor models that ACP cannot execute", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-runtime-cursor-catalog-"));
  const commandPath = join(temporaryDirectory, "agent");
  const previousPath = process.env.PATH;
  writeFileSync(
    commandPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "status" ]; then printf "Authenticated with Cursor\\n"; exit 0; fi',
      'if [ "$1" = "acp" ] && [ "$2" = "--help" ]; then printf "Agent Client Protocol\\n"; exit 0; fi',
      'if [ "$1" = "--list-models" ]; then printf "auto - Auto (default)\\ncomposer - Composer\\n"; exit 0; fi',
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  chmodSync(commandPath, 0o700);
  process.env.PATH = temporaryDirectory;
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/api/models/upstreams`);
    const catalog = (await response.json()) as {
      hosts: {
        cursor: {
          available: boolean;
          models: Array<{ id: string; name: string; isDefault: boolean }>;
        };
      };
    };
    assert.equal(catalog.hosts.cursor.available, false);
    assert.deepEqual(catalog.hosts.cursor.models, []);
  } finally {
    await runtime.close();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("validates OpenAI-compatible inference requests before provider routing", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
  });

  try {
    const missingModelResponse = await fetch(`${runtime.origin}/v1/models/unknown-model`);
    assert.equal(missingModelResponse.status, 404);
    assert.equal(
      ((await missingModelResponse.json()) as { error: { code: string } }).error.code,
      "model_not_found",
    );

    const invalidResponse = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "ai-tidu9-config", messages: [] }),
    });
    assert.equal(invalidResponse.status, 400);
    assert.equal(
      ((await invalidResponse.json()) as { error: { code: string } }).error.code,
      "invalid_messages",
    );

    const gitResponse = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "git status",
        stream: true,
      }),
    });
    assert.equal(gitResponse.status, 200);
    const gitStream = await gitResponse.text();
    assert.match(gitStream, /response\.completed/u);
    assert.match(gitStream, /total_tokens":0/u);

    const chatResponse = await fetch(`${runtime.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
        metadata: { ai_tidu9_probe: true },
      }),
    });
    assert.equal(chatResponse.status, 503);
    assert.equal(chatResponse.headers.get("x-ai-tidu9"), "true");
    const chatFailure = (await chatResponse.json()) as {
      error: { code: string; failure_source: string; next_steps: string[] };
    };
    assert.equal(chatFailure.error.code, "model_provider_not_configured");
    assert.equal(chatFailure.error.failure_source, "ai-tidu9");
    assert.equal(chatFailure.error.next_steps.length, 3);

    const responsesResponse = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ai-tidu9-config",
        input: "hello",
        metadata: { ai_tidu9_probe: true },
      }),
    });
    assert.equal(responsesResponse.status, 503);
    const responseFailure = (await responsesResponse.json()) as {
      error: { code: string; failure_source: string; next_steps: string[] };
    };
    assert.equal(responseFailure.error.code, "model_provider_not_configured");
    assert.equal(responseFailure.error.failure_source, "ai-tidu9");
    assert.equal(responseFailure.error.next_steps.length, 3);
  } finally {
    await runtime.close();
  }
});

test("normalizes historical model aliases only on Codex host-scoped inference routes", async () => {
  const providerBodies: Record<string, unknown>[] = [];
  const provider: ModelProvider = {
    descriptor: { type: "codex-host", model: "gpt-6.1-sol" },
    execute: async (request) => {
      providerBodies.push(request.body);
      return {
        kind: "json",
        statusCode: 200,
        body: {
          id: "response-host-alias",
          object: "response",
          status: "completed",
          model: request.virtualModelId,
          output: [],
        },
      };
    },
  };
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    discoverHostProvider: false,
    port: 0,
    provider,
  });

  try {
    const hostRequests = [
      {
        path: "/v1/hosts/codex/responses",
        body: {
          model: "gpt-6.1-sol",
          input: "native compaction fixture",
          metadata: { ai_tidu9_probe: true },
        },
      },
      {
        path: "/v1/hosts/codex/chat/completions",
        body: {
          model: "gpt-6.1-sol",
          messages: [{ role: "user", content: "native chat fixture" }],
          metadata: { ai_tidu9_probe: true },
        },
      },
    ] as const;
    for (const hostRequest of hostRequests) {
      const hostResponse = await fetch(`${runtime.origin}${hostRequest.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(hostRequest.body),
      });
      assert.equal(hostResponse.status, 200);
    }
    assert.equal(providerBodies.length, 2);
    assert.equal(providerBodies[0]?.model, "ai-tidu9-config");
    assert.equal(providerBodies[1]?.model, "ai-tidu9-config");

    const publicResponse = await fetch(`${runtime.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "public fixture" }),
    });
    assert.equal(publicResponse.status, 404);
    assert.equal(
      ((await publicResponse.json()) as { error: { code: string } }).error.code,
      "model_not_found",
    );
    const otherHostResponse = await fetch(`${runtime.origin}/v1/hosts/cursor/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: "other host fixture",
      }),
    });
    assert.equal(otherHostResponse.status, 404);
    assert.equal(
      ((await otherHostResponse.json()) as { error: { code: string } }).error.code,
      "model_not_found",
    );
    assert.equal(providerBodies.length, 2);
  } finally {
    await runtime.close();
  }
});

test("does not expose undefined routes", async () => {
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    port: 0,
  });

  try {
    const response = await fetch(`${runtime.origin}/unknown`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "NOT_FOUND" });
  } finally {
    await runtime.close();
  }
});

test("exposes an enterprise pilot and one-time administrator key lifecycle", async () => {
  const enterpriseBootstrapKey = "bootstrap-fixture-".repeat(3);
  const enterpriseControlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(),
  );
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    enterpriseControlPlane,
    enterpriseBootstrapKey,
    port: 0,
  });

  try {
    const bootstrap = (await (
      await fetch(`${runtime.origin}/api/config-center`)
    ).json()) as ConfigCenterBootstrap;
    assert.equal(bootstrap.enterprise.enabled, true);
    assert.equal(bootstrap.enterprise.administratorInitialized, false);

    const initializeResponse = await fetch(`${runtime.origin}/api/enterprise/admin/initialize`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tidu-enterprise-bootstrap-key": enterpriseBootstrapKey,
      },
      body: "{}",
    });
    assert.equal(initializeResponse.status, 201);
    const initialized = (await initializeResponse.json()) as { key: string };
    assert.match(initialized.key, /^tidu_admin_/u);

    const repeatedResponse = await fetch(`${runtime.origin}/api/enterprise/admin/initialize`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tidu-enterprise-bootstrap-key": enterpriseBootstrapKey,
      },
      body: "{}",
    });
    assert.equal(repeatedResponse.status, 409);

    const sessionResponse = await fetch(`${runtime.origin}/api/enterprise/admin/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: initialized.key }),
    });
    assert.equal(sessionResponse.status, 201);
    const { id } = (await sessionResponse.json()) as { id: string };
    assert.equal(typeof id, "string");
    const authorization = {
      "content-type": "application/json",
      "x-tidu-admin-session": id,
    };
    const { active, drafts } = bootstrap.configuration.workspace;
    const draft = {
      expectedRevision: drafts.managed.revision,
      configuration: {
        ...drafts.managed.configuration,
        virtualModelName: "Enterprise configuration",
      },
    };
    const savedResponse = await fetch(`${runtime.origin}/api/configuration/drafts/managed`, {
      method: "PUT",
      headers: authorization,
      body: JSON.stringify(draft),
    });
    assert.equal(savedResponse.status, 200);
    const saved = (await savedResponse.json()) as ConfigCenterBootstrap;
    const activationResponse = await fetch(
      `${runtime.origin}/api/configuration/drafts/managed/activate`,
      {
        method: "POST",
        headers: authorization,
        body: JSON.stringify({
          expectedDraftRevision: saved.configuration.workspace.drafts.managed.revision,
          expectedActiveRevision: active.revision,
        }),
      },
    );
    assert.equal(activationResponse.status, 200);
    const activated = (await activationResponse.json()) as ConfigCenterBootstrap;
    assert.equal(
      activated.configuration.workspace.active.configuration.virtualModelName,
      "Enterprise configuration",
    );
    const rollbackResponse = await fetch(`${runtime.origin}/api/configuration/rollback`, {
      method: "POST",
      headers: authorization,
      body: JSON.stringify({
        expectedActiveRevision: activated.configuration.workspace.active.revision,
      }),
    });
    assert.equal(rollbackResponse.status, 200);
    const inventory = (await (await fetch(`${runtime.origin}/api/services`)).json()) as {
      deployment: string;
      services: Array<{ id: string }>;
    };
    assert.equal(inventory.deployment, "enterprise");
    const serviceId = inventory.services[0]?.id;
    assert.ok(serviceId);
    const refreshRoute = `/api/services/${encodeURIComponent(serviceId)}/refresh`;
    const refresh = await fetch(`${runtime.origin}${refreshRoute}`, {
      method: "POST",
      headers: authorization,
      body: "{}",
    });
    assert.equal(refresh.status, 200);
    for (const [method, path] of [
      ["POST", refreshRoute],
      ["PUT", "/api/configuration/drafts/managed"],
      ["POST", "/api/configuration/drafts/managed/activate"],
      ["POST", "/api/configuration/rollback"],
    ]) {
      const response = await fetch(`${runtime.origin}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 401);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        "ADMINISTRATOR_SESSION_REQUIRED",
      );
    }
  } finally {
    await runtime.close();
  }
});

test("enterprise administrator initialization requires an independent deployment bootstrap credential", async () => {
  const enterpriseControlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(),
  );
  const gatewayToken = "gateway-fixture-".repeat(3);
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    enterpriseControlPlane,
    enterpriseGatewayToken: gatewayToken,
    enterpriseBootstrapKey: gatewayToken,
    port: 0,
  });
  try {
    const create = await fetch(`${runtime.origin}/api/enterprise/admin/initialize`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tidu-enterprise-bootstrap-key": gatewayToken,
      },
      body: "{}",
    });
    assert.equal(create.status, 503);
    assert.equal((await enterpriseControlPlane.snapshot()).administratorKey, null);
  } finally {
    await runtime.close();
  }
});

test("applies enterprise membership, task policy and request quota through normal runtime routes", async () => {
  const cycleEndsAt = new Date(Date.now() + 60_000).toISOString();
  const enterpriseControlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository({
      ...createEmptyEnterpriseState(),
      scopes: [
        { id: "tenant-example", name: "Example tenant", type: "tenant", parentId: null },
        { id: "user-member", name: "Member", type: "user", parentId: "tenant-example" },
      ],
      identities: [
        { id: "member", displayName: "Member", roles: ["member"], scopeIds: ["user-member"] },
      ],
      policies: [
        {
          id: "require-manual-completion",
          mode: "mandatory",
          scopeId: "tenant-example",
          action: "task.run",
          allow: false,
          reason: "The example is not scheduled.",
        },
      ],
      resources: [
        {
          id: DEFAULT_VIRTUAL_MODEL_ID,
          name: "Managed model",
          provider: "openai-compatible",
          ownership: "enterprise",
          ownerIdentityId: null,
          scopeIds: ["tenant-example"],
        },
      ],
      quotaPools: [
        {
          id: "request-pool",
          resourceId: DEFAULT_VIRTUAL_MODEL_ID,
          scopeId: "tenant-example",
          unit: "request",
          cycleEndsAt,
          shareAfter: cycleEndsAt,
          capacity: 3,
          remaining: 3,
          reserved: 0,
          settled: 0,
        },
      ],
      quotaAllocations: [
        {
          id: "member-allocation",
          poolId: "request-pool",
          scopeId: "user-member",
          limit: 3,
          reserved: 0,
          settled: 0,
        },
      ],
    }),
  );
  const countsAtDispatch: { settled: number; reserved: number }[] = [];
  const agentKernel = createAgentKernel({
    store: createInMemoryTaskCapsuleStore(),
    planner: {
      understand: async (task) => ({
        objective: task.goal.objective,
        acceptanceCriteria: [...task.goal.acceptanceCriteria],
        constraints: [],
        assumptions: [],
        requiredCapabilities: [],
      }),
      plan: async () => ({
        revision: 1,
        steps: [{ id: "deliver", title: "Answer", kind: "reason" }],
      }),
    },
    worker: {
      execute: async ({ task }) => {
        const pool = (await enterpriseControlPlane.snapshot()).quotaPools[0];
        if (pool !== undefined)
          countsAtDispatch.push({ settled: pool.settled, reserved: pool.reserved });
        if (task.goal.objective === "Upstream fails") throw new Error("Fixture upstream failed.");
        return { summary: "Managed answer" };
      },
    },
  });
  const gatewayToken = crypto.randomUUID().replaceAll("-", "");
  const runtime = await startLocalRuntime({
    agentKernel,
    databasePath: IN_MEMORY_DATABASE_PATH,
    enterpriseControlPlane,
    enterpriseGatewayToken: gatewayToken,
    port: 0,
  });
  const headers = {
    "content-type": "application/json",
    "x-tidu-enterprise-gateway-token": gatewayToken,
    "x-tidu-employee-id": "member",
    "x-tidu-enterprise-scope": "user-member",
  };
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${runtime.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const health = await fetch(`${runtime.origin}/health`);
    assert.equal(((await health.json()) as { deployment: string }).deployment, "enterprise");
    const blocked = await post("/api/tasks", { goal: "Plan an example", run: true });
    assert.equal(blocked.status, 403);
    assert.equal(((await blocked.json()) as { error: string }).error, "ENTERPRISE_POLICY_DENIED");
    const deniedUnknownModel = await post("/v1/responses", {
      model: "unknown-model",
      input: "Example",
    });
    assert.equal(deniedUnknownModel.status, 404);
    await deniedUnknownModel.text();

    const created = await post("/api/tasks", { goal: "Plan an example" });
    assert.equal(created.status, 201);
    const capsule = (await created.json()) as { task: { taskId: string } };
    const list = await fetch(`${runtime.origin}/api/tasks`, { headers });
    assert.equal(list.status, 200);
    const { tasks } = (await list.json()) as { tasks: { taskId: string }[] };
    assert.deepEqual(
      tasks.map((task) => task.taskId),
      [capsule.task.taskId],
    );

    const inference = await post("/v1/responses", {
      model: DEFAULT_VIRTUAL_MODEL_ID,
      input: "Example",
    });
    assert.equal(inference.status, 200);
    assert.match(await inference.text(), /Managed answer/u);
    const failed = await post("/v1/responses", {
      model: DEFAULT_VIRTUAL_MODEL_ID,
      input: "Upstream fails",
    });
    assert.equal(failed.status, 502);
    await failed.text();
    assert.deepEqual(countsAtDispatch, [
      { settled: 2, reserved: 0 },
      { settled: 3, reserved: 0 },
    ]);
    const exhausted = await post("/v1/chat/completions", {
      model: DEFAULT_VIRTUAL_MODEL_ID,
      messages: [{ role: "user", content: "Another example" }],
    });
    assert.equal(exhausted.status, 429);
    await exhausted.text();
    const ledger = await enterpriseControlPlane.snapshot();
    assert.equal(ledger.quotaPools[0]?.settled, 3);
    assert.equal(ledger.quotaPools[0]?.reserved, 0);
    assert.deepEqual(
      ledger.quotaReservations.map(({ status }) => status),
      ["settled", "settled", "settled"],
    );
  } finally {
    await runtime.close();
  }
});

test("admits HTTP scaling tasks only to compatible healthy workers", async () => {
  const scalingControlPlane = createScalingControlPlane();
  const runtime = await startLocalRuntime({
    databasePath: IN_MEMORY_DATABASE_PATH,
    scalingControlPlane,
    port: 0,
  });

  try {
    const submit = () =>
      fetch(`${runtime.origin}/api/scaling/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "runtime-scaling-task",
          tenantId: "tenant-runtime",
          resourceGroup: "general",
          priority: 50,
          maxAttempts: 3,
          memoryBytes: 1024,
          scratchBytes: 2048,
          payloadBytes: 128,
          payloadReference: "private://tenant-runtime/runtime-scaling-task",
        }),
      });
    const noWorker = await submit();
    assert.equal(noWorker.status, 503);
    assert.equal(((await noWorker.json()) as { error: string }).error, "NO_COMPATIBLE_WORKER");
    assert.equal((await scalingControlPlane.health()).queuedTaskCount, 0);
    const worker = scalingControlPlane.registerWorker({
      id: "http-worker",
      version: "runtime",
      resourceGroups: ["general"],
      tenantIds: ["tenant-runtime"],
      concurrency: 1,
    });
    const createResponse = await submit();
    assert.equal(createResponse.status, 202);
    await createResponse.text();

    const scalingResponse = await fetch(`${runtime.origin}/api/scaling`);
    assert.equal(scalingResponse.status, 200);
    const scaling = (await scalingResponse.json()) as {
      health: { queuedTaskCount: number };
      metrics: { counters: Record<string, number> };
    };
    assert.equal(scaling.health.queuedTaskCount, 1);
    assert.equal(scaling.metrics.counters["tasks.accepted"], 1);

    scalingControlPlane.drainWorker(worker.id);
    const healthResponse = await fetch(`${runtime.origin}/health`);
    assert.equal(healthResponse.status, 503);
    const health = (await healthResponse.json()) as {
      scaling: { status: string };
    };
    assert.equal(health.scaling.status, "unavailable");
  } finally {
    await runtime.close();
  }
});
