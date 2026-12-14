import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TiduError } from "../core/index.js";
import { createCapabilityCompletionProvider } from "../routing/index.js";
import {
  createCodexHostModelProvider,
  createCursorHostModelProvider,
  createCursorModelCatalog,
  createLiveJsonStream,
  cursorRoutableCapabilitiesForModel,
  inspectCodexHostAccountReport,
  requestCursorPromptContent,
  requestPrompt,
  requestTurnInput,
  requireCompletedCursorPrompt,
  requireValidHostModelText,
  resolveCursorHeadlessModel,
} from "./codex-host.js";
import { createLocalGitProvider } from "./git-local.js";
import {
  createCatalogModelRouter,
  createOllamaProvider,
  createOpenAiCompatibleProvider,
  createProviderFromEnvironment,
  discoverOllamaModels,
  type ModelProvider,
  type ProviderExecutionReceipt,
  type ProviderExecutionRequest,
  type ProviderExecutionResult,
} from "./index.js";
import { createOllamaSseStream, rewriteOpenAiSseStream } from "./streaming.js";

const readStreamText = async (stream: ReadableStream<Uint8Array>): Promise<string> =>
  new Response(stream).text();

const readCodexResponseBody = async (result: ProviderExecutionResult) => {
  if (result.kind === "json") {
    assert.ok(typeof result.body === "object" && result.body !== null);
    return result.body as { output: Record<string, unknown>[] };
  }
  const events = await readStreamText(result.stream);
  const completed = events
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice("data: ".length)))
    .find((event) => event.type === "response.completed");
  assert.ok(completed, events);
  assert.doesNotMatch(events, /response\.failed/u);
  return completed.response as { output: Record<string, unknown>[] };
};

const createCommitRequest = (text: string): ProviderExecutionRequest => ({
  protocol: "responses",
  body: { model: "ai-tidu9", input: text },
  virtualModelId: "ai-tidu9",
});

test("reads account and quota concurrently and retains retrieved metadata at the deadline", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-account-report-test-"));
  const command = join(directory, "codex");
  writeFileSync(
    command,
    `#!${process.execPath}
if(process.argv[2]==='login'){console.log('Logged in');process.exit(0)}
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
let accountRequest;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);
  if(request.id===undefined)return;
  if(request.method==='initialize')send({id:request.id,result:{}});
  else if(request.method==='account/read')accountRequest=request.id;
  else if(request.method==='account/rateLimits/read'){
    send({id:accountRequest,result:{account:{type:'chatgpt',planType:'test-plan'}}});
    send({id:request.id,result:{rateLimits:{primary:{usedPercent:25}}}});
  }
  else if(request.method==='account/usage/read'&&process.env.HOLD_USAGE!=='1')send({id:request.id,result:{}});
});
`,
    { mode: 0o700 },
  );
  try {
    const options = { command, codexHomeDirectory: directory };
    const complete = await inspectCodexHostAccountReport(10_000, options);
    assert.equal(complete?.account?.plan, "test-plan");
    assert.equal(complete?.usage?.primary?.usedPercent, 25);
    const partial = await inspectCodexHostAccountReport(5_000, {
      ...options,
      environment: { HOLD_USAGE: "1" },
    });
    assert.equal(partial?.account?.plan, "test-plan");
    assert.equal(partial?.usage?.primary?.usedPercent, 25);
    assert.deepEqual(partial?.usage?.dailyTokens, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("executes Git requests locally without invoking the model provider", async () => {
  const repository = mkdtempSync(join(tmpdir(), "tidu-clean-commit-"));
  try {
    const runGit = (...argumentsList: string[]): void => {
      execFileSync("git", argumentsList, { cwd: repository, stdio: "ignore" });
    };
    runGit("init", "--quiet");
    runGit("config", "user.name", "AI-Tidu9 Test");
    runGit("config", "user.email", "test@example.invalid");
    const checkMarker = join(repository, ".git", "check-ran");
    writeFileSync(
      join(repository, "package.json"),
      JSON.stringify({
        scripts: {
          check: "node -e \"require('node:fs').writeFileSync('.git/check-ran', 'passed')\"",
        },
      }),
    );
    writeFileSync(join(repository, "tracked.txt"), "initial\n");
    runGit("add", "package.json", "tracked.txt");
    runGit("commit", "--quiet", "-m", "test: initialize");

    let modelCalls = 0;
    const modelProvider: ModelProvider = {
      descriptor: { type: "openai-compatible", model: "model-test" },
      execute: async () => {
        modelCalls += 1;
        return { kind: "json", statusCode: 200, body: { delegated: true } };
      },
    };
    const provider = createLocalGitProvider(modelProvider, repository);
    const cleanResult = await provider.execute(createCommitRequest("提交"));
    assert.match(JSON.stringify(cleanResult), /没有更新要提交/u);
    assert.equal(modelCalls, 0);

    writeFileSync(join(repository, "tracked.txt"), "changed\n");
    const commitResult = await provider.execute(
      createCommitRequest("提交代码\nfix: update tracked file"),
    );
    assert.match(JSON.stringify(commitResult), /已提交/u);
    assert.equal(
      execFileSync("git", ["log", "-1", "--pretty=%s"], {
        cwd: repository,
        encoding: "utf8",
      }).trim(),
      "fix: update tracked file",
    );
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], {
        cwd: repository,
        encoding: "utf8",
      }),
      "",
    );
    assert.equal(readFileSync(checkMarker, "utf8"), "passed");
    assert.equal(modelCalls, 0);

    rmSync(checkMarker, { force: true });
    const repeatedCommitResult = await provider.execute(createCommitRequest("提交代码"));
    assert.match(JSON.stringify(repeatedCommitResult), /没有更新要提交/u);
    assert.equal(existsSync(checkMarker), false);
    assert.equal(modelCalls, 0);

    const committedHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
    writeFileSync(
      join(repository, "package.json"),
      JSON.stringify({ scripts: { check: 'node -e "process.exit(1)"' } }),
    );
    writeFileSync(join(repository, "tracked.txt"), "blocked\n");
    const blockedCommitResult = await provider.execute(
      createCommitRequest("提交代码\nfix: must not commit"),
    );
    assert.match(JSON.stringify(blockedCommitResult), /Git 命令执行失败/u);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repository,
        encoding: "utf8",
      }).trim(),
      committedHead,
    );
    assert.equal(modelCalls, 0);

    const statusRequest = createCommitRequest("git status");
    const statusResult = await provider.execute({
      ...statusRequest,
      body: { ...statusRequest.body, stream: true },
    });
    assert.equal(statusResult.kind, "stream");
    if (statusResult.kind === "stream") {
      assert.match(await readStreamText(statusResult.stream), /response\.completed/u);
    }
    assert.equal(modelCalls, 0);

    const unsupportedResult = await provider.execute(createCommitRequest("请提交并推送"));
    assert.match(JSON.stringify(unsupportedResult), /未识别 Git 操作/u);
    assert.equal(modelCalls, 0);

    await provider.execute(createCommitRequest("解释这段代码"));
    assert.equal(modelCalls, 1);

    await provider.execute({
      protocol: "responses",
      body: {
        model: "ai-tidu9",
        input: [
          { role: "user", content: "git status" },
          { role: "assistant", content: "already completed" },
        ],
      },
      virtualModelId: "ai-tidu9",
    });
    assert.equal(modelCalls, 2);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

const createFakeCodexProviderCommand = (directory: string): string => {
  const executable = join(directory, "fake-codex-provider");
  const source = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "status") { console.log("Logged in"); process.exit(0); }
const fs = require("node:fs");
fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "start\\n");
let turnCount = 0;
let threadCount = 0;
let rejectedSteer = false;
const callerToolTurns = new Map();
const replayThreads = new Set();
const matrixTools = new Map();
const matrixCalls = new Map();
const matrixHistory = new Map();
const matrixGuidance = new Map();
const readline = require("node:readline").createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
readline.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === undefined && matrixCalls.has(request.id)) {
    const pending = matrixCalls.get(request.id);
    matrixCalls.delete(request.id);
    if (request.error !== undefined) return;
    const disconnectMarker = process.env.TIDU_CODEX_PROVIDER_TEST_LOG + ".disconnect-" + pending.state.spec.case;
    if (pending.state.spec.disconnect && !fs.existsSync(disconnectMarker)) {
      fs.writeFileSync(disconnectMarker, "disconnected\\n");
      if (pending.state.spec.visibleDisconnect) {
        const item = { id: "visible-resume", type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Resuming the inspection." }] };
        send({ method: "rawResponseItem/completed", params: { ...pending.identity, item } });
        const reasoning = { id: "visible-reasoning", type: "reasoning", summary: [{ type: "summary_text", text: "Verify the completed tool result." }] };
        send({ method: "rawResponseItem/completed", params: { ...pending.identity, item: reasoning } });
        send({ method: "item/agentMessage/delta", params: { ...pending.identity, itemId: "interrupted-answer", delta: "Interrupted answer fragment" } });
        process.stdout.write("", () => process.exit(0));
        return;
      }
      process.exit(0);
    }
    pending.state.results.push({ callId: pending.callId, result: request.result });
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "matrixResult:" + JSON.stringify({ ...pending.identity, callId: pending.callId, result: request.result }) + "\\n");
    if (pending.state.results.length === pending.state.spec.batch) {
      const complete = () => {
        const text = JSON.stringify({ case: pending.state.spec.case, results: pending.state.results, history: matrixHistory.get(pending.identity.threadId) || [], guidance: matrixGuidance.get(pending.identity.threadId) || [] });
        send({ method: "item/agentMessage/delta", params: { ...pending.identity, itemId: "final-" + pending.identity.turnId, delta: text } });
        send({ method: "thread/tokenUsage/updated", params: { ...pending.identity, tokenUsage: { last: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } } });
        send({ method: "turn/completed", params: { threadId: pending.identity.threadId, turn: { id: pending.identity.turnId, status: "completed" } } });
      };
      if (pending.state.spec.waitForObservers) {
        const item = { id: "shared-resume", type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Resume progress before completion." }] };
        send({ method: "rawResponseItem/completed", params: { ...pending.identity, item } });
        const marker = process.env.TIDU_CODEX_PROVIDER_TEST_LOG + ".observers-" + pending.state.spec.case;
        const timer = setInterval(() => {
          if (!fs.existsSync(marker)) return;
          clearInterval(timer);
          complete();
        }, 10);
      } else complete();
    }
    return;
  }
  if (process.env.TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST === "true" && request.method === undefined) {
    const pending = callerToolTurns.get(request.id);
    if (pending === undefined) return;
    callerToolTurns.delete(request.id);
    if (request.error !== undefined) {
      fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "nativeError:" + JSON.stringify({ ...pending, error: request.error }) + "\\n");
      return;
    }
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "nativeResult:" + JSON.stringify({ ...pending, result: request.result }) + "\\n");
    send({ method: "item/agentMessage/delta", params: { ...pending, itemId: "final-" + pending.turnId, delta: JSON.stringify({ ...pending, result: request.result }) } });
    send({ method: "thread/tokenUsage/updated", params: { ...pending, tokenUsage: { last: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } } });
    send({ method: "turn/completed", params: { threadId: pending.threadId, turn: { id: pending.turnId, status: "completed" } } });
    return;
  }
  if (request.method === "initialize") send({ jsonrpc: "2.0", id: request.id, result: {} });
  else if (request.method === "thread/start") {
    if (!request.params.dynamicTools?.length) {
      for (const pending of callerToolTurns.values()) {
        if (!pending.endStatus || pending.endSent) continue;
        pending.endSent = true;
        send({ method: "thread/tokenUsage/updated", params: { ...pending, tokenUsage: { last: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } } });
        send({ method: "turn/completed", params: { threadId: pending.threadId, turn: { id: pending.turnId, status: pending.endStatus, error: { message: "Yielded turn ended." } } } });
        fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "yieldedEnd:" + pending.endStatus + "\\n");
      }
    }
    threadCount += 1;
    const requestedModel = request.params.model;
    const confirmedModel = process.env.TIDU_CODEX_PROVIDER_IGNORE_REQUESTED_MODEL === "true"
      ? "gpt-test"
      : requestedModel || (threadCount === 1 ? "gpt-test" : "ai-tidu9-config");
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "threadModel:" + JSON.stringify(requestedModel) + "\\n");
    if (request.params.sandbox === "read-only") {
      fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "readOnlyThread:" + JSON.stringify(request.params) + "\\n");
      if (process.env.TIDU_CODEX_PROVIDER_REJECT_EVIDENCE === "true") {
        send({ id: request.id, error: { code: -32602, message: "Read-only thread unavailable." } });
        return;
      }
    }
    matrixTools.set("thread-" + threadCount, request.params.dynamicTools || []);
    send({ jsonrpc: "2.0", id: request.id, result: { thread: { id: "thread-" + threadCount }, model: confirmedModel } });
  }
  else if (request.method === "thread/inject_items") {
    matrixHistory.set(request.params.threadId, [...(matrixHistory.get(request.params.threadId) || []), ...request.params.items]);
    if (request.params.items.some((item) => ["function_call_output", "custom_tool_call_output", "tool_search_output"].includes(item.type))) replayThreads.add(request.params.threadId);
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "history:" + JSON.stringify(request.params.items) + "\\n");
    send({ jsonrpc: "2.0", id: request.id, result: {} });
  }
  else if (request.method === "turn/start") {
    turnCount += 1;
    const turnId = "turn-" + turnCount;
    const exitOnceMarker = process.env.TIDU_CODEX_PROVIDER_EXIT_ONCE_MARKER;
    if (exitOnceMarker && !fs.existsSync(exitOnceMarker)) {
      fs.writeFileSync(exitOnceMarker, "exited\\n");
      process.exit(0);
    }
    const finalText = request.params.outputSchema
      ? JSON.stringify({ result: request.params.effort + "-result" })
      : request.params.effort + "-result";
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "effort:" + request.params.effort + "\\n");
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "summary:" + request.params.summary + "\\n");
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "input:" + JSON.stringify(request.params.input) + "\\n");
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "turnThread:" + request.params.threadId + "\\n");
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "outputSchema:" + JSON.stringify(request.params.outputSchema) + "\\n");
    send({ jsonrpc: "2.0", id: request.id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { threadId: request.params.threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
    if (process.env.TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST === "true" && request.params.input?.[0]?.text?.startsWith('{"fixture":"caller-matrix"')) {
      const spec = JSON.parse(request.params.input[0].text);
      const identity = { threadId: request.params.threadId, turnId };
      const state = { spec, results: [] };
      const definition = (matrixTools.get(request.params.threadId) || [])[0];
      const argumentsValue = definition?.inputSchema?.properties?.input ? { input: "fixture input" } : { query: "fixture query" };
      for (let index = 0; index < spec.batch; index += 1) {
        const callId = "matrix-native-" + spec.case + "-" + index;
        const rpcId = "matrix-rpc-" + spec.case + "-" + index;
        matrixCalls.set(rpcId, { identity, state, callId });
        send({ method: "rawResponseItem/completed", params: { ...identity, item: { type: "function_call", name: "tidu_caller_tool_0", call_id: callId, arguments: JSON.stringify(argumentsValue) } } });
      }
      if (spec.progress) {
        const item = { id: "matrix-progress-" + spec.case, type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Examining the attachment.", annotations: [] }] };
        send({ method: "rawResponseItem/completed", params: { ...identity, item } });
        const reasoning = { id: "matrix-reasoning-" + spec.case, type: "reasoning", summary: [{ type: "summary_text", text: "Review the measurements." }] };
        send({ method: "rawResponseItem/completed", params: { ...identity, item: reasoning } });
      }
      if (spec.terminal) {
        for (const [rpcId, pending] of matrixCalls) if (pending.state === state) matrixCalls.delete(rpcId);
        send({ method: "thread/tokenUsage/updated", params: { ...identity, tokenUsage: { last: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } } });
        send({ method: "turn/completed", params: { threadId: identity.threadId, turn: { id: turnId, status: spec.terminal, error: { message: "Fixture terminal failure." } } } });
        return;
      }
      send({ method: "rawResponse/completed", params: { ...identity, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } });
      for (const [rpcId, pending] of matrixCalls) {
        if (pending.state !== state) continue;
        send({ id: rpcId, method: "item/tool/call", params: { ...identity, callId: pending.callId, tool: "tidu_caller_tool_0", arguments: argumentsValue } });
      }
      return;
    }
    if (process.env.TIDU_CODEX_PROVIDER_TOOL_DISCOVERY_TEST === "true" && request.params.input.length === 0 && (matrixTools.get(request.params.threadId) || []).length > 1) {
      const pending = { threadId: request.params.threadId, turnId, prompt: "Discovered tool." };
      const definition = matrixTools.get(request.params.threadId)[1];
      const argumentsValue = definition.inputSchema?.properties?.input ? { input: "new custom input" } : { query: "new function input" };
      const rpcId = "discovered-" + turnId;
      const callId = "discovered-call-" + turnId;
      callerToolTurns.set(rpcId, pending);
      send({ method: "rawResponseItem/completed", params: { ...pending, item: { type: "function_call", name: "tidu_caller_tool_1", call_id: callId, arguments: JSON.stringify(argumentsValue) } } });
      send({ method: "rawResponse/completed", params: { ...pending, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } });
      send({ id: rpcId, method: "item/tool/call", params: { ...pending, callId, tool: "tidu_caller_tool_1", arguments: argumentsValue } });
      return;
    }
    if (process.env.TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST === "true" && !replayThreads.has(request.params.threadId) && (matrixTools.get(request.params.threadId) || []).length > 0) {
      const pending = { threadId: request.params.threadId, turnId, prompt: request.params.input[0].text };
      const rpcId = "dynamic-" + turnId;
      callerToolTurns.set(rpcId, pending);
      fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "turnStart:" + JSON.stringify(pending) + "\\n");
      send({ method: "rawResponseItem/completed", params: { ...pending, item: { type: "function_call", name: "tidu_caller_tool_0", call_id: "shared-native-call", arguments: "{}" } } });
      send({ method: "rawResponse/completed", params: { ...pending, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } });
      send({ id: rpcId, method: "item/tool/call", params: { ...pending, callId: "shared-native-call", tool: "tidu_caller_tool_0", arguments: {} } });
      if (pending.prompt.startsWith('{"endYielded":')) {
        pending.endStatus = JSON.parse(pending.prompt).endYielded;
      }
      return;
    }
    if (process.env.TIDU_CODEX_PROVIDER_DELAY_FIRST_TURN === "true" && turnCount === 1) return;
    if (request.params.input?.some((item) => item.type === "image" || item.type === "localImage")) {
      const userMessage = { type: "userMessage", id: "user-" + turnId, clientId: null, content: request.params.input };
      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: request.params.threadId, turnId, startedAtMs: Date.now(), item: userMessage } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: request.params.threadId, turnId, completedAtMs: Date.now(), item: userMessage } });
    }
    if (request.params.summary === "auto") send({ jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { threadId: request.params.threadId, turnId, itemId: "reasoning-1", summaryIndex: 0, delta: "reasoning-" } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: request.params.threadId, turnId, item: { type: "commandExecution", id: "command-1", command: "npm test" } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: request.params.threadId, turnId, item: { type: "fileChange", id: "file-1", changes: [{ path: "src/index.ts" }] } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: request.params.threadId, turnId, item: { type: "webSearch", id: "search-1", query: "official docs" } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: request.params.threadId, turnId, startedAtMs: Date.now(), item: { type: "agentMessage", id: "commentary-1", text: "", phase: "commentary", memoryCitation: null, delivery: null, questions: null } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: request.params.threadId, turnId, itemId: "commentary-1", delta: "working-" } });
    if (process.env.TIDU_CODEX_PROVIDER_NATIVE_PROGRESS_TEST === "true") {
      const reasoning = { type: "reasoning", id: "reasoning-1", summary: [{ type: "summary_text", text: "reasoning-" }, { type: "summary_text", text: "Verify the result.\\n\\nKeep the same summary." }] };
      for (const item of [reasoning, reasoning, { ...reasoning, id: "reasoning-2" }]) {
        send({ jsonrpc: "2.0", method: "rawResponseItem/completed", params: { threadId: request.params.threadId, turnId, item } });
      }
    }
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: request.params.threadId, turnId, startedAtMs: Date.now(), item: { type: "agentMessage", id: "final-1", text: "", phase: "final_answer", memoryCitation: null, delivery: null, questions: null } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: request.params.threadId, turnId, itemId: "final-1", delta: finalText } });
    send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: request.params.threadId, turnId, tokenUsage: { last: { inputTokens: 11, cachedInputTokens: 3, cacheWriteInputTokens: 2, outputTokens: 4, reasoningOutputTokens: 1, totalTokens: 15 } } } });
    const terminalStatus = process.env.TIDU_CODEX_PROVIDER_TURN_STATUS || "completed";
    const terminalError = process.env.TIDU_CODEX_PROVIDER_TURN_ERROR || "Fixture upstream stream disconnected";
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: request.params.threadId, turn: { id: turnId, status: terminalStatus, ...(terminalStatus === "failed" ? { error: { message: terminalError } } : {}) } } });
  }
  else if (request.method === "turn/steer" && process.env.TIDU_CODEX_PROVIDER_REJECT_FIRST_STEER === "true" && !rejectedSteer) {
    rejectedSteer = true;
    fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "steerRejected\\n");
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Fixture steer rejected." } });
  }
  else if (request.method === "turn/steer") {
    matrixGuidance.set(request.params.threadId, [...(matrixGuidance.get(request.params.threadId) || []), ...request.params.input]);
    send({ jsonrpc: "2.0", id: request.id, result: {} });
  }
  else if (request.method === "turn/interrupt") {
    if (process.env.TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST === "true") fs.appendFileSync(process.env.TIDU_CODEX_PROVIDER_TEST_LOG, "interrupted\\n");
    send({ jsonrpc: "2.0", id: request.id, result: {} });
    if (process.env.TIDU_CODEX_PROVIDER_TOOL_DISCOVERY_TEST === "true") {
      for (const [rpcId, pending] of callerToolTurns) if (pending.turnId === request.params.turnId) callerToolTurns.delete(rpcId);
      send({ method: "turn/completed", params: { threadId: request.params.threadId, turn: { id: request.params.turnId, status: "interrupted" } } });
    }
  }
  else send({ jsonrpc: "2.0", id: request.id, result: {} });
});
`;
  writeFileSync(executable, source, { mode: 0o700 });
  chmodSync(executable, 0o700);
  return executable;
};

const createFakeCursorProviderCommand = (directory: string): string => {
  const executable = join(directory, "fake-cursor-provider");
  const source = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "status") { console.log("Authenticated"); process.exit(0); }
if (args[0] === "acp" && args[1] === "--help") { console.log("Agent Client Protocol ACP"); process.exit(0); }
if (args[0] === "--list-models") { console.log("cursor-text-model - Cursor Text (default)"); process.exit(0); }
if (args[0] !== "acp") {
  if (!args.includes("--print") || !args.includes("--trust") || args[args.indexOf("--mode") + 1] !== "ask" || args[args.indexOf("--output-format") + 1] !== "stream-json" || args[args.indexOf("--model") + 1] !== "cursor-text-model") {
    console.error("unexpected Cursor headless arguments");
    process.exit(2);
  }
  let prompt = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { prompt += chunk; });
  process.stdin.on("end", () => {
    const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    if (process.env.TIDU_CURSOR_PROVIDER_WAIT_FOR_CANCEL === "true") {
      process.once("SIGTERM", () => {
        require("node:fs").appendFileSync(process.env.TIDU_CURSOR_PROVIDER_TEST_LOG, "cancelled\\n");
        process.exit(0);
      });
      send({ type: "thinking", subtype: "delta", text: "Waiting" });
      setTimeout(() => process.exit(1), 5000);
      return;
    }
    send({ type: "thinking", subtype: "delta", text: "分析普通文本请求" });
    send({ type: "tool_call", subtype: "started", call_id: "call-1", tool_call: { searchToolCall: { args: { query: "公开资料" } } } });
    const assistant = (text, fields = {}) => send({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, ...fields });
    if (args.includes("--stream-partial-output")) {
      assistant("Cursor ", { timestamp_ms: 1 });
      assistant("中文回答", { timestamp_ms: 2 });
    }
    assistant("Cursor 中文回答");
    send({ type: "result", subtype: "success", is_error: false, result: "Cursor 中文回答", usage: { inputTokens: 21, outputTokens: 5, cacheReadTokens: 8, cacheWriteTokens: 2 } });
  });
  return;
}
let selectedModel = "cursor-text-model";
if (process.env.TIDU_CURSOR_PROVIDER_TEST_LOG) {
  require("node:fs").appendFileSync(process.env.TIDU_CURSOR_PROVIDER_TEST_LOG, "acpProcess\\n");
}
const readline = require("node:readline").createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
readline.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === "initialize") send({ jsonrpc: "2.0", id: request.id, result: { agentCapabilities: { promptCapabilities: { image: true } } } });
  else if (request.method === "authenticate") send({ jsonrpc: "2.0", id: request.id, result: {} });
  else if (request.method === "session/new") send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "session-1", configOptions: [{ configId: "model", category: "model", type: "select", currentValue: selectedModel, options: [{ value: "cursor-text-model", name: "Cursor Text" }] }] } });
  else if (request.method === "session/set_config_option") {
    selectedModel = request.params.value;
    send({ jsonrpc: "2.0", id: request.id, result: { configOptions: [{ configId: "model", category: "model", type: "select", currentValue: selectedModel }] } });
  }
  else send({ jsonrpc: "2.0", id: request.id, result: {} });
});
`;
  writeFileSync(executable, source, { mode: 0o700 });
  chmodSync(executable, 0o700);
  return executable;
};

