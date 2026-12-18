import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { required } from "../client.js";
import { packageCommand } from "../deployment.js";
import { createNativeMcpHandler, nativeMcpProtocols } from "./mcp.js";

const host = "127.0.0.1";
const path = "/mcp";
const maxBytes = 32_768;
const hash = (value: string) => createHash("sha256").update(value).digest();

const respond = (response: ServerResponse, status: number, message?: unknown) => {
  response.statusCode = status;
  response.setHeader("Cache-Control", "no-store");
  if (message !== undefined) response.setHeader("Content-Type", "application/json");
  response.end(message === undefined ? undefined : JSON.stringify(message));
};

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) return;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size).toString("utf8");
};

export const serveNativeMcpHttp = async (
  endpoint: string | undefined,
  version: string,
  managed: boolean,
  port: number,
  exposeLibrary = false,
  exposeDesktop = false,
) => {
  const token = required(process.env.ANPA_MCP_TOKEN, "ANPA_MCP_TOKEN");
  const backendToken = required(process.env.ANPA_TOKEN, "ANPA_TOKEN");
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(token) || token === backendToken)
    throw new Error("ANPA_MCP_TOKEN must be a separate random token (32–128 URL-safe characters).");
  const expected = hash(`Bearer ${token}`);
  const handle = createNativeMcpHandler(
    endpoint,
    version,
    managed,
    true,
    exposeLibrary,
    exposeDesktop,
  );
  const route = async (request: IncomingMessage, response: ServerResponse) => {
    const bound = request.socket.localPort;
    if (
      request.headers.origin !== undefined ||
      ![`${host}:${bound}`, `localhost:${bound}`].includes(request.headers.host ?? "")
    )
      return respond(response, 403);
    if (request.url !== path) return respond(response, 404);
    if (!timingSafeEqual(expected, hash(request.headers.authorization ?? ""))) {
      response.setHeader("WWW-Authenticate", `Bearer realm="${packageCommand}"`);
      return respond(response, 401);
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      return respond(response, 405);
    }
    const protocol = request.headers["mcp-protocol-version"] ?? "2025-03-26";
    if (typeof protocol !== "string" || !nativeMcpProtocols.includes(protocol))
      return respond(response, 400);
    if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return respond(response, 415);
    if (Number(request.headers["content-length"]) > maxBytes) {
      response.setHeader("Connection", "close");
      return respond(response, 413);
    }
    const body = await readBody(request);
    if (body === undefined) {
      response.setHeader("Connection", "close");
      return respond(response, 413);
    }
    const message = await handle(body);
    return message ? respond(response, 200, message) : respond(response, 202);
  };
  const server = createServer(
    { headersTimeout: 4_000, requestTimeout: 5_000, connectionsCheckingInterval: 1_000 },
    (request, response) => {
      void route(request, response).catch(() => {
        if (!response.destroyed && !response.writableEnded) respond(response, 500);
      });
    },
  );
  server.maxConnections = 64;
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind the ANPA MCP port.");
  return { url: `http://${host}:${address.port}${path}` };
};
