import { opendir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { capability as desktopCapability } from "./desktop/recipe.js";
import { invokeToolAdapter, ToolAdapterNotStartedError } from "./execute.js";
import { readObject } from "./files.js";
import {
  clarifyTarget,
  continueInHost,
  type HostResource,
  type HostToolAction,
} from "./host-route.js";
import { checksum, digest, inputRecord, key, NativeRequestError } from "./plan.js";
import type { NativeSqlSession, NativeSqlStore } from "./storage.js";
import { sqlToolLibrary } from "./tool-library-sql.js";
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
  "tool-capabilities": "member",
  "tool-dispatch": "member",
  "tool-publish": "maintainer",
  "tool-retire": "maintainer",
} as const;
export type ToolLibraryAction = keyof typeof toolLibraryRoles;

type Principal = { tenant: string; user: string; role: string };
type ToolSource = string | ReturnType<typeof sqlToolLibrary>;
type Manifest = ToolReference & {
  /** Purpose of the tool, for display and discovery. */
  description: string;
  /** Required fields received by the adapter. */
  inputs: Record<string, ToolFieldType>;
  /** Required fields returned by the adapter. */
  outputs: Record<string, ToolFieldType>;
  /** Runs through an already-authorized host instead of the team server. */
  execution?: "host";
};
type Position = { shard: number; toolOffset: number; versionOffset: number };
type Page = {
  /** Authorized tool versions visited on this page. */
  tools: Manifest[];
  /** Opaque position of the next entry to scan. */
  next?: string;
};
type Capability = {
  /** Logical capability independent of an adapter or its execution environment. */
  capability: string;
  /** Input populated from the host's selected target, or null for a targetless operation. */
  targetInput?: string | null;
  resourcesInput?: string;
} & Pick<Manifest, "description" | "inputs" | "outputs" | "execution">;
type DispatchPolicy = {
  capability: string;
  priority?: number;
  targetInput?: string | null;
  resourcesInput?: string;
};
type DispatchCandidate = {
  manifest: Manifest;
  policy: DispatchPolicy;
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
  dispatchScan: 8192,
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
  if (input.execution !== undefined && input.execution !== "host")
    throw new NativeRequestError(400, "Invalid ANPA tool execution location.");
  return {
    ...identity,
    description: description.trim(),
    inputs,
    outputs,
    ...(input.execution === "host" ? { execution: "host" as const } : {}),
  };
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
    if (Object.keys(item).length !== (item.execution === "host" ? 6 : 5))
      throw new Error("Unexpected ANPA tool metadata.");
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

const parseToolEntry = (
  identity: ToolReference,
  entry: Record<string, unknown> | undefined,
  inventory = false,
) => {
  if (!entry) return;
  if (entry.schemaVersion !== undefined && entry.schemaVersion !== 1) {
    // A newer record must not block discovery of older usable versions in the same directory.
    if (inventory) return;
    throw new NativeRequestError(409, "Unsupported ANPA tool record schema.");
  }
  const manifest = manifestOf(entry);
  const executable = entry.executable;
  if (
    manifest.id !== identity.id ||
    manifest.version !== identity.version ||
    entry.readOnly !== true ||
    (manifest.execution === "host"
      ? executable !== undefined
      : typeof executable !== "string" || !isAbsolute(executable) || executable.includes("\0")) ||
    !Array.isArray(entry.members) ||
    entry.members.length > limits.members
  )
    throw new Error("Invalid ANPA read-only tool library entry.");
  const members = new Set(entry.members.map(key));
  if (members.size !== entry.members.length) throw new Error("Duplicate ANPA tool library member.");
  return {
    manifest,
    executable: typeof executable === "string" ? executable : undefined,
    members,
    record: entry,
  };
};

const withPublishedAt = <Entry extends object>(entry: Entry | undefined, publishedAt?: number) =>
  entry === undefined ? undefined : { ...entry, publishedAt };

const readToolEntry = async (source: ToolSource, identity: ToolReference, inventory = false) => {
  if (typeof source !== "string")
    return withPublishedAt(parseToolEntry(identity, await source.read(identity)));
  const file = join(source, getShard(identity.id), identity.id, `${identity.version}.json`);
  // A canonical path also rules out symlinks in tenant, shard, or tool directories.
  if ((await existingPath(file)) !== file) return;
  const entry = await readObject(file, limits.entryBytes).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  const parsed = parseToolEntry(identity, entry, inventory);
  if (!parsed) return;
  const publishedAt = await stat(file).then(
    ({ mtimeMs }) => Math.trunc(mtimeMs),
    () => undefined,
  );
  return withPublishedAt(parsed, publishedAt);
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
  root: ToolSource,
  tenant: string,
  cursor: unknown,
  visit: (entry: ToolEntry) => boolean,
  budget: { scan: number; page: number } = limits,
  capability?: string,
) => {
  const start = decodeCursor(cursor, tenant);
  let scanned = 0;
  let collected = 0;
  const pageAt = (shard: number, toolOffset: number, versionOffset: number) =>
    encodeCursor(tenant, { shard, toolOffset, versionOffset });
  const full = () => collected >= budget.page || scanned >= budget.scan;
  if (typeof root !== "string") {
    // Keep v1 cursors readable. SQL uses the three offsets as one tenant-local seek position.
    const radix = limits.directoryNames + 1;
    let position = (start.shard * radix + start.toolOffset) * radix + start.versionOffset;
    for (;;) {
      const count = Math.min(
        scanned ? limits.scan : budget.page,
        limits.scan,
        budget.scan - scanned,
      );
      const rows = await root.page(position, count + 1, capability);
      for (const [index, row] of rows.entries()) {
        if (full())
          return pageAt(
            Math.floor(position / radix ** 2),
            Math.floor(position / radix) % radix,
            position % radix,
          );
        if (index === count) break;
        const entry = withPublishedAt(parseToolEntry(row.identity, row.record), row.publishedAt);
        if (entry && visit(entry)) collected++;
        position = row.position;
        scanned++;
      }
      if (rows.length <= count) return;
    }
  }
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
        const entry = await readToolEntry(root, { id, version }, true);
        if (entry && visit(entry)) collected++;
      }
    }
  }
};