interface TestServer {
  /** Loopback origin allocated for the test server. */
  origin: string;
  /** Closes the server and releases its socket. */
  close: () => Promise<void>;
}

const readBody = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
};

const startTestServer = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<TestServer> => {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, "object");
  if (address === null || typeof address === "string") {
    throw new Error("Test server did not expose a TCP port.");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      }),
  };
};

test("publishes only capabilities routable through the Cursor model path", () => {
  assert.deepEqual(
    createCursorModelCatalog(
      "cursor-default",
      [
        { id: "cursor-default", name: "Cursor Default" },
        {
          id: "cursor-fast",
          name: "Cursor Fast",
          capabilities: ["vision", "vendor-capability", "vision"],
        },
      ],
      { imageInput: true },
    ),
    [
      {
        id: "cursor-default",
        name: "Cursor Default",
        capabilities: ["text", "vision"],
        capabilitySource: "effective-route",
      },
      {
        id: "cursor-fast",
        name: "Cursor Fast",
        capabilities: ["text", "vision"],
        capabilitySource: "effective-route",
      },
    ],
  );
  assert.deepEqual(
    createCursorModelCatalog("cursor-current[reasoning=high]", [
      { id: "cursor-fast", name: "Cursor Fast" },
    ])[0],
    {
      id: "cursor-current[reasoning=high]",
      name: "cursor-current",
      capabilities: ["text", "reasoning"],
      capabilitySource: "effective-route",
    },
  );
  assert.deepEqual(
    createCursorModelCatalog("gemini-3.5-flash[]", [
      { id: "gemini-3.5-flash[]", name: "gemini-3.5-flash" },
    ])[0],
    {
      id: "gemini-3.5-flash[]",
      name: "gemini-3.5-flash",
      capabilities: ["text"],
      capabilitySource: "effective-route",
    },
  );
  assert.deepEqual(createCursorModelCatalog("cursor-current", [])[0], {
    id: "cursor-current",
    name: "cursor-current",
    capabilities: ["text"],
    capabilitySource: "effective-route",
  });
  assert.deepEqual(
    cursorRoutableCapabilitiesForModel("gpt-5.6-sol[context=272k,reasoning=medium,fast=false]", {
      imageInput: true,
    }),
    ["text", "reasoning", "vision", "long-context"],
  );
  assert.deepEqual(
    cursorRoutableCapabilitiesForModel("claude-sonnet-4[thinking=false,context=200k]", {
      imageInput: false,
    }),
    ["text", "long-context"],
  );
  const headlessModels = [
    { id: "grok-4.7-high-fast", name: "Grok 4.7 High Fast", default: false },
    { id: "gpt-5.6-sol-medium", name: "GPT-5.6 Sol", default: false },
    {
      id: "claude-4.6-sonnet-medium-thinking",
      name: "Claude Sonnet 4.6",
      default: false,
    },
    { id: "claude-4-sonnet", name: "Claude Sonnet 4", default: false },
  ];
  assert.equal(
    resolveCursorHeadlessModel(
      "grok-4.7[context=256k,reasoning_effort=high,fast=true]",
      headlessModels,
    ),
    "grok-4.7-high-fast",
  );
  assert.equal(
    resolveCursorHeadlessModel(
      "gpt-5.6-sol[context=272k,reasoning=medium,fast=false]",
      headlessModels,
    ),
    "gpt-5.6-sol-medium",
  );
  assert.equal(
    resolveCursorHeadlessModel(
      "claude-sonnet-4-6[thinking=true,context=200k,effort=medium]",
      headlessModels,
    ),
    "claude-4.6-sonnet-medium-thinking",
  );
  assert.equal(
    resolveCursorHeadlessModel("claude-sonnet-4[thinking=false,context=200k]", headlessModels),
    "claude-4-sonnet",
  );
  assert.equal(
    resolveCursorHeadlessModel("unavailable-model[reasoning=high]", headlessModels),
    undefined,
  );
});

test("preserves Responses instructions and JSON format constraints in host prompts", () => {
  const request = {
    protocol: "responses" as const,
    body: {
      model: "ai-tidu9-config",
      instructions: "Use the caller's requested field names.",
      input: "Summarize the result.",
      text: {
        format: {
          type: "json_schema",
          name: "summary",
          schema: { type: "object", required: ["summary"] },
        },
      },
    },
    virtualModelId: "ai-tidu9-config",
    routing: {
      requiredCapabilities: ["code", "text"],
      availableCapabilities: ["code", "text"],
    },
  };
  const prompt = requestPrompt(request);

  assert.match(prompt, /Caller instructions:\nUse the caller's requested field names\./u);
  assert.match(prompt, /"type":"json_schema"/u);
  assert.match(prompt, /"required":\["summary"\]/u);
  assert.match(prompt, /delegated Codex host's workspace tools/u);
  assert.match(prompt, /approval and sandbox rules/u);
  assert.doesNotMatch(prompt, /Do not use tools/u);
  assert.match(
    requestPrompt({
      ...request,
      routing: {
        requiredCapabilities: ["text"],
        availableCapabilities: ["text"],
      },
    }),
    /no delegated workspace capability/u,
  );
  assert.equal(requireValidHostModelText(request, '{"summary":"done"}'), '{"summary":"done"}');
  assert.throws(() => requireValidHostModelText(request, "not json"), /did not return valid JSON/u);
});

test("does not invent capability restrictions when host capability metadata is absent", () => {
  const prompt = requestPrompt({
    protocol: "responses",
    virtualModelId: "ai-tidu9-config",
    body: { input: "Inspect the attached image and fix the code." },
    routing: {
      requiredCapabilities: ["text", "code", "vision", "reasoning", "long-context"],
    },
  });
  assert.doesNotMatch(
    prompt,
    /does not provide|no delegated workspace capability|Recommend enabling/u,
  );
});

test("passes images through host adapters without a static capability rejection", async () => {
  const baseRequest = {
    protocol: "responses" as const,
    virtualModelId: "ai-tidu9-config",
  };
  const imageRequest = {
    ...baseRequest,
    body: {
      input: [
        {
          role: "user",
          content: [{ type: "input_image", image_url: "data:image/png;base64,test" }],
        },
      ],
    },
  };
  assert.deepEqual(requestTurnInput(imageRequest).input, [
    { type: "image", url: "data:image/png;base64,test" },
  ]);
  assert.deepEqual(await requestCursorPromptContent(imageRequest), [
    {
      type: "text",
      text: requestPrompt(imageRequest),
    },
    { type: "image", mimeType: "image/png", data: "test" },
  ]);
  assert.deepEqual(
    (
      await requestCursorPromptContent({
        ...baseRequest,
        body: {
          input: [
            {
              role: "user",
              content: [
                {
                  type: "input_image",
                  image_url: "data:image/avif;base64,dGVzdA==",
                },
              ],
            },
          ],
        },
      })
    )[1],
    { type: "image", mimeType: "image/avif", data: "dGVzdA==" },
  );
});

test("preserves phased Responses history when a user steers the same turn", () => {
  const turn = requestTurnInput({
    protocol: "responses",
    virtualModelId: "ai-tidu9-config",
    body: {
      input: [
        {
          type: "message",
          id: "user-original",
          role: "user",
          content: [{ type: "input_text", text: "original request" }],
        },
        {
          type: "message",
          id: "commentary-1",
          status: "completed",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "existing progress" }],
        },
        {
          type: "message",
          id: "user-steer",
          role: "user",
          content: [{ type: "input_text", text: "keep the earlier content" }],
        },
      ],
    },
  });

  assert.deepEqual(turn.input, [
    { type: "text", text: "keep the earlier content", text_elements: [] },
  ]);
  assert.equal(turn.historyItems.length, 2);
  assert.deepEqual(turn.historyItems[1], {
    type: "message",
    id: "commentary-1",
    status: "completed",
    role: "assistant",
    phase: "commentary",
    content: [{ type: "output_text", text: "existing progress" }],
  });
});

test("does not replay an old user message when Responses continuation items follow it", () => {
  const conversation = [
    {
      type: "message",
      id: "user-original",
      role: "user",
      content: [{ type: "input_text", text: "original request" }],
    },
    {
      type: "message",
      id: "commentary-1",
      role: "assistant",
      phase: "commentary",
      content: [{ type: "output_text", text: "existing progress" }],
    },
    {
      type: "function_call",
      id: "call-1",
      call_id: "call-1",
      name: "inspect",
      arguments: "{}",
    },
    { type: "function_call_output", call_id: "call-1", output: "tool result" },
  ];
  const turn = requestTurnInput({
    protocol: "responses",
    virtualModelId: "ai-tidu9-config",
    body: { input: conversation },
  });

  assert.deepEqual(turn.input, []);
  assert.equal(turn.historyItems.length, conversation.length);
  assert.equal(turn.historyItems[1]?.phase, "commentary");
  assert.equal(turn.historyItems.at(-1)?.type, "function_call_output");
});

