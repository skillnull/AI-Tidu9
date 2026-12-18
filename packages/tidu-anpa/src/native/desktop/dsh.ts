import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { desktopInstructions, desktopTools } from "./mcp-tools.js";

export const name = "anpa-desktop";
export const inject = ["tools", "agents"];
const protocolVersion = "2025-06-18";
type DesktopTool = (typeof desktopTools)[number];
type Execution = { agent?: object; signal: AbortSignal };
type Definition = {
  name: string;
  description: string;
  parameters: object;
  output: {
    schema: { type: "string" };
    render(args: unknown, value: string): { type: "text"; text: string }[];
  };
  isConcurrencySafe(): boolean;
  execute(args: unknown, exec: Execution): Promise<string>;
};
type Context = {
  tools: { register(definition: Definition): () => void; schemas(): { name: string }[] };
  agents: { roots(): object[] };
};
type Connection = {
  /** Loopback-only HTTP transport, never included in model output. */
  url: string;
  /** Dedicated bridge credential from the operator-selected file. */
  token: string;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function connection(path: string): Promise<Connection> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 4096
    )
      throw new Error("Invalid desktop bridge permissions.");
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== info.size) throw new Error("Desktop bridge configuration changed.");
    const config: unknown = JSON.parse(bytes.toString("utf8", 0, bytesRead));
    if (
      !record(config) ||
      Object.keys(config).length !== 2 ||
      typeof config.url !== "string" ||
      !/^http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4}\/mcp$/u.test(config.url) ||
      typeof config.token !== "string" ||
      !/^[a-zA-Z0-9_-]{32,128}$/u.test(config.token)
    )
      throw new Error("Invalid desktop bridge configuration.");
    const endpoint = new URL(config.url);
    endpoint.hostname = "127.0.0.1";
    return { url: endpoint.href, token: config.token };
  } finally {
    await handle.close();
  }
}

// Tool errors are handled by the registry as failed calls. Do not return a successful tool value.
class Handoff extends Error {
  constructor(reason: string, executionUnknown = false) {
    super(
      JSON.stringify({
        hostFallback: {
          status: "continue_in_host",
          reason,
          retry: false,
          ...(executionUnknown ? { execution: "unknown" } : {}),
        },
      }),
    );
  }
}

