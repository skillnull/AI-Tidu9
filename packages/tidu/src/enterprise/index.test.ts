import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createEmptyEnterpriseState,
  createEnterpriseControlPlane,
  createInMemoryEnterpriseStateRepository,
  type EnterpriseState,
  planPersonalToEnterpriseEnrollment,
} from "./index.js";
import {
  createPostgresqlEnterpriseStateRepository,
  initializePostgresqlEnterpriseStorage,
  type PostgresqlQueryResult,
} from "./postgresql.js";
import { createPrivateFileArtifactStore } from "./private-artifacts.js";

const createPilotState = (): EnterpriseState => ({
  ...createEmptyEnterpriseState(),
  scopes: [
    { id: "tenant-acme", name: "Acme", type: "tenant", parentId: null },
    { id: "org-ai", name: "AI", type: "organization", parentId: "tenant-acme" },
    { id: "team-platform", name: "Platform", type: "team", parentId: "org-ai" },
    {
      id: "user-alice",
      name: "Alice",
      type: "user",
      parentId: "team-platform",
    },
  ],
  identities: [
    {
      id: "alice",
      displayName: "Alice",
      roles: ["member"],
      scopeIds: ["user-alice"],
    },
  ],
  policies: [
    {
      id: "block-secrets",
      mode: "mandatory",
      scopeId: "tenant-acme",
      action: "external-secret",
      allow: false,
      reason: "Secrets stay private.",
    },
    {
      id: "prefer-cheap",
      mode: "advisory",
      scopeId: "org-ai",
      action: "model-select",
      allow: true,
      reason: "Prefer the lowest-cost capable model.",
    },
  ],
  capabilities: [
    {
      id: "skill-release",
      kind: "skill",
      name: "Release assistant",
      scopeIds: ["org-ai"],
      private: true,
      version: "1.0.0",
    },
  ],
  resources: [
    {
      id: "company-gpt",
      name: "Company GPT",
      provider: "openai",
      ownership: "enterprise",
      ownerIdentityId: null,
      scopeIds: ["tenant-acme"],
    },
    {
      id: "alice-local",
      name: "Alice local",
      provider: "ollama",
      ownership: "user",
      ownerIdentityId: "alice",
      scopeIds: ["user-alice"],
    },
  ],
  quotaPools: [
    {
      id: "pool-gpt",
      resourceId: "company-gpt",
      scopeId: "tenant-acme",
      capacity: 1000,
      remaining: 1000,
      reserved: 0,
      settled: 0,
      cycleEndsAt: "2026-11-01T00:00:00.000Z",
      shareAfter: "2026-10-31T00:00:00.000Z",
    },
  ],
  quotaAllocations: [
    {
      id: "allocation-platform",
      poolId: "pool-gpt",
      scopeId: "team-platform",
      limit: 700,
      reserved: 0,
      settled: 0,
    },
    {
      id: "allocation-other",
      poolId: "pool-gpt",
      scopeId: "org-ai",
      limit: 300,
      reserved: 0,
      settled: 0,
    },
  ],
});

test("inherits mandatory and advisory policy without hiding allowed capabilities", async () => {
  const controlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(createPilotState()),
  );

  assert.deepEqual(await controlPlane.evaluatePolicy("user-alice", "external-secret"), {
    allowed: false,
    mandatoryPolicyIds: ["block-secrets"],
    advisories: [],
  });
  assert.deepEqual(await controlPlane.evaluatePolicy("user-alice", "model-select"), {
    allowed: true,
    mandatoryPolicyIds: [],
    advisories: ["Prefer the lowest-cost capable model."],
  });
  assert.equal((await controlPlane.listCapabilities("user-alice"))[0]?.id, "skill-release");
  assert.equal(await controlPlane.authorizeIdentity("alice", "user-alice", "member"), true);
  assert.equal(await controlPlane.authorizeIdentity("alice", "user-alice", "administrator"), false);
});

test("combines enterprise-purchased resources with the current user's resources", async () => {
  const controlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(createPilotState()),
  );
  const resources = await controlPlane.listResources("user-alice", "alice");
  assert.deepEqual(
    resources.map((resource) => resource.id),
    ["company-gpt", "alice-local"],
  );
  assert.deepEqual(await controlPlane.listResources("user-alice", "bob"), [resources[0]]);
});