test("executes text-only Cursor requests through headless streaming with real usage", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-cursor-provider-"));
  const processLog = join(temporaryDirectory, "cursor-provider.log");
  try {
    const provider = await createCursorHostModelProvider({
      command: createFakeCursorProviderCommand(temporaryDirectory),
      environment: {
        ...process.env,
        TIDU_CURSOR_PROVIDER_TEST_LOG: processLog,
      },
    });
    assert.notEqual(provider, undefined);
    assert.deepEqual(await provider?.listModels?.(), [
      {
        id: "cursor-text-model",
        name: "Cursor Text",
        capabilities: ["text", "vision"],
        capabilitySource: "effective-route",
      },
    ]);
    const receipts: unknown[] = [];
    const streamConfirmedModels: string[] = [];
    const result = await provider?.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "解释数据库部署", stream: true },
      virtualModelId: "ai-tidu9-config",
      routing: {
        host: "cursor",
        role: "specialist",
        targetModel: "cursor-text-model",
        requiredCapabilities: ["text"],
        availableCapabilities: ["text"],
      },
      onModelConfirmed: (model) => streamConfirmedModels.push(model),
      onExecutionReceipt: (receipt) => receipts.push(receipt),
    });
    assert.equal(result?.kind, "stream");
    if (result?.kind !== "stream") throw new Error("Expected a Cursor response stream.");
    assert.deepEqual(streamConfirmedModels, []);
    const events = await readStreamText(result.stream);
    assert.deepEqual(streamConfirmedModels, ["cursor-text-model"]);
    assert.match(events, /分析普通文本请求/u);
    assert.match(events, /Cursor 正在调用 searchToolCall：公开资料/u);
    assert.match(events, /Cursor 中文回答/u);
    const textDeltas = events
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)))
      .filter((event) => event.type === "response.output_text.delta")
      .map((event) => event.delta);
    assert.deepEqual(textDeltas, ["Cursor ", "中文回答"]);
    assert.match(events, /"input_tokens":31/u);
    assert.match(events, /"cached_tokens":8/u);
    assert.match(events, /"cache_write_tokens":2/u);
    assert.deepEqual(receipts, [
      {
        host: "cursor",
        model: "cursor-text-model",
        role: "specialist",
        capabilities: ["text"],
        usage: {
          inputTokens: 31,
          freshInputTokens: 21,
          outputTokens: 5,
          totalTokens: 36,
          cachedInputTokens: 8,
          cacheWriteInputTokens: 2,
        },
      },
    ]);
    const processDeltas: string[] = [];
    const nonStreamingConfirmedModels: string[] = [];
    const nonStreamingResult = await provider?.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "继续解释数据库部署" },
      virtualModelId: "ai-tidu9-config",
      routing: {
        host: "cursor",
        role: "specialist",
        targetModel: "cursor-text-model",
        requiredCapabilities: ["text"],
        availableCapabilities: ["text"],
      },
      onModelConfirmed: (model) => nonStreamingConfirmedModels.push(model),
      onProcessDelta: (delta) => processDeltas.push(delta),
    });
    assert.equal(nonStreamingResult?.kind, "json");
    assert.match(processDeltas.join(""), /分析普通文本请求/u);
    assert.match(processDeltas.join(""), /Cursor 正在调用 searchToolCall：公开资料/u);
    assert.deepEqual(nonStreamingConfirmedModels, ["cursor-text-model"]);
    assert.equal(readFileSync(processLog, "utf8"), "acpProcess\n");
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("cancelling the Cursor text response stream interrupts its host process", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-cursor-stream-cancel-"));
  const processLog = join(directory, "cursor.log");
  try {
    const provider = await createCursorHostModelProvider({
      command: createFakeCursorProviderCommand(directory),
      environment: {
        ...process.env,
        TIDU_CURSOR_PROVIDER_TEST_LOG: processLog,
        TIDU_CURSOR_PROVIDER_WAIT_FOR_CANCEL: "true",
      },
    });
    const result = await provider?.execute({
      protocol: "responses",
      body: { model: "cursor-text-model", input: "test", stream: true },
      virtualModelId: "test",
    });
    assert.ok(result?.kind === "stream");
    const reader = result.stream.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /Waiting/u);
    await reader.cancel();
    for (
      let attempt = 0;
      attempt < 100 && !readFileSync(processLog, "utf8").includes("cancelled");
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(readFileSync(processLog, "utf8"), /cancelled/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reuses one Codex model session while forwarding effort and live deltas per turn", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-"));
  const codexHomeDirectory = join(temporaryDirectory, "codex-home");
  const processLog = join(temporaryDirectory, "provider.log");
  mkdirSync(codexHomeDirectory, { recursive: true });
  const command = createFakeCodexProviderCommand(temporaryDirectory);
  const provider = await createCodexHostModelProvider(undefined, {
    codexHomeDirectory,
    command,
    environment: { TIDU_CODEX_PROVIDER_TEST_LOG: processLog },
  });
  try {
    assert.notEqual(provider, undefined);
    if (provider === undefined) throw new Error("Expected a Codex host provider.");
    const imageEvidence = await provider.execute({
      protocol: "responses",
      virtualModelId: "ai-tidu9-config",
      routing: { visionEvidenceOnly: true },
      body: {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: "data:image/png;base64,test" }],
          },
        ],
      },
    });
    assert.equal(imageEvidence.kind, "json");
    assert.match(JSON.stringify(imageEvidence), /"total_tokens":15/u);
    const lowProcessDeltas: string[] = [];
    const lowResult = await provider.execute({
      protocol: "responses",
      body: {
        model: "ai-tidu9-config",
        input: "low request",
        reasoning: { effort: "low" },
      },
      virtualModelId: "ai-tidu9-config",
      onProcessDelta: (delta) => lowProcessDeltas.push(delta),
    });
    assert.equal(lowResult.kind, "json");
    assert.equal(lowResult.upstreamModel, "gpt-test");
    assert.match(JSON.stringify(lowResult), /low-result/u);
    assert.match(lowProcessDeltas.join(""), /reasoning-/u);
    assert.match(lowProcessDeltas.join(""), /working-/u);

    const highResult = await provider.execute({
      protocol: "responses",
      body: {
        model: "ai-tidu9-config",
        input: "high request",
        reasoning: { effort: "high" },
        stream: true,
      },
      virtualModelId: "ai-tidu9-config",
    });
    assert.equal(highResult.kind, "stream");
    assert.equal(highResult.upstreamModel, "gpt-test");
    if (highResult.kind !== "stream") throw new Error("Expected a streaming provider result.");
    const streamBody = await readStreamText(highResult.stream);
    assert.match(streamBody, /response\.reasoning_summary_text\.delta/u);
    assert.match(streamBody, /reasoning-/u);
    assert.match(streamBody, /working-/u);
    assert.match(streamBody, /运行命令 `npm test`/u);
    assert.match(streamBody, /编辑文件 `src\/index\.ts`/u);
    assert.match(streamBody, /搜索网页 `official docs`/u);
    assert.match(streamBody, /response\.output_text\.delta/u);
    assert.match(streamBody, /high-result/u);
    assert.match(streamBody, /response\.completed/u);
    assert.match(streamBody, /"created_at":\d+/u);
    assert.match(streamBody, /"completed_at":\d+/u);
    assert.match(streamBody, /"input_tokens":11/u);
    assert.match(streamBody, /"cached_tokens":3/u);
    assert.match(streamBody, /"cache_write_tokens":2/u);
    assert.match(streamBody, /"output_tokens":4/u);
    assert.match(streamBody, /"reasoning_tokens":1/u);
    assert.match(streamBody, /"total_tokens":15/u);
    assert.match(streamBody, /data: \[DONE\]/u);

    const imageResult = await provider.execute({
      protocol: "responses",
      body: {
        model: "ai-tidu9-config",
        instructions: "Preserve official input.",
        text: {
          format: {
            type: "json_schema",
            name: "image_result",
            schema: {
              type: "object",
              properties: { result: { type: "string" } },
              required: ["result"],
              additionalProperties: false,
            },
          },
        },
        input: [
          {
            role: "user",
            content: [{ type: "input_text", text: "previous question" }],
          },
          {
            role: "assistant",
            content: [{ type: "output_text", text: "previous answer" }],
          },
          {
            role: "user",
            content: [
              { type: "input_text", text: "inspect" },
              { type: "input_image", image_url: "data:image/png;base64,test" },
            ],
          },
        ],
      },
      virtualModelId: "ai-tidu9-config",
    });
    assert.equal(imageResult.statusCode, 200);

    await provider.close?.();
    const processLogText = readFileSync(processLog, "utf8");
    const visualThread = JSON.parse(/^readOnlyThread:(.+)$/mu.exec(processLogText)?.[1] ?? "null");
    assert.equal(visualThread?.ephemeral, true);
    assert.equal(visualThread.approvalPolicy, "on-request");
    assert.deepEqual(visualThread.dynamicTools, []);
    assert.equal(visualThread.config["features.shell_tool"], false);
    for (const feature of ["browser_use", "code_mode", "code_mode_host", "computer_use"]) {
      assert.equal(visualThread.config[`features.${feature}`], false);
    }
    assert.equal(visualThread.config.web_search, "disabled");
    assert.equal(visualThread.developerInstructions, undefined);
    assert.deepEqual(
      [...processLogText.matchAll(/^turnThread:(.+)$/gmu)].slice(0, 2).map((match) => match[1]),
      ["thread-2", "thread-1"],
    );
    assert.match(processLogText, /effort:low/u);
    assert.match(processLogText, /effort:high/u);
    assert.match(processLogText, /summary:auto/u);
    assert.match(processLogText, /"type":"image","url":"data:image\/png;base64,test"/u);
    assert.match(processLogText, /"role":"developer"/u);
    assert.match(processLogText, /Preserve official input\./u);
    assert.match(processLogText, /previous question/u);
    assert.match(processLogText, /previous answer/u);
    assert.match(processLogText, /outputSchema:\{"type":"object"/u);
    assert.match(processLogText, /threadModel:null/u);
    assert.match(processLogText, /threadModel:"gpt-test"/u);
    assert.doesNotMatch(processLogText, /Caller instructions:/u);
    assert.doesNotMatch(processLogText, /Conversation:/u);
  } finally {
    await provider?.close?.();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("does not retry a rejected evidence thread with native workspace tools", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-visual-thread-"));
  const log = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider(undefined, {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: log,
      TIDU_CODEX_PROVIDER_REJECT_EVIDENCE: "true",
    },
  });
  try {
    assert.ok(provider);
    await assert.rejects(
      provider.execute({
        protocol: "responses",
        virtualModelId: "model",
        routing: { visionEvidenceOnly: true },
        body: { input: "Extract the chart values." },
      }),
      /Read-only thread unavailable/u,
    );
    const events = readFileSync(log, "utf8");
    assert.equal([...events.matchAll(/^readOnlyThread:/gmu)].length, 1);
    assert.doesNotMatch(events, /^turnThread:/mu);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("continues concurrent caller tools on their original turns despite identical native call IDs", {
  timeout: 5000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-continuation-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
    },
  });
  try {
    assert.ok(provider);
    const tools = [
      { type: "function", name: "inspect", parameters: { type: "object", properties: {} } },
    ];
    const labels = ["first request", "second request"];
    const initial = await Promise.all(
      labels.map((label) =>
        provider.execute({
          protocol: "responses",
          virtualModelId: "ai-tidu9-config",
          body: { model: "ai-tidu9-config", input: label, tools },
        }),
      ),
    );
    const calls = initial.map((result) => {
      assert.equal(result.kind, "json");
      if (result.kind !== "json") throw new Error("Expected caller tool output.");
      const output = (result.body as { output: Record<string, unknown>[] }).output;
      const call = output.find((item) => item.type === "function_call");
      assert.ok(call);
      assert.equal(typeof call.call_id, "string");
      assert.equal(call.name, "inspect");
      assert.notEqual(call.call_id, "shared-native-call");
      return call;
    });
    assert.notEqual(calls[0]?.call_id, calls[1]?.call_id);
    const completed = await Promise.all(
      calls.map((call, index) =>
        provider.execute({
          protocol: "responses",
          virtualModelId: "ai-tidu9-config",
          body: {
            model: "ai-tidu9-config",
            tools,
            input: [
              {
                type: "function_call_output",
                call_id: call.call_id,
                output: `result for ${labels[index]}`,
              },
            ],
          },
        }),
      ),
    );
    const nativeResults = completed.map((result, index) => {
      assert.equal(result.kind, "json");
      if (result.kind !== "json") throw new Error("Expected completed caller result.");
      const output = (result.body as { output: { type: string; content?: { text: string }[] }[] })
        .output;
      const message = output.find((item) => item.type === "message");
      const native = JSON.parse(message?.content?.[0]?.text ?? "") as {
        threadId: string;
        turnId: string;
        prompt: string;
        result: { contentItems: { type: string; text: string }[]; success: boolean };
      };
      assert.equal(native.prompt, labels[index]);
      assert.deepEqual(native.result, {
        contentItems: [{ type: "inputText", text: `result for ${labels[index]}` }],
        success: true,
      });
      return native;
    });
    assert.notEqual(nativeResults[0]?.threadId, nativeResults[1]?.threadId);
    assert.notEqual(nativeResults[0]?.turnId, nativeResults[1]?.turnId);
    const log = readFileSync(processLog, "utf8");
    assert.equal(log.split("\n").filter((line) => line.startsWith("turnStart:")).length, 2);
    assert.equal(log.split("\n").filter((line) => line.startsWith("nativeResult:")).length, 2);
    assert.doesNotMatch(log, /interrupted|Continue from the supplied conversation/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("covers all 576 caller-delivery combinations on one shared native connection", {
  timeout: 120_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-delivery-matrix-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  let verified = 0;
  let activeCombination = "initialization";
  const responseBody = async (request: ProviderExecutionRequest) => {
    assert.ok(provider);
    try {
      return await readCodexResponseBody(
        await provider.execute({ ...request, signal: AbortSignal.timeout(5000) }),
      );
    } catch (error) {
      throw new Error(
        `${activeCombination}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  };
  try {
    assert.ok(provider);
    for (const stream of [false, true])
      for (const kind of ["function", "custom", "search"] as const)
        for (const batch of [1, 2])
          for (const delivery of ["once", "duplicate", "conflict", "concurrent"])
            for (const guidance of ["none", "text", "image"])
              for (const history of ["full", "output-only"])
                for (const bootstrap of [false, true]) {
                  const caseId = verified + 1;
                  const label = JSON.stringify({
                    stream,
                    kind,
                    batch,
                    delivery,
                    guidance,
                    history,
                    bootstrap,
                  });
                  activeCombination = label;
                  const tool =
                    kind === "search"
                      ? { type: "tool_search" }
                      : {
                          type: "namespace",
                          name: "fixture",
                          tools: [{ type: kind, name: "inspect" }],
                        };
                  const originalInput = JSON.stringify({
                    fixture: "caller-matrix",
                    case: caseId,
                    batch,
                  });
                  const initial = await responseBody({
                    protocol: "responses",
                    virtualModelId: "tidu",
                    body: { model: "tidu", tools: [tool], input: originalInput, stream },
                  });
                  const calls = initial.output.filter((item) =>
                    ["function_call", "custom_tool_call", "tool_search_call"].includes(
                      String(item.type),
                    ),
                  );
                  assert.equal(calls.length, batch, label);
                  assert.equal(new Set(calls.map((item) => item.call_id)).size, batch, label);
                  const results = calls.map((call, index) =>
                    kind === "search"
                      ? {
                          type: "tool_search_output",
                          call_id: call.call_id,
                          tools: [
                            {
                              type: "function",
                              name: "discovered",
                              description: "Returned definition.",
                              parameters: { type: "object" },
                            },
                          ],
                        }
                      : {
                          type:
                            kind === "custom" ? "custom_tool_call_output" : "function_call_output",
                          call_id: call.call_id,
                          output: `matrix-result-${caseId}-${index}`,
                        },
                  );
                  const appended: Record<string, unknown>[] =
                    guidance === "none"
                      ? []
                      : [
                          {
                            role: "user",
                            content: [
                              { type: "input_text", text: `matrix-guidance-${caseId}` },
                              ...(guidance === "image"
                                ? [
                                    {
                                      type: "input_image",
                                      image_url: `data:image/png;base64,matrix${caseId}`,
                                    },
                                  ]
                                : []),
                            ],
                          },
                        ];
                  const context = {
                    type: "function_call_output",
                    name: "bootstrap",
                    namespace: "context",
                    retain: true,
                    output: `matrix-bootstrap-${caseId}`,
                  };
                  const prefix =
                    history === "full" ? [{ role: "user", content: originalInput }, ...calls] : [];
                  const input = [
                    ...prefix,
                    ...results,
                    ...(delivery === "duplicate" ? results : []),
                    ...appended,
                    { role: "developer", content: `matrix-developer-${caseId}` },
                    ...(bootstrap ? [context] : []),
                  ];
                  const request: ProviderExecutionRequest = {
                    protocol: "responses",
                    virtualModelId: "tidu",
                    body: { model: "tidu", tools: [tool], input, stream },
                  };
                  if (delivery === "conflict")
                    await assert.rejects(
                      responseBody({
                        ...request,
                        body: {
                          ...request.body,
                          input: [
                            ...input,
                            {
                              ...results[0],
                              ...(kind === "search" ? { tools: [] } : { output: "conflict" }),
                            },
                          ],
                        },
                      }),
                      /Conflicting caller tool results/u,
                      label,
                    );
                  const responses =
                    delivery === "concurrent"
                      ? await Promise.all([responseBody(request), responseBody(request)])
                      : [
                          await responseBody(request),
                          ...(delivery === "duplicate" ? [await responseBody(request)] : []),
                        ];
                  for (const response of responses) {
                    const message = response.output.find((item) => item.type === "message");
                    const content = message?.content as { text?: string }[] | undefined;
                    assert.ok(content?.[0]?.text, label + JSON.stringify(response));
                    const completed = JSON.parse(content?.[0]?.text ?? "") as {
                      case: number;
                      results: { callId: string; result: { contentItems: { text: string }[] } }[];
                      history: Record<string, unknown>[];
                      guidance: unknown[];
                    };
                    assert.equal(completed.case, caseId, label);
                    assert.equal(completed.results.length, batch, label);
                    completed.results.forEach((result, index) => {
                      assert.equal(result.callId, `matrix-native-${caseId}-${index}`, label);
                      assert.equal(
                        result.result.contentItems[0]?.text,
                        kind === "search"
                          ? JSON.stringify(results[index]?.tools)
                          : results[index]?.output,
                        label,
                      );
                    });
                    const forwarded = JSON.stringify({
                      history: completed.history,
                      guidance: completed.guidance,
                    });
                    assert.ok(forwarded.includes(`matrix-developer-${caseId}`), label);
                    if (guidance !== "none")
                      assert.ok(forwarded.includes(`matrix-guidance-${caseId}`), label);
                    if (guidance === "image")
                      assert.ok(forwarded.includes(`data:image/png;base64,matrix${caseId}`), label);
                    assert.deepEqual(
                      completed.history.filter((item) => item.name === "bootstrap"),
                      bootstrap ? [context] : [],
                      label,
                    );
                  }
                  verified += 1;
                }
    assert.equal(verified, 576);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line === "start").length, 1);
    assert.equal(lines.filter((line) => line.startsWith("turnThread:")).length, 576);
    assert.equal(lines.filter((line) => line.startsWith("matrixResult:")).length, 864);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("preserves owner models across 24 continuation and genuine-new-turn combinations", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-model-matrix-"));
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: join(directory, "provider.log"),
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  let verified = 0;
  try {
    assert.ok(provider);
    for (const owner of ["gpt-test", "gpt-other"])
      for (const stream of [false, true])
        for (const kind of ["function", "custom", "tool_search"])
          for (const fullHistory of [false, true]) {
            const selected = owner === "gpt-test" ? "gpt-other" : "gpt-test";
            const tool = kind === "tool_search" ? { type: kind } : { type: kind, name: "inspect" };
            const initialInput = JSON.stringify({
              fixture: "caller-matrix",
              case: ++verified,
              batch: 1,
            });
            const initial = await readCodexResponseBody(
              await provider.execute({
                protocol: "responses",
                virtualModelId: "tidu",
                routing: { targetModel: owner },
                body: { model: "tidu", tools: [tool], input: initialInput, stream },
              }),
            );
            const call = initial.output.find((item) =>
              ["function_call", "custom_tool_call", "tool_search_call"].includes(String(item.type)),
            );
            assert.ok(call);
            const output =
              kind === "tool_search"
                ? { type: "tool_search_output", call_id: call.call_id, tools: [] }
                : {
                    type: kind === "custom" ? "custom_tool_call_output" : "function_call_output",
                    call_id: call.call_id,
                    output: "Owned result.",
                  };
            const history = [{ role: "user", content: initialInput }, call, output];
            const confirmed: string[] = [];
            const receipts: string[] = [];
            const continued = await provider.execute({
              protocol: "responses",
              virtualModelId: "tidu",
              routing: { targetModel: selected },
              body: {
                model: "tidu",
                tools: [tool],
                input: fullHistory ? history : [output],
                stream,
              },
              onModelConfirmed: (model) => confirmed.push(model),
              onExecutionReceipt: (receipt) => receipts.push(receipt.model),
            });
            assert.equal(continued.upstreamModel, owner);
            await readCodexResponseBody(continued);
            assert.deepEqual(confirmed, [owner]);
            assert.ok(receipts.length > 0 && receipts.every((model) => model === owner));
            const fresh = await provider.execute({
              protocol: "responses",
              virtualModelId: "tidu",
              routing: { targetModel: selected },
              body: {
                model: "tidu",
                tools: [tool],
                input: [...history, { role: "user", content: "A genuine new user request." }],
                stream,
              },
            });
            assert.equal(fresh.upstreamModel, selected);
            const body = await readCodexResponseBody(fresh);
            assert.match(JSON.stringify(body), /medium-result/u);
          }
    assert.equal(verified, 24);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reuses caller deliveries when partial history repeats an image and native progress", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-partial-replay-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });

  try {
    assert.ok(provider);
    let caseId = 0;
    for (const stream of [false, true]) {
      for (const disconnect of [false, true]) {
        caseId += 1;
        const image = { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" };
        const user = {
          role: "user",
          content: [
            {
              type: "input_text",
              text: JSON.stringify({
                fixture: "caller-matrix",
                case: caseId,
                batch: 1,
                progress: true,
                disconnect,
              }),
            },
            image,
          ],
        };
        const progress = {
          id: `matrix-progress-${caseId}`,
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Examining the attachment.", annotations: [] }],
        };
        const execute = async (
          input: unknown[],
          webSearch = false,
        ): ReturnType<typeof readCodexResponseBody> =>
          readCodexResponseBody(
            await provider.execute({
              protocol: "responses",
              virtualModelId: "tidu",
              body: {
                model: "tidu",
                tools: [
                  { type: "function", name: "inspect" },
                  ...(webSearch ? [{ type: "web_search", external_web_access: false }] : []),
                ],
                input,
                stream,
              },
            }),
          );
        const initial = await execute([user]);
        const call = initial.output.find((item) => item.type === "function_call");
        assert.ok(call);
        if (stream)
          assert.deepEqual(
            initial.output.filter((item) => item.id === progress.id),
            [progress],
          );

        const result = {
          type: "function_call_output",
          call_id: call.call_id,
          output: "Inspected.",
        };
        const copiedUser = { ...user, id: `original-user-${caseId}`, status: "completed" };
        const before = readFileSync(processLog, "utf8").length;
        // A user who explicitly attaches the same image again still needs this input delivered.
        const guidance = {
          role: "user",
          content: [{ type: "input_text", text: "Check the dimensions." }, image],
        };
        const extra = disconnect ? [] : [guidance];
        const [first, second] = await Promise.all([
          execute([copiedUser, progress, result, ...extra]),
          execute([result, ...extra]),
        ]);
        const { id: _progressId, ...copiedProgress } = progress;
        const copiedReasoning = {
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Review the measurements." }],
        };
        const settledRetry = await execute([
          copiedUser,
          call,
          result,
          copiedProgress,
          copiedReasoning,
          ...extra,
        ]);
        for (const response of [first, second, settledRetry]) {
          assert.ok(response.output.some((item) => item.role === "assistant"));
          assert.ok(response.output.every((item) => item.id !== progress.id));
        }
        await assert.rejects(
          execute([result, { role: "developer", content: "New constraint." }]),
          /Conflicting caller tool deliveries/u,
        );
        await assert.rejects(
          execute([{ ...result, output: "Changed." }, ...extra]),
          /Conflicting caller tool results/u,
        );
        if (disconnect)
          await assert.rejects(execute([result], true), /Conflicting caller tool deliveries/u);

        const activity = readFileSync(processLog, "utf8").slice(before).split("\n");
        const histories = activity
          .filter((line) => line.startsWith("history:"))
          .flatMap(
            (line) => JSON.parse(line.slice("history:".length)) as Record<string, unknown>[],
          );
        const replayedUsers = histories.filter((item) => item.role === "user");
        assert.equal(replayedUsers.length, disconnect ? 1 : 0);
        if (disconnect) {
          assert.deepEqual(replayedUsers[0]?.content, user.content);
          assert.equal(histories.filter((item) => item.type === "function_call").length, 1);
          assert.equal(histories.filter((item) => item.type === "function_call_output").length, 1);
        } else {
          assert.ok(
            first.output.some(
              (item) =>
                item.role === "assistant" && JSON.stringify(item).includes("Check the dimensions."),
            ),
          );
          assert.equal(activity.filter((line) => line.startsWith("matrixResult:")).length, 1);
        }
      }
    }
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("never exposes caller tools from 24 failed or interrupted terminal combinations", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-terminal-matrix-"));
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: join(directory, "provider.log"),
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  let verified = 0;
  try {
    assert.ok(provider);
    for (const stream of [false, true])
      for (const kind of ["function", "custom", "tool_search"])
        for (const batch of [1, 2])
          for (const terminal of ["failed", "interrupted"]) {
            const request: ProviderExecutionRequest = {
              protocol: "responses",
              virtualModelId: "tidu",
              body: {
                model: "tidu",
                stream,
                tools:
                  kind === "tool_search" ? [{ type: kind }] : [{ type: kind, name: "inspect" }],
                input: JSON.stringify({
                  fixture: "caller-matrix",
                  case: ++verified,
                  batch,
                  terminal,
                }),
              },
            };
            if (stream) {
              const result = await provider.execute(request);
              assert.equal(result.kind, "stream");
              if (result.kind !== "stream") throw new Error("Expected terminal stream.");
              const events = await readStreamText(result.stream);
              assert.match(events, /response\.failed/u);
              assert.doesNotMatch(
                events,
                /"type":"(?:function_call|custom_tool_call|tool_search_call)"/u,
              );
            } else
              await assert.rejects(
                provider.execute(request),
                terminal === "interrupted" ? /Codex turn cancelled/u : /Fixture terminal failure/u,
              );
          }
    assert.equal(verified, 24);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("preserves 16 search-to-new-function or custom catalog recovery combinations", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-discovered-tools-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
      TIDU_CODEX_PROVIDER_TOOL_DISCOVERY_TEST: "true",
    },
  });
  let verified = 0;
  try {
    assert.ok(provider);
    for (const stream of [false, true])
      for (const kind of ["function", "custom"])
        for (const fullHistory of [false, true])
          for (const bootstrap of [false, true]) {
            const originalInput = "Discover a tool then use its real result.";
            const initial = await readCodexResponseBody(
              await provider.execute({
                protocol: "responses",
                virtualModelId: "tidu",
                body: {
                  model: "tidu",
                  tools: [{ type: "tool_search" }],
                  input: originalInput,
                  stream,
                },
              }),
            );
            const search = initial.output.find((item) => item.type === "tool_search_call");
            assert.ok(search);
            const unlocked = {
              type: "namespace",
              name: "unlocked",
              tools: [{ type: kind, name: "inspect" }],
            };
            const searchResult = {
              type: "tool_search_output",
              call_id: search.call_id,
              tools: [unlocked],
            };
            const context = {
              type: "function_call_output",
              name: "bootstrap",
              namespace: "context",
              retain: true,
              output: "Discovery context.",
            };
            const history = [
              { role: "user", content: originalInput },
              search,
              searchResult,
              ...(bootstrap ? [context] : []),
            ];
            const tools = [{ type: "tool_search" }, unlocked];
            const next = await readCodexResponseBody(
              await provider.execute({
                protocol: "responses",
                virtualModelId: "tidu",
                body: {
                  model: "tidu",
                  tools,
                  input: fullHistory ? history : [searchResult, ...(bootstrap ? [context] : [])],
                  stream,
                },
              }),
            );
            const discovered = next.output.find((item) =>
              ["function_call", "custom_tool_call"].includes(String(item.type)),
            );
            assert.ok(discovered);
            assert.equal(discovered.name, "inspect");
            assert.equal(discovered.namespace, "unlocked");
            assert.equal(discovered.type, kind === "custom" ? "custom_tool_call" : "function_call");
            const finalResult = {
              type: kind === "custom" ? "custom_tool_call_output" : "function_call_output",
              call_id: discovered.call_id,
              output: "New tool result.",
            };
            const final = await readCodexResponseBody(
              await provider.execute({
                protocol: "responses",
                virtualModelId: "tidu",
                body: {
                  model: "tidu",
                  tools,
                  input: fullHistory ? [...history, discovered, finalResult] : [finalResult],
                  stream,
                },
              }),
            );
            assert.match(JSON.stringify(final), /New tool result\./u);
            verified += 1;
          }
    assert.equal(verified, 16);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line.startsWith("turnThread:")).length, 32);
    assert.equal(lines.filter((line) => line.startsWith("nativeResult:")).length, 16);
    assert.equal(lines.filter((line) => line === "interrupted").length, 16);
    assert.doesNotMatch(lines.join("\n"), /Continue from the supplied conversation/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("keeps the surviving subscriber alive in all six shared-stream cancellation combinations", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-subscriber-cancellation-"));
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: join(directory, "provider.log"),
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  let verified = 0;
  try {
    assert.ok(provider);
    for (const cancelledIndex of [0, 1])
      for (const kind of ["function", "custom", "tool_search"]) {
        const tools = kind === "tool_search" ? [{ type: kind }] : [{ type: kind, name: "inspect" }];
        const initial = await readCodexResponseBody(
          await provider.execute({
            protocol: "responses",
            virtualModelId: "tidu",
            body: {
              model: "tidu",
              tools,
              input: JSON.stringify({ fixture: "caller-matrix", case: ++verified, batch: 2 }),
            },
          }),
        );
        const outputs = initial.output.map((call) =>
          kind === "tool_search"
            ? { type: "tool_search_output", call_id: call.call_id, tools: [] }
            : {
                type: kind === "custom" ? "custom_tool_call_output" : "function_call_output",
                call_id: call.call_id,
                output: "Surviving result.",
              },
        );
        const request: ProviderExecutionRequest = {
          protocol: "responses",
          virtualModelId: "tidu",
          body: { model: "tidu", tools, input: outputs, stream: true },
        };
        const subscribers: ProviderExecutionResult[] = await Promise.all([
          provider.execute(request),
          provider.execute(request),
        ]);
        const cancelled = subscribers[cancelledIndex];
        assert.equal(cancelled?.kind, "stream");
        if (cancelled?.kind !== "stream") throw new Error("Expected cancelled subscriber.");
        await cancelled.stream.cancel();
        const surviving = subscribers[1 - cancelledIndex];
        assert.ok(surviving);
        const completed = await readCodexResponseBody(surviving);
        assert.match(JSON.stringify(completed), /"type":"message"/u);
        const unrelated = await readCodexResponseBody(
          await provider.execute({
            protocol: "responses",
            virtualModelId: "tidu",
            body: { model: "tidu", input: "An unrelated request remains usable." },
          }),
        );
        assert.match(JSON.stringify(unrelated), /medium-result/u);
      }
    assert.equal(verified, 6);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("continues the primary Codex tool turn without asking the vision specialist again", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-vision-continuation-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  const visionInputs: unknown[] = [];
  const visionProvider: ModelProvider = {
    descriptor: { type: "cursor-host", model: "reader" },
    execute: async (request) => {
      visionInputs.push(request.body.input);
      return { kind: "json", statusCode: 200, body: { output_text: "The chart is green." } };
    },
  };
  try {
    assert.ok(provider);
    const completion = createCapabilityCompletionProvider(
      provider,
      async () => ({
        modelSelection: { source: "official", model: "gpt-test" },
        capabilityCompletion: {
          enabled: true,
          mainCapabilities: ["text"],
          maximumSpecialists: 1,
          specialists: [
            { host: "cursor", source: "official", model: "reader", capabilities: ["vision"] },
          ],
        },
      }),
      { resolveProviderForHost: async (host) => (host === "codex" ? provider : visionProvider) },
    );
    const tools = [{ type: "function", name: "inspect" }];
    for (const stream of [false, true]) {
      const initialCase = Number(stream) + 1;
      const oldImage = `data:image/png;base64,old-chart-${initialCase}`;
      const resultImage = `data:image/png;base64,tool-result-${initialCase}`;
      const steerImage = `data:image/png;base64,new-chart-${initialCase}`;
      const user = {
        role: "user",
        content: [
          {
            type: "input_text",
            text: JSON.stringify({ fixture: "caller-matrix", case: initialCase, batch: 1 }),
          },
          { type: "input_image", image_url: oldImage },
        ],
      };
      const execute = async (input: unknown[]) =>
        readCodexResponseBody(
          await completion.execute({
            protocol: "responses",
            virtualModelId: "tidu",
            routing: { host: "codex" },
            body: { model: "tidu", tools, input, stream },
          }),
        );
      const initial = await execute([user]);
      const call = initial.output.find((item) => item.type === "function_call");
      assert.ok(call);
      assert.ok(JSON.stringify(visionInputs.at(-1)).includes(oldImage));

      const result = {
        type: "function_call_output",
        call_id: call.call_id,
        output: [{ type: "input_image", image_url: resultImage }],
      };
      const steer = {
        role: "user",
        content: [
          { type: "input_text", text: "Use this new chart too." },
          { type: "input_image", image_url: steerImage },
        ],
      };
      const availableBefore = visionInputs.length;
      const resumed = await execute([user, ...(stream ? [call] : []), result, steer]);
      const answer = JSON.stringify(resumed.output);
      assert.equal(
        visionInputs.length,
        availableBefore,
        `Vision calls ${availableBefore} to ${visionInputs.length}; the repeated input contains the original image: ${JSON.stringify(visionInputs.at(-1)).includes(oldImage)}`,
      );
      assert.ok(answer.includes(resultImage));
      assert.ok(answer.includes(steerImage));
      assert.ok(!answer.includes(oldImage));
      assert.equal(
        (await completion.inspectCapabilityCompletion()).records[0]?.observation.calls.length,
        1,
      );
    }
    const activity = readFileSync(processLog, "utf8");
    assert.equal(activity.match(/^input:/gmu)?.length, 2);
    assert.equal(activity.match(/^matrixResult:/gmu)?.length, 2);
    assert.doesNotMatch(activity, /old-chart/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restores full, partial, and output-only caller history after connection loss", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-result-disconnect-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  let verified = 0;
  try {
    assert.ok(provider);
    for (const stream of [false, true])
      for (const history of ["full", "partial", "output-only"])
        for (const concurrent of [false, true]) {
          const tools = [{ type: "function", name: "inspect" }];
          const user = {
            id: `original-user-${verified + 1}`,
            role: "user",
            content: [
              {
                type: "input_text",
                text: JSON.stringify({
                  fixture: "caller-matrix",
                  case: ++verified,
                  batch: 2,
                  disconnect: true,
                }),
              },
              { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
            ],
          };
          const initial = await readCodexResponseBody(
            await provider.execute({
              protocol: "responses",
              virtualModelId: "tidu",
              body: { model: "tidu", tools, input: [user], stream },
            }),
          );
          assert.equal(initial.output.length, 2);
          const outputs = initial.output.map((call, index) => ({
            type: "function_call_output",
            call_id: call.call_id,
            output: `Completed before disconnection ${index}`,
          }));
          const guidance = { role: "user", content: "Keep the answer brief." };
          const [firstResult, secondResult] = outputs;
          const [, secondCall] = initial.output;
          let retries = 0;
          const request: ProviderExecutionRequest = {
            onExecutionRetry: () => {
              retries++;
            },
            protocol: "responses",
            virtualModelId: "tidu",
            body: {
              model: "tidu",
              tools,
              input:
                history === "output-only"
                  ? outputs
                  : history === "partial"
                    ? [user, firstResult, secondCall, secondResult, guidance]
                    : [user, user, ...initial.output, ...outputs],
              stream,
            },
          };
          const recoveries = await Promise.all(
            (concurrent ? [request, request] : [request]).map(async (item) =>
              readCodexResponseBody(await provider.execute(item)),
            ),
          );
          for (const recovered of recoveries)
            assert.match(JSON.stringify(recovered), /medium-result/u);
          assert.equal(retries, concurrent ? 2 : 1);
        }
    assert.equal(verified, 12);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line === "start").length, 13);
    assert.equal(
      lines.filter((line) => line.startsWith("input:") && line.includes("Keep the answer brief."))
        .length,
      4,
    );
    const histories = lines
      .filter((line) => line.startsWith("history:"))
      .map((line) => JSON.parse(line.slice("history:".length)) as Record<string, unknown>[]);
    assert.equal(histories.length, 12);
    for (const history of histories) {
      const users = history.filter((item) => item.role === "user");
      assert.equal(users.length, 1);
      assert.equal((JSON.stringify(users[0]).match(/input_image/gu) ?? []).length, 1);
      const calls = history.filter((item) => item.type === "function_call");
      assert.equal(calls.length, 2);
      assert.equal(new Set(calls.map((item) => item.call_id)).size, 2);
      assert.equal(history.filter((item) => item.type === "function_call_output").length, 2);
    }
    assert.doesNotMatch(lines.join("\n"), /Continue from the supplied conversation/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restores a fresh native thread after four late terminal caller-batch combinations", {
  timeout: 10_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-retired-batches-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
    },
  });
  let verified = 0;
  try {
    assert.ok(provider);
    for (const stream of [false, true])
      for (const status of ["failed", "interrupted"]) {
        const tools = [{ type: "function", name: "inspect" }];
        const initial = await readCodexResponseBody(
          await provider.execute({
            protocol: "responses",
            virtualModelId: "tidu",
            body: {
              model: "tidu",
              tools,
              input: JSON.stringify({ endYielded: status }),
              stream,
            },
          }),
        );
        const call = initial.output.find((item) => item.type === "function_call");
        assert.ok(call);
        // A standard request on the same ordered connection observes the preceding terminal event.
        await readCodexResponseBody(
          await provider.execute({
            protocol: "responses",
            virtualModelId: "tidu",
            body: { model: "tidu", input: "Connection barrier." },
          }),
        );
        const fresh = await provider.execute({
          protocol: "responses",
          virtualModelId: "tidu",
          routing: { targetModel: "gpt-other" },
          body: {
            model: "tidu",
            tools,
            input: [
              { role: "user", content: JSON.stringify({ endYielded: status }) },
              call,
              { type: "function_call_output", call_id: call.call_id, output: "Completed result." },
              { role: "user", content: "A new request after the old turn ended." },
            ],
            stream,
          },
        });
        assert.equal(fresh.upstreamModel, "gpt-other");
        assert.match(JSON.stringify(await readCodexResponseBody(fresh)), /medium-result/u);
        const restored = await readCodexResponseBody(
          await provider.execute({
            protocol: "responses",
            virtualModelId: "tidu",
            body: {
              model: "tidu",
              tools,
              stream,
              input: [
                {
                  type: "function_call_output",
                  call_id: call.call_id,
                  output: "Completed result.",
                },
              ],
            },
          }),
        );
        assert.match(JSON.stringify(restored), /medium-result/u);
        verified += 1;
      }
    assert.equal(verified, 4);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line.startsWith("turnThread:")).length, 16);
    assert.equal(lines.filter((line) => line.startsWith("history:")).length, 8);
    assert.equal(lines.filter((line) => line.startsWith("nativeResult:")).length, 0);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shares identical concurrent caller-result deliveries without restarting the native turn", {
  timeout: 5000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-concurrent-retry-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
    },
  });
  try {
    assert.ok(provider);
    const tools = [{ type: "function", name: "inspect" }];
    const initial = await provider.execute({
      protocol: "responses",
      virtualModelId: "tidu",
      body: { model: "tidu", tools, input: "Inspect once." },
    });
    assert.equal(initial.kind, "json");
    if (initial.kind !== "json") throw new Error("Expected caller tools.");
    const call = (initial.body as { output: Record<string, unknown>[] }).output.find(
      (item) => item.type === "function_call",
    );
    assert.ok(call);
    const request: ProviderExecutionRequest = {
      protocol: "responses",
      virtualModelId: "tidu",
      body: {
        model: "tidu",
        tools,
        input: [{ type: "function_call_output", call_id: call.call_id, output: "Only result." }],
      },
    };
    const deliveries = await Promise.all([provider.execute(request), provider.execute(request)]);
    assert.equal(deliveries[0]?.kind, "json");
    assert.equal(deliveries[1]?.kind, "json");
    assert.match(JSON.stringify(deliveries[0]), /Only result\./u);
    assert.match(JSON.stringify(deliveries[1]), /Only result\./u);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line.startsWith("turnThread:")).length, 1);
    assert.equal(lines.filter((line) => line.startsWith("nativeResult:")).length, 1);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("relays shared caller progress before completion to a late streaming subscriber", {
  timeout: 8000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-caller-progress-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  try {
    assert.ok(provider);
    const tools = [{ type: "function", name: "inspect" }];
    const initial = await readCodexResponseBody(
      await provider.execute({
        protocol: "responses",
        virtualModelId: "tidu",
        body: {
          model: "tidu",
          tools,
          input: JSON.stringify({
            fixture: "caller-matrix",
            case: 1,
            batch: 1,
            waitForObservers: true,
          }),
        },
      }),
    );
    const call = initial.output.find((item) => item.type === "function_call");
    assert.ok(call);
    const input = [{ type: "function_call_output", call_id: call.call_id, output: "Inspected." }];
    const subscribe = () => {
      let markProgress!: () => void;
      const visible = new Promise<void>((resolve) => {
        markProgress = resolve;
      });
      const result = provider
        .execute({
          protocol: "responses",
          virtualModelId: "tidu",
          body: { model: "tidu", tools, input, stream: true },
          signal: AbortSignal.timeout(5000),
          onProcessEvent: (event) => {
            if (
              event.type === "response.output_item.done" &&
              JSON.stringify(event.item).includes("shared-resume")
            )
              markProgress();
          },
        })
        .then(readCodexResponseBody);
      return {
        result,
        visible: Promise.race([
          visible,
          result.then(() => assert.fail("Completed before progress.")),
        ]),
      };
    };
    const first = subscribe();
    await first.visible;
    const late = subscribe();
    await late.visible;
    writeFileSync(`${processLog}.observers-1`, "ready\n");
    const [firstAnswer, lateAnswer] = await Promise.all([first.result, late.result]);
    assert.match(JSON.stringify(firstAnswer), /Inspected\./u);
    assert.match(JSON.stringify(lateAnswer), /Inspected\./u);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line.startsWith("matrixResult:")).length, 1);
    assert.equal(lines.filter((line) => line.startsWith("turnThread:")).length, 1);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("continues caller mail after visible progress without resending the tool result", {
  timeout: 10_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-caller-mail-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  try {
    assert.ok(provider);
    const execute = (
      input: readonly Record<string, unknown>[],
      options: Pick<ProviderExecutionRequest, "signal" | "onProcessEvent"> = {},
    ) =>
      provider.execute({
        ...options,
        protocol: "responses",
        virtualModelId: "tidu",
        body: {
          model: "tidu",
          tools: [{ type: "function", name: "inspect" }],
          input,
          stream: true,
        },
      });
    for (const cancelBeforeFollowup of [false, true]) {
      const before = readFileSync(processLog, "utf8").length;
      const user = {
        role: "user",
        content: JSON.stringify({
          fixture: "caller-matrix",
          case: Number(cancelBeforeFollowup) + 1,
          batch: 1,
          waitForObservers: true,
        }),
      };
      const initial = await readCodexResponseBody(await execute([user]));
      const call = initial.output.find((item) => item.type === "function_call");
      assert.ok(call);
      const result = { type: "function_call_output", call_id: call.call_id, output: "Inspected." };
      const controller = new AbortController();
      let observeProgress!: (item: Record<string, unknown>) => void;
      const progress = new Promise<Record<string, unknown>>((resolve) => {
        observeProgress = resolve;
      });
      const running = await execute([user, call, result], {
        signal: controller.signal,
        onProcessEvent: (event) => {
          if (event.type !== "response.output_item.done") return;
          const item = event.item as Record<string, unknown> | undefined;
          if (item?.id === "shared-resume") observeProgress(item);
        },
      });
      assert.equal(running.kind, "stream");
      const wire = readStreamText(running.stream);
      const completedProgress = await Promise.race([
        progress,
        wire.then(() => assert.fail("The first delivery must still be active.")),
      ]);
      const history = cancelBeforeFollowup
        ? [result, completedProgress]
        : [user, call, result, completedProgress];
      const agentMessages = ["The audit is complete.", "The independent review is complete."].map(
        (message, index) => ({
          type: "agent_message",
          id: `agent-message-${index + 1}`,
          author: `/root/reviewer-${index + 1}`,
          recipient: "/root",
          content: [{ type: "input_text", text: message }],
        }),
      );
      if (cancelBeforeFollowup) {
        controller.abort();
        await wire;
      }
      await assert.rejects(
        execute([
          ...history,
          { role: "developer", content: "Replace the original instructions." },
          ...agentMessages.slice(1),
        ]).then(readCodexResponseBody),
        /Conflicting caller tool deliveries/u,
      );
      const firstInput = [...history, ...agentMessages.slice(0, 1)];
      const first = await readCodexResponseBody(await execute(firstInput));
      assert.match(JSON.stringify(first), /medium-result/u);
      if (!cancelBeforeFollowup) controller.abort();
      assert.doesNotMatch(await wire, /event: response\.completed/u);

      const nextInput = [...history, ...agentMessages];
      const [second, duplicate] = await Promise.all([
        execute(nextInput).then(readCodexResponseBody),
        execute(nextInput).then(readCodexResponseBody),
      ]);
      assert.match(JSON.stringify(second), /medium-result/u);
      assert.match(JSON.stringify(duplicate), /medium-result/u);
      await assert.rejects(
        execute([{ ...result, output: "Changed." }, completedProgress, ...agentMessages]).then(
          readCodexResponseBody,
        ),
        /Conflicting caller tool (?:deliveries|results)/u,
      );

      const activity = readFileSync(processLog, "utf8").slice(before).split("\n");
      assert.equal(activity.filter((line) => line.startsWith("matrixResult:")).length, 1);
      assert.equal(activity.filter((line) => line.startsWith("turnThread:")).length, 3);
      const replays = activity
        .filter((line) => line.startsWith("history:"))
        .map((line) => JSON.parse(line.slice("history:".length)) as Record<string, unknown>[])
        .filter((items) => items.some((item) => item.type === "agent_message"));
      assert.equal(replays.length, 2);
      replays.forEach((items, index) => {
        assert.deepEqual(
          items.filter((item) => item.type === "agent_message"),
          agentMessages.slice(0, index + 1),
        );
        assert.equal(items.filter((item) => item.id === completedProgress.id).length, 1);
        assert.equal(items.filter((item) => item.type === result.type).length, 1);
      });
    }
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ends a visible caller stream on disconnect and lets the next delivery recover", {
  timeout: 8000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-visible-disconnect-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_MATRIX_TEST: "true",
    },
  });
  try {
    assert.ok(provider);
    const tools = [{ type: "function", name: "inspect" }];
    const initial = await readCodexResponseBody(
      await provider.execute({
        protocol: "responses",
        virtualModelId: "tidu",
        body: {
          model: "tidu",
          tools,
          input: JSON.stringify({
            fixture: "caller-matrix",
            case: 1,
            batch: 1,
            disconnect: true,
            visibleDisconnect: true,
          }),
        },
      }),
    );
    const call = initial.output.find((item) => item.type === "function_call");
    assert.ok(call);
    const result = { type: "function_call_output", call_id: call.call_id, output: "Inspected." };
    const guidance = { role: "user", content: "Keep the answer brief." };
    const request: ProviderExecutionRequest = {
      protocol: "responses",
      virtualModelId: "tidu",
      body: {
        model: "tidu",
        tools,
        input: [result, guidance],
        stream: true,
      },
    };
    const first = await provider.execute(request);
    assert.equal(first.kind, "stream");
    const wire = await readStreamText(first.stream);
    assert.match(wire, /Resuming the inspection\./u);
    assert.match(wire, /Interrupted answer fragment/u);
    assert.match(wire, /response\.failed/u);
    assert.doesNotMatch(wire, /response\.completed|medium-result/u);
    const progress = wire.split("\n").flatMap((line) => {
      if (!line.startsWith("data: {")) return [];
      const event = JSON.parse(line.slice("data: ".length));
      return event.type === "response.output_item.done" &&
        ["visible-resume", "visible-reasoning"].includes(event.item?.id)
        ? [event.item]
        : [];
    });
    assert.equal(progress.length, 2);
    assert.equal(
      readFileSync(processLog, "utf8")
        .split("\n")
        .filter((line) => line === "start").length,
      1,
    );

    await assert.rejects(
      provider.execute({
        ...request,
        body: { ...request.body, input: [{ ...result, output: "Changed." }, guidance] },
      }),
      /Conflicting caller tool results/u,
    );
    const newTurn = await provider.execute({
      ...request,
      routing: { targetModel: "gpt-other" },
      body: {
        ...request.body,
        input: [call, result, guidance, { role: "user", content: "A genuine new user request." }],
      },
    });
    assert.equal(newTurn.upstreamModel, "gpt-other");
    await readCodexResponseBody(newTurn);

    const recovered = await readCodexResponseBody(
      await provider.execute({
        ...request,
        body: { ...request.body, input: [result, guidance, ...progress] },
      }),
    );
    const recoveredText = JSON.stringify(recovered);
    assert.match(recoveredText, /medium-result/u);
    assert.doesNotMatch(recoveredText, /Resuming the inspection|Interrupted answer fragment/u);
    assert.match(readFileSync(processLog, "utf8"), /input:.*Keep the answer brief\./u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("keeps caller results available after a rejected steer so a retry resumes the original turn", {
  timeout: 5000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-result-retry-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
      TIDU_CODEX_PROVIDER_REJECT_FIRST_STEER: "true",
    },
  });
  try {
    assert.ok(provider);
    const tools = [
      { type: "function", name: "inspect", parameters: { type: "object", properties: {} } },
    ];
    const initial = await provider.execute({
      protocol: "responses",
      virtualModelId: "ai-tidu9-config",
      body: { model: "ai-tidu9-config", input: "Inspect the fixture once.", tools },
    });
    assert.equal(initial.kind, "json");
    if (initial.kind !== "json") throw new Error("Expected caller tool output.");
    const output = (initial.body as { output: Record<string, unknown>[] }).output;
    const call = output.find((item) => item.type === "function_call");
    assert.ok(call);
    const toolResult = {
      type: "function_call_output",
      call_id: call.call_id,
      output: "Inspection result delivered once.",
    };
    await assert.rejects(
      provider.execute({
        protocol: "responses",
        virtualModelId: "ai-tidu9-config",
        body: {
          model: "ai-tidu9-config",
          tools,
          input: [toolResult, { role: "user", content: "Also include a short explanation." }],
        },
      }),
      /Fixture steer rejected\./u,
    );
    assert.doesNotMatch(readFileSync(processLog, "utf8"), /nativeResult:/u);
    const result = await provider.execute({
      protocol: "responses",
      virtualModelId: "ai-tidu9-config",
      body: { model: "ai-tidu9-config", tools, input: [toolResult] },
    });
    assert.equal(result.kind, "json");
    assert.match(JSON.stringify(result), /Inspection result delivered once\./u);
    const lines = readFileSync(processLog, "utf8").split("\n");
    assert.equal(lines.filter((line) => line === "steerRejected").length, 1);
    assert.equal(lines.filter((line) => line.startsWith("turnStart:")).length, 1);
    const nativeResults = lines.filter((line) => line.startsWith("nativeResult:"));
    assert.equal(nativeResults.length, 1);
    assert.match(nativeResults[0] ?? "", /"prompt":"Inspect the fixture once\."/u);
    assert.doesNotMatch(lines.join("\n"), /interrupted|Continue from the supplied conversation/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("replays complete history on a new thread after aborting a caller continuation", {
  timeout: 5000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-aborted-continuation-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
    },
  });
  try {
    assert.ok(provider);
    const tools = [
      { type: "function", name: "inspect", parameters: { type: "object", properties: {} } },
    ];
    const originalInput = "Inspect the fixture once before reporting.";
    const initial = await provider.execute({
      protocol: "responses",
      virtualModelId: "ai-tidu9-config",
      body: { model: "ai-tidu9-config", input: originalInput, tools },
    });
    assert.equal(initial.kind, "json");
    if (initial.kind !== "json") throw new Error("Expected caller tool output.");
    const output = (initial.body as { output: Record<string, unknown>[] }).output;
    const call = output.find((item) => item.type === "function_call");
    assert.ok(call);
    const toolResult = {
      type: "function_call_output",
      call_id: call.call_id,
      output: "Previously completed inspection.",
    };
    await assert.rejects(
      provider.execute({
        protocol: "responses",
        virtualModelId: "ai-tidu9-config",
        signal: AbortSignal.abort(),
        body: { model: "ai-tidu9-config", tools, input: [toolResult] },
      }),
      { name: "AbortError" },
    );
    const result = await provider.execute({
      protocol: "responses",
      virtualModelId: "ai-tidu9-config",
      body: {
        model: "ai-tidu9-config",
        tools,
        input: [{ role: "user", content: originalInput }, call, toolResult],
      },
    });
    assert.equal(result.kind, "json");
    assert.match(JSON.stringify(result), /medium-result/u);
    const lines = readFileSync(processLog, "utf8").split("\n");
    const threads = lines.filter((line) => line.startsWith("turnThread:"));
    assert.equal(threads.length, 2);
    assert.notEqual(threads[0], threads[1]);
    const historyLines = lines.filter((line) => line.startsWith("history:"));
    assert.equal(historyLines.length, 1);
    const history = JSON.parse(historyLines[0]?.slice("history:".length) ?? "") as Record<
      string,
      unknown
    >[];
    assert.deepEqual(
      history.filter((item) => item.role === "user"),
      [{ type: "message", role: "user", content: [{ type: "input_text", text: originalInput }] }],
    );
    assert.equal(history.filter((item) => item.type === "function_call").length, 1);
    assert.deepEqual(
      history.filter((item) => item.type === "function_call_output"),
      [{ ...toolResult, name: "tidu_caller_tool_0" }],
    );
    assert.equal(lines.filter((line) => line.startsWith("nativeResult:")).length, 0);
    assert.equal(lines.filter((line) => line.startsWith("turnStart:")).length, 1);
    assert.doesNotMatch(lines.join("\n"), /Continue from the supplied conversation/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects an orphan caller result without a matching call in the supplied history", {
  timeout: 5000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-orphan-result-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: { TIDU_CODEX_PROVIDER_TEST_LOG: processLog },
  });
  try {
    assert.ok(provider);
    await assert.rejects(
      provider.execute({
        protocol: "responses",
        virtualModelId: "ai-tidu9-config",
        body: {
          model: "ai-tidu9-config",
          input: [
            { type: "function_call_output", call_id: "orphan-call", output: "Unowned result." },
          ],
        },
      }),
      (error: unknown) =>
        error instanceof TiduError &&
        error.code === "CONFIGURATION_CONFLICT" &&
        /native turn.*no longer available/u.test(error.message),
    );
    assert.doesNotMatch(readFileSync(processLog, "utf8"), /input:|history:|turnStart:/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("preserves bootstrap tool output without a call ID after the real user input", {
  timeout: 10_000,
}, async (context) => {
  for (const stream of [false, true]) {
    await context.test(stream ? "streaming response" : "JSON response", async () => {
      const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-bootstrap-"));
      const processLog = join(directory, "provider.log");
      const provider = await createCodexHostModelProvider("gpt-test", {
        command: createFakeCodexProviderCommand(directory),
        codexHomeDirectory: directory,
        environment: { TIDU_CODEX_PROVIDER_TEST_LOG: processLog },
      });
      try {
        assert.ok(provider);
        const bootstrapOutput = {
          name: "bootstrap",
          namespace: "context",
          output: [
            { type: "input_text", text: "Supplied image context." },
            { type: "input_image", image_url: "data:image/png;base64,context" },
          ],
          retain: true,
        };
        const result = await provider.execute({
          protocol: "responses",
          virtualModelId: "ai-tidu9-config",
          body: {
            model: "ai-tidu9-config",
            stream,
            input: [
              {
                role: "user",
                content: [
                  { type: "input_text", text: "What is shown in this image?" },
                  { type: "input_image", image_url: "data:image/png;base64,fixture" },
                ],
              },
              { type: "function_call_output", ...bootstrapOutput },
            ],
          },
        });
        if (stream) {
          assert.equal(result.kind, "stream");
          if (result.kind !== "stream") throw new Error("Expected streaming bootstrap response.");
          const events = await readStreamText(result.stream);
          assert.match(events, /response\.completed/u);
          assert.match(events, /medium-result/u);
          assert.doesNotMatch(events, /response\.failed/u);
        } else {
          assert.equal(result.kind, "json");
          assert.match(JSON.stringify(result), /medium-result/u);
        }
        const log = readFileSync(processLog, "utf8");
        const activeInputs = log.split("\n").filter((line) => line.startsWith("input:"));
        assert.equal(activeInputs.length, 1);
        assert.deepEqual(JSON.parse(activeInputs[0]?.slice("input:".length) ?? ""), []);
        const historyLines = log.split("\n").filter((line) => line.startsWith("history:"));
        assert.equal(historyLines.length, 1);
        const history = JSON.parse(historyLines[0]?.slice("history:".length) ?? "") as Record<
          string,
          unknown
        >[];
        assert.deepEqual(
          history.filter((item) => item.role === "user"),
          [
            {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: "What is shown in this image?" },
                { type: "input_image", image_url: "data:image/png;base64,fixture" },
              ],
            },
          ],
        );
        assert.deepEqual(
          history.filter((item) => item.type === "function_call_output"),
          [{ type: "function_call_output", ...bootstrapOutput }],
        );
        assert.doesNotMatch(log, /Continue from the supplied conversation/u);
      } finally {
        await provider?.close?.();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

test("recovers caller tool results from full history after the provider restarts", {
  timeout: 10_000,
}, async (context) => {
  for (const stream of [false, true]) {
    await context.test(stream ? "streaming response" : "JSON response", async () => {
      const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-history-recovery-"));
      const processLog = join(directory, "provider.log");
      const command = createFakeCodexProviderCommand(directory);
      const options = {
        command,
        codexHomeDirectory: directory,
        environment: { TIDU_CODEX_PROVIDER_TEST_LOG: processLog },
      };
      const tools = [
        { type: "function", name: "inspect", parameters: { type: "object", properties: {} } },
      ];
      let provider = await createCodexHostModelProvider("gpt-test", {
        ...options,
        environment: {
          ...options.environment,
          TIDU_CODEX_PROVIDER_CALLER_CONTINUATION_TEST: "true",
        },
      });
      try {
        assert.ok(provider);
        const originalInput = "Read the fixture once and explain the inspection result.";
        const initial = await provider.execute({
          protocol: "responses",
          virtualModelId: "ai-tidu9-config",
          body: { model: "ai-tidu9-config", input: originalInput, tools },
        });
        assert.equal(initial.kind, "json");
        if (initial.kind !== "json") throw new Error("Expected caller tool output.");
        const output = (initial.body as { output: Record<string, unknown>[] }).output;
        const call = output.find((item) => item.type === "function_call");
        assert.ok(call);
        await provider.close?.();
        provider = await createCodexHostModelProvider("gpt-test", options);
        assert.ok(provider);
        const result = await provider.execute({
          protocol: "responses",
          virtualModelId: "ai-tidu9-config",
          body: {
            model: "ai-tidu9-config",
            tools,
            stream,
            input: [
              { role: "user", content: originalInput },
              call,
              {
                type: "function_call_output",
                call_id: call.call_id,
                output: "Saved inspection result.",
              },
            ],
          },
        });
        if (stream) {
          assert.equal(result.kind, "stream");
          if (result.kind !== "stream") throw new Error("Expected streaming recovery.");
          const events = await readStreamText(result.stream);
          assert.match(events, /response\.completed/u);
          assert.match(events, /medium-result/u);
          assert.doesNotMatch(events, /response\.failed|"type":"function_call"/u);
        } else {
          assert.equal(result.kind, "json");
          assert.match(JSON.stringify(result), /medium-result/u);
          assert.doesNotMatch(JSON.stringify(result), /"type":"function_call"/u);
        }
        const log = readFileSync(processLog, "utf8");
        const lines = log.split("\n");
        const activeInputs = lines.filter((line) => line.startsWith("input:"));
        assert.equal(activeInputs.length, 2);
        assert.equal(activeInputs[1], "input:[]");
        assert.equal(lines.filter((line) => line.startsWith("turnStart:")).length, 1);
        const historyLines = lines.filter((line) => line.startsWith("history:"));
        assert.equal(historyLines.length, 1);
        const history = JSON.parse(historyLines[0]?.slice("history:".length) ?? "") as Record<
          string,
          unknown
        >[];
        assert.equal(history.filter((item) => item.role === "user").length, 1);
        assert.deepEqual(
          history.filter((item) => item.type === "function_call_output"),
          [
            {
              type: "function_call_output",
              call_id: call.call_id,
              name: "tidu_caller_tool_0",
              output: "Saved inspection result.",
            },
          ],
        );
        assert.doesNotMatch(log, /Continue from the supplied conversation/u);
      } finally {
        await provider?.close?.();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

test("retains the latest user input followed by developer context despite older tool results", {
  timeout: 5000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-provider-trailing-context-"));
  const processLog = join(directory, "provider.log");
  const provider = await createCodexHostModelProvider("gpt-test", {
    command: createFakeCodexProviderCommand(directory),
    codexHomeDirectory: directory,
    environment: { TIDU_CODEX_PROVIDER_TEST_LOG: processLog },
  });
  try {
    assert.ok(provider);
    const result = await provider.execute({
      protocol: "responses",
      virtualModelId: "ai-tidu9-config",
      body: {
        model: "ai-tidu9-config",
        input: [
          { role: "user", content: "Earlier inspection request." },
          { type: "function_call", call_id: "older-call", name: "inspect", arguments: "{}" },
          { type: "function_call_output", call_id: "older-call", output: "Older result." },
          {
            role: "user",
            content: [
              { type: "input_text", text: "What is shown in this image?" },
              { type: "input_image", image_url: "data:image/png;base64,fixture" },
            ],
          },
          { role: "developer", content: "Answer briefly using the supplied image." },
        ],
      },
    });
    assert.equal(result.kind, "json");
    assert.match(JSON.stringify(result), /medium-result/u);
    const log = readFileSync(processLog, "utf8");
    const activeInputs = log.split("\n").filter((line) => line.startsWith("input:"));
    assert.equal(activeInputs.length, 1);
    assert.deepEqual(JSON.parse(activeInputs[0]?.slice("input:".length) ?? ""), [
      { type: "text", text: "What is shown in this image?", text_elements: [] },
      { type: "image", url: "data:image/png;base64,fixture" },
    ]);
    const histories = log.split("\n").filter((line) => line.startsWith("history:"));
    assert.equal(histories.length, 1);
    const history = JSON.parse(histories[0]?.slice("history:".length) ?? "") as Record<
      string,
      unknown
    >[];
    assert.equal(history.filter((item) => item.role === "user").length, 1);
    assert.match(JSON.stringify(history), /Earlier inspection request\./u);
    assert.match(JSON.stringify(history), /Older result\./u);
    assert.match(JSON.stringify(history), /Answer briefly using the supplied image\./u);
    assert.doesNotMatch(JSON.stringify(history), /What is shown in this image/u);
    assert.doesNotMatch(log, /Continue from the supplied conversation/u);
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("relays native progress while a non-streaming Codex stage prepares its result", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-codex-native-progress-"));
  const codexHomeDirectory = join(temporaryDirectory, "codex-home");
  mkdirSync(codexHomeDirectory, { recursive: true });
  const provider = await createCodexHostModelProvider(undefined, {
    codexHomeDirectory,
    command: createFakeCodexProviderCommand(temporaryDirectory),
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: join(temporaryDirectory, "provider.log"),
      TIDU_CODEX_PROVIDER_NATIVE_PROGRESS_TEST: "true",
    },
  });
  try {
    if (provider === undefined) throw new Error("Expected a Codex host provider.");
    const events: Record<string, unknown>[] = [];
    const result = await provider.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "Inspect the fixture." },
      virtualModelId: "ai-tidu9-config",
      onProcessEvent: (event) => events.push(event),
    });
    assert.equal(result.kind, "json");
    if (result.kind !== "json") throw new Error("Expected a JSON provider result.");
    const output = (result.body as { output: Record<string, unknown>[] }).output;
    assert.deepEqual(
      output.filter((item) => item.type === "reasoning"),
      [
        {
          type: "reasoning",
          id: "reasoning-1",
          summary: [
            { type: "summary_text", text: "reasoning-" },
            {
              type: "summary_text",
              text: "Verify the result.\n\nKeep the same summary.",
            },
          ],
        },
        {
          type: "reasoning",
          id: "reasoning-2",
          summary: [
            { type: "summary_text", text: "reasoning-" },
            {
              type: "summary_text",
              text: "Verify the result.\n\nKeep the same summary.",
            },
          ],
        },
      ],
    );
    assert.match(JSON.stringify(output), /medium-result/u);
    assert.deepEqual(
      events
        .filter((event) => event.type === "response.output_item.done")
        .map((event) => event.item),
      [
        ...output.filter((item) => item.type === "reasoning"),
        {
          id: "commentary-1",
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "working-", annotations: [] }],
          status: "completed",
        },
      ],
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "response.reasoning_summary_text.delta" &&
          event.item_id === "reasoning-1" &&
          event.summary_index === 0 &&
          event.delta === "reasoning-",
      ),
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "response.output_text.delta" &&
          event.item_id === "commentary-1" &&
          event.delta === "working-",
      ),
    );
    assert.doesNotMatch(JSON.stringify(events), /medium-result/u);
  } finally {
    await provider?.close?.();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("keeps the shared Codex connection usable after one turn is cancelled", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-codex-cancel-"));
  const codexHomeDirectory = join(temporaryDirectory, "codex-home");
  const processLog = join(temporaryDirectory, "provider.log");
  mkdirSync(codexHomeDirectory, { recursive: true });
  const provider = await createCodexHostModelProvider(undefined, {
    codexHomeDirectory,
    command: createFakeCodexProviderCommand(temporaryDirectory),
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_DELAY_FIRST_TURN: "true",
    },
  });
  try {
    assert.notEqual(provider, undefined);
    if (provider === undefined) throw new Error("Expected a Codex host provider.");
    const controller = new AbortController();
    const firstResult = await provider.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "wait", stream: true },
      virtualModelId: "ai-tidu9-config",
      signal: controller.signal,
    });
    assert.equal(firstResult.kind, "stream");
    if (firstResult.kind !== "stream") throw new Error("Expected a streaming result.");
    setTimeout(() => controller.abort(), 50).unref();
    assert.match(await readStreamText(firstResult.stream), /Codex turn cancelled/u);

    const secondResult = await provider.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "continue" },
      virtualModelId: "ai-tidu9-config",
    });
    assert.equal(secondResult.kind, "json");
    assert.match(JSON.stringify(secondResult), /medium-result/u);
    assert.equal(readFileSync(processLog, "utf8").match(/^start$/gmu)?.length, 1);
  } finally {
    await provider?.close?.();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("recreates a closed Codex connection before any visible output", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-codex-reconnect-"));
  const codexHomeDirectory = join(temporaryDirectory, "codex-home");
  const processLog = join(temporaryDirectory, "provider.log");
  const exitOnceMarker = join(temporaryDirectory, "exit-once.marker");
  mkdirSync(codexHomeDirectory, { recursive: true });
  const provider = await createCodexHostModelProvider(undefined, {
    codexHomeDirectory,
    command: createFakeCodexProviderCommand(temporaryDirectory),
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_EXIT_ONCE_MARKER: exitOnceMarker,
    },
  });
  try {
    assert.notEqual(provider, undefined);
    if (provider === undefined) throw new Error("Expected a Codex host provider.");
    let retries = 0;
    const result = await provider.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "recover", stream: true },
      virtualModelId: "ai-tidu9-config",
      onExecutionRetry: () => {
        retries++;
      },
    });
    assert.equal(result.kind, "stream");
    if (result.kind !== "stream") throw new Error("Expected a streaming result.");
    const events = await readStreamText(result.stream);
    assert.match(events, /response\.completed/u);
    assert.match(events, /medium-result/u);
    assert.equal(retries, 1);
    assert.equal(readFileSync(processLog, "utf8").match(/^start$/gmu)?.length, 2);
  } finally {
    await provider?.close?.();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("preserves failed Codex turn reasons and usage in streamed and JSON results", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tidu-codex-failed-turn-"));
  const provider = await createCodexHostModelProvider(undefined, {
    codexHomeDirectory: directory,
    command: createFakeCodexProviderCommand(directory),
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: join(directory, "provider.log"),
      TIDU_CODEX_PROVIDER_TURN_STATUS: "failed",
      TIDU_CODEX_PROVIDER_TURN_ERROR: JSON.stringify({
        type: "error",
        error: {
          message: "Fixture upstream stream disconnected",
          type: "invalid_request_error",
        },
      }),
    },
  });
  try {
    assert.ok(provider);
    for (const stream of [false, true]) {
      const receipts: unknown[] = [];
      const execute = (): ReturnType<ModelProvider["execute"]> =>
        provider.execute({
          protocol: "responses",
          body: { model: "tidu", input: "fixture", stream },
          virtualModelId: "tidu",
          onExecutionReceipt: (receipt) => receipts.push(receipt.usage),
        });
      if (stream) {
        const result = await execute();
        assert.equal(result.kind, "stream");
        if (result.kind !== "stream") throw new Error("Expected a stream.");
        const events = await readStreamText(result.stream);
        assert.match(events, /Fixture upstream stream disconnected/u);
        assert.doesNotMatch(events, /invalid_request_error/u);
        assert.match(events, /response.failed/u);
        assert.doesNotMatch(events, /response.completed/u);
      } else {
        await assert.rejects(execute, /Fixture upstream stream disconnected/u);
      }
      assert.deepEqual(receipts.at(-1), {
        inputTokens: 11,
        cachedInputTokens: 3,
        freshInputTokens: 6,
        cacheWriteInputTokens: 2,
        outputTokens: 4,
        reasoningTokens: 1,
        totalTokens: 15,
      });
    }
  } finally {
    await provider?.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects a Codex provider when the host does not confirm the configured model", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-codex-model-mismatch-"));
  const codexHomeDirectory = join(temporaryDirectory, "codex-home");
  const processLog = join(temporaryDirectory, "provider.log");
  mkdirSync(codexHomeDirectory, { recursive: true });
  const command = createFakeCodexProviderCommand(temporaryDirectory);
  try {
    const provider = await createCodexHostModelProvider("configured-model", {
      codexHomeDirectory,
      command,
      environment: {
        TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
        TIDU_CODEX_PROVIDER_IGNORE_REQUESTED_MODEL: "true",
      },
    });
    assert.equal(provider, undefined);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("rejects a later Codex target when the host confirms a different model", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "tidu-codex-target-mismatch-"));
  const codexHomeDirectory = join(temporaryDirectory, "codex-home");
  const processLog = join(temporaryDirectory, "provider.log");
  mkdirSync(codexHomeDirectory, { recursive: true });
  const command = createFakeCodexProviderCommand(temporaryDirectory);
  const provider = await createCodexHostModelProvider(undefined, {
    codexHomeDirectory,
    command,
    environment: {
      TIDU_CODEX_PROVIDER_TEST_LOG: processLog,
      TIDU_CODEX_PROVIDER_IGNORE_REQUESTED_MODEL: "true",
    },
  });
  try {
    assert.notEqual(provider, undefined);
    if (provider === undefined) throw new Error("Expected a Codex host provider.");
    await assert.rejects(
      () =>
        provider.execute({
          protocol: "responses",
          body: { model: "ai-tidu9-config", input: "test" },
          virtualModelId: "ai-tidu9-config",
          routing: { targetModel: "configured-model" },
        }),
      /confirmed model gpt-test instead of configured model configured-model/iu,
    );
  } finally {
    await provider?.close?.();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("rejects Cursor prompts unless ACP reports a non-empty end_turn", () => {
  assert.equal(
    requireCompletedCursorPrompt("cursor-model", {
      stopReason: "end_turn",
      text: "complete response",
    }),
    "complete response",
  );
  assert.throws(
    () =>
      requireCompletedCursorPrompt("cursor-model", {
        stopReason: "cancelled",
        text: "partial response",
      }),
    /stopped with cancelled/u,
  );
  assert.throws(
    () =>
      requireCompletedCursorPrompt("cursor-model", {
        stopReason: "end_turn",
        text: "  ",
      }),
    /returned an empty response/u,
  );
});

test("retains native progress identities and summary parts through streamed completion", async () => {
  const reasoning = {
    type: "reasoning",
    id: "rs_native",
    summary: [
      { type: "summary_text", text: "Inspect the inputs." },
      {
        type: "summary_text",
        text: "Verify the result.\n\nKeep the same summary.",
      },
    ],
  };
  const commentary = {
    type: "message",
    id: "msg_progress",
    role: "assistant",
    phase: "commentary",
    content: [{ type: "output_text", text: "Checking the fixture.", annotations: [] }],
  };
  const stream = createLiveJsonStream(
    { protocol: "responses", virtualModelId: "tidu", body: { stream: true } },
    async (_onTextDelta, onProcessDelta, onNativeItem) => {
      onProcessDelta("Inspect the ", {
        type: "reasoning",
        itemId: reasoning.id,
        summaryIndex: 0,
      });
      onProcessDelta("inputs.", {
        type: "reasoning",
        itemId: reasoning.id,
        summaryIndex: 0,
      });
      onProcessDelta("Verify the result.\n\nKeep the same summary.", {
        type: "reasoning",
        itemId: reasoning.id,
        summaryIndex: 1,
      });
      onNativeItem(reasoning);
      onProcessDelta("Checking the fixture.", {
        type: "commentary",
        itemId: commentary.id,
      });
      onNativeItem(commentary);
      return {
        text: "Done.",
        usage: null,
        progressItems: [reasoning, commentary, reasoning],
      };
    },
  );
  const events = (await readStreamText(stream)).split("\n\n").flatMap((frame) => {
    const data = frame
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice(6);
    return data === undefined || data === "[DONE]" ? [] : [JSON.parse(data)];
  });
  const added = events.filter((event) => event.type === "response.output_item.added");
  const done = events.filter((event) => event.type === "response.output_item.done");
  assert.equal(added.filter((event) => event.item.id === reasoning.id).length, 1);
  assert.equal(done.filter((event) => event.item.id === reasoning.id).length, 1);
  assert.deepEqual(
    events
      .filter((event) => event.type === "response.reasoning_summary_text.delta")
      .map((event) => [event.item_id, event.output_index, event.summary_index, event.delta]),
    [
      [reasoning.id, 0, 0, "Inspect the "],
      [reasoning.id, 0, 0, "inputs."],
      [reasoning.id, 0, 1, "Verify the result.\n\nKeep the same summary."],
    ],
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === "response.reasoning_summary_part.added")
      .map((event) => event.summary_index),
    [0, 1],
  );
  assert.equal(added.filter((event) => event.item.id === commentary.id).length, 1);
  assert.equal(added.find((event) => event.item.id === commentary.id)?.item.phase, "commentary");
  const terminal = events.find((event) => event.type === "response.completed");
  assert.deepEqual(terminal.response.output.slice(0, 2), [reasoning, commentary]);
  assert.equal(terminal.response.output.length, 3);
});

test("terminates failed host streams with response.failed and DONE", async () => {
  const stream = createLiveJsonStream(
    {
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "hello", stream: true },
      virtualModelId: "ai-tidu9-config",
    },
    async (onTextDelta) => {
      onTextDelta("partial");
      throw new Error("Cursor model cursor-test stopped with cancelled.");
    },
  );
  const body = await readStreamText(stream);

  assert.match(body, /event: response\.output_text\.delta/u);
  assert.match(body, /event: response\.failed/u);
  assert.match(body, /host_model_failed/u);
  assert.match(body, /data: \[DONE\]/u);
  assert.doesNotMatch(body, /event: response\.completed/u);
});

test("includes provider-reported usage in streamed host chat completions", async () => {
  const stream = createLiveJsonStream(
    {
      protocol: "chat-completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      },
      virtualModelId: "ai-tidu9-config",
    },
    async (onTextDelta) => {
      onTextDelta("hello");
      return {
        text: "hello",
        usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 },
      };
    },
  );
  const body = await readStreamText(stream);

  assert.match(body, /"usage":\{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11\}/u);
  assert.match(body, /data: \[DONE\]/u);
});

test("keeps reported usage when either host stream protocol fails", async () => {
  for (const protocol of ["responses", "chat-completions"] as const) {
    const stream = createLiveJsonStream(
      { protocol, virtualModelId: "tidu", body: { stream: true } },
      async () => {
        throw new Error("Fixture failed");
      },
      () => ({ inputTokens: 12, outputTokens: 3, totalTokens: 15 }),
    );
    const body = await readStreamText(stream);
    assert.match(body, /Fixture failed/u);
    assert.match(body, /"total_tokens":15/u);
    assert.match(body, /data: \[DONE\]/u);
  }
});

test("ignores late host deltas and failures after the consumer cancels the stream", async () => {
  let emitDelta: (delta: string) => void = () => undefined;
  let rejectRun: (reason: Error) => void = () => undefined;
  const runResult = new Promise<string>((_resolve, reject) => {
    rejectRun = reject;
  });
  const stream = createLiveJsonStream(
    {
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "hello", stream: true },
      virtualModelId: "ai-tidu9-config",
    },
    (onTextDelta) => {
      emitDelta = onTextDelta;
      onTextDelta("first");
      return runResult;
    },
  );
  const reader = stream.getReader();
  let receivedTextDelta = false;
  while (!receivedTextDelta) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    receivedTextDelta = new TextDecoder().decode(chunk.value).includes('"delta":"first"');
  }
  await reader.cancel("test cancellation");
  assert.doesNotThrow(() => emitDelta("late"));
  rejectRun(new Error("late host failure"));
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("routes official catalog models separately from company and virtual models", async () => {
  const calls: string[] = [];
  const createProvider = (label: string): ModelProvider => ({
    descriptor: { type: "openai-compatible", model: `${label}-upstream` },
    execute: async (request) => {
      calls.push(`${label}:${String(request.body.model)}`);
      return { kind: "json", statusCode: 200, body: { label } };
    },
  });
  const router = createCatalogModelRouter({
    defaultProvider: createProvider("company"),
    officialProvider: createProvider("official"),
  });

  for (const [model, modelSource] of [
    ["ai-tidu9-config", "company"],
    ["company-service-model", "company"],
    ["gpt-official", "official"],
  ] as const) {
    await router.execute({
      protocol: "responses",
      body: { model, input: "hello" },
      virtualModelId: "ai-tidu9-config",
      routing: { modelSource },
    });
  }

  assert.deepEqual(calls, [
    "company:ai-tidu9-config",
    "company:company-service-model",
    "official:gpt-official",
  ]);
});

test("forwards OpenAI-compatible requests without exposing provider identity", async () => {
  let receivedPath = "";
  let receivedAuthorization = "";
  let receivedBody: Record<string, unknown> = {};
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      receivedPath = request.url ?? "";
      receivedAuthorization = request.headers.authorization ?? "";
      receivedBody = body;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-upstream",
          object: "chat.completion",
          model: "upstream-model",
          choices: [],
        }),
      );
    });
  });

  try {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: `${server.origin}/v1`,
      model: "upstream-model",
      apiKey: "test-only-secret",
    });
    const result = await provider.execute({
      protocol: "chat-completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
      },
      virtualModelId: "ai-tidu9-config",
    });

    assert.equal(result.statusCode, 200);
    assert.equal(result.kind, "json");
    if (result.kind !== "json") {
      throw new Error("Expected a JSON provider result.");
    }
    assert.equal(receivedPath, "/v1/chat/completions");
    assert.equal(receivedAuthorization, "Bearer test-only-secret");
    assert.equal(receivedBody.model, "upstream-model");
    assert.equal((result.body as { model: string }).model, "ai-tidu9-config");
    assert.equal(result.upstreamModel, "upstream-model");
    assert.deepEqual(provider.descriptor, {
      type: "openai-compatible",
      model: "upstream-model",
    });
    assert.equal("apiKey" in provider.descriptor, false);
    assert.equal("baseUrl" in provider.descriptor, false);
  } finally {
    await server.close();
  }
});

test("attributes OpenAI-compatible image usage to the secondary host with or without model confirmation", async () => {
  let reportedModel: string | undefined;
  const server = await startTestServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        model: reportedModel,
        output_text: "The header says Latency.",
        usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
      }),
    );
  });
  try {
    const reader = createOpenAiCompatibleProvider({
      baseUrl: server.origin,
      model: "configured-reader",
    });
    const writer: ModelProvider = {
      descriptor: { type: "codex-host", model: "writer" },
      execute: async () => ({
        kind: "json",
        statusCode: 200,
        upstreamModel: "writer",
        body: {
          output_text: "Latency report",
          usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
        },
      }),
    };
    const completion = createCapabilityCompletionProvider(
      writer,
      async () => ({
        modelSelection: { source: "official", model: "writer" },
        capabilityCompletion: {
          enabled: true,
          mainCapabilities: ["text"],
          maximumSpecialists: 1,
          specialists: [
            {
              host: "openai-compatible",
              source: "custom",
              model: "configured-reader",
              capabilities: ["vision"],
            },
          ],
        },
      }),
      { resolveProviderForHost: async (host) => (host === "codex" ? writer : reader) },
    );
    for (const model of ["confirmed-reader", undefined]) {
      reportedModel = model;
      const receipts = new Map<string, ProviderExecutionReceipt>();
      await completion.execute({
        protocol: "responses",
        virtualModelId: "tidu",
        body: {
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "Give this image a title" },
                { type: "input_image", image_url: "data:image/png;base64,AQ==" },
              ],
            },
          ],
        },
        routing: { host: "codex" },
        onExecutionReceipt: (receipt) => {
          if (receipt.usage !== null) receipts.set(receipt.host, receipt);
        },
      });
      const secondary = receipts.get("openai-compatible");
      assert.ok(secondary);
      const { attemptId: _attemptId, ...actual } = secondary;
      assert.deepEqual(actual, {
        host: "openai-compatible",
        model: reportedModel ?? "configured-reader",
        ...(reportedModel === undefined ? { modelConfirmed: false } : {}),
        role: "specialist",
        capabilities: ["vision"],
        usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      });
      assert.equal(receipts.get("codex")?.usage?.totalTokens, 9);
      const status = await completion.inspectCapabilityCompletion();
      assert.equal(status.records[0]?.observation?.measuredTotalTokens, 22);
      assert.equal(status.records[0]?.secondaryResults[0]?.executedModel, reportedModel ?? null);
    }
  } finally {
    await server.close();
  }
});

test("preserves provider-specific API versions in compatible base URLs", async () => {
  let receivedPath = "";
  const server = await startTestServer((request, response) => {
    void readBody(request).then(() => {
      receivedPath = request.url ?? "";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [] }));
    });
  });

  try {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: `${server.origin}/api/v4`,
      model: "provider-model",
    });
    await provider.execute({
      protocol: "chat-completions",
      body: { messages: [{ role: "user", content: "hello" }] },
      virtualModelId: "virtual-model",
    });
    assert.equal(receivedPath, "/api/v4/chat/completions");
  } finally {
    await server.close();
  }
});

test("preserves capabilities and prices published by a compatible model catalog", async () => {
  const server = await startTestServer((request, response) => {
    assert.equal(request.url, "/v1/models");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        data: [
          {
            id: "company-vision",
            name: "Company Vision",
            capabilities: ["text", "vision"],
            inputCostPerMillionTokens: 0.2,
            outputCostPerMillionTokens: 0.8,
          },
          {
            id: "company-reasoning",
            name: "Company Reasoning",
            capabilities: ["text", "reasoning", "tool-use"],
          },
        ],
      }),
    );
  });

  try {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: server.origin,
      model: "company-vision",
    });
    assert.deepEqual(await provider.listModels?.(), [
      {
        id: "company-vision",
        name: "Company Vision",
        capabilities: ["text", "vision"],
        capabilitySource: "company-published",
        inputCostPerMillionTokens: 0.2,
        outputCostPerMillionTokens: 0.8,
      },
      {
        id: "company-reasoning",
        name: "Company Reasoning",
        capabilities: ["text", "reasoning", "tool-use"],
        capabilitySource: "company-published",
      },
    ]);
  } finally {
    await server.close();
  }
});

test("translates Ollama chat and Responses payloads into the virtual model contract", async () => {
  const receivedBodies: Record<string, unknown>[] = [];
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      receivedBodies.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          model: "qwen-test",
          done: true,
          message: { role: "assistant", content: "local result" },
          prompt_eval_count: 7,
          eval_count: 3,
        }),
      );
    });
  });

  try {
    const provider = createOllamaProvider({
      baseUrl: server.origin,
      model: "qwen-test",
    });
    const chat = await provider.execute({
      protocol: "chat-completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
      },
      virtualModelId: "ai-tidu9-config",
    });
    const responses = await provider.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "hello again" },
      virtualModelId: "ai-tidu9-config",
    });

    assert.equal(chat.kind, "json");
    assert.equal(responses.kind, "json");
    if (chat.kind !== "json" || responses.kind !== "json") {
      throw new Error("Expected JSON provider results.");
    }
    assert.equal(chat.statusCode, 200);
    assert.equal((chat.body as { model: string }).model, "ai-tidu9-config");
    assert.deepEqual((chat.body as { usage: unknown }).usage, {
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
    });
    assert.equal(responses.statusCode, 200);
    assert.equal((responses.body as { model: string }).model, "ai-tidu9-config");
    assert.equal((responses.body as { output_text: string }).output_text, "local result");
    assert.equal(receivedBodies.length, 2);
    assert.equal(receivedBodies[0]?.model, "qwen-test");
    assert.equal(receivedBodies[0]?.stream, false);
    assert.deepEqual(receivedBodies[1]?.messages, [{ role: "user", content: "hello again" }]);
  } finally {
    await server.close();
  }
});

test("distinguishes missing Ollama usage from explicit zero across both protocols and transports", async () => {
  let counters: Record<string, number> = {};
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      response.writeHead(200, {
        "content-type": body.stream ? "application/x-ndjson" : "application/json",
      });
      const payload = {
        model: "served-fixture",
        message: { role: "assistant", content: "ok" },
        done: true,
        ...counters,
      };
      response.end(`${JSON.stringify(payload)}\n`);
    });
  });
  try {
    const provider = createOllamaProvider({ baseUrl: server.origin, model: "fixture" });
    for (const reported of [{}, { eval_count: 0 }, { prompt_eval_count: 0, eval_count: 0 }]) {
      counters = { ...reported } as Record<string, number>;
      for (const protocol of ["chat-completions", "responses"] as const) {
        for (const stream of [true, false]) {
          const receipts: ProviderExecutionReceipt[] = [];
          const result = await provider.execute({
            protocol,
            virtualModelId: "tidu",
            body:
              protocol === "responses"
                ? { input: "test", stream }
                : { messages: [{ role: "user", content: "test" }], stream },
            onExecutionReceipt: (receipt) => receipts.push(receipt),
          });
          const wire =
            result.kind === "json"
              ? JSON.stringify(result.body)
              : await new Response(result.stream).text();
          assert.match(wire, /ok/u);
          assert.equal(wire.includes('"total_tokens":0'), "prompt_eval_count" in counters);
          assert.equal(wire.includes('"usage":'), "prompt_eval_count" in counters);
          assert.doesNotMatch(wire, /served-fixture/u);
          assert.equal(receipts[0]?.model, "served-fixture");
          assert.equal(
            receipts[0]?.usage?.totalTokens ?? null,
            "prompt_eval_count" in counters ? 0 : null,
          );
        }
      }
    }
  } finally {
    await server.close();
  }
});

test("normalizes Ollama function calls and tool-result continuation messages", async () => {
  let receivedBody: Record<string, unknown> = {};
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      receivedBody = body;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          done: true,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call-next",
                function: { name: "lookup", arguments: { city: "Beijing" } },
              },
            ],
          },
        }),
      );
    });
  });

  try {
    const provider = createOllamaProvider({
      baseUrl: server.origin,
      model: "qwen-test",
    });
    const result = await provider.execute({
      protocol: "chat-completions",
      body: {
        model: "ai-tidu9-config",
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-previous",
                type: "function",
                function: { name: "lookup", arguments: '{"city":"Shanghai"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call-previous", content: "sunny" },
        ],
        tools: [
          {
            type: "function",
            function: { name: "lookup", parameters: { type: "object" } },
          },
        ],
      },
      virtualModelId: "ai-tidu9-config",
    });

    assert.equal(result.kind, "json");
    if (result.kind !== "json") {
      throw new Error("Expected a JSON provider result.");
    }
    const resultBody = result.body as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: null;
          tool_calls: Array<{ function: { arguments: string } }>;
        };
      }>;
    };
    assert.equal(resultBody.choices[0]?.finish_reason, "tool_calls");
    assert.equal(resultBody.choices[0]?.message.content, null);
    assert.equal(
      resultBody.choices[0]?.message.tool_calls[0]?.function.arguments,
      '{"city":"Beijing"}',
    );
    assert.equal(Array.isArray(receivedBody.tools), true);
    const messages = receivedBody.messages as Array<Record<string, unknown>>;
    assert.equal((messages[1] as { tool_name?: string }).tool_name, "lookup");
  } finally {
    await server.close();
  }
});

test("streams OpenAI-compatible SSE while preserving the virtual model identity", async () => {
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      assert.equal(body.stream, true);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        'data: {"id":"chatcmpl-upstream","model":"served-model","choices":[{"delta":{"content":"hello"}}]}\n\n',
      );
      response.write(
        'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n',
      );
      response.end("data: [DONE]\n\n");
    });
  });

  try {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: `${server.origin}/v1`,
      model: "upstream-model",
    });
    const receipts: ProviderExecutionReceipt[] = [];
    const result = await provider.execute({
      protocol: "chat-completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      },
      virtualModelId: "ai-tidu9-config",
      onExecutionReceipt: (receipt) => receipts.push(receipt),
    });

    assert.equal(result.kind, "stream");
    if (result.kind !== "stream") {
      throw new Error("Expected a streaming provider result.");
    }
    const events = await new Response(result.stream).text();
    assert.match(events, /"model":"ai-tidu9-config"/u);
    assert.doesNotMatch(events, /served-model/u);
    assert.match(events, /data: \[DONE\]/u);
    assert.equal(receipts[0]?.model, "served-model");
    assert.deepEqual(receipts.at(-1)?.usage, { inputTokens: 7, outputTokens: 2, totalTokens: 9 });
  } finally {
    await server.close();
  }
});

test("streams Ollama text and function calls as Chat Completions SSE", async () => {
  let receivedBody: Record<string, unknown> = {};
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      receivedBody = body;
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(
        `${JSON.stringify({ message: { role: "assistant", content: "working" }, done: false })}\n`,
      );
      response.end(
        `${JSON.stringify({
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ function: { name: "lookup", arguments: { city: "Shanghai" } } }],
          },
          done: true,
          prompt_eval_count: 5,
          eval_count: 2,
        })}\n`,
      );
    });
  });

  try {
    const provider = createOllamaProvider({
      baseUrl: server.origin,
      model: "qwen-test",
    });
    const result = await provider.execute({
      protocol: "chat-completions",
      body: {
        model: "ai-tidu9-config",
        messages: [{ role: "user", content: "weather" }],
        stream: true,
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              parameters: {
                type: "object",
                properties: { city: { type: "string" } },
              },
            },
          },
        ],
      },
      virtualModelId: "ai-tidu9-config",
    });

    assert.equal(result.kind, "stream");
    if (result.kind !== "stream") {
      throw new Error("Expected a streaming provider result.");
    }
    const events = await new Response(result.stream).text();
    assert.equal(receivedBody.stream, true);
    assert.equal(Array.isArray(receivedBody.tools), true);
    assert.match(events, /chat\.completion\.chunk/u);
    assert.match(events, /"model":"ai-tidu9-config"/u);
    assert.match(events, /"name":"lookup"/u);
    assert.match(events, /"finish_reason":"tool_calls"/u);
    assert.match(events, /data: \[DONE\]/u);
  } finally {
    await server.close();
  }
});

test("forwards inline images advertised by Ollama and rejects unsupported image sources", async () => {
  let forwardedMessages: unknown;
  const server = await startTestServer((request, response) => {
    if (request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ model: "vision-fixture" }] }));
      return;
    }
    if (request.url === "/api/show") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ capabilities: ["completion", "vision"] }));
      return;
    }
    void readBody(request).then((body) => {
      forwardedMessages = body.messages;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: { content: "Image description" }, done: true }));
    });
  });
  try {
    const provider = createOllamaProvider({ baseUrl: server.origin, model: "vision-fixture" });
    assert.deepEqual((await provider.listModels?.())?.[0]?.capabilities, ["text", "vision"]);
    const encoded = "iVBORw0KGgo=";
    const content = [
      { type: "input_text", text: "Describe the sample." },
      { type: "input_image", image_url: `data:image/png;base64,${encoded}` },
    ];
    const result = await provider.execute({
      protocol: "responses",
      virtualModelId: "tidu",
      body: { input: [{ role: "user", content }] },
    });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(forwardedMessages, [
      { role: "user", content: "Describe the sample.", images: [encoded] },
    ]);
    const chatResult = await provider.execute({
      protocol: "chat-completions",
      virtualModelId: "tidu",
      body: {
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${encoded}` } },
            ],
          },
        ],
      },
    });
    assert.equal(chatResult.statusCode, 200);
    assert.deepEqual(forwardedMessages, [{ role: "user", content: "", images: [encoded] }]);
    forwardedMessages = undefined;
    const rejected = await provider.execute({
      protocol: "responses",
      virtualModelId: "tidu",
      body: {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: "https://example.com/image.png" }],
          },
        ],
      },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(forwardedMessages, undefined);
  } finally {
    await server.close();
  }
});