async function request(bridge: Connection, signal: AbortSignal, method: string, params: object) {
  const notification = method === "notifications/initialized";
  const id = notification ? undefined : randomUUID();
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bridge.token}`,
      "content-type": "application/json",
      "mcp-protocol-version": protocolVersion,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    redirect: "error",
    signal,
  });
  if (notification && response.status === 202) return {};
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw new Handoff("authorization_denied");
    if (response.status === 429) throw new Handoff("anpa_limited");
    throw new Error("Desktop bridge request failed.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing desktop bridge response.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    // A 1 MiB snapshot is returned as both structured content and escaped JSON text.
    if (length > 4 * 1024 * 1024) {
      await reader.cancel();
      throw new Error("Desktop bridge response too large.");
    }
    chunks.push(part.value);
  }
  const reply: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (
    !record(reply) ||
    reply.jsonrpc !== "2.0" ||
    reply.id !== id ||
    reply.error ||
    !record(reply.result)
  )
    throw new Error("Invalid desktop bridge response.");
  return reply.result;
}

async function discover(bridge: Connection, signal: AbortSignal) {
  const accepted = await request(bridge, signal, "initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name, version: "1.0.0" },
  });
  if (accepted.protocolVersion !== protocolVersion)
    throw new Error("Unsupported desktop protocol.");
  await request(bridge, signal, "notifications/initialized", {});
  const { tools } = await request(bridge, signal, "tools/list", {});
  if (!Array.isArray(tools)) throw new Error("Missing desktop tools.");
  for (const tool of desktopTools) {
    const entries = tools.filter((entry) => record(entry) && entry.name === tool.name);
    if (entries.length !== 1 || !isDeepStrictEqual(entries[0]?.inputSchema, tool.inputSchema))
      throw new Error("Incompatible desktop tool.");
  }
}

/** Expose the same closed object schema, omitting length keywords unsupported by DSH. */
function parameters({ inputSchema }: DesktopTool) {
  const properties = Object.entries(inputSchema.properties).map(([key, { type, description }]) => [
    key,
    { type, description },
  ]);
  return { ...inputSchema, properties: Object.fromEntries(properties) };
}

export function apply(ctx: Context, config: { connectionFile: string }) {
  const path = config?.connectionFile;
  if (typeof path !== "string" || !isAbsolute(path)) return;
  const existing = new Set(ctx.tools.schemas().map((tool) => tool.name));
  let discovered: string | undefined;
  let snapshot:
    | { owner: object; bridge: string; application: string; refs: Set<string> }
    | undefined;
  let busy = false;

  async function execute(tool: DesktopTool, args: unknown, exec: Execution) {
    const { agent, signal } = exec;
    if (!agent || !ctx.agents.roots().includes(agent)) throw new Handoff("authorization_denied");
    if (!record(args) || busy || signal.aborted) throw new Handoff("anpa_rejected");
    busy = true;
    let submitted = false;
    try {
      const bridge = await connection(path);
      const identity = createHash("sha256").update(bridge.url).update(bridge.token).digest("hex");
      if (discovered !== identity) {
        await discover(bridge, AbortSignal.any([signal, AbortSignal.timeout(2500)]));
        discovered = identity;
      }
      if (signal.aborted || !ctx.agents.roots().includes(agent))
        throw new Handoff("authorization_denied");
      if (tool.operation === "route") {
        if (
          !snapshot ||
          snapshot.owner !== agent ||
          snapshot.bridge !== identity ||
          snapshot.application !== args.application ||
          typeof args.ref !== "string" ||
          !snapshot.refs.has(args.ref)
        )
          throw new Handoff("authorization_denied");
        snapshot = undefined;
      }
      if (tool.operation === "desktop-snapshot") snapshot = undefined;
      submitted =
        tool.operation === "route" ||
        (tool.operation === "desktop-snapshot" && args.activate === true);
      const response = await request(
        bridge,
        AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        "tools/call",
        { name: tool.name, arguments: args },
      );
      const value = response.structuredContent;
      if (!record(value)) throw new Handoff("anpa_unavailable", submitted);
      const handoff = value.hostFallback;
      if (response.isError || handoff) {
        if (record(handoff) && handoff.status === "continue_in_host") {
          if (
            typeof handoff.reason === "string" &&
            /^(?:anpa_rejected|anpa_limited|authorization_denied|authorization_required|unverified_result)$/u.test(
              handoff.reason,
            )
          )
            throw new Handoff(handoff.reason, handoff.execution === "unknown");
        }
        throw new Handoff("anpa_unavailable", submitted);
      }
      if (tool.operation === "desktop-snapshot") {
        if (!Array.isArray(value.controls) || typeof args.application !== "string")
          throw new Handoff("anpa_unavailable", submitted);
        const refs = value.controls.flatMap((item) =>
          record(item) && typeof item.ref === "string" ? [item.ref] : [],
        );
        snapshot = {
          owner: agent,
          bridge: identity,
          application: args.application,
          refs: new Set(refs),
        };
      } else if (tool.operation === "route") {
        if (
          value.status !== "tool_executed" ||
          !record(value.outputs) ||
          value.outputs.actions !== 1 ||
          value.outputs.verified !== true
        ) {
          throw new Handoff("unverified_result", true);
        }
        return JSON.stringify({ status: value.status, outputs: { actions: 1, verified: true } });
      } else if (!Array.isArray(value.capabilities)) throw new Handoff("anpa_unavailable");
      return JSON.stringify(value);
    } catch (error) {
      discovered = undefined;
      throw error instanceof Handoff ? error : new Handoff("anpa_unavailable", submitted);
    } finally {
      busy = false;
    }
  }

  for (const tool of desktopTools) {
    if (existing.has(tool.name)) continue;
    ctx.tools.register({
      name: tool.name,
      description:
        tool.operation === "desktop-capabilities"
          ? `${tool.description} ${desktopInstructions}`
          : tool.description,
      parameters: parameters(tool),
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
      },
      isConcurrencySafe: () => false,
      execute: (args, exec) => execute(tool, args, exec),
    });
  }
}