test("reserves, settles, releases, and shares hierarchical quota atomically", async () => {
  const controlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(createPilotState()),
  );
  const reservations = await Promise.all([
    controlPlane.reserveQuota("allocation-platform", "request-1", 100),
    controlPlane.reserveQuota("allocation-platform", "request-2", 200),
  ]);
  assert.equal(reservations.length, 2);
  await controlPlane.settleQuota("request-1", 80);
  await controlPlane.releaseQuota("request-2");
  await assert.rejects(
    controlPlane.shareAllocation(
      "allocation-platform",
      "allocation-other",
      50,
      new Date("2026-10-30T23:59:59.000Z"),
    ),
    /not active/u,
  );
  await controlPlane.shareAllocation(
    "allocation-platform",
    "allocation-other",
    50,
    new Date("2026-10-31T00:00:01.000Z"),
  );
  const state = await controlPlane.snapshot();
  assert.deepEqual(state.quotaPools[0], {
    ...createPilotState().quotaPools[0],
    remaining: 920,
    settled: 80,
  });
  assert.equal(state.quotaAllocations[0]?.limit, 650);
  assert.equal(state.quotaAllocations[1]?.limit, 350);
});

test("employee model requests require a matching published resource and explicit request units", async () => {
  const initial = createPilotState();
  const cycleEndsAt = new Date(Date.now() + 60_000).toISOString();
  const basePools = initial.quotaPools.map((pool) => ({
    ...pool,
    unit: "token" as const,
    cycleEndsAt,
  }));
  const controlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository({ ...initial, quotaPools: basePools }),
  );
  const access = {
    identityId: "alice",
    scopeId: "user-alice",
    actions: ["model.inference"],
    resourceId: "company-gpt",
  };
  await assert.rejects(controlPlane.authorizeRequest(access), {
    code: "ENTERPRISE_REQUEST_QUOTA_NOT_CONFIGURED",
  });
  await assert.rejects(controlPlane.authorizeRequest({ ...access, resourceId: "unpublished" }), {
    code: "ENTERPRISE_MODEL_NOT_AVAILABLE",
  });
  const { contractVersion: _contractVersion, revision: _revision, ...configuration } = initial;
  const tokenPool = basePools[0];
  assert.ok(tokenPool);
  const requestPool = { ...tokenPool, id: "requests", unit: "request" as const };
  const expiredRequestPool = {
    ...requestPool,
    id: "expired-requests",
    cycleEndsAt: new Date(0).toISOString(),
  };
  await controlPlane.publish(
    {
      ...configuration,
      quotaPools: [...basePools, requestPool, expiredRequestPool],
      quotaAllocations: [
        ...configuration.quotaAllocations,
        {
          id: "allocation-requests",
          poolId: "requests",
          scopeId: "team-platform",
          limit: 2,
          reserved: 0,
          settled: 0,
        },
        ...["user-alice", "team-platform"].map((scopeId) => ({
          id: `expired-${scopeId}`,
          poolId: expiredRequestPool.id,
          scopeId,
          limit: 1,
          reserved: 0,
          settled: 0,
        })),
      ],
    },
    initial.revision,
  );
  assert.deepEqual(await controlPlane.authorizeRequest(access), {
    tenantId: "tenant-acme",
    allocationId: "allocation-requests",
  });
  const results = await Promise.allSettled([
    controlPlane.admitRequest(access),
    controlPlane.admitRequest(access),
    controlPlane.admitRequest(access),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  const denied = results.find((result) => result.status === "rejected");
  assert.equal(denied?.reason.code, "ENTERPRISE_QUOTA_EXHAUSTED");
  const state = await controlPlane.snapshot();
  assert.equal(state.quotaPools.find((pool) => pool.id === "requests")?.settled, 2);
  assert.equal(state.quotaPools.find((pool) => pool.id === "pool-gpt")?.settled, 0);
  assert.equal(state.quotaPools.find((pool) => pool.id === "expired-requests")?.settled, 0);
  assert.deepEqual(
    state.quotaReservations.map(({ status }) => status),
    ["settled", "settled"],
  );
});

test("shows an administrator key once and revokes sessions on rotation", async () => {
  const controlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(createPilotState()),
  );
  const firstKey = await controlPlane.initializeAdministratorKey();
  await assert.rejects(controlPlane.initializeAdministratorKey(), /already initialized/u);
  const persistedState = await controlPlane.snapshot();
  assert.equal(JSON.stringify(persistedState).includes(firstKey.key), false);
  const session = await controlPlane.authenticateAdministrator(firstKey.key);
  assert.equal(await controlPlane.validateAdministratorSession(session.id), true);
  await controlPlane.rotateAdministratorKey();
  assert.equal(await controlPlane.validateAdministratorSession(session.id), false);
  await assert.rejects(controlPlane.authenticateAdministrator(firstKey.key), /failed/u);
  await controlPlane.recoverAdministratorKey(true, "Approved host recovery");
  assert.equal(
    (await controlPlane.snapshot()).securityAudit.at(-1)?.action,
    "administrator-key-host-recovery",
  );
});