test("keeps incomplete or failed Ollama streams and tentative tool calls out of successful terminals", async () => {
  const encoder = new TextEncoder();
  for (const protocol of ["responses", "chat-completions"] as const) {
    for (const terminal of [
      undefined,
      { error: "Model stopped" },
      { done: true, done_reason: "length" },
    ]) {
      const partial = {
        message: {
          content: "Partial answer",
          tool_calls: [{ function: { name: "lookup", arguments: {} } }],
        },
        done: false,
      };
      const wire = [partial, ...(terminal === undefined ? [] : [terminal])]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join("");
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(wire));
          controller.close();
        },
      });
      const output = await readStreamText(
        createOllamaSseStream(source, { protocol, virtualModelId: "tidu" }),
      );
      assert.match(output, /Partial answer/u);
      assert.doesNotMatch(output, /response\.completed|"finish_reason":"stop"|lookup/u);
      if (protocol === "responses") {
        assert.match(
          output,
          terminal && "error" in terminal ? /response\.failed/u : /response\.incomplete/u,
        );
      } else {
        assert.match(
          output,
          terminal && "done_reason" in terminal
            ? /"finish_reason":"length"/u
            : /ollama_stream_failed/u,
        );
      }
    }
  }
});

test("rewrites the model in a multiline OpenAI SSE event", async () => {
  const source = new Response(
    'event: response.completed\ndata: {"response":\ndata: {"model":"upstream"}}\n\n',
  ).body;
  assert.ok(source);
  const output = await readStreamText(rewriteOpenAiSseStream(source, "tidu"));
  assert.equal(output, 'event: response.completed\ndata: {"response":{"model":"tidu"}}\n\n');
});

