import type { KeyObject } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicWriteObject, readObject, withFileLock } from "./files.js";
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
import { loadSigningKey, openDocument } from "./signature.js";

export const offlineLifetime = 86_400_000;

export const decodeOffline = (
  value: unknown,
  verifier: KeyObject,
  tenant: string,
  target: Scope,
  now = Date.now(),
  checkExpiry = true,
) => {
  const document = openDocument(verifier, "offline-shard", value);
  if (
    JSON.stringify(scope(inputRecord(document.target))) !== JSON.stringify(scope(target)) ||
    typeof document.issued !== "number" ||
    !Number.isSafeInteger(document.issued) ||
    document.issued > now ||
    (checkExpiry && now - document.issued >= offlineLifetime)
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

type OfflineVersion = {
  /** Tenant catalog generation that selected the plan. */
  generation: string;
  /** Content identifier, or null for a withdrawn plan. */
  version: string | null;
  /** Release revision, or null for a withdrawn plan. */
  revision: string | null;
};

export class OfflineCacheError extends Error {
  constructor(
    /** Version of the newly validated server snapshot. */
    readonly received: OfflineVersion,
    cause: unknown,
  ) {
    super(
      "Could not update the ANPA offline cache. If the signing key changed, configure the previous public key. A damaged cache needs explicit replacement.",
      { cause },
    );
  }
}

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
  const received = { generation: next.generation, version: next.version, revision: next.revision };
  try {
    const destination = join(await realpath(dirname(path)), basename(path));
    return await withFileLock(`${destination}.lock`, async () => {
      const existing = await readObject(destination, fileLimit).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing) {
        const now = Date.now();
        let current: ReturnType<typeof decodeOffline>;
        try {
          current = decodeOffline(existing, verifier, tenant, target, now, false);
        } catch (error) {
          const previousKeyPath = process.env.ANPA_OFFLINE_PREVIOUS_VERIFY_KEY_FILE;
          if (!previousKeyPath) throw error;
          current = decodeOffline(
            existing,
            loadSigningKey(previousKeyPath, false),
            tenant,
            target,
            now,
            false,
          );
        }
        if (
          BigInt(next.generation) < BigInt(current.generation) ||
          (next.generation === current.generation && next.issued <= current.issued)
        )
          return {
            generation: current.generation,
            version: current.version,
            revision: current.revision,
          };
      }
      await atomicWriteObject(destination, envelope);
      return received;
    });
  } catch (error) {
    throw new OfflineCacheError(received, error);
  }
};