const discover = async (
  root: ToolSource,
  tenant: string,
  user: string,
  cursor: unknown,
): Promise<Page> => {
  const tools: Manifest[] = [];
  const next = await visitToolPage(root, tenant, cursor, (entry) => {
    if (!entry.members.has(user)) return false;
    tools.push(entry.manifest);
    return true;
  });
  return { tools, ...(next !== undefined ? { next } : {}) };
};

const requestFields = (input: Record<string, unknown>, allowed: readonly string[]) => {
  if (Object.keys(input).some((field) => !allowed.includes(field)))
    throw new NativeRequestError(400, "Unexpected ANPA tool library argument.");
};

const dispatchPolicy = (
  record: Record<string, unknown>,
  requested?: string,
): DispatchPolicy | undefined => {
  const declaration = record.dispatch;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) return;
  const policy = inputRecord(declaration);
  if (requested !== undefined && policy.capability !== requested) return;
  try {
    requestFields(policy, ["capability", "priority", "targetInput", "resourcesInput"]);
    const capability = toolId(policy.capability);
    const { priority, targetInput } = policy;
    if (
      priority !== undefined &&
      (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0)
    )
      throw new Error("Invalid dispatch priority.");
    const targetField =
      targetInput === undefined || targetInput === null ? targetInput : key(targetInput);
    if (typeof targetField === "string" && inputRecord(record.inputs)[targetField] !== "string")
      throw new Error("Invalid dispatch target input.");
    const resourcesInput =
      policy.resourcesInput === undefined ? undefined : key(policy.resourcesInput);
    if (resourcesInput !== undefined && inputRecord(record.inputs)[resourcesInput] !== "array")
      throw new Error("Invalid dispatch resource input.");
    return { capability, priority, targetInput: targetField, resourcesInput };
  } catch {
    // Discovery can still describe other capabilities if a release has invalid routing metadata.
    if (requested !== undefined)
      throw new NativeRequestError(409, "Invalid ANPA tool dispatch declaration.");
  }
};

