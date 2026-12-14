import assert from "node:assert/strict";
import test from "node:test";

import type { PostgresqlQueryResult } from "../enterprise/postgresql.js";
import {
  createInMemoryScalingTaskStore,
  createProviderFailoverExecutor,
  createScalingControlPlane,
  createScalingWorkerClient,
  type ScalingTaskRecord,
  type ScalingTaskRequest,
  streamBoundedChunks,
} from "./index.js";
import {
  createPostgresqlScalingTaskStore,
  initializePostgresqlScalingStorage,
} from "./postgresql.js";

const createRequest = (
  id: string,
  tenantId = "tenant-a",
  overrides: Partial<ScalingTaskRequest> = {},
): ScalingTaskRequest => ({
  id,
  tenantId,
  resourceGroup: "general",
  priority: 50,
  maxAttempts: 3,
  memoryBytes: 64 * 1024 * 1024,
  scratchBytes: 128 * 1024 * 1024,
  payloadBytes: 1_024,
  payloadReference: `private://${tenantId}/${id}`,
  ...overrides,
});

test("enforces idempotent admission, tenant isolation, backpressure, and resource bounds", async () => {
  const controlPlane = createScalingControlPlane({
    limits: {
      maxActiveTasks: 2,
      maxTenantActiveTasks: 1,
      maxTaskMemoryBytes: 100 * 1024 * 1024,
    },
  });
  const first = await controlPlane.submit(createRequest("task-1", "tenant-a"));
  assert.equal(first.accepted, true);
  assert.equal((await controlPlane.submit(createRequest("task-1", "tenant-a"))).task.id, "task-1");
  assert.equal(
    (await controlPlane.submit(createRequest("task-2", "tenant-a"))).reason,
    "TENANT_BACKPRESSURE",
  );
  assert.equal((await controlPlane.submit(createRequest("task-3", "tenant-b"))).accepted, true);
  assert.equal(
    (await controlPlane.submit(createRequest("task-4", "tenant-c"))).reason,
    "GLOBAL_BACKPRESSURE",
  );
  assert.equal(await controlPlane.getTask("tenant-b", "task-1"), undefined);
  await assert.rejects(
    controlPlane.submit(
      createRequest("task-large", "tenant-c", { memoryBytes: 100 * 1024 * 1024 + 1 }),
    ),
    /boundary/u,
  );
});

test("keeps admission limits exact under concurrent gateway requests", async () => {
  const store = createInMemoryScalingTaskStore();
  const limits = { maxActiveTasks: 10, maxTenantActiveTasks: 10 };
  const firstControlPlane = createScalingControlPlane({ store, limits });
  const secondControlPlane = createScalingControlPlane({ store, limits });
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, taskIndex) =>
      (taskIndex % 2 === 0 ? firstControlPlane : secondControlPlane).submit(
        createRequest(`concurrent-${taskIndex}`),
      ),
    ),
  );
  assert.equal(results.filter((result) => result.accepted).length, 10);
  assert.equal(results.filter((result) => result.reason === "GLOBAL_BACKPRESSURE").length, 40);
});

test("leases fairly across tenants and scales horizontally across workers", async () => {
  const controlPlane = createScalingControlPlane();
  for (const request of [
    createRequest("a-high", "tenant-a", { priority: 100 }),
    createRequest("a-low", "tenant-a", { priority: 1 }),
    createRequest("b", "tenant-b"),
    createRequest("c", "tenant-c"),
  ]) {
    await controlPlane.submit(request);
  }
  for (const workerId of ["worker-1", "worker-2"]) {
    controlPlane.registerWorker({
      id: workerId,
      version: "0.7.0",
      resourceGroups: ["general"],
      tenantIds: [],
      concurrency: 2,
    });
  }

  const leases = [
    await controlPlane.leaseNext("worker-1"),
    await controlPlane.leaseNext("worker-2"),
    await controlPlane.leaseNext("worker-1"),
    await controlPlane.leaseNext("worker-2"),
  ];
  assert.deepEqual(
    leases.map((task) => task?.tenantId),
    ["tenant-a", "tenant-b", "tenant-c", "tenant-a"],
  );
  assert.equal(leases[0]?.id, "a-high");
  assert.equal(
    controlPlane.workers().reduce((total, worker) => total + worker.activeLeaseCount, 0),
    4,
  );
});

