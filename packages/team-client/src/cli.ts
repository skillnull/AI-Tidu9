#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { connect, createClient, record, required, taskPath } from "./client.js";
import { serveMcp } from "./mcp.js";

const execute = promisify(execFile);

const output = (result: unknown) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

const drive = async (client: ReturnType<typeof createClient>, initial: Record<string, unknown>) => {
  let task = initial;
  const executor = process.env.AI_NATIVE_EXECUTOR;
  if (!executor) return task;
  if (!isAbsolute(executor))
    throw new Error("AI_NATIVE_EXECUTOR must be an approved absolute executable path.");
  const path = taskPath(task.id);
  const environment = { ...process.env };
  delete environment.AI_NATIVE_TOKEN;
  for (let iteration = 0; iteration < 8 && task.status === "waiting_local"; iteration += 1) {
    const step = record(task.step);
    const stepId = required(step.id, "step ID");
    const kind = required(step.kind, "step kind");
    if (!["implement", "check"].includes(kind)) throw new Error("Unsupported local step.");
    process.stderr.write(`Task ${String(task.id)}: ${kind} (${stepId})\n`);
    let report: Record<string, unknown>;
    try {
      const execution = execute(executor, [], {
        cwd: process.cwd(),
        env: environment,
        timeout: 120_000,
        maxBuffer: 16_384,
      });
      execution.child.stdin?.on("error", () => {});
      execution.child.stdin?.end(
        JSON.stringify({ taskId: task.id, goal: task.goal, policy: task.policy, step }),
      );
      const result = await execution;
      report = record(JSON.parse(result.stdout));
    } catch {
      throw new Error(
        "Executor stopped without a usable receipt. Inspect local effects before resuming.",
      );
    }
    task = await client(`${path}/report`, {
      stepId,
      passed: report.passed,
      summary: report.summary,
      revision: report.revision,
    });
  }
  return task;
};

const outcome = (value: string | undefined) => {
  if (value === "pass") return true;
  if (value === "fail") return false;
  throw new Error("Outcome must be pass or fail.");
};

const main = async () => {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || ["--help", "help"].includes(command)) {
    process.stdout.write(
      "Usage: tidu-team-client connect | run <goal> [request-id] | status <task-id> | resume <task-id> | report <task-id> <step-id> <pass|fail> <summary> [revision] | verify <task-id> <revision> <pass|fail> <summary> | mcp\n",
    );
    return;
  }
  const client = createClient(
    required(process.env.AI_NATIVE_URL, "AI_NATIVE_URL"),
    required(process.env.AI_NATIVE_TOKEN, "AI_NATIVE_TOKEN"),
  );
  if (command === "mcp") {
    await serveMcp(client);
    return;
  }
  const profile = await connect(client);
  if (command === "connect") {
    output(profile);
  } else if (command === "run") {
    const { project } = profile;
    const goal = required(args[0], "goal");
    const requestId = args[1] ?? randomUUID();
    taskPath(requestId);
    process.stderr.write(`Task ${requestId}\n`);
    const task = await client("/tasks", { project, goal, requestId });
    output(await drive(client, task));
  } else if (command === "status") {
    output(await client(taskPath(args[0])));
  } else if (command === "resume") {
    output(await drive(client, await client(`${taskPath(args[0])}/resume`, {})));
  } else if (command === "report") {
    output(
      await client(`${taskPath(args[0])}/report`, {
        stepId: required(args[1], "step ID"),
        passed: outcome(args[2]),
        summary: required(args[3], "summary"),
        revision: args[4],
      }),
    );
  } else if (command === "verify") {
    output(
      await client(`${taskPath(args[0])}/verify`, {
        revision: required(args[1], "revision"),
        passed: outcome(args[2]),
        summary: required(args[3], "summary"),
      }),
    );
  } else {
    throw new Error("Unknown command. Run tidu-team-client --help.");
  }
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Request failed."}\n`);
  process.exitCode = 1;
});