const capabilityPage = async (root: ToolSource, tenant: string, user: string, cursor: unknown) => {
  const capabilities = new Map<string, Capability>();
  const next = await visitToolPage(root, tenant, cursor, (entry) => {
    if (!entry.members.has(user)) return false;
    const policy = dispatchPolicy(entry.record);
    if (!policy) return false;
    const current = capabilities.get(policy.capability);
    const { description, inputs, outputs, execution } = entry.manifest;
    if (current) {
      if (execution === "host" && current.execution !== "host") return false;
      if (
        current.execution === execution &&
        (current.targetInput !== undefined || policy.targetInput === undefined)
      )
        return false;
    }
    capabilities.set(policy.capability, {
      capability: policy.capability,
      description,
      inputs,
      outputs,
      ...(execution === undefined ? {} : { execution }),
      ...(policy.targetInput === undefined ? {} : { targetInput: policy.targetInput }),
      ...(policy.resourcesInput === undefined ? {} : { resourcesInput: policy.resourcesInput }),
    });
    return current === undefined;
  });
  return { capabilities: [...capabilities.values()], ...(next === undefined ? {} : { next }) };
};

const sameContract = (first: Manifest, second: Manifest) =>
  isDeepStrictEqual(first.inputs, second.inputs) &&
  isDeepStrictEqual(first.outputs, second.outputs);

const compareCandidates = (first: DispatchCandidate, second: DispatchCandidate) => {
  const firstPriority = first.policy.priority ?? Infinity;
  const secondPriority = second.policy.priority ?? Infinity;
  if (firstPriority !== secondPriority) return firstPriority < secondPriority ? -1 : 1;
  if (first.manifest.id !== second.manifest.id)
    return first.manifest.id < second.manifest.id ? -1 : 1;
  // Version components are validated and bounded to six digits apiece.
  const versionOrder = (version: string) =>
    version
      .split(".")
      .map((component) => component.padStart(6, "0"))
      .join("");
  const firstVersion = versionOrder(first.manifest.version);
  const secondVersion = versionOrder(second.manifest.version);
  return firstVersion === secondVersion ? 0 : firstVersion > secondVersion ? -1 : 1;
};

const dispatchCandidates = async (
  root: ToolSource,
  tenant: string,
  user: string,
  capability: string,
  automatic: boolean,
) => {
  const serverCandidates: DispatchCandidate[] = [];
  const hostCandidates: DispatchCandidate[] = [];
  const next = await visitToolPage(
    root,
    tenant,
    undefined,
    (entry) => {
      if (!entry.members.has(user)) return false;
      const host = entry.manifest.execution === "host";
      const policy = dispatchPolicy(entry.record, host ? undefined : capability);
      if (policy?.capability !== capability || (automatic && policy.targetInput === undefined))
        return false;
      (host ? hostCandidates : serverCandidates).push({ manifest: entry.manifest, policy });
      return true;
    },
    { scan: limits.dispatchScan, page: Infinity },
    capability,
  );
  // Ranking a partial directory scan could silently skip the preferred implementation.
  if (next !== undefined)
    throw new NativeRequestError(503, "ANPA tool dispatch discovery limit reached.");
  const candidates = serverCandidates.length ? serverCandidates : hostCandidates;
  const first = candidates[0];
  if (!first) return;
  if (candidates.some(({ manifest }) => !sameContract(manifest, first.manifest)))
    throw new NativeRequestError(409, "Conflicting ANPA tool contracts for this capability.");
  if (
    automatic &&
    candidates.some(
      ({ policy }) =>
        policy.targetInput !== first.policy.targetInput ||
        policy.resourcesInput !== first.policy.resourcesInput,
    )
  )
    throw new NativeRequestError(409, "Conflicting ANPA target bindings for this capability.");
  return {
    contract: first.manifest,
    targetInput: first.policy.targetInput,
    resourcesInput: first.policy.resourcesInput,
    candidates: candidates.sort(compareCandidates),
  };
};

type ToolEntry = NonNullable<Awaited<ReturnType<typeof readToolEntry>>>;

