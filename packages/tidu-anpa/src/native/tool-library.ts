import { opendir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { invokeToolAdapter } from "./execute.js";
import { readObject } from "./files.js";
import { checksum, digest, inputRecord, key, NativeRequestError } from "./plan.js";
import {
  checkToolFields,
  type ToolFieldType,
  type ToolReference,
  toolFields,
  toolId,
  toolIdentity,
  toolVersion,
} from "./tool-reference.js";

export const toolLibraryRoles = {
  "tool-list": "member",
  "tool-index": "member",
  "tool-resolve": "member",
  "tool-call": "member",
} as const;
export type ToolLibraryAction = keyof typeof toolLibraryRoles;

type Principal = { tenant: string; user: string; role: string };
type Manifest = ToolReference & {
  /** Purpose of the tool, for display and discovery. */
  description: string;
  /** Required fields received by the adapter. */
  inputs: Record<string, ToolFieldType>;
  /** Required fields returned by the adapter. */
  outputs: Record<string, ToolFieldType>;
};
type Position = { shard: number; toolOffset: number; versionOffset: number };
type Page = {
  /** Authorized tool versions visited on this page. */
  tools: Manifest[];
  /** Opaque position of the next entry to scan. */
  next?: string;
};

export type ToolCallObservation = {
  /** Authenticated tenant of the authorized version. */
  tenant: string;
  /** Authenticated member invoking this version. */
  username: string;
  /** Distinguishes tool executions from other measured operations. */
  kind: "tool";
  /** Logical tool identifier and exact version. */
  name: string;
  version: string;
  /** Service-side elapsed milliseconds after request routing. */
  elapsedMs: number;
  /** Terminal result of this call attempt. */
  status: 200 | 400 | 422 | 429;
};

const limits = {
  entryBytes: 32_768,
  directoryNames: 8192,
  scan: 128,
  page: 16,
  members: 256,
  shards: 256,
};
const indexHeader = { format: "anpa", schemaVersion: 1, kind: "tool-catalog" } as const;
const getShard = (id: string) => digest(id).slice(0, 2);
const unavailable = () => new NativeRequestError(404, "ANPA library tool is unavailable.");

const manifestOf = (input: Record<string, unknown>): Manifest => {
  const identity = toolIdentity(input);
  const { description } = input;
  if (typeof description !== "string" || !description.trim() || description.length > 500)
    throw new NativeRequestError(400, "Expected a tool description of up to 500 characters.");
  const inputs = toolFields(input.inputs);
  const outputs = toolFields(input.outputs);
  if (!Object.keys(outputs).length)
    throw new NativeRequestError(400, "An ANPA library tool must declare at least one output.");
  return { ...identity, description: description.trim(), inputs, outputs };
};

const encodeCursor = (tenant: string, position: Position) =>
  Buffer.from(JSON.stringify({ kind: "anpa-tools", tenant, ...position })).toString("base64url");

const isOffset = (value: unknown, maximum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;

const decodeCursor = (value: unknown, tenant: string): Position => {
  if (value === undefined) return { shard: 0, toolOffset: 0, versionOffset: 0 };
  const invalid = () => new NativeRequestError(400, "Invalid ANPA tool library cursor.");
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/u.test(value)) throw invalid();
  let cursor: Record<string, unknown>;
  try {
    cursor = inputRecord(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw invalid();
  }
  const { shard, toolOffset, versionOffset } = cursor;
  if (
    cursor.kind !== "anpa-tools" ||
    cursor.tenant !== tenant ||
    !isOffset(shard, limits.shards - 1) ||
    !isOffset(toolOffset, limits.directoryNames) ||
    !isOffset(versionOffset, limits.directoryNames)
  )
    throw invalid();
  const position = { shard, toolOffset, versionOffset };
  if (encodeCursor(tenant, position) !== value) throw invalid();
  return position;
};

const indexBody = (tenant: string, page: Page) => ({ ...indexHeader, tenant, ...page });

export const parseToolIndex = (value: unknown) => {
  const index = inputRecord(value);
  if (
    Object.keys(index).length !== (index.next === undefined ? 6 : 7) ||
    Object.entries(indexHeader).some(([field, expected]) => index[field] !== expected) ||
    !Array.isArray(index.tools) ||
    index.tools.length > limits.page
  )
    throw new Error("Invalid ANPA tool catalog format.");
  const tools = index.tools.map((value) => {
    const item = inputRecord(value);
    if (Object.keys(item).length !== 5) throw new Error("Unexpected ANPA tool metadata.");
    return manifestOf(item);
  });
  if (new Set(tools.map(({ id, version }) => `${id}@${version}`)).size !== tools.length)
    throw new Error("Duplicate ANPA tool catalog version.");
  const tenant = key(index.tenant);
  const next =
    index.next === undefined ? undefined : encodeCursor(tenant, decodeCursor(index.next, tenant));
  const body = indexBody(tenant, { tools, ...(next === undefined ? {} : { next }) });
  const sha256 = checksum(index.sha256);
  if (digest(JSON.stringify(body)) !== sha256)
    throw new Error("ANPA tool catalog digest mismatch.");
  return { ...body, sha256 };
};

const existingPath = (path: string) =>
  realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });

