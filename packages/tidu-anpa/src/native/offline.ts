import type { KeyObject } from "node:crypto";
import { atomicWriteObject, readObject } from "./files.js";
import {
  assertIndexPath,
  capabilityRoute,
  maxNetworkBytes,
  parseCatalog,
  parseNetwork,
  type Scope,
  verifyNetworkPlan,
} from "./network.js";
import { commonProject, inputRecord, key, preparedPlan, revisionString, scope } from "./plan.js";
import { openDocument } from "./signature.js";

export const offlineLifetime = 86_400_000;

export const decodeOffline = (
  value: unknown,
  verifier: KeyObject,
  tenant: string,
  target: Scope,
  now = Date.now(),
) => {
  const document = openDocument(verifier, "offline-shard", value);
  if (
    JSON.stringify(scope(inputRecord(document.target))) !== JSON.stringify(scope(target)) ||
    typeof document.issued !== "number" ||
    !Number.isSafeInteger(document.issued) ||
    document.issued > now ||
    now - document.issued >= offlineLifetime
  )
    throw new Error("ANPA offline snapshot is expired or outside the requested scope.");
  const response = document.withdrawn === true ? document : inputRecord(document.snapshot);
  if (parseCatalog(response.catalog).tenant !== key(tenant))
    throw new Error("ANPA offline tenant mismatch.");
  const generation = revisionString(response.generation);
  if (document.withdrawn === true)
    return {
      plan: null,
      version: null,
      revision: null,
      generation,
      issued: document.issued,
      source: target,
    };
  if (response.shared !== true) throw new Error("ANPA offline snapshot must be shared.");
  const source =
    response.route === capabilityRoute({ ...target, project: commonProject })
      ? { ...target, project: commonProject }
      : target;
  if (response.route !== capabilityRoute(source)) throw new Error("Invalid offline route.");
  const prepared = preparedPlan(response.prepared);
  const shard = parseNetwork(response.shard);
  if (!prepared.plan || !prepared.version || shard.roots.size !== 1)
    throw new Error("No published plan in the offline snapshot.");
  verifyNetworkPlan(shard, {
    ...source,
    ...prepared,
    plan: prepared.plan,
    version: prepared.version,
  });
  return { ...prepared, generation, issued: document.issued, source };
};

const fileLimit = maxNetworkBytes * 2;
export const loadOffline = async (
  path: string,
  verifier: KeyObject,
  tenant: string,
  target: Scope,
) => {
  assertIndexPath(path);
  return decodeOffline(await readObject(path, fileLimit), verifier, tenant, target);
};

export const installOffline = async (
  path: string,
  envelope: unknown,
  verifier: KeyObject,
  tenant: string,
  target: Scope,
) => {
  assertIndexPath(path);
  if (Buffer.byteLength(JSON.stringify(envelope)) + 1 > fileLimit)
    throw new Error("Offline snapshot exceeds its size limit.");
  const next = decodeOffline(envelope, verifier, tenant, target);
  await atomicWriteObject(path, envelope);
  return { generation: next.generation, version: next.version, revision: next.revision };
};