test("recovers checkpoints after injected worker failure and expired leases", async () => {
  const baseTime = new Date("2026-10-13T00:00:00.000Z");
  const controlPlane = createScalingControlPlane({ limits: { leaseMilliseconds: 100 } });
  await controlPlane.submit(createRequest("recoverable"), baseTime);
  controlPlane.registerWorker(
    {
      id: "worker-old",
      version: "0.6.0",
      resourceGroups: ["general"],
      tenantIds: [],
      concurrency: 1,
    },
    baseTime,
  );
  controlPlane.registerWorker(
    {
      id: "worker-new",
      version: "0.7.0",
      resourceGroups: ["general"],
      tenantIds: [],
      concurrency: 1,
    },
    baseTime,
  );
  const firstDispatch = await controlPlane.leaseNext("worker-old", baseTime);
  assert.ok(firstDispatch);
  assert.equal(firstDispatch.attempt, 1);
  const retried = await controlPlane.fail(
    "worker-old",
    "recoverable",
    firstDispatch.lease.generation,
    { retryable: true, reason: "injected-crash", checkpoint: "step:2" },
    baseTime,
  );
  assert.equal(retried.status, "queued");
  const recovered = await controlPlane.leaseNext("worker-new", baseTime);
  assert.equal(recovered?.checkpoint, "step:2");
  assert.equal(recovered?.attempt, 2);

  const afterExpiry = new Date(baseTime.getTime() + 101);
  await controlPlane.heartbeatWorker("worker-old", afterExpiry);
  const expiredRecovery = await controlPlane.leaseNext("worker-old", afterExpiry);
  assert.equal(expiredRecovery?.id, "recoverable");
  assert.equal(expiredRecovery?.attempt, 3);
});

test("preserves a renewed dispatch generation and rejects expired and superseded worker results", async () => {
  const baseTime = new Date("2026-10-13T00:00:00.000Z");
  const clock = (elapsed: number) => new Date(baseTime.getTime() + elapsed);
  const controlPlane = createScalingControlPlane({ limits: { leaseMilliseconds: 100 } });
  const worker = createScalingWorkerClient(
    controlPlane,
    {
      id: "worker-repeat",
      version: "0.7.0",
      resourceGroups: ["general"],
      tenantIds: [],
      concurrency: 1,
    },
    baseTime,
  );
  await controlPlane.submit(createRequest("reassigned"), baseTime);
  const first = await worker.lease(baseTime);
  assert.ok(first);
  const renewed = await worker.renew(first.id, first.lease.generation, clock(50));
  assert.equal(renewed.lease.generation, first.lease.generation);
  assert.equal(renewed.lease.expiresAt, clock(150).toISOString());
  const stale = { code: "CONFIGURATION_CONFLICT" };
  const workerFailure = { reason: "Cancelled by worker", retryable: true };
  await assert.rejects(
    worker.complete(first.id, first.lease.generation, "Late result", clock(150)),
    stale,
  );
  await assert.rejects(
    worker.fail(first.id, first.lease.generation, workerFailure, clock(150)),
    stale,
  );
  await assert.rejects(worker.renew(first.id, first.lease.generation, clock(150)), stale);

  const reassigned = await worker.lease(clock(151));
  assert.ok(reassigned);
  assert.equal(reassigned.id, first.id);
  assert.equal(reassigned.lease.workerId, first.lease.workerId);
  assert.notEqual(reassigned.lease.generation, first.lease.generation);
  await assert.rejects(
    worker.complete(first.id, first.lease.generation, "Superseded result", clock(152)),
    stale,
  );
  await assert.rejects(
    worker.fail(first.id, first.lease.generation, workerFailure, clock(152)),
    stale,
  );
  const verified = await worker.complete(
    reassigned.id,
    reassigned.lease.generation,
    "Verified result",
    clock(153),
  );
  assert.equal(verified.status, "completed");
  assert.equal(verified.outcome, "Verified result");
});

test("checks the lease deadline again at the storage write", async () => {
  const baseTime = new Date("2026-10-13T00:00:00.000Z");
  const deadline = new Date(baseTime.getTime() + 100);
  const store = createInMemoryScalingTaskStore();
  const controlPlane = createScalingControlPlane({
    limits: { leaseMilliseconds: 100 },
    store: {
      ...store,
      save: (task, revision, guard) =>
        store.save(task, revision, guard === undefined ? undefined : { ...guard, now: deadline }),
    },
  });
  const worker = createScalingWorkerClient(
    controlPlane,
    {
      id: "delayed-worker",
      version: "0.7.0",
      resourceGroups: ["general"],
      tenantIds: [],
      concurrency: 1,
    },
    baseTime,
  );
  await controlPlane.submit(createRequest("delayed-write"), baseTime);
  const task = await worker.lease(baseTime);
  assert.ok(task);
  await assert.rejects(
    worker.complete(task.id, task.lease.generation, "Delayed result", baseTime),
    { code: "CONFIGURATION_CONFLICT" },
  );
  assert.equal((await controlPlane.getTask(task.tenantId, task.id))?.status, "leased");
});