const readToolEntry = async (root: string, identity: ToolReference, inventory = false) => {
  const file = join(root, getShard(identity.id), identity.id, `${identity.version}.json`);
  // A canonical path also rules out symlinks in tenant, shard, or tool directories.
  if ((await existingPath(file)) !== file) return;
  const entry = await readObject(file, limits.entryBytes).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!entry) return;
  if (entry.schemaVersion !== undefined && entry.schemaVersion !== 1) {
    // A newer record must not block discovery of older usable versions in the same directory.
    if (inventory) return;
    throw new NativeRequestError(409, "Unsupported ANPA tool record schema.");
  }
  const manifest = manifestOf(entry);
  if (
    manifest.id !== identity.id ||
    manifest.version !== identity.version ||
    entry.readOnly !== true ||
    typeof entry.executable !== "string" ||
    !isAbsolute(entry.executable) ||
    entry.executable.includes("\0") ||
    !Array.isArray(entry.members) ||
    entry.members.length > limits.members
  )
    throw new Error("Invalid ANPA read-only tool library entry.");
  const members = new Set(entry.members.map(key));
  if (members.size !== entry.members.length) throw new Error("Duplicate ANPA tool library member.");
  return { manifest, executable: entry.executable, members, record: entry };
};

const directoryNames = async (path: string, kind: "shard" | "tool" | "version") => {
  if ((await existingPath(path)) !== path) return [];
  const directory = await opendir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!directory) return [];
  const names: string[] = [];
  let visited = 0;
  for await (const entry of directory) {
    if (++visited > limits.directoryNames)
      throw new NativeRequestError(503, "ANPA tool directory discovery limit reached.");
    if (kind === "shard" && entry.isDirectory() && /^[a-f0-9]{2}$/u.test(entry.name))
      names.push(entry.name);
    if (kind === "tool" && entry.isDirectory()) {
      try {
        names.push(toolId(entry.name));
      } catch {
        // Ignore files and directories outside the tool library naming scheme.
      }
    }
    if (kind === "version" && entry.isFile() && entry.name.endsWith(".json")) {
      try {
        names.push(toolVersion(entry.name.slice(0, -5)));
      } catch {
        // Ignore temporary and unrelated files during discovery.
      }
    }
  }
  return names.sort();
};

const visitToolPage = async (
  root: string,
  tenant: string,
  cursor: unknown,
  visit: (identity: ToolReference) => Promise<boolean>,
) => {
  const start = decodeCursor(cursor, tenant);
  let scanned = 0;
  let collected = 0;
  const pageAt = (shard: number, toolOffset: number, versionOffset: number) =>
    encodeCursor(tenant, { shard, toolOffset, versionOffset });
  const full = () => collected >= limits.page || scanned >= limits.scan;
  for (const prefix of await directoryNames(root, "shard")) {
    const shard = Number.parseInt(prefix, 16);
    if (shard < start.shard) continue;
    if (full()) return pageAt(shard, 0, 0);
    scanned++;
    const shardDir = join(root, prefix);
    const ids = (await directoryNames(shardDir, "tool")).filter((id) => getShard(id) === prefix);
    const firstTool = shard === start.shard ? start.toolOffset : 0;
    for (let toolOffset = firstTool; toolOffset < ids.length; toolOffset++) {
      const id = ids[toolOffset];
      if (id === undefined) continue;
      if (full()) return pageAt(shard, toolOffset, 0);
      scanned++;
      const versions = await directoryNames(join(shardDir, id), "version");
      const firstVersion =
        shard === start.shard && toolOffset === firstTool ? start.versionOffset : 0;
      for (let versionOffset = firstVersion; versionOffset < versions.length; versionOffset++) {
        const version = versions[versionOffset];
        if (version === undefined) continue;
        if (full()) return pageAt(shard, toolOffset, versionOffset);
        scanned++;
        if (await visit({ id, version })) collected++;
      }
    }
  }
};

