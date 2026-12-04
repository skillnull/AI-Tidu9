#!/usr/bin/env node
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createOpenAiCompatibleProvider } from "../providers/index.js";
import {
  asRecord,
  createTeamAgent,
  createTeamPlanner,
  readPolicy,
  readSqliteSettings,
  TeamError,
  text,
} from "./agent.js";

const digest = (value: string) => createHash("sha256").update(value).digest();
const MAX_BODY_BYTES = 16_384;

export const readActors = (input: unknown) => {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) {
    throw new Error("Configure a nonempty team credential list.");
  }
  const ids = new Set<string>();
  const tokens = new Set<string>();
  return input.map((item): { id: string; role: "member" | "verifier"; digest: Buffer } => {
    const actor = asRecord(item);
    const id = text(actor.id, 80);
    const role = actor.role;
    const token = text(actor.token, 256);
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(id) ||
      id === "agent" ||
      (role !== "member" && role !== "verifier") ||
      !/^[\w.-]{32,256}$/u.test(token) ||
      ids.has(id) ||
      tokens.has(token)
    ) {
      throw new Error("Invalid or duplicate team identity or credential.");
    }
    ids.add(id);
    tokens.add(token);
    return { id, role, digest: digest(token) };
  });
};

const readJson = async (request: IncomingMessage) => {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new TeamError(415, "json_required");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new TeamError(413, "request_too_large");
    chunks.push(bytes);
  }
  try {
    return asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new TeamError(400, "invalid_json");
  }
};

export const createTeamHttpServer = (
  agent: ReturnType<typeof createTeamAgent>,
  actors: ReturnType<typeof readActors>,
) =>
  createServer({ requestTimeout: 15_000, headersTimeout: 8000 }, async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      response.end(JSON.stringify(body));
    };
    try {
      const path = request.url ?? "";
      if (request.method === "GET" && path === "/health") {
        send(200, { status: "ok" });
        return;
      }
      const token = /^Bearer ([\w.-]{32,256})$/u.exec(request.headers.authorization ?? "")?.[1];
      const presented = token === undefined ? undefined : digest(token);
      const actor =
        presented === undefined
          ? undefined
          : actors.find((item) => timingSafeEqual(item.digest, presented));
      if (actor === undefined) throw new TeamError(401, "unauthorized");
      if (request.method === "GET" && path === "/v1/team") {
        send(200, { protocol: 1, project: agent.project, role: actor.role });
        return;
      }
      if (request.method === "POST" && path === "/v1/team/tasks") {
        send(200, await agent.start(actor, await readJson(request)));
        return;
      }
      const match = /^\/v1\/team\/tasks\/([a-f0-9-]{36})(?:\/(plan|report|verify|resume))?$/u.exec(
        path,
      );
      const taskId = match?.[1];
      if (taskId === undefined) throw new TeamError(404, "not_found");
      const action = match?.[2];
      if (request.method === "GET" && action === undefined) {
        send(200, agent.status(actor, taskId));
      } else if (request.method === "POST" && action === "plan") {
        send(200, await agent.propose(actor, taskId, await readJson(request)));
      } else if (request.method === "POST" && action === "report") {
        send(200, await agent.report(actor, taskId, await readJson(request)));
      } else if (request.method === "POST" && action === "verify") {
        send(200, await agent.verify(actor, taskId, await readJson(request)));
      } else if (request.method === "POST" && action === "resume") {
        await readJson(request);
        send(200, await agent.resume(actor, taskId));
      } else {
        throw new TeamError(404, "not_found");
      }
    } catch (error) {
      const fault = error instanceof TeamError ? error : new TeamError(500, "server_error");
      send(fault.status, { error: fault.code });
    }
  });

const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name}.`);
  return value;
};

const configuredPlanner = () => {
  if (!process.env.TIDU_TEAM_MODEL_URL && !process.env.TIDU_TEAM_MODEL) return undefined;
  const providerUrl = new URL(required("TIDU_TEAM_MODEL_URL"));
  if (
    providerUrl.protocol !== "https:" &&
    !(
      providerUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(providerUrl.hostname)
    )
  ) {
    throw new Error("Model endpoint must use HTTPS or loopback HTTP.");
  }
  return createTeamPlanner(
    createOpenAiCompatibleProvider({
      baseUrl: providerUrl.href,
      model: required("TIDU_TEAM_MODEL"),
      apiKey: process.env.TIDU_TEAM_MODEL_KEY,
      redirect: "error",
    }),
  );
};

const readConfiguration = () => {
  const config = asRecord(JSON.parse(readFileSync(required("TIDU_TEAM_CONFIG"), "utf8")));
  const actors = readActors(config.actors);
  const policy = readPolicy(config.policy);
  const storage = config.storage === undefined ? {} : asRecord(config.storage);
  const databasePath = process.env.TIDU_TEAM_DATABASE?.trim() || text(storage.path, 4096);
  const sqlite = readSqliteSettings(storage.sqlite);
  if (!isAbsolute(databasePath)) throw new Error("Use a dedicated absolute database path.");
  const port = Number(process.env.TIDU_TEAM_PORT ?? "9650");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid service port.");
  const host = process.env.TIDU_TEAM_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "0.0.0.0") throw new Error("Invalid service host.");
  return { actors, policy, databasePath, sqlite, port, host, plan: configuredPlanner() };
};

const startServer = async () => {
  const { actors, policy, databasePath, sqlite, port, host, plan } = readConfiguration();
  if (process.argv[2] === "--check-config") {
    process.stdout.write("Team agent configuration valid.\n");
    return;
  }
  closeSync(openSync(databasePath, "a", 0o600));
  const database = new DatabaseSync(databasePath);
  const server = createTeamHttpServer(createTeamAgent(database, policy, plan, sqlite), actors);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  process.stderr.write(`Team agent listening on ${host}:${port}\n`);
  const stop = () => server.close(() => database.close());
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  startServer().catch(() => {
    process.stderr.write(
      "Team agent failed to start. Check its configuration, database, listen address and optional model settings.\n",
    );
    process.exitCode = 1;
  });
}
