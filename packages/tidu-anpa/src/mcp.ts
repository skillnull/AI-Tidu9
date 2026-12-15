import { randomUUID } from "node:crypto";
import { connect, type createClient, record, required, taskPath } from "./client.js";
import { defaultPackageCommand, packageCommand } from "./deployment.js";

const string = { type: "string" };
const boolean = { type: "boolean" };
const schema = (properties: Record<string, object>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const tools = [
  {
    name: "team_start",
    description: "Submit a goal once to the team agent. Use a stable requestId when retrying.",
    inputSchema: schema({ goal: string, requestId: string }, ["goal"]),
  },
  {
    name: "team_status",
    description: "Read the current task, trace and pending instruction without advancing it.",
    inputSchema: schema({ taskId: string }, ["taskId"]),
  },
  {
    name: "team_resume",
    description: "Resume the same task and read its current planning request or execution step.",
    inputSchema: schema({ taskId: string }, ["taskId"]),
  },
  {
    name: "team_plan",
    description:
      "Propose one local step for a pending planning request. Use its exact planning ID. Set blocked=true instead of providing an instruction when clarification is required.",
    inputSchema: schema(
      {
        taskId: string,
        planningId: string,
        summary: string,
        instruction: string,
        blocked: boolean,
      },
      ["taskId", "planningId", "summary"],
    ),
  },
  {
    name: "team_report",
    description:
      "Report the observed result of a local step. Include the exact commit for a successful check. This is not independent verification.",
    inputSchema: schema(
      { taskId: string, stepId: string, passed: boolean, summary: string, revision: string },
      ["taskId", "stepId", "passed", "summary"],
    ),
  },
];

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const instructions =
  "The server agent controls task progression. If a result includes planning, use the pinned rules and observation to propose one step of the requested kind via team_plan. " +
  "Execute only an accepted step using the host's tools and permissions, then call team_report. " +
  "Stop if neither planning nor step is returned. Do not upload source, raw logs, or credentials.";

const callTool = async (
  client: ReturnType<typeof createClient>,
  project: string,
  payload: unknown,
) => {
  const params = record(payload);
  const input = record(params.arguments ?? {});
  if (params.name === "team_start") {
    const requestId = input.requestId ?? randomUUID();
    try {
      return await client("/tasks", { project, goal: input.goal, requestId });
    } catch (error) {
      if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/u.test(requestId)) throw error;
      throw new Error(
        `${error instanceof Error ? error.message : "Request failed."} Retry with requestId ${requestId}.`,
      );
    }
  }
  const path = taskPath(input.taskId);
  if (params.name === "team_status") return client(path);
  if (params.name === "team_resume") return client(`${path}/resume`, {});
  if (params.name === "team_plan") {
    return client(`${path}/plan`, {
      planningId: input.planningId,
      summary: input.summary,
      instruction: input.instruction,
      blocked: input.blocked,
    });
  }
  if (params.name === "team_report") {
    return client(`${path}/report`, {
      stepId: input.stepId,
      passed: input.passed,
      summary: input.summary,
      revision: input.revision,
    });
  }
  throw new Error("Unknown tool.");
};

export const serveMcp = async (
  client: ReturnType<typeof createClient>,
  version: string,
  expectedProject?: string,
) => {
  const serverInfo = {
    name: packageCommand === defaultPackageCommand ? "team-agent" : packageCommand,
    version,
  };
  let project: string | undefined;
  const write = (response: unknown) => process.stdout.write(`${JSON.stringify(response)}\n`);
  const handle = async (line: string) => {
    let id: unknown = null;
    try {
      const input = record(JSON.parse(line));
      if (input.jsonrpc !== "2.0" || typeof input.method !== "string")
        throw new Error("Invalid request.");
      if (input.id === undefined) return;
      if (typeof input.id !== "string" && typeof input.id !== "number")
        throw new Error("Invalid request ID.");
      id = input.id;
      let result: unknown;
      if (input.method === "initialize") {
        const version = required(record(input.params).protocolVersion, "protocol version");
        result = {
          protocolVersion: supportedVersions.includes(version) ? version : supportedVersions[0],
          capabilities: { tools: {} },
          serverInfo,
          instructions,
        };
      } else if (input.method === "ping") {
        result = {};
      } else if (input.method === "tools/list") {
        result = { tools };
      } else if (input.method === "tools/call") {
        try {
          project ??= (await connect(client, expectedProject)).project;
          const task = await callTool(client, project, input.params);
          result = { content: [{ type: "text", text: JSON.stringify(task) }] };
        } catch (error) {
          result = {
            isError: true,
            content: [
              { type: "text", text: error instanceof Error ? error.message : "Request failed." },
            ],
          };
        }
      } else {
        write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found." } });
        return;
      }
      write({ jsonrpc: "2.0", id, result });
    } catch {
      write({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request." } });
    }
  };

  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let offset = bytes.indexOf(10); offset !== -1; offset = bytes.indexOf(10, start)) {
      const slice = bytes.subarray(start, offset);
      if (pending.length + slice.length > 32_768) throw new Error("MCP frame exceeds 32 KiB.");
      const line = Buffer.concat([pending, slice]).toString("utf8").trim();
      pending = Buffer.alloc(0);
      start = offset + 1;
      if (line) await handle(line);
    }
    const tail = bytes.subarray(start);
    if (pending.length + tail.length > 32_768) throw new Error("MCP frame exceeds 32 KiB.");
    pending = Buffer.concat([pending, tail]);
  }
};
