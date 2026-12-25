import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { atomicWriteObject, LocalStateBusy, readObject, withFileLock } from "../files.js";
import { checksum, digest, inputRecord, key, NativeRequestError } from "../plan.js";
import type { Actor, NativeSqlSession, NativeSqlStore } from "../storage.js";
import { toolVersion } from "../tool-reference.js";
import { actionName, capability } from "./recipe.js";

export const desktopCatalogTables = [
  `CREATE TABLE IF NOT EXISTS anpa_desktop_catalog (
    tenant VARCHAR(80) NOT NULL PRIMARY KEY, payload JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin`,
] as const;

export const catalogOperations = {
  "capability-submit": "owner",
  "capability-next": "reviewer",
  "capability-inspect": "reviewer",
  "capability-review": "reviewer",
  "capability-publish": "maintainer",
  "capability-retire": "maintainer",
  "capability-catalog": "owner",
  "capability-index": "owner",
  "capability-import": "maintainer",
} as const;
export type CatalogOperation = keyof typeof catalogOperations;
export const isCatalogOperation = (value: string): value is CatalogOperation =>
  Object.hasOwn(catalogOperations, value);

type Release = {
  /** Immutable identifier scoped to this tenant and submitted evidence. */
  id: string;
  /** Contract implemented by the local driver. */
  capability: typeof capability;
  /** Exact release version. */
  version: string;
  /** Native action names, without a target or any arguments. */
  actions: string[];
};

type Proposal = Release & {
  /** Digest of the submitter's private evidence, never an approval. */
  proof: string;
  /** Authenticated member submitting the proposal. */
  submitter: string;
  /** Independently assigned reviewer. */
  reviewerId: string;
  /** Write-once decision visible only to the assigned reviewer. */
  review?: {
    /** Whether publication is allowed. */
    decision: "approved" | "rejected";
    /** Reference to independent evidence. */
    evidenceRef: string;
  };
  /** Independent maintainer who released the approved proposal. */
  publishedBy?: string;
  /** Maintainer who permanently withdrew this release. */
  retiredBy?: string;
  /** Submission time in Unix milliseconds. */
  submittedAt?: number;
};

const limits = { entries: 256, bytes: 1_048_576, actions: 12, page: 16 };
const invalid = () => new NativeRequestError(400, "Invalid desktop capability request.");
const forbidden = () => new NativeRequestError(403, "Desktop capability access denied.");
const notFound = () => new NativeRequestError(404, "Desktop capability not found.");
const conflict = () => new NativeRequestError(409, "Desktop capability state conflict.");
const unavailable = () => new NativeRequestError(503, "Desktop catalog unavailable.");

function fields(value: unknown, ...allowed: string[]) {
  const input = inputRecord(value);
  if (Object.keys(input).some((field) => !allowed.includes(field))) throw invalid();
  return input;
}

function publicActions(actions: unknown) {
  if (!Array.isArray(actions) || !actions.length || actions.length > limits.actions)
    throw invalid();
  // The shared catalog accepts short native symbols only. Private driver identifiers
  // can contain arbitrary punctuation and must remain on the originating desktop.
  return [
    ...new Set(
      actions.map((value: unknown) => {
        if (typeof value !== "string" || !/^AX[A-Z][A-Za-z]{1,45}$/u.test(value)) throw invalid();
        return actionName(value);
      }),
    ),
  ].sort();
}

function proposal(
  tenant: string,
  submitter: string,
  reviewerId: string,
  input: Record<string, unknown>,
): Proposal {
  if (input.capability !== capability) throw invalid();
  const actions = publicActions(input.actions);
  if (reviewerId === submitter) throw forbidden();
  const body = {
    capability,
    version: toolVersion(input.version),
    actions,
    proof: checksum(input.proof),
    submitter,
    reviewerId,
  } as const;
  return { id: digest(JSON.stringify([tenant, body])), ...body };
}