test("streams large output in bounded chunks and rejects total overflow", async () => {
  async function* source() {
    yield new Uint8Array(10);
    yield new Uint8Array(5);
  }
  const chunkSizes: number[] = [];
  for await (const chunk of streamBoundedChunks(source(), {
    maxChunkBytes: 4,
    maxTotalBytes: 15,
  })) {
    chunkSizes.push(chunk.byteLength);
  }
  assert.deepEqual(chunkSizes, [4, 4, 2, 4, 1]);
  await assert.rejects(async () => {
    for await (const _chunk of streamBoundedChunks(source(), {
      maxChunkBytes: 8,
      maxTotalBytes: 14,
    })) {
      // Consume the bounded stream.
    }
  }, /total size boundary/u);
});

test("opens provider circuits and fails over without weakening the result", async () => {
  let currentTime = new Date("2026-10-13T00:00:00.000Z");
  let expensiveAttempts = 0;
  const execute = createProviderFailoverExecutor(
    { failureThreshold: 1, cooldownMilliseconds: 1_000 },
    () => currentTime,
  );
  const candidates = () => [
    {
      id: "cheap-primary",
      execute: async () => {
        throw new Error("provider unavailable");
      },
    },
    {
      id: "specialist-fallback",
      execute: async () => {
        expensiveAttempts += 1;
        return "verified-result";
      },
    },
  ];
  assert.deepEqual(await execute(candidates()), {
    providerId: "specialist-fallback",
    result: "verified-result",
  });
  assert.equal((await execute(candidates())).providerId, "specialist-fallback");
  currentTime = new Date(currentTime.getTime() + 1_001);
  assert.equal((await execute(candidates())).providerId, "specialist-fallback");
  assert.equal(expensiveAttempts, 3);
});

test("supports drain-first rolling upgrades and explicit rollback", async () => {
  const controlPlane = createScalingControlPlane();
  controlPlane.registerWorker({
    id: "worker-v6",
    version: "0.6.0",
    resourceGroups: ["general"],
    tenantIds: [],
    concurrency: 1,
  });
  controlPlane.beginRollingUpgrade("0.7.0", 1);
  assert.equal((await controlPlane.evaluateRollingUpgrade())?.status, "pending");
  controlPlane.registerWorker({
    id: "worker-v7",
    version: "0.7.0",
    resourceGroups: ["general"],
    tenantIds: [],
    concurrency: 1,
  });
  assert.equal((await controlPlane.evaluateRollingUpgrade())?.status, "succeeded");
  assert.equal(
    controlPlane.workers().find((worker) => worker.id === "worker-v6")?.status,
    "draining",
  );
  assert.equal(controlPlane.rollbackRollingUpgrade()?.status, "rolled-back");
  assert.equal(
    controlPlane.workers().find((worker) => worker.id === "worker-v6")?.status,
    "active",
  );
});

test("reports metrics-first health and sampled diagnostics without payloads", async () => {
  const controlPlane = createScalingControlPlane({
    diagnosticSampleRate: 1,
    random: () => 0,
    limits: { maxActiveTasks: 1 },
  });
  await controlPlane.submit(createRequest("queued"));
  const health = await controlPlane.health();
  assert.equal(health.status, "unavailable");
  assert.deepEqual(
    health.alerts.map((alert) => alert.code),
    ["NO_ACTIVE_WORKERS", "QUEUE_CAPACITY_HIGH"],
  );
  const metrics = controlPlane.metrics();
  assert.equal(metrics.counters["tasks.accepted"], 1);
  assert.equal(metrics.gauges["tasks.queued"], 1);
  assert.equal(JSON.stringify(metrics).includes("private://"), false);
});