const dashboardTool = ({ manifest, record, publishedAt }: ToolEntry) => {
  const binding = dispatchPolicy(record);
  return {
    ...manifest,
    /** Where the tool's contract is executable. */
    execution: manifest.execution ?? ("server" as const),
    /** Shared capability and optional host context bindings for this exact tool version. */
    capability: binding?.capability,
    targetInput: binding?.targetInput,
    resourcesInput: binding?.resourcesInput,
    /** Publication time in Unix milliseconds, or null when the store has no timestamp. */
    publishedAt: publishedAt ?? null,
  };
};

export const createToolLibrary = (
  directory: string | undefined,
  concurrency = process.env.ANPA_TOOL_CALL_CONCURRENCY,
  onCall?: (observation: ToolCallObservation) => void | Promise<void>,
  database?: NativeSqlStore,
) => {
  if (directory === undefined ? !database : !isAbsolute(directory))
    throw new Error("Use an absolute ANPA tool library directory path.");
  const callLimit = concurrency === undefined ? 8 : Number(concurrency);
  if (concurrency !== undefined && (!/^[1-9][0-9]?$/u.test(concurrency) || callLimit > 64))
    throw new Error("Set ANPA_TOOL_CALL_CONCURRENCY to an integer from 1 to 64.");
  let activeCalls = 0;

  const stagedRoot = async (tenant: string) => {
    if (directory === undefined) throw unavailable();
    const directoryRoot = await existingPath(directory);
    if (!directoryRoot) throw unavailable();
    return join(directoryRoot, tenant);
  };

  const tenantRoot = async (tenant: string) =>
    database ? sqlToolLibrary(database, tenant) : stagedRoot(tenant);

  const manage = async (
    action: ToolLibraryAction,
    actor: Principal,
    input: Record<string, unknown>,
    reviewSession?: NativeSqlSession,
  ) => {
    if (actor.role !== "maintainer")
      throw new NativeRequestError(403, "ANPA tool publication is forbidden.");
    if (!database) throw unavailable();
    requestFields(input, ["id", "version"]);
    const identity = toolIdentity(input);
    const tenant = key(actor.tenant);
    const user = key(actor.user);
    const catalog = sqlToolLibrary(database, tenant);
    if (action === "tool-retire") return catalog.retire(user, identity);
    const entry = await readToolEntry(await stagedRoot(tenant), identity).catch(
      (error: unknown) => {
        // Invalid deployment data is a version conflict. Filesystem failures remain unavailable.
        if (error instanceof Error && "code" in error) throw error;
        throw new NativeRequestError(409, "Invalid staged ANPA tool record.");
      },
    );
    if (!entry) throw unavailable();
    const policy = dispatchPolicy(entry.record);
    if (entry.record.dispatch !== undefined && !policy)
      throw new NativeRequestError(409, "Invalid ANPA tool dispatch declaration.");
    if (identity.id === desktopCapability || policy?.capability === desktopCapability)
      throw new NativeRequestError(409, "Desktop actions require a reviewed capability.");
    if (
      reviewSession &&
      (entry.manifest.execution !== "host" || !policy?.capability.startsWith("browser."))
    )
      throw new NativeRequestError(
        409,
        "Browser verification can only publish a local browser tool.",
      );
    // Publish only the validated binding. Ignore unrelated deployment metadata.
    const record = {
      schemaVersion: entry.record.schemaVersion,
      ...entry.manifest,
      executable: entry.executable,
      readOnly: true,
      members: [...entry.members],
      dispatch: policy,
    };
    return catalog.publish(user, identity, record, policy?.capability ?? null, reviewSession);
  };

  const storage = async (tenant: string, input: { after?: unknown }) => {
    const name = key(tenant);
    const root = await tenantRoot(name);
    let toolVersions = 0;
    let recordBytes = 0;
    const next = await visitToolPage(root, name, input.after, (entry) => {
      toolVersions++;
      recordBytes += Buffer.byteLength(JSON.stringify(entry.record));
      return true;
    });
    // Counts and compact UTF-8 record bytes for this page of stored tool versions.
    return { toolVersions, recordBytes, ...(next !== undefined ? { next } : {}) };
  };

  const dashboard = async (tenant: string) => {
    const name = key(tenant);
    const root = await tenantRoot(name);
    if (typeof root !== "string") {
      const { total, entries } = await root.dashboard(limits.page);
      const tools = entries.flatMap(({ identity, record, publishedAt }) => {
        const entry = withPublishedAt(parseToolEntry(identity, record), publishedAt);
        return entry ? [dashboardTool(entry)] : [];
      });
      return { total, tools, truncated: total > tools.length };
    }
    const tools: ReturnType<typeof dashboardTool>[] = [];
    let total = 0;
    const next = await visitToolPage(
      root,
      name,
      undefined,
      (entry) => {
        total++;
        if (tools.length < limits.page) tools.push(dashboardTool(entry));
        return false;
      },
      { page: limits.page, scan: limits.dispatchScan },
    );
    return { total, tools, truncated: next !== undefined || total > tools.length };
  };

  const dashboardPage = async (tenant: string, after: unknown, capability?: string) => {
    const name = key(tenant);
    const root = await tenantRoot(name);
    const entries: ReturnType<typeof dashboardTool>[] = [];
    const next = await visitToolPage(
      root,
      name,
      after,
      (entry) => {
        const view = dashboardTool(entry);
        if (capability !== undefined && view.capability !== capability) return false;
        entries.push(view);
        return true;
      },
      limits,
      capability,
    );
    return { entries, next };
  };

  const dashboardCapabilityVersions = (tenant: string, capability: unknown, after?: unknown) =>
    dashboardPage(tenant, after, toolId(capability));

  const publishedIndex = async (tenant: string) => {
    const tools: { id: string; version: string; capability?: string }[] = [];
    let after: unknown;
    do {
      const page = await dashboardPage(tenant, after);
      for (const tool of page.entries)
        tools.push({
          id: tool.id,
          version: tool.version,
          ...(tool.capability === undefined ? {} : { capability: tool.capability }),
        });
      after = page.next;
    } while (after !== undefined);
    return tools;
  };

  const dashboardFamilies = async (
    tenant: string,
    group: "tool" | "capability",
    after: unknown,
  ) => {
    const cursor = after === undefined ? "" : toolId(after);
    const name = key(tenant);
    const root = await tenantRoot(name);
    const family = (tool: ReturnType<typeof dashboardTool>) =>
      group === "tool" ? tool.id : (tool.capability ?? "");
    const representatives = new Map<string, ReturnType<typeof dashboardTool>>();
    const collect = (entry: ToolEntry) => {
      const tool = dashboardTool(entry);
      const identifier = family(tool);
      if (identifier > cursor) representatives.set(identifier, tool);
      return false;
    };
    if (typeof root !== "string") {
      for (const { identity, record, publishedAt } of await root.dashboardFamilies(
        group,
        cursor,
        limits.page + 1,
      )) {
        const entry = withPublishedAt(parseToolEntry(identity, record), publishedAt);
        if (entry) collect(entry);
      }
    } else {
      let scan: string | undefined;
      do {
        scan = await visitToolPage(root, name, scan, collect, {
          page: limits.page,
          scan: limits.dispatchScan,
        });
      } while (scan !== undefined);
    }
    const ordered = [...representatives.entries()].sort(([left], [right]) =>
      left === right ? 0 : left < right ? -1 : 1,
    );
    const entries = ordered.slice(0, limits.page);
    return {
      entries: entries.map(([, tool]) => tool),
      next: ordered.length > limits.page ? entries.at(-1)?.[0] : undefined,
    };
  };

  const dashboardVersions = async (tenant: string, tool: unknown, after?: unknown) => {
    const id = toolId(tool);
    const cursor = after === undefined ? "" : toolVersion(after);
    const root = await tenantRoot(key(tenant));
    const versions: ReturnType<typeof dashboardTool>[] = [];
    if (typeof root !== "string") {
      for (const { identity, record, publishedAt } of await root.versions(
        id,
        cursor,
        limits.page + 1,
      )) {
        const entry = withPublishedAt(parseToolEntry(identity, record), publishedAt);
        if (entry) versions.push(dashboardTool(entry));
      }
    } else {
      for (const version of await directoryNames(join(root, getShard(id), id), "version")) {
        if (version <= cursor) continue;
        const entry = await readToolEntry(root, { id, version }, true);
        if (entry) versions.push(dashboardTool(entry));
        if (versions.length > limits.page) break;
      }
    }
    const entries = versions.slice(0, limits.page);
    return {
      entries,
      /** Last returned version when another page is available. */
      next: versions.length > limits.page ? entries.at(-1)?.version : undefined,
    };
  };

  const observeCall =
    (actor: Principal, identity: ToolReference, started: number | undefined) =>
    (status: ToolCallObservation["status"]) => {
      if (!onCall || started === undefined) return;
      try {
        const observation: ToolCallObservation = {
          tenant: actor.tenant,
          username: actor.user,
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

  const withCallSlot = async <Result>(operation: () => Promise<Result>, onBusy?: () => void) => {
    if (activeCalls >= callLimit) {
      onBusy?.();
      throw new NativeRequestError(429, "ANPA tool library is busy; retry later.");
    }
    activeCalls++;
    try {
      return await operation();
    } finally {
      activeCalls--;
    }
  };

  const callEntry = async (
    entry: ToolEntry,
    inputs: Record<string, unknown>,
    observe: ReturnType<typeof observeCall>,
    allowFallback = false,
  ) => {
    const { id, version } = entry.manifest;
    if (entry.executable === undefined)
      throw new NativeRequestError(
        409,
        "Use the authorized browser or other local tool for this capability.",
      );
    try {
      const result = await invokeToolAdapter(entry.executable, { id, version, inputs });
      const outputs = checkToolFields(result, entry.manifest.outputs);
      observe(200);
      // The executed identity and validated adapter output.
      return { id, version, outputs };
    } catch (error) {
      observe(422);
      if (allowFallback && error instanceof ToolAdapterNotStartedError) return;
      throw new NativeRequestError(422, "ANPA library tool execution or output validation failed.");
    }
  };

  const dispatch = async (
    root: ToolSource,
    actor: Principal,
    input: Record<string, unknown>,
    automatic?: { target?: string; resources: HostResource[] },
  ) => {
    requestFields(input, ["capability", "inputs"]);
    const capability = toolId(input.capability);
    const provided = inputRecord(input.inputs);
    const started = onCall ? performance.now() : undefined;
    return withCallSlot(async () => {
      const selection = await dispatchCandidates(
        root,
        actor.tenant,
        actor.user,
        capability,
        automatic !== undefined,
      );
      if (!selection) {
        if (automatic) return continueInHost;
        throw unavailable();
      }
      const { contract, candidates, targetInput, resourcesInput } = selection;
      const target = automatic?.target;
      if (automatic && typeof targetInput === "string") {
        if (target === undefined) return clarifyTarget;
        if (Object.hasOwn(provided, targetInput) && provided[targetInput] !== target)
          throw new NativeRequestError(400, "ANPA target conflicts with the supplied tool input.");
      }
      if (automatic && resourcesInput !== undefined && Object.hasOwn(provided, resourcesInput))
        throw new NativeRequestError(
          400,
          "ANPA resource references conflict with the supplied tool input.",
        );
      const bound = {
        ...provided,
        ...(automatic && typeof targetInput === "string" ? { [targetInput]: target } : {}),
        ...(automatic && resourcesInput !== undefined
          ? { [resourcesInput]: automatic.resources }
          : {}),
      };
      if (automatic) {
        const missing = Object.keys(contract.inputs).find((field) => !Object.hasOwn(bound, field));
        if (missing) return { status: "clarification_required", field: missing };
      }
      const inputs = checkToolFields(bound, contract.inputs);
      let startFailed = false;
      for (const { manifest } of candidates) {
        // Check authorization and the published binding again immediately before attempting launch.
        const entry = await readToolEntry(root, manifest, true);
        if (!entry?.members.has(actor.user)) continue;
        const policy = dispatchPolicy(entry.record, capability);
        if (!policy) continue;
        if (
          automatic &&
          (policy.targetInput !== targetInput || policy.resourcesInput !== resourcesInput)
        )
          throw new NativeRequestError(409, "ANPA target binding changed during dispatch.");
        if (
          !sameContract(entry.manifest, contract) ||
          entry.manifest.execution !== manifest.execution
        )
          throw new NativeRequestError(409, "ANPA tool contract changed during dispatch.");
        if (entry.manifest.execution === "host") {
          observeCall(actor, manifest, started)(200);
          return {
            ...continueInHost,
            reason: "host_execution",
            retry: false,
            capability,
            id: manifest.id,
            version: manifest.version,
          };
        }
        const result = await callEntry(
          entry,
          inputs,
          observeCall(actor, manifest, performance.now()),
          true,
        );
        if (result) return automatic ? { status: "tool_executed", ...result } : result;
        startFailed = true;
      }
      if (startFailed)
        throw new NativeRequestError(503, "No ANPA tool implementation could start.");
      throw unavailable();
    });
  };

  const run = async (
    action: ToolLibraryAction,
    actor: Principal,
    input: Record<string, unknown>,
  ) => {
    if (toolLibraryRoles[action] === "maintainer") return manage(action, actor, input);
    if (actor.role !== "owner")
      throw new NativeRequestError(403, "ANPA tool library access is forbidden.");
    const started = onCall && action === "tool-call" ? performance.now() : undefined;
    const tenant = key(actor.tenant);
    const user = key(actor.user);
    const root = await tenantRoot(tenant);
    if (action === "tool-dispatch") return dispatch(root, { ...actor, tenant, user }, input);
    if (action === "tool-capabilities") {
      requestFields(input, ["after"]);
      return capabilityPage(root, tenant, user, input.after);
    }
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

    const observe = observeCall({ ...actor, tenant, user }, identity, started);
    let inputs: ReturnType<typeof checkToolFields>;
    try {
      inputs = checkToolFields(input.inputs, entry.manifest.inputs);
    } catch (error) {
      observe(400);
      throw error;
    }
    return withCallSlot(
      () => callEntry(entry, inputs, observe),
      () => observe(429),
    );
  };

  const route = async (actor: Principal, action: HostToolAction) => {
    if (actor.role !== "owner")
      throw new NativeRequestError(403, "ANPA tool library access is forbidden.");
    const tenant = key(actor.tenant);
    const user = key(actor.user);
    const root = await tenantRoot(tenant);
    const { capability, inputs, target, resources } = action;
    return dispatch(
      root,
      { ...actor, tenant, user },
      { capability, inputs },
      { target, resources },
    );
  };

  return {
    run,
    route,
    storage,
    dashboard,
    dashboardPage,
    dashboardFamilies,
    dashboardCapabilityVersions,
    dashboardVersions,
    publishedIndex,
    publishReviewed: (actor: Principal, identity: ToolReference, session: NativeSqlSession) =>
      manage("tool-publish", actor, { ...identity }, session),
    publishHost: async (actor: Principal, record: Record<string, unknown>) => {
      if (actor.role !== "maintainer")
        throw new NativeRequestError(403, "ANPA tool publication is forbidden.");
      if (!database) throw unavailable();
      const identity = toolIdentity(record);
      const tenant = key(actor.tenant);
      const user = key(actor.user);
      const manifest = manifestOf(record);
      if (manifest.execution !== "host" || record.readOnly !== true)
        throw new NativeRequestError(409, "Automatic publication requires a local read-only tool.");
      if (record.executable !== undefined)
        throw new NativeRequestError(409, "Invalid staged ANPA tool record.");
      const members = Array.isArray(record.members) ? record.members.map(key) : [];
      if (!members.length || members.length > limits.members)
        throw new NativeRequestError(400, "Expected ANPA tool members.");
      const policy = dispatchPolicy(record);
      if (!policy) throw new NativeRequestError(409, "Invalid ANPA tool dispatch declaration.");
      if (identity.id === desktopCapability || policy.capability === desktopCapability)
        throw new NativeRequestError(409, "Desktop actions require a reviewed capability.");
      const catalog = sqlToolLibrary(database, tenant);
      const published = {
        schemaVersion: 1,
        ...manifest,
        readOnly: true,
        members: [...new Set(members)],
        dispatch: policy,
      };
      try {
        return await catalog.publish(user, identity, published, policy.capability);
      } catch (error) {
        if (error instanceof NativeRequestError && error.status === 409)
          return { ...identity, status: "published" as const };
        throw error;
      }
    },
  };
};