function decision(input: Record<string, unknown>, proof: string): NonNullable<Proposal["review"]> {
  const evidenceRef = key(input.evidenceRef);
  if (evidenceRef === proof || (input.decision !== "approved" && input.decision !== "rejected"))
    throw invalid();
  return { decision: input.decision, evidenceRef };
}

function independentMaintainer(entry: Proposal, name: unknown) {
  const user = key(name);
  if ([entry.submitter, entry.reviewerId].includes(user)) throw forbidden();
  return user;
}

// A version describes the driver contract. Each action binds independently,
// and retiring a release cannot free its bindings for a different proposal.
function checkBindings(entries: Release[]) {
  const bindings = new Set<string>();
  for (const entry of entries) {
    for (const action of entry.actions) {
      const binding = `${entry.version}:${action}`;
      if (bindings.has(binding)) throw conflict();
      bindings.add(binding);
    }
  }
}

function checkReserved(entries: Proposal[], candidate?: Proposal) {
  checkBindings(entries.filter((entry) => entry.publishedBy || entry === candidate));
}

const indexHeader = {
  /** ANPA document format. */
  format: "anpa",
  /** Version of the public capability catalog. */
  schemaVersion: 1,
  /** Identifies an independent index, without any CodePlan dependency. */
  kind: "capability-catalog",
} as const;

function capabilityIndex(tenant: string, capabilities: Release[]) {
  const body = {
    ...indexHeader,
    /** Authenticated tenant, shared by all entries in this document. */
    tenant,
    /** Published, non-retired contracts without evidence or local bindings. */
    capabilities,
  };
  return {
    ...body,
    /** Checksum of the canonical public projection, not an execution grant. */
    sha256: digest(JSON.stringify(body)),
  };
}

export function parseDesktopCapabilityIndex(value: unknown) {
  const raw = fields(value, ...Object.keys(indexHeader), "tenant", "capabilities", "sha256");
  if (
    Object.entries(indexHeader).some(([name, expected]) => raw[name] !== expected) ||
    !Array.isArray(raw.capabilities) ||
    raw.capabilities.length > limits.entries
  )
    throw invalid();
  const capabilities = raw.capabilities.map((item): Release => {
    const entry = fields(item, "id", "capability", "version", "actions");
    const actions = publicActions(entry.actions);
    if (
      entry.capability !== capability ||
      JSON.stringify(entry.actions) !== JSON.stringify(actions)
    )
      throw invalid();
    return { id: checksum(entry.id), capability, version: toolVersion(entry.version), actions };
  });
  if (new Set(capabilities.map(({ id }) => id)).size !== capabilities.length) throw invalid();
  checkBindings(capabilities);
  const index = capabilityIndex(key(raw.tenant), capabilities);
  if (index.sha256 !== raw.sha256) throw new Error("ANPA capability catalog digest mismatch.");
  return index;
}

function receipt(entry: Proposal) {
  return {
    /** Identifier used for inspection, review, publication and withdrawal. */
    id: entry.id,
    /** Derived from the recorded decisions so that a client cannot set it directly. */
    status: entry.retiredBy
      ? "retired"
      : entry.publishedBy
        ? "published"
        : (entry.review?.decision ?? "pending_review"),
  } as const;
}

function dashboardCapability(entry: Proposal) {
  const { id, status } = receipt(entry);
  return {
    id,
    capability: entry.capability,
    version: entry.version,
    status,
    /** Submission time in Unix milliseconds, or null when the record has no timestamp. */
    submittedAt: entry.submittedAt ?? null,
  };
}

