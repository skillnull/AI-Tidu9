import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createOpenAiCompatibleProvider } from "../providers/index.js";
import { createTeamAgent, createTeamPlanner, readSqliteSettings, type TeamTask } from "./agent.js";
import { createTeamHttpServer, readActors } from "./server.js";

const execute = promisify(execFile);
const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
};

test("server plans, replans, resumes durable receipts, and requires independent verification", async (context) => {
  const location = mkdtempSync(join(tmpdir(), "team-test-"));
  context.after(() => rmSync(location, { recursive: true, force: true }));
  const databasePath = join(location, "team.sqlite");
  const transcripts: string[] = [];
  let upstreamAvailable = true;
  let clarificationNeeded = false;
  const upstream = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    let body = "";
    for await (const chunk of request) body += chunk;
    transcripts.push(body);
    response.writeHead(upstreamAvailable ? 200 : 503, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify(
                clarificationNeeded
                  ? { blocked: true, summary: "Clarify the target browser." }
                  : {
                      instruction: `Check the requested browser behavior (decision ${transcripts.length}).`,
                      summary: `Decision ${transcripts.length}`,
                    },
              ),
            },
          },
        ],
      }),
    );
  });
  const baseUrl = await listen(upstream);
  context.after(() => upstream.close());
  const plan = createTeamPlanner(
    createOpenAiCompatibleProvider({ baseUrl, model: "fixture", redirect: "error" }),
  );
  const memberToken = randomBytes(32).toString("hex");
  const verifierToken = randomBytes(32).toString("hex");
  const otherToken = randomBytes(32).toString("hex");
  const actors = readActors([
    { id: "member", role: "member", token: memberToken },
    { id: "verifier", role: "verifier", token: verifierToken },
    { id: "other", role: "member", token: otherToken },
  ]);
  let database = new DatabaseSync(databasePath);
  const createServerForVersion = (version: string) =>
    createTeamHttpServer(
      createTeamAgent(
        database,
        { project: "sample", version, rules: "Run the browser checks." },
        plan,
      ),
      actors,
    );
  let server = createServerForVersion("first");
  let origin = await listen(server);
  context.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close();
  });
  const request = (path: string, token: string, body?: Record<string, unknown>) =>
    fetch(`${origin}/v1/team${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const taskResponse = async (reply: Response): Promise<TeamTask> => {
    assert.equal(reply.status, 200, await reply.clone().text());
    return reply.json();
  };
  const requestId = randomUUID();
  const client = fileURLToPath(new URL("../../../tidu-anpa/src/cli.ts", import.meta.url));
  const started = await execute(
    process.execPath,
    ["--import", "tsx", client, "run", "Improve browser feedback", requestId],
    {
      env: {
        PATH: process.env.PATH,
        AI_NATIVE_URL: origin,
        AI_NATIVE_TOKEN: memberToken,
        AI_NATIVE_PROJECT: "sample",
      },
    },
  );
  const task = JSON.parse(started.stdout) as TeamTask;
  assert.equal(task.id, requestId);
  assert.equal(task.policy.version, "first");
  assert.equal(task.status, "waiting_local");
  assert.equal((await request(`/tasks/${task.id}`, otherToken)).status, 404);
  assert.equal((await request(`/tasks/${task.id}`, "invalid")).status, 401);
  assert.equal(
    (await request("/tasks", memberToken, { project: "other", requestId, goal: task.goal })).status,
    404,
  );
  assert.equal(
    (await request("/tasks", memberToken, { project: "sample", requestId, goal: "Different goal" }))
      .status,
    409,
  );

  const path = `/tasks/${task.id}`;
  const failure = {
    stepId: task.step?.id,
    passed: false,
    summary: "The browser check failed on an empty input.",
  };
  upstreamAvailable = false;
  const paused = await taskResponse(await request(`${path}/report`, memberToken, failure));
  assert.equal(paused.status, "planning");
  assert.equal(paused.step, undefined);
  assert.equal(paused.trace.filter((entry) => entry.type === "reported").length, 1);
  assert.equal(paused.trace.at(-1)?.outcome, "fail");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  database.close();
  database = new DatabaseSync(databasePath);
  server = createServerForVersion("second");
  origin = await listen(server);
  upstreamAvailable = true;

  const replanned = await taskResponse(await request(`${path}/resume`, memberToken, {}));
  assert.equal(replanned.policy.version, "first");
  assert.notEqual(replanned.step?.id, task.step?.id);
  assert.equal(replanned.trace.at(-1)?.type, "replanned");
  assert.match(transcripts.at(-1) ?? "", /failed on an empty input/u);
  assert.equal(
    (await taskResponse(await request(`${path}/report`, memberToken, failure))).step?.id,
    replanned.step?.id,
  );
  assert.equal(
    (await request(`${path}/report`, memberToken, { ...failure, summary: "Changed replay" }))
      .status,
    409,
  );
  const checking = await taskResponse(
    await request(`${path}/report`, memberToken, {
      stepId: replanned.step?.id,
      passed: true,
      summary: "Handled empty input.",
    }),
  );
  assert.equal(checking.step?.kind, "check");
  const revision = randomBytes(20).toString("hex");
  const checked = await taskResponse(
    await request(`${path}/report`, memberToken, {
      stepId: checking.step?.id,
      passed: true,
      summary: "Local browser check passed.",
      revision,
    }),
  );
  assert.equal(checked.status, "waiting_verification");
  const verification = { revision, passed: true, summary: "Independent browser check passed." };
  assert.equal((await request(`${path}/verify`, memberToken, verification)).status, 403);
  assert.equal(
    (
      await request(`${path}/verify`, verifierToken, {
        ...verification,
        revision: randomBytes(20).toString("hex"),
      })
    ).status,
    409,
  );
  const completed = await taskResponse(
    await request(`${path}/verify`, verifierToken, verification),
  );
  assert.equal(completed.status, "completed");
  assert.equal(completed.trace.at(-1)?.subject, revision);
  assert.deepEqual(
    await taskResponse(await request(`${path}/verify`, verifierToken, verification)),
    completed,
  );
  const executor = join(location, "executor.cjs");
  writeFileSync(
    executor,
    `#!${process.execPath}\nconst assert = require("node:assert/strict");\nconst input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));\nassert.equal(process.env.AI_NATIVE_TOKEN, undefined);\nassert.equal(input.policy.version, "second");\nassert.ok(input.taskId && input.step.id);\nprocess.stdout.write(JSON.stringify({passed:true,summary:input.step.kind,revision:input.step.kind==="check"?${JSON.stringify(revision)}:undefined}));\n`,
    { mode: 0o700 },
  );
  const installedClient = process.env.TIDU_TEAM_TEST_CLIENT;
  const automated = await execute(
    installedClient ?? process.execPath,
    [...(installedClient ? [] : ["--import", "tsx", client]), "run", "Check automation"],
    {
      env: {
        PATH: process.env.PATH,
        AI_NATIVE_URL: origin,
        AI_NATIVE_TOKEN: memberToken,
        AI_NATIVE_PROJECT: "sample",
        AI_NATIVE_EXECUTOR: executor,
      },
    },
  );
  const automatedTask = JSON.parse(automated.stdout) as TeamTask;
  assert.equal(automatedTask.status, "waiting_verification");
  assert.equal(automatedTask.revision, revision);
  assert.deepEqual(
    automatedTask.trace.filter((entry) => entry.type === "reported").map((entry) => entry.summary),
    ["implement", "check"],
  );
  clarificationNeeded = true;
  const blocked = await taskResponse(
    await request("/tasks", memberToken, {
      project: "sample",
      requestId: randomUUID(),
      goal: "Check browser support",
    }),
  );
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.step, undefined);
  assert.equal(blocked.trace.at(-1)?.summary, "Clarify the target browser.");
});