const discover = async (
  root: string,
  tenant: string,
  user: string,
  cursor: unknown,
): Promise<Page> => {
  const tools: Manifest[] = [];
  const next = await visitToolPage(root, tenant, cursor, async (identity) => {
    const entry = await readToolEntry(root, identity, true);
    if (!entry?.members.has(user)) return false;
    tools.push(entry.manifest);
    return true;
  });
  return { tools, ...(next !== undefined ? { next } : {}) };
};

const requestFields = (input: Record<string, unknown>, allowed: readonly string[]) => {
  if (Object.keys(input).some((field) => !allowed.includes(field)))
    throw new NativeRequestError(400, "Unexpected ANPA tool library argument.");
};

export const createToolLibrary = (
  directory: string,
  concurrency = process.env.ANPA_TOOL_CALL_CONCURRENCY,
  onCall?: (observation: ToolCallObservation) => void | Promise<void>,
) => {
  if (!isAbsolute(directory)) throw new Error("Use an absolute ANPA tool library directory path.");
  const callLimit = concurrency === undefined ? 8 : Number(concurrency);
  if (concurrency !== undefined && (!/^[1-9][0-9]?$/u.test(concurrency) || callLimit > 64))
    throw new Error("Set ANPA_TOOL_CALL_CONCURRENCY to an integer from 1 to 64.");
  let activeCalls = 0;

  const tenantRoot = async (tenant: string) => {
    const directoryRoot = await existingPath(directory);
    if (!directoryRoot) throw unavailable();
    return join(directoryRoot, tenant);
  };

  const storage = async (tenant: string, input: { after?: unknown }) => {
    const name = key(tenant);
    const root = await tenantRoot(name);
    let toolVersions = 0;
    let recordBytes = 0;
    const next = await visitToolPage(root, name, input.after, async (identity) => {
      const entry = await readToolEntry(root, identity, true);
      if (!entry) return false;
      toolVersions++;
      recordBytes += Buffer.byteLength(JSON.stringify(entry.record));
      return true;
    });
    // Counts and compact UTF-8 record bytes for this page of stored tool versions.
    return { toolVersions, recordBytes, ...(next !== undefined ? { next } : {}) };
  };

  const run = async (
    action: ToolLibraryAction,
    actor: Principal,
    input: Record<string, unknown>,
  ) => {
    if (actor.role !== "owner")
      throw new NativeRequestError(403, "ANPA tool library access is forbidden.");
    const started = onCall && action === "tool-call" ? performance.now() : undefined;
    const tenant = key(actor.tenant);
    const user = key(actor.user);
    const root = await tenantRoot(tenant);
    if (action === "tool-list" || action === "tool-index") {
      requestFields(input, ["after"]);
      const page = await discover(root, tenant, user, input.after);
      if (action === "tool-list") return page;
      const body = indexBody(tenant, page);
      // Exported indexes carry searchable metadata and a digest, without execution bindings.
      return { ...body, sha256: digest(JSON.stringify(body)) };
    }
    requestFields(input, action === "tool-call" ? ["id", "version", "inputs"] : ["id", "version"]);
    const identity = toolIdentity(input);
    const entry = await readToolEntry(root, identity);
    if (!entry?.members.has(user)) throw unavailable();
    if (action === "tool-resolve") return entry.manifest;

    const observe = (status: ToolCallObservation["status"]) => {
      if (!onCall || started === undefined) return;
      try {
        const observation: ToolCallObservation = {
          tenant,
          username: user,
          kind: "tool",
          name: identity.id,
          version: identity.version,
          elapsedMs: Math.round(performance.now() - started),
          status,
        };
        void Promise.resolve(onCall(observation)).catch(() => undefined);
      } catch {
        // A telemetry failure must not change the caller's tool result.
      }
    };
    let inputs: ReturnType<typeof checkToolFields>;
    try {
      inputs = checkToolFields(input.inputs, entry.manifest.inputs);
    } catch (error) {
      observe(400);
      throw error;
    }
    if (activeCalls >= callLimit) {
      observe(429);
      throw new NativeRequestError(429, "ANPA tool library is busy; retry later.");
    }
    activeCalls++;
    try {
      const result = await invokeToolAdapter(entry.executable, { ...identity, inputs });
      const outputs = checkToolFields(result, entry.manifest.outputs);
      observe(200);
      // The executed identity and validated adapter output.
      return { ...identity, outputs };
    } catch {
      observe(422);
      throw new NativeRequestError(422, "ANPA library tool execution or output validation failed.");
    } finally {
      activeCalls--;
    }
  };

  return { run, storage };
};