test("validates administrator sessions across stateless control-plane instances", async () => {
  const repository = createInMemoryEnterpriseStateRepository(createPilotState());
  const firstGateway = createEnterpriseControlPlane(repository);
  const secondGateway = createEnterpriseControlPlane(repository);
  const administratorKey = await firstGateway.initializeAdministratorKey();
  const session = await firstGateway.authenticateAdministrator(administratorKey.key);

  assert.equal(await secondGateway.validateAdministratorSession(session.id), true);
  await secondGateway.revokeAdministratorSessions();
  assert.equal(await firstGateway.validateAdministratorSession(session.id), false);
});

test("rejects publication based on a snapshot superseded by accounting and administrator changes", async () => {
  const initial = createPilotState();
  const cycleEndsAt = new Date(Date.now() + 60_000).toISOString();
  const repository = createInMemoryEnterpriseStateRepository();
  let pauseNextPublication = false;
  let publicationStarted: () => void = () => undefined;
  let resumePublication: () => void = () => undefined;
  const publicationBlocked = new Promise<void>((resolve) => {
    publicationStarted = resolve;
  });
  const publicationResumed = new Promise<void>((resolve) => {
    resumePublication = resolve;
  });
  const controlPlane = createEnterpriseControlPlane({
    load: repository.load,
    save: async (state, expectedRevision) => {
      if (pauseNextPublication) {
        pauseNextPublication = false;
        publicationStarted();
        await publicationResumed;
      }
      return repository.save(state, expectedRevision);
    },
  });
  const created = await controlPlane.publish(
    {
      ...initial,
      quotaPools: initial.quotaPools.map((pool) => ({
        ...pool,
        unit: "request" as const,
        cycleEndsAt,
      })),
    },
    initial.revision,
  );
  assert.equal(created.guidanceRevision, 1);
  await controlPlane.initializeAdministratorKey();
  const snapshot = await controlPlane.snapshot();
  const reviseFirstScope = (state: EnterpriseState) => ({
    ...state,
    scopes: state.scopes.map((scope, index) =>
      index === 0 ? { ...scope, name: "Updated tenant" } : scope,
    ),
  });

  pauseNextPublication = true;
  const publication = assert.rejects(
    controlPlane.publish(reviseFirstScope(snapshot), snapshot.revision),
    { code: "CONFIGURATION_CONFLICT" },
  );
  await publicationBlocked;
  try {
    await controlPlane.admitRequest({
      identityId: "alice",
      scopeId: "user-alice",
      actions: ["model.inference"],
      resourceId: "company-gpt",
    });
    await controlPlane.rotateAdministratorKey();
  } finally {
    resumePublication();
  }
  await publication;
  const latest = await controlPlane.snapshot();
  assert.equal(latest.revision, snapshot.revision + 2);
  assert.equal(latest.guidanceRevision, snapshot.guidanceRevision);
  assert.equal(latest.scopes[0]?.name, snapshot.scopes[0]?.name);
  assert.equal(latest.quotaPools[0]?.settled, 1);
  assert.notEqual(latest.administratorKey?.id, snapshot.administratorKey?.id);
  assert.equal(latest.securityAudit.at(-1)?.action, "administrator-key-rotation");

  const published = await controlPlane.publish(reviseFirstScope(latest), latest.revision);
  assert.equal(published.scopes[0]?.name, "Updated tenant");
  assert.equal(published.guidanceRevision, latest.guidanceRevision + 1);
  assert.deepEqual(published.quotaReservations, latest.quotaReservations);
  assert.deepEqual(published.administratorKey, latest.administratorKey);
  assert.deepEqual(published.securityAudit, latest.securityAudit);
});