test("uses consistent Ollama terminal semantics for JSON and streamed length, empty and malformed results", async () => {
  const fixtures = [
    {
      native: { done: true, done_reason: "length", message: { content: "Partial" } },
      responses: /"status":"incomplete".*"max_output_tokens"/u,
      chat: /"finish_reason":"length"/u,
    },
    {
      native: { done: true, message: { content: "" } },
      responses: /"status":"incomplete".*"upstream_empty_output"/u,
      chat: /Ollama produced no output/u,
    },
    {
      native: { message: { content: "Partial" } },
      responses: /"status":"incomplete".*"upstream_stream_incomplete"/u,
      chat: /Ollama (?:stream )?ended before completion/u,
    },
    {
      native: { error: "" },
      responses: /Ollama returned an invalid error response/u,
      chat: /Ollama returned an invalid error response/u,
    },
  ];
  let nativeResult: Record<string, unknown> = {};
  const server = await startTestServer((request, response) => {
    void readBody(request).then((body) => {
      response.writeHead(200, {
        "content-type": body.stream ? "application/x-ndjson" : "application/json",
      });
      response.end(`${JSON.stringify(nativeResult)}\n`);
    });
  });
  try {
    const provider = createOllamaProvider({ baseUrl: server.origin, model: "fixture" });
    for (const fixture of fixtures) {
      nativeResult = fixture.native;
      for (const protocol of ["responses", "chat-completions"] as const) {
        for (const stream of [true, false]) {
          const result = await provider.execute({
            protocol,
            virtualModelId: "tidu",
            body:
              protocol === "responses"
                ? { input: "test", stream }
                : { messages: [{ role: "user", content: "test" }], stream },
          });
          const output =
            result.kind === "stream"
              ? await readStreamText(result.stream)
              : JSON.stringify(result.body);
          assert.match(output, protocol === "responses" ? fixture.responses : fixture.chat);
          assert.doesNotMatch(
            output,
            /response\.completed|"status":"completed"|"finish_reason":"stop"/u,
          );
        }
      }
    }
  } finally {
    await server.close();
  }
});

