import { extname } from "node:path";
import {
  artifactReference,
  type CodePlan,
  checksum,
  digest,
  inputRecord,
  key,
  NativeRequestError,
  revisionString,
  scope,
} from "./plan.js";

export const maxNetworkBytes = 1_048_576;
export const maxNetworkRoots = 1_000;

export type Scope = { project: string; task: string };
type Published = Scope & { revision: string; version: string; plan: CodePlan };
type Location =
  | { store: "mysql"; version: string }
  | { store: "host"; capability: string }
  | { store: "file"; path: string; sha256: string }
  | { store: "blob"; sha256: string };
type Link = { kind: "requires" | "asset"; name: string; to: string };
type Node = {
  id: string;
  kind: "codeplan" | "tool" | "artifact";
  location: Location;
  links?: Link[];
};

const header = { format: "anpa", schemaVersion: 1 } as const;
export const catalogHeader = { format: "anpa", schemaVersion: 2, kind: "catalog" } as const;
export const sharedIndexOperation = "shared-index";
export const sharedEntryHeader = {
  /** Format shared by ANPA index documents. */
  format: catalogHeader.format,
  /** Version of the online index format. */
  schemaVersion: catalogHeader.schemaVersion,
  /** Unbound entry point resolved through the current authenticated service. */
  kind: "entry",
  /** Discovery operation provided by the service. */
  discovery: sharedIndexOperation,
} as const;
export const capabilityRoute = ({ project, task }: Scope) =>
  `${digest(task)}/${digest(JSON.stringify([task, project]))}`;

export const buildSharedEntry = () => ({
  ...sharedEntryHeader,
  /** Digest of the canonical entry fields in declaration order. */
  sha256: digest(JSON.stringify(sharedEntryHeader)),
});

export const parseSharedEntry = (input: unknown) => {
  const raw = inputRecord(input);
  const entry = buildSharedEntry();
  const fields = Object.entries(entry);
  if (
    Object.keys(raw).length !== fields.length ||
    fields.some(([name, value]) => raw[name] !== value)
  )
    throw new Error("Invalid ANPA shared entry format or digest.");
  return entry;
};

export const networkEntryOperation = "network-entry";
const networkCatalogs = {
  plans: sharedIndexOperation,
  tools: "tool-index",
  capabilities: "capability-index",
} as const;
type NetworkCatalog = (typeof networkCatalogs)[keyof typeof networkCatalogs];

/** Resolve the enabled tenant indexes from the current authenticated service. */
export const buildNetworkEntry = (tenant: string, catalogs: readonly NetworkCatalog[]) => {
  const body = {
    format: "anpa",
    schemaVersion: 1,
    kind: networkEntryOperation,
    tenant: key(tenant),
    catalogs: Object.values(networkCatalogs).filter((entry) => catalogs.includes(entry)),
  } as const;
  return { ...body, sha256: digest(JSON.stringify(body)) };
};

export const parseNetworkEntry = (input: unknown) => {
  const raw = inputRecord(input);
  const options = Object.values(networkCatalogs);
  if (
    Object.keys(raw).length !== 6 ||
    !Array.isArray(raw.catalogs) ||
    raw.catalogs.length > options.length ||
    raw.catalogs.some((entry) => !options.includes(entry))
  )
    throw new Error("Invalid ANPA network entry.");
  const entry = buildNetworkEntry(key(raw.tenant), raw.catalogs);
  if (
    raw.format !== entry.format ||
    raw.schemaVersion !== entry.schemaVersion ||
    raw.kind !== entry.kind ||
    raw.sha256 !== entry.sha256 ||
    JSON.stringify(raw.catalogs) !== JSON.stringify(entry.catalogs)
  )
    throw new Error("Invalid ANPA network entry or digest.");
  return entry;
};

export const buildCatalog = (tenant: string) => {
  const body = {
    ...catalogHeader,
    tenant,
    layout: "capability-scope-sha256",
    discovery: "catalog",
    snapshots: "snapshots/<route>/<generation>.anpa",
  };
  return { ...body, sha256: digest(JSON.stringify(body)) };
};

export const parseCatalog = (input: unknown) => {
  const raw = inputRecord(input);
  const catalog = buildCatalog(key(raw.tenant));
  if (Object.entries(catalog).some(([name, value]) => raw[name] !== value))
    throw new Error("Invalid ANPA catalog format or digest.");
  return catalog;
};
export const assertIndexPath = (path: string) => {
  if (extname(path) !== ".anpa") throw new Error("Use an index with the .anpa extension.");
};
const byId = (left: Node, right: Node) => (left.id > right.id ? 1 : left.id < right.id ? -1 : 0);
const byScope = (left: Scope, right: Scope) =>
  left.project === right.project
    ? left.task > right.task
      ? 1
      : left.task < right.task
        ? -1
        : 0
    : left.project > right.project
      ? 1
      : -1;