function restore(tenant: string, value: unknown) {
  const raw = fields(
    value,
    "id",
    "capability",
    "version",
    "actions",
    "proof",
    "submitter",
    "reviewerId",
    "review",
    "publishedBy",
    "retiredBy",
    "submittedAt",
  );
  const entry = proposal(tenant, key(raw.submitter), key(raw.reviewerId), raw);
  if (entry.id !== raw.id) throw unavailable();
  if (raw.review !== undefined)
    entry.review = decision(fields(raw.review, "decision", "evidenceRef"), entry.proof);
  if (raw.publishedBy !== undefined) {
    if (entry.review?.decision !== "approved") throw unavailable();
    entry.publishedBy = independentMaintainer(entry, raw.publishedBy);
  }
  if (raw.retiredBy !== undefined) {
    if (!entry.publishedBy) throw unavailable();
    entry.retiredBy = independentMaintainer(entry, raw.retiredBy);
  }
  if (raw.submittedAt !== undefined) {
    if (
      typeof raw.submittedAt !== "number" ||
      !Number.isSafeInteger(raw.submittedAt) ||
      raw.submittedAt < 0
    )
      throw unavailable();
    entry.submittedAt = raw.submittedAt;
  }
  return entry;
}

async function checkPrivate(path: string, directory: boolean) {
  const info = await lstat(path);
  if (
    (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw unavailable();
}

function restoreEntries(tenant: string, value: unknown): Proposal[] {
  try {
    const state = fields(value, "schemaVersion", "entries");
    if (
      state.schemaVersion !== 1 ||
      !Array.isArray(state.entries) ||
      state.entries.length > limits.entries
    )
      throw unavailable();
    const entries = state.entries.map((entry) => restore(tenant, entry));
    checkReserved(entries);
    if (new Set(entries.map(({ id }) => id)).size !== entries.length) throw unavailable();
    return entries;
  } catch {
    throw unavailable();
  }
}

async function readEntries(tenant: string, path: string): Promise<Proposal[]> {
  try {
    await checkPrivate(path, false);
    return restoreEntries(tenant, await readObject(path, limits.bytes));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unavailable();
  }
}

const selectCatalog = "SELECT payload FROM anpa_desktop_catalog WHERE tenant=?";
const insertCatalog = "INSERT INTO anpa_desktop_catalog(tenant,payload) VALUES(?,?)";

function payload(entries: Proposal[]) {
  const encoded = JSON.stringify({ schemaVersion: 1, entries });
  if (Buffer.byteLength(encoded) > limits.bytes)
    throw new NativeRequestError(429, "Desktop catalog capacity reached.");
  return encoded;
}

async function readSqlEntries(session: NativeSqlSession, tenant: string, lock = false) {
  const rows = await session.read(lock ? `${selectCatalog} FOR UPDATE` : selectCatalog, [tenant]);
  if (!rows.length && !lock) return [];
  const stored = rows[0]?.payload;
  if (
    rows.length !== 1 ||
    !stored ||
    Buffer.byteLength(typeof stored === "string" ? stored : JSON.stringify(stored)) > limits.bytes
  )
    throw unavailable();
  return restoreEntries(tenant, typeof stored === "string" ? JSON.parse(stored) : stored);
}

function update(
  entries: Proposal[],
  action: Exclude<
    CatalogOperation,
    | "capability-catalog"
    | "capability-index"
    | "capability-inspect"
    | "capability-next"
    | "capability-import"
  >,
  tenant: string,
  user: string,
  input: Record<string, unknown>,
  reviewers: string[],
) {
  if (action === "capability-submit") {
    fields(input, "capability", "version", "actions", "proof", "consent");
    const reviewer = reviewers.find((name) => name !== user);
    if (input.consent !== true || !reviewer) throw forbidden();
    const entry = proposal(tenant, user, key(reviewer), input);
    const existing = entries.find(({ id }) => id === entry.id);
    if (existing) return existing;
    if (entries.length >= limits.entries)
      throw new NativeRequestError(429, "Desktop catalog capacity reached.");
    entry.submittedAt = Date.now();
    entries.push(entry);
    checkReserved(entries, entry);
    return entry;
  }

  if (action === "capability-review") fields(input, "id", "decision", "evidenceRef");
  else fields(input, "id");
  const id = checksum(input.id);
  const entry = entries.find((item) => item.id === id);
  if (!entry) throw notFound();
  if (action === "capability-review") {
    if (entry.reviewerId !== user) throw notFound();
    const review = decision(input, entry.proof);
    if (
      entry.review &&
      (entry.review.decision !== review.decision || entry.review.evidenceRef !== review.evidenceRef)
    )
      throw conflict();
    entry.review = review;
  } else {
    const maintainer = independentMaintainer(entry, user);
    if (action === "capability-publish") {
      if (entry.review?.decision !== "approved" || entry.retiredBy) throw conflict();
      checkReserved(entries, entry);
      entry.publishedBy ??= maintainer;
    } else {
      if (!entry.publishedBy) throw conflict();
      entry.retiredBy ??= maintainer;
    }
  }
  return entry;
}

/** Tenant directory of reviewed contracts. Publication grants no access to a desktop. */
export function createDesktopCatalog(source: string | NativeSqlStore, legacyDirectory?: string) {
  const database = typeof source === "string" ? undefined : source;
  const directory = typeof source === "string" ? source : legacyDirectory;
  if (directory !== undefined && !isAbsolute(directory))
    throw new Error("Use an absolute desktop catalog directory path.");

  async function catalogPath(tenant: string) {
    if (directory === undefined) throw notFound();
    await checkPrivate(directory, true);
    return join(await realpath(directory), `${digest(tenant)}.json`);
  }

  async function load(tenant: string) {
    return database
      ? readSqlEntries(database, tenant)
      : readEntries(tenant, await catalogPath(tenant));
  }

  async function dashboardEntries(tenantName: string) {
    const tenant = key(tenantName);
    const entries = await load(tenant).catch((error: unknown) => {
      if (error instanceof NativeRequestError) throw error;
      throw unavailable();
    });
    if (entries.every((entry) => entry.submittedAt !== undefined)) return entries;
    const fallback = database
      ? Date.now()
      : await lstat(await catalogPath(tenant)).then(
          ({ mtimeMs }) => Math.trunc(mtimeMs),
          () => Date.now(),
        );
    return entries.map((entry) =>
      entry.submittedAt === undefined ? { ...entry, submittedAt: fallback } : entry,
    );
  }

  async function dashboard(tenantName: string) {
    const entries = await dashboardEntries(tenantName);
    const counts = { pendingReview: 0, approved: 0, rejected: 0, published: 0, retired: 0 };
    const capabilities = entries.map((entry) => {
      const view = dashboardCapability(entry);
      counts[view.status === "pending_review" ? "pendingReview" : view.status]++;
      return view;
    });
    return {
      total: entries.length,
      ...counts,
      capabilities: capabilities.slice(-limits.page).reverse(),
    };
  }

  async function dashboardPage(
    tenantName: string,
    after?: unknown,
    requestedCapability?: typeof capability,
  ) {
    const cursor = after === undefined ? "" : checksum(after);
    const matching = (await dashboardEntries(tenantName))
      .filter(
        (entry) =>
          entry.id > cursor &&
          (requestedCapability === undefined || entry.capability === requestedCapability),
      )
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const entries = matching.slice(0, limits.page).map((entry) => {
      const view = dashboardCapability(entry);
      return view.status === "published" ? { ...view, actions: entry.actions } : view;
    });
    const last = entries.at(-1);
    return {
      entries,
      ...(last && matching.length > limits.page ? { next: last.id } : {}),
    };
  }

  function dashboardVersions(tenantName: string, name: unknown, after?: unknown) {
    if (name !== capability) throw invalid();
    return dashboardPage(tenantName, after, name);
  }

  async function dashboardFamilies(tenantName: string) {
    const latest = (await dashboardEntries(tenantName)).at(-1);
    if (!latest) return { entries: [] };
    const view = dashboardCapability(latest);
    return { entries: [view.status === "published" ? { ...view, actions: latest.actions } : view] };
  }

  async function importCatalog(store: NativeSqlStore, tenant: string) {
    const path = await catalogPath(tenant).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw notFound();
      throw error;
    });
    return withFileLock(`${path}.lock`, async () => {
      const entries = await readEntries(tenant, path);
      if (!entries.length) throw notFound();
      return store.transaction(async (session) => {
        // The tenant row is also the durable import marker. Never merge or revive an old release.
        if ((await session.read(`${selectCatalog} FOR UPDATE`, [tenant])).length) throw conflict();
        await session.write(insertCatalog, [tenant, payload(entries)]);
        return {
          /** Import completed in a single transaction, including outstanding and retired proposals. */
          imported: true,
          /** Number of private catalog records, not just the visible releases. */
          count: entries.length,
        };
      });
    });
  }

  async function run(
    action: CatalogOperation,
    actor: Actor,
    input: Record<string, unknown>,
    reviewers: string[] = [],
  ) {
    if (!isCatalogOperation(action) || catalogOperations[action] !== actor.role) throw forbidden();
    const tenant = key(actor.tenant);
    const user = key(actor.user);
    try {
      switch (action) {
        case "capability-import":
          fields(input);
          if (!database) throw notFound();
          return await importCatalog(database, tenant);
        case "capability-index":
        case "capability-catalog": {
          fields(input);
          const capabilities = (await load(tenant))
            .filter((entry) => entry.publishedBy && !entry.retiredBy)
            .map(({ id, capability, version, actions }) => ({ id, capability, version, actions }));
          if (action === "capability-index") return capabilityIndex(tenant, capabilities);
          return {
            /** Only public release metadata, excluding identities and evidence. */
            capabilities,
          };
        }
        case "capability-inspect": {
          const id = checksum(fields(input, "id").id);
          const entry = (await load(tenant)).find((item) => item.id === id);
          if (entry?.reviewerId !== user) throw notFound();
          return { ...entry, ...receipt(entry) };
        }
        case "capability-next": {
          const skipped = new Set<string>();
          const raw = fields(input, "skip");
          if (raw.skip !== undefined) {
            if (!Array.isArray(raw.skip) || raw.skip.length > limits.entries) throw invalid();
            for (const item of raw.skip) skipped.add(checksum(item));
          }
          const pending = (await load(tenant))
            .filter(
              (entry) =>
                entry.reviewerId === user && entry.review === undefined && !skipped.has(entry.id),
            )
            .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
          const entry = pending[0];
          if (!entry) return { status: "idle" as const };
          return receipt(entry);
        }
      }
      const apply = (entries: Proposal[]) =>
        receipt(update(entries, action, tenant, user, input, reviewers));
      if (database)
        return await database.transaction(async (session) => {
          await session.write(`${insertCatalog} ON DUPLICATE KEY UPDATE tenant=tenant`, [
            tenant,
            payload([]),
          ]);
          const entries = await readSqlEntries(session, tenant, true);
          const result = apply(entries);
          await session.write("UPDATE anpa_desktop_catalog SET payload=? WHERE tenant=?", [
            payload(entries),
            tenant,
          ]);
          return result;
        });
      const path = await catalogPath(tenant);
      return await withFileLock(`${path}.lock`, async () => {
        const entries = await readEntries(tenant, path);
        const result = apply(entries);
        await atomicWriteObject(path, { schemaVersion: 1, entries });
        return result;
      });
    } catch (error) {
      if (error instanceof NativeRequestError) throw error;
      if (error instanceof LocalStateBusy)
        throw new NativeRequestError(429, "Desktop catalog is busy.");
      throw unavailable();
    }
  }
  async function unpublished(tenantName: string) {
    return (await dashboardEntries(tenantName))
      .filter(
        (entry) => entry.review?.decision === "approved" && !entry.publishedBy && !entry.retiredBy,
      )
      .map(({ id, submitter, reviewerId }) => ({
        /** Approved proposal waiting for an independent maintainer. */
        id,
        submitter,
        reviewerId,
      }));
  }
  return { run, dashboard, dashboardPage, dashboardVersions, dashboardFamilies, unpublished };
}