test("streams Ollama text as Responses events", async () => {
  const server = await startTestServer((request, response) => {
    void readBody(request).then(() => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end(
        `${JSON.stringify({
          message: { role: "assistant", content: "local response" },
          done: true,
          prompt_eval_count: 4,
          eval_count: 2,
        })}\n`,
      );
    });
  });

  try {
    const provider = createOllamaProvider({
      baseUrl: server.origin,
      model: "qwen-test",
    });
    const result = await provider.execute({
      protocol: "responses",
      body: { model: "ai-tidu9-config", input: "hello", stream: true },
      virtualModelId: "ai-tidu9-config",
    });
    assert.equal(result.kind, "stream");
    if (result.kind !== "stream") {
      throw new Error("Expected a streaming provider result.");
    }
    const events = await new Response(result.stream).text();
    assert.match(events, /event: response\.created/u);
    assert.match(events, /event: response\.output_text\.delta/u);
    assert.match(events, /event: response\.completed/u);
    assert.match(events, /"model":"ai-tidu9-config"/u);
  } finally {
    await server.close();
  }
});

test("creates providers from minimal environment configuration", () => {
  const ollama = createProviderFromEnvironment({
    TIDU_PROVIDER: "ollama",
    TIDU_PROVIDER_MODEL: "qwen-test",
  });
  assert.deepEqual(ollama?.descriptor, { type: "ollama", model: "qwen-test" });

  const compatible = createProviderFromEnvironment({
    TIDU_PROVIDER: "openai-compatible",
    TIDU_PROVIDER_MODEL: "gpt-test",
    TIDU_PROVIDER_API_KEY: "runtime-only-secret",
  });
  assert.deepEqual(compatible?.descriptor, {
    type: "openai-compatible",
    model: "gpt-test",
  });
  assert.equal(createProviderFromEnvironment({}), undefined);
});

