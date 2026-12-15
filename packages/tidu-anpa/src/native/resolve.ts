import { dirname } from "node:path";
import { saveDiagnosticSnapshot } from "./cache.js";
import { maxArtifactBytes, readArtifact, readObject } from "./files.js";
import {
  assertIndexPath,
  capabilityRoute,
  catalogHeader,
  maxNetworkBytes,
  parseCatalog,
  parseNetwork,
  parseSharedEntry,
  type Scope,
  sharedEntryHeader,
  verifyNetworkPlan,
} from "./network.js";
import { installOffline, OfflineCacheError } from "./offline.js";
import { checksum, commonProject, digest, key, preparedPlan, revisionString } from "./plan.js";
import { callNative } from "./service.js";
import { loadSigningKey } from "./signature.js";

type Context = Awaited<ReturnType<typeof resolveContext>>;
type Artifact = Awaited<ReturnType<typeof readArtifact>>;

export const syncContext = async (
  endpoint: string | undefined,
  target: Scope,
  tenant?: string,
  exact = false,
) => {
  const response = await callNative(endpoint, "sync", { ...target, exact });
  const feedbackAccount =
    response.feedbackAccount === undefined ? undefined : checksum(response.feedbackAccount);
  const catalog = parseCatalog(response.catalog);
  if (tenant !== undefined && tenant !== catalog.tenant)
    throw new Error("ANPA catalog tenant mismatch.");
  const common = { ...target, project: commonProject };
  const source =
    !exact && response.shared === true && response.route === capabilityRoute(common)
      ? common
      : target;
  const route = capabilityRoute(source);
  if (response.route !== route || typeof response.shared !== "boolean")
    throw new Error("Invalid ANPA capability route.");
  const prepared = preparedPlan(response.prepared);
  const generation = revisionString(response.generation);
  const remoteShard = parseNetwork(response.shard);
  const hasPlan = response.shared && prepared.plan !== null && prepared.version !== null;
  if (remoteShard.roots.size !== Number(hasPlan)) throw new Error("Invalid ANPA capability shard.");
  if (response.shared && prepared.plan && prepared.version)
    verifyNetworkPlan(remoteShard, {
      ...source,
      ...prepared,
      plan: prepared.plan,
      version: prepared.version,
    });
  const offlinePath = process.env.ANPA_OFFLINE_FILE;
  if (
    !exact &&
    offlinePath &&
    target.project === process.env.ANPA_OFFLINE_PROJECT &&
    target.task === process.env.ANPA_OFFLINE_TASK
  ) {
    const offlineTenant = key(process.env.ANPA_OFFLINE_TENANT);
    if (!process.env.ANPA_VERIFY_KEY_FILE || offlineTenant !== catalog.tenant)
      throw new Error("ANPA offline refresh requires a matching tenant and pinned public key.");
    const envelope = await callNative(endpoint, "offline-sync", target);
    const installed = await installOffline(
      offlinePath,
      envelope,
      loadSigningKey(process.env.ANPA_VERIFY_KEY_FILE, false),
      offlineTenant,
      target,
    ).catch((error: unknown) => {
      if (!(error instanceof OfflineCacheError)) throw error;
      return error;
    });
    const refresh = installed instanceof OfflineCacheError ? installed.received : installed;
    if (
      refresh.version !== (hasPlan ? prepared.version : null) ||
      (hasPlan && refresh.revision !== prepared.revision)
    )
      throw new Error("ANPA changed during offline refresh; retry before starting the task.");
    if (installed instanceof OfflineCacheError)
      process.stderr.write(
        "ANPA could not refresh its offline cache; using validated remote data.\n",
      );
  }
  await saveDiagnosticSnapshot({
    format: "anpa",
    schemaVersion: 2,
    kind: "snapshot",
    generation,
    route,
    available: hasPlan,
    revision: hasPlan ? prepared.revision : null,
    sha256: remoteShard.sha256,
  }).catch(() => {
    process.stderr.write(
      "ANPA could not save its diagnostic snapshot; using validated remote data.\n",
    );
  });
  return {
    prepared,
    generation,
    shared: response.shared,
    source,
    feedbackAccount,
    retryLimit: response.retryLimit,
  };
};

const resolveContext = async (endpoint: string | undefined, path: string, scope: Scope) => {
  assertIndexPath(path);
  const file = await readObject(path, maxNetworkBytes);
  if (file.schemaVersion === catalogHeader.schemaVersion) {
    let tenant: string | undefined;
    if (file.kind === sharedEntryHeader.kind) parseSharedEntry(file);
    else tenant = parseCatalog(file).tenant;
    const { prepared, shared } = await syncContext(endpoint, scope, tenant);
    if (!shared || !prepared.plan || !prepared.version)
      throw new Error("No active shared ANPA plan in this scope.");
    return { ...prepared, plan: prepared.plan, version: prepared.version, shared };
  }
  const index = parseNetwork(file);
  const active = await callNative(endpoint, "prepare", scope);
  if (!active.plan || !active.version) throw new Error("No active ANPA plan in this scope.");
  const { plan, revision, version } = active;
  verifyNetworkPlan(index, { ...scope, plan, revision, version });
  return { plan, revision, version, shared: false };
};

export function resolveIndex(
  endpoint: string | undefined,
  path: string,
  scope: Scope,
): Promise<Omit<Context, "shared">>;
export function resolveIndex(
  endpoint: string | undefined,
  path: string,
  scope: Scope,
  assetId: string | undefined,
): Promise<Omit<Context, "shared"> | Artifact>;
export async function resolveIndex(
  endpoint: string | undefined,
  path: string,
  scope: Scope,
  assetId?: string,
) {
  const { plan, revision, version, shared } = await resolveContext(endpoint, path, scope);
  if (assetId === undefined) return { plan, revision, version };
  const id = key(assetId);
  const asset = plan.assets?.find((candidate) => candidate.id === id);
  if (!asset) throw new Error("No such asset in the active ANPA plan.");
  if (asset.store === "file")
    return readArtifact(dirname(path), asset.path.split("/"), asset.sha256);
  const receipt = await callNative(endpoint, "artifact", {
    ...scope,
    revision,
    version,
    id,
    shared,
  });
  if (
    receipt.sha256 === asset.sha256 &&
    receipt.encoding === "base64" &&
    typeof receipt.content === "string"
  ) {
    const bytes = Buffer.from(receipt.content, "base64");
    if (
      bytes.length <= maxArtifactBytes &&
      bytes.toString("base64") === receipt.content &&
      digest(bytes) === asset.sha256
    )
      return { sha256: asset.sha256, encoding: "base64", content: receipt.content };
  }
  throw new Error("Invalid ANPA artifact response.");
}