test("sustains a documented multi-tenant scheduler load without losing tasks", async () => {
  const controlPlane = createScalingControlPlane({
    limits: { maxActiveTasks: 1_200, maxTenantActiveTasks: 200 },
  });
  const taskCount = 1_000;
  const admissionResults = await Promise.all(
    Array.from({ length: taskCount }, (_, taskIndex) => {
      const tenantId = `tenant-${taskIndex % 10}`;
      return controlPlane.submit(createRequest(`load-${taskIndex}`, tenantId));
    }),
  );
  assert.equal(
    admissionResults.every((result) => result.accepted),
    true,
  );
  for (let workerIndex = 0; workerIndex < 10; workerIndex += 1) {
    controlPlane.registerWorker({
      id: `load-worker-${workerIndex}`,
      version: "0.7.0",
      resourceGroups: ["general"],
      tenantIds: [],
      concurrency: 100,
    });
  }
  let completedCount = 0;
  while (completedCount < taskCount) {
    const workerId = `load-worker-${completedCount % 10}`;
    const task = await controlPlane.leaseNext(workerId);
    assert.ok(task);
    await controlPlane.complete(workerId, task.id, task.lease.generation);
    completedCount += 1;
  }
  assert.equal(controlPlane.metrics().counters["tasks.completed"], taskCount);
  assert.equal((await controlPlane.health()).queuedTaskCount, 0);
});

test("persists scaling tasks through the PostgreSQL compare-and-swap adapter", async () => {
  const statements: string[] = [];
  let storedTask: ScalingTaskRecord | undefined;
  const client = {
    query: async <Row>(statement: string, parameters: readonly unknown[] = []) => {
      statements.push(statement);
      if (statement.includes("INSERT INTO tidu_scaling_tasks")) {
        if (storedTask !== undefined)
          return { rows: [], rowCount: 0 } as PostgresqlQueryResult<Row>;
        storedTask = JSON.parse(String(parameters[6])) as ScalingTaskRecord;
        return { rows: [], rowCount: 1 } as PostgresqlQueryResult<Row>;
      }
      if (statement.includes("SELECT COUNT(*) AS active_count")) {
        const activeCount =
          storedTask?.status === "queued" || storedTask?.status === "leased" ? 1 : 0;
        return {
          rows: [{ active_count: String(activeCount) }] as Row[],
          rowCount: 1,
        };
      }
      if (statement.includes("WHERE task_id = $1") && statement.startsWith("SELECT")) {
        return {
          rows:
            storedTask === undefined
              ? []
              : ([
                  {
                    task_id: storedTask.id,
                    revision: String(storedTask.revision),
                    task_json: storedTask,
                  },
                ] as Row[]),
          rowCount: storedTask === undefined ? 0 : 1,
        };
      }
      if (statement.includes("UPDATE tidu_scaling_tasks")) {
        if (storedTask?.revision !== parameters[7]) {
          return { rows: [], rowCount: 0 } as PostgresqlQueryResult<Row>;
        }
        storedTask = JSON.parse(String(parameters[5])) as ScalingTaskRecord;
        return { rows: [], rowCount: 1 } as PostgresqlQueryResult<Row>;
      }
      return { rows: [], rowCount: 0 } as PostgresqlQueryResult<Row>;
    },
  };
  await initializePostgresqlScalingStorage(client);
  let connectionReleases = 0;
  const store = createPostgresqlScalingTaskStore(client, async () => ({
    query: client.query,
    release: () => {
      connectionReleases += 1;
    },
  }));
  const task: ScalingTaskRecord = {
    ...createRequest("postgres-task"),
    revision: 0,
    status: "queued",
    attempt: 0,
    submittedAt: "2026-10-13T00:00:00.000Z",
    availableAt: "2026-10-13T00:00:00.000Z",
    lease: null,
    checkpoint: null,
    outcome: null,
  };
  const controlPlane = createScalingControlPlane({ store });
  assert.equal((await controlPlane.submit(createRequest(task.id))).accepted, true);
  assert.equal(connectionReleases, 1);
  const admissionStart = statements.indexOf("BEGIN ISOLATION LEVEL READ COMMITTED");
  const commit = statements.indexOf("COMMIT");
  assert.equal(
    statements[admissionStart + 1],
    "LOCK TABLE tidu_scaling_tasks IN SHARE ROW EXCLUSIVE MODE",
  );
  assert.ok(
    statements
      .slice(admissionStart, commit)
      .some((statement) => statement.includes("INSERT INTO tidu_scaling_tasks")),
  );
  assert.equal((await store.get(task.id))?.revision, 0);
  assert.equal((await controlPlane.health()).queuedTaskCount, 1);
  assert.equal(
    statements.some(
      (statement) => statement.includes("available_at <=") && statement.includes("SELECT"),
    ),
    false,
  );
  assert.equal(await store.save({ ...task, revision: 1, status: "completed" }, 0), true);
  assert.equal(
    statements.some((statement) => statement.includes("CREATE INDEX")),
    true,
  );
});