test("discovers installed models from a running Ollama service", async () => {
  const server = await startTestServer((request, response) => {
    assert.equal(request.url, "/api/tags");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        models: [
          { name: "qwen3:30b", model: "qwen3:30b" },
          { name: "qwen2.5-coder:1.5b-base" },
          { model: "qwen3:30b" },
        ],
      }),
    );
  });

  try {
    assert.deepEqual(await discoverOllamaModels({ baseUrl: server.origin }), [
      "qwen3:30b",
      "qwen2.5-coder:1.5b-base",
    ]);
  } finally {
    await server.close();
  }
});

test("publishes only Ollama capabilities routable through the adapter", async () => {
  const server = await startTestServer((request, response) => {
    if (request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          models: [{ model: "qwen-vision" }, { model: "qwen-tools" }],
        }),
      );
      return;
    }
    assert.equal(request.url, "/api/show");
    void readBody(request).then((body) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          capabilities:
            body.model === "qwen-vision"
              ? ["completion", "vision", "thinking"]
              : ["completion", "tools"],
        }),
      );
    });
  });

  try {
    const provider = createOllamaProvider({
      baseUrl: server.origin,
      model: "qwen-vision",
    });
    assert.deepEqual(await provider.listModels?.(), [
      {
        id: "qwen-vision",
        name: "qwen-vision",
        capabilities: ["text", "vision"],
        capabilitySource: "effective-route",
      },
      {
        id: "qwen-tools",
        name: "qwen-tools",
        capabilities: ["text", "tool-use"],
        capabilitySource: "effective-route",
      },
    ]);
  } finally {
    await server.close();
  }
});

test("rejects unsafe or incomplete provider environment configuration", () => {
  assert.throws(
    () => createProviderFromEnvironment({ TIDU_PROVIDER: "ollama" }),
    (error) => error instanceof TiduError && error.code === "CONFIGURATION_INVALID",
  );
  assert.throws(
    () =>
      createProviderFromEnvironment({
        TIDU_PROVIDER: "openai-compatible",
        TIDU_PROVIDER_MODEL: "gpt-test",
        TIDU_PROVIDER_BASE_URL: "http://models.example.com/v1",
      }),
    (error) => error instanceof TiduError && error.code === "CONFIGURATION_INVALID",
  );
});