test("startup rejects shared databases and duplicate credentials", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE unrelated (id TEXT)");
    assert.throws(
      () =>
        createTeamAgent(
          database,
          { project: "sample", version: "first", rules: "Check it." },
          async () => ({ instruction: "Check it.", summary: "Check" }),
        ),
      /dedicated database/u,
    );
    const token = randomBytes(32).toString("hex");
    assert.throws(
      () =>
        readActors([
          { id: "member", role: "member", token },
          { id: "verifier", role: "verifier", token },
        ]),
      /duplicate/u,
    );
  } finally {
    database.close();
  }
});

test("client proposals, replans and verification share one durable trace without a server model", async (context) => {
  const location = mkdtempSync(join(tmpdir(), "personal-agent-planning-"));
  const databasePath = join(location, "trace.sqlite");
  const policy = { project: "sample", version: "first", rules: "Check changed behavior." };
  const member = { id: "member", role: "member" } as const;
  const verifier = { id: "verifier", role: "verifier" } as const;
  let database = new DatabaseSync(databasePath);
  context.after(() => {
    database.close();
    rmSync(location, { recursive: true, force: true });
  });
  const settings = readSqliteSettings({
    busyTimeoutMs: 1234,
    journalMode: "wal",
    synchronous: "extra",
    walAutoCheckpointPages: 25,
    pageSizeBytes: 8192,
    cacheKiB: 128,
    journalSizeLimitBytes: 32768,
    tempStore: "memory",
    secureDelete: true,
  });
  let agent = createTeamAgent(database, policy, undefined, settings);
  const expected = {
    busy_timeout: 1234,
    journal_mode: "wal",
    synchronous: 3,
    wal_autocheckpoint: 25,
    page_size: 8192,
    cache_size: -128,
    journal_size_limit: 32768,
    temp_store: 2,
    secure_delete: 1,
  };
  for (const [pragma, value] of Object.entries(expected)) {
    assert.deepEqual(Object.values(database.prepare(`PRAGMA ${pragma}`).get() ?? {}), [value]);
  }
  const requestId = randomUUID();
  const task = await agent.start(member, { project: "sample", requestId, goal: "Check page" });
  const first = task.planning;
  assert.equal(task.status, "planning");
  assert.ok(first);
  const proposal = {
    planningId: first.id,
    summary: "Inspect the page",
    instruction: "Update the page.",
  };
  await assert.rejects(agent.propose(verifier, requestId, proposal), /member_required/u);
  const implementation = await agent.propose(member, requestId, proposal);
  assert.equal(implementation.step?.kind, "implement");
  assert.deepEqual(await agent.propose(member, requestId, proposal), implementation);
  await assert.rejects(
    agent.propose(member, requestId, { ...proposal, summary: "Changed" }),
    /stale_plan/u,
  );
  const replanning = await agent.report(member, requestId, {
    stepId: implementation.step?.id,
    passed: false,
    summary: "Empty state still fails.",
  });
  assert.equal(replanning.planning?.observation, "Empty state still fails.");
  database.close();
  database = new DatabaseSync(databasePath);
  assert.throws(
    () => createTeamAgent(database, policy, undefined, readSqliteSettings({ pageSizeBytes: 4096 })),
    /existing database/u,
  );
  agent = createTeamAgent(database, { ...policy, version: "second" }, undefined, settings);
  const resumed = await agent.resume(member, requestId);
  assert.deepEqual(resumed, replanning);
  assert.ok(resumed.planning);
  const repaired = await agent.propose(member, requestId, {
    ...proposal,
    planningId: resumed.planning.id,
  });
  assert.equal(repaired.trace.at(-1)?.type, "replanned");
  const check = await agent.report(member, requestId, {
    stepId: repaired.step?.id,
    passed: true,
    summary: "Updated.",
  });
  assert.ok(check.planning);
  const checking = await agent.propose(member, requestId, {
    ...proposal,
    planningId: check.planning.id,
  });
  assert.equal(checking.step?.kind, "check");
  const revision = randomBytes(20).toString("hex");
  const checked = await agent.report(member, requestId, {
    stepId: checking.step?.id,
    passed: true,
    revision,
    summary: "Passed.",
  });
  assert.equal(checked.status, "waiting_verification");
  const receipt = { revision, passed: true, summary: "Independently checked." };
  await assert.rejects(agent.verify(member, requestId, receipt), /verifier_required/u);
  const completed = await agent.verify(verifier, requestId, receipt);
  assert.equal(completed.status, "completed");
  assert.deepEqual(
    completed.trace.map((entry) => [entry.type, entry.actor]),
    [
      ["opened", "member"],
      ["planned", "member"],
      ["reported", "member"],
      ["replanned", "member"],
      ["reported", "member"],
      ["planned", "member"],
      ["reported", "member"],
      ["verified", "verifier"],
    ],
  );
  assert.throws(() => readSqliteSettings({ pageSizeBytes: 4097 }), /power of two/u);
  assert.throws(() => readSqliteSettings({ walAutoCheckpointPages: 10 }), /require WAL/u);
  assert.throws(() => readSqliteSettings({ synchronous: "off" }), /synchronization/u);
  assert.throws(() => readSqliteSettings({ typo: true }), /Unsupported/u);
});