export const buildNetwork = (published: Published[]) => {
  if (published.length > maxNetworkRoots)
    throw new NativeRequestError(413, "Too many active scopes for one ANPA index.");
  const nodes = new Map<string, Node>();
  const roots = [...published].sort(byScope).map(({ project, task, revision, version, plan }) => {
    const id = `plan:${version}`;
    const links: Link[] = [];
    for (const capability of plan.requires ?? []) {
      const to = `tool:${capability}`;
      nodes.set(to, { id: to, kind: "tool", location: { store: "host", capability } });
      links.push({ kind: "requires", name: capability, to });
    }
    for (const { id: name, ...location } of plan.assets ?? []) {
      const to = `asset:${digest(JSON.stringify(location))}`;
      nodes.set(to, { id: to, kind: "artifact", location });
      links.push({ kind: "asset", name, to });
    }
    nodes.set(id, { id, kind: "codeplan", location: { store: "mysql", version }, links });
    return { project, task, revision, node: id };
  });
  const body = { ...header, roots, nodes: [...nodes.values()].sort(byId) };
  const index = { ...body, sha256: digest(JSON.stringify(body)) };
  if (Buffer.byteLength(JSON.stringify(index)) + 1 > maxNetworkBytes)
    throw new NativeRequestError(413, "ANPA index exceeds 1 MiB.");
  return index;
};

const nativePlanId = (location: unknown) => {
  const plan = inputRecord(location);
  if (plan.store !== "mysql") throw new Error("Invalid ANPA CodePlan store.");
  return `plan:${checksum(plan.version)}`;
};

export const parseNetwork = (input: unknown) => {
  const index = inputRecord(input);
  if (
    index.format !== header.format ||
    index.schemaVersion !== header.schemaVersion ||
    !Array.isArray(index.roots) ||
    index.roots.length > maxNetworkRoots ||
    !Array.isArray(index.nodes)
  )
    throw new Error("Unsupported ANPA index format.");
  if (
    checksum(index.sha256) !==
    digest(JSON.stringify({ ...header, roots: index.roots, nodes: index.nodes }))
  )
    throw new Error("ANPA index digest mismatch.");
  const roots = new Map<string, Record<string, unknown>>();
  const nodes = new Map<string, Record<string, unknown>>();
  for (const value of index.roots) {
    const root = inputRecord(value);
    const { project, task } = scope(root);
    revisionString(root.revision);
    const id = JSON.stringify([project, task]);
    if (roots.has(id)) throw new Error("Duplicate ANPA root.");
    roots.set(id, root);
  }
  for (const value of index.nodes) {
    const node = inputRecord(value);
    const location = inputRecord(node.location);
    let expected: string;
    if (node.kind === "codeplan") {
      expected = nativePlanId(location);
    } else if (node.kind === "tool" && location.store === "host") {
      expected = `tool:${key(location.capability)}`;
    } else if (
      node.kind === "artifact" &&
      (location.store === "file" || location.store === "blob")
    ) {
      const { id: _id, ...locator } = artifactReference({ ...location, id: "index" });
      expected = `asset:${digest(JSON.stringify(locator))}`;
    } else {
      throw new Error("Invalid ANPA node kind or store.");
    }
    if (node.id !== expected || nodes.has(expected)) throw new Error("Invalid ANPA node ID.");
    nodes.set(expected, node);
  }
  const reachable = new Set<string>();
  for (const root of roots.values()) {
    const plan = typeof root.node === "string" ? nodes.get(root.node) : undefined;
    if (plan?.kind !== "codeplan" || !Array.isArray(plan.links) || plan.links.length > 24)
      throw new Error("Invalid ANPA root target.");
    reachable.add(String(plan.id));
    const names = new Set<string>();
    for (const value of plan.links) {
      const link = inputRecord(value);
      const name = key(link.name);
      const target = typeof link.to === "string" ? nodes.get(link.to) : undefined;
      const edge = `${link.kind}:${name}`;
      if (
        !target ||
        names.has(edge) ||
        !(link.kind === "asset"
          ? target.kind === "artifact"
          : link.kind === "requires" && target.id === `tool:${name}`)
      )
        throw new Error("Invalid ANPA index link.");
      names.add(edge);
      reachable.add(String(target.id));
    }
  }
  if (reachable.size !== nodes.size) throw new Error("ANPA index contains unreachable nodes.");
  return { sha256: checksum(index.sha256), roots, nodes };
};

export const verifyNetworkPlan = (index: ReturnType<typeof parseNetwork>, published: Published) => {
  const expected = buildNetwork([published]);
  const root = index.roots.get(JSON.stringify([published.project, published.task]));
  if (JSON.stringify(root) !== JSON.stringify(expected.roots[0]))
    throw new Error("ANPA index is stale or does not contain this scope; export it again.");
  if (
    expected.nodes.some((node) => JSON.stringify(index.nodes.get(node.id)) !== JSON.stringify(node))
  )
    throw new Error("ANPA index does not match the approved plan and its dependencies.");
};