test("rejects invalid quota allocations and reservation aggregates before publishing", async () => {
  const controlPlane = createEnterpriseControlPlane(
    createInMemoryEnterpriseStateRepository(createPilotState()),
  );
  const pilotState = createPilotState();
  const invalidAllocation = {
    ...pilotState,
    quotaAllocations: [
      ...pilotState.quotaAllocations,
      {
        id: "allocation-invalid",
        poolId: "pool-missing",
        scopeId: "scope-missing",
        limit: -1,
        reserved: 0,
        settled: 0,
      },
    ],
  };
  const {
    contractVersion: _contractVersion,
    revision: _revision,
    ...invalidUpdate
  } = invalidAllocation;
  await assert.rejects(
    controlPlane.publish(invalidUpdate, pilotState.revision),
    /allocation-invalid is invalid/u,
  );

  const inconsistentReservations = {
    ...pilotState,
    quotaAllocations: pilotState.quotaAllocations.map((allocation, index) =>
      index === 0 ? { ...allocation, reserved: 10 } : allocation,
    ),
    quotaPools: pilotState.quotaPools.map((pool) => ({
      ...pool,
      remaining: pool.remaining - 10,
      reserved: 10,
    })),
  };
  const {
    contractVersion: _reservationContractVersion,
    revision: _reservationRevision,
    ...inconsistentUpdate
  } = inconsistentReservations;
  await assert.rejects(
    controlPlane.publish(inconsistentUpdate, pilotState.revision),
    /does not match its reservations/u,
  );
});

test("preflights staged personal-to-enterprise enrollment", () => {
  const blocked = planPersonalToEnterpriseEnrollment({
    runtimeActive: true,
    enterpriseEndpointVerified: false,
    encryptedSnapshotAvailable: true,
  });
  assert.equal(blocked.compatible, false);
  assert.equal(blocked.blockers.length, 2);
  assert.equal(blocked.encryptedSnapshotRequired, true);
});

test("isolates bounded private artifacts by scope", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "tidu-enterprise-artifacts-"));
  try {
    const store = createPrivateFileArtifactStore(rootDirectory);
    await store.put("team-platform", "result.bin", new Uint8Array([1, 2, 3]));
    assert.deepEqual(await store.get("team-platform", "result.bin"), Buffer.from([1, 2, 3]));
    assert.equal(await store.get("org-ai", "result.bin"), undefined);
    assert.equal(await store.delete("team-platform", "result.bin"), true);
  } finally {
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test("rejects linked private-artifact scopes without touching the linked directory", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "tidu-enterprise-artifact-root-"));
  const outsideDirectory = await mkdtemp(join(tmpdir(), "tidu-enterprise-artifact-outside-"));
  try {
    await mkdir(join(rootDirectory, "private"));
    await symlink(outsideDirectory, join(rootDirectory, "private", "team-platform"), "dir");
    const store = createPrivateFileArtifactStore(join(rootDirectory, "private"));

    await assert.rejects(
      store.put("team-platform", "result.bin", new Uint8Array([1, 2, 3])),
      /real directory/u,
    );
    await assert.rejects(access(join(outsideDirectory, "result.bin")), /ENOENT/u);
  } finally {
    await rm(rootDirectory, { recursive: true, force: true });
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test("initializes and updates PostgreSQL enterprise state with compare-and-swap", async () => {
  let state = createEmptyEnterpriseState();
  const statements: string[] = [];
  const client = {
    query: async <Row>(statement: string, parameters: readonly unknown[] = []) => {
      statements.push(statement);
      if (statement.includes("RETURNING revision")) {
        if (parameters[2] !== state.revision) {
          return { rows: [], rowCount: 0 } as PostgresqlQueryResult<Row>;
        }
        state = JSON.parse(String(parameters[1])) as EnterpriseState;
        return {
          rows: [{ revision: String(state.revision), state_json: state }] as Row[],
          rowCount: 1,
        };
      }
      if (statement.startsWith("SELECT")) {
        return {
          rows: [{ revision: String(state.revision), state_json: state }] as Row[],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 } as PostgresqlQueryResult<Row>;
    },
  };

  await initializePostgresqlEnterpriseStorage(client);
  const repository = createPostgresqlEnterpriseStateRepository(client);
  const saved = await repository.save(state, 0);
  assert.equal(saved.revision, 1);
  assert.equal((await repository.load()).revision, 1);
  assert.equal(
    statements.some((statement) => statement.includes("JSONB")),
    true,
  );
});
