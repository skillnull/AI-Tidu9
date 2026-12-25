import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createPool, type ResultSetHeader, type RowDataPacket } from "mysql2/promise";
import { record, required } from "../client.js";
import { accountTables } from "./accounts.js";
import { recordArchive, releaseArchive } from "./archive.js";
import { desktopCatalogTables } from "./desktop/catalog.js";
import { readArtifact, readObject } from "./files.js";
import { objectReader } from "./http-storage.js";
import type { Actor } from "./identities.js";
import { buildCatalog, buildNetwork, capabilityRoute, maxNetworkRoots } from "./network.js";
import {
  checksum,
  commonProject,
  digest,
  type feedbackSignal,
  inputRecord,
  isDraftBlock,
  isVerificationBlocker,
  isVerificationStage,
  key,
  NativeRequestError,
  normalizePlan,
  planOptimizes,
  portableReplays,
  preparedPlan,
  revisionString,
  samePlanBody,
  samePlanEffect,
  scope,
  signal,
  unassignedReviewer,
} from "./plan.js";
import { sqlServerPool } from "./sqlserver.js";
import {
  isTaskCost,
  startOfRetainedDays,
  statisticsRetentionDays,
  taskContent,
  taskDayMs,
  taskMeasurement,
} from "./task-metrics.js";
import { toolLibraryTables } from "./tool-library-sql.js";
import { callMetricsTables } from "./tool-metrics.js";

export type NativeSqlValue = string | number | null;
export type NativeSqlSession = {
  read(statement: string, values?: readonly NativeSqlValue[]): Promise<Record<string, unknown>[]>;
  write(statement: string, values?: readonly NativeSqlValue[]): Promise<number>;
};
export type NativeSqlStore = NativeSqlSession & {
  readonly sqlServer: boolean;
  transaction<Result>(
    operation: (connection: NativeSqlSession) => Promise<Result>,
  ): Promise<Result>;
  importOnce(
    kind: "accounts" | "calls",
    operation: (connection: NativeSqlSession) => Promise<void>,
  ): Promise<void>;
};

export { type Actor, loadActors } from "./identities.js";

type WorkflowOperationLookup =
  | { status: "none" | "ambiguous" }
  | {
      /** A single eligible active plan matched the requested operation. */
      status: "found";
      /** Published plan's concrete project or the portable common scope. */
      project: string;
      /** Published scope of the matching plan. */
      task: string;
      /** Pinned version and plan with a validated target binding. */
      prepared: {
        revision: string;
        version: string;
        plan: ReturnType<typeof normalizePlan> & { targetInput: string | null };
      };
    };
const sharedOwner = "@shared";
const catalogPageSize = 64;
const historyPageSize = 32;
const dashboardPlanPageSize = 12;
const dashboardTaskPageSize = 16;
const dashboardVerification = (row: RowDataPacket, acceptance: readonly string[]) => {
  const event = row.origin == null ? {} : record(row.origin);
  const progress =
    event.verificationProgress === undefined ? {} : record(event.verificationProgress);
  const decision = row.decision == null ? {} : record(row.decision);
  const checks = decision.outcome === "approved" ? decision.checks : progress.checks;
  const results = checks === undefined ? {} : record(checks);
  const reviewer =
    typeof row.reviewerId === "string" && row.reviewerId !== unassignedReviewer
      ? key(row.reviewerId)
      : undefined;
  return {
    reviewer,
    queued: Number(row.queued) === 1 || typeof progress.claimedAt === "number",
    stage: isVerificationStage(progress.stage) ? progress.stage : undefined,
    claimedAt: typeof progress.claimedAt === "number" ? progress.claimedAt : undefined,
    updatedAt: typeof progress.updatedAt === "number" ? progress.updatedAt : undefined,
    checks: acceptance.flatMap((name) =>
      typeof results[name] === "boolean" ? [{ name, passed: results[name] }] : [],
    ),
    verdict:
      decision.outcome === "approved" || decision.outcome === "rejected"
        ? decision.outcome
        : undefined,
    decisionRecorded: typeof decision.receipt === "string",
    reviewedAt: typeof decision.reviewedAt === "number" ? decision.reviewedAt : undefined,
    publishedAt:
      row.publishedAt instanceof Date
        ? row.publishedAt.toISOString()
        : typeof row.publishedAt === "string"
          ? row.publishedAt
          : undefined,
  };
};
const dashboardPlanRow = (row: RowDataPacket) => {
  const plan = normalizePlan(row.payload);
  return {
    ...scope(row),
    revision: revisionString(row.revision),
    version: checksum(row.version),
    plan,
    verification: dashboardVerification(row, plan.acceptance),
    browserPolicy: typeof row.browserPolicy === "string" ? row.browserPolicy : undefined,
  };
};
export type DashboardPlanRecord = ReturnType<typeof dashboardPlanRow>;

const dashboardPlanDraftRow = (row: RowDataPacket) => {
  const plan = row.payload == null ? null : normalizePlan(row.payload);
  return {
    ...scope(row),
    revision: null,
    version: checksum(row.version),
    plan,
    verification: dashboardVerification(row, plan?.acceptance ?? []),
    browserPolicy: typeof row.browserPolicy === "string" ? row.browserPolicy : undefined,
    /** Current independent verification stage for this candidate only. */
    phase: typeof row.phase === "string" ? row.phase : "waiting",
    /** Latest verified blocker, without private evidence or host diagnostics. */
    blocker: typeof row.blocker === "string" ? row.blocker : undefined,
  };
};
export type DashboardPlanDraft = ReturnType<typeof dashboardPlanDraftRow>;

export type DashboardTaskOwner = {
  owner: string;
  runs: bigint;
  passed: bigint;
  failed: bigint;
  elapsedMs: bigint;
  costCoveredRuns: bigint;
  costMicrosUsd: bigint;
  /** Latest completion time in Unix milliseconds for this owner's retained runs. */
  lastFinished: bigint;
};

const analyticsCount = (value: unknown) => {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/u.test(value)) return BigInt(value);
  throw new Error("Unexpected ANPA analytics count.");
};

const analyticsDay = (value: unknown) => {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    const time = Date.parse(value);
    if (Number.isSafeInteger(time) && new Date(time).toISOString().slice(0, 10) === value)
      return { day: value, time };
  }
  throw new NativeRequestError(400, "Use a valid UTC analytics date in YYYY-MM-DD format.");
};

const analyticsWindow = (value: unknown, retainedSince: number, today: number) => {
  const input = inputRecord(value);
  if (Object.keys(input).length !== 2)
    throw new NativeRequestError(400, "Use only from and to in an ANPA analytics window.");
  const from = analyticsDay(input.from);
  const to = analyticsDay(input.to);
  const end = to.time + taskDayMs;
  if (from.time >= end || end - from.time > 30 * taskDayMs)
    throw new NativeRequestError(400, "Use an ANPA analytics window of 1 to 30 UTC days.");
  if (from.time < retainedSince || end > today)
    throw new NativeRequestError(
      400,
      "ANPA analytics requires complete UTC days within retention.",
    );
  return { from: from.day, to: to.day, start: from.time, end };
};

const roundedMean = (total: bigint, samples: bigint) =>
  samples > 0n ? (total + samples / 2n) / samples : null;

const meanDelta = (baseline: bigint | null, candidate: bigint | null) =>
  baseline === null || candidate === null ? null : String(candidate - baseline);

const tables = [
  `CREATE TABLE IF NOT EXISTS anpa_write_budget (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_task_metrics (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, trace_id VARCHAR(80) NOT NULL,
    project VARCHAR(80) NOT NULL, task VARCHAR(80) NOT NULL, host VARCHAR(80) NOT NULL,
    started_ms BIGINT NOT NULL, finished_ms BIGINT NOT NULL, outcome VARCHAR(80) NOT NULL,
    cost_micros_usd BIGINT, git_user VARCHAR(80), device CHAR(64),
    PRIMARY KEY(tenant,owner,trace_id), INDEX metric_expiry(finished_ms,tenant,owner,trace_id),
    INDEX metric_trace(tenant,trace_id,owner)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_task_usage (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, trace_id VARCHAR(80) NOT NULL,
    git_id VARCHAR(80), ai_client VARCHAR(80), model VARCHAR(80), ai_account VARCHAR(80),
    PRIMARY KEY(tenant,owner,trace_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_task_content (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, trace_id VARCHAR(80) NOT NULL,
    payload JSON NOT NULL, PRIMARY KEY(tenant,owner,trace_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_task_days (
    tenant VARCHAR(80) NOT NULL, metric_day CHAR(10) NOT NULL,
    runs BIGINT NOT NULL DEFAULT 0, total_ms BIGINT NOT NULL DEFAULT 0,
    measured_cost_runs BIGINT NOT NULL DEFAULT 0, cost_micros_usd BIGINT NOT NULL DEFAULT 0,
    passed BIGINT NOT NULL DEFAULT 0, failed BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY(tenant,metric_day)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_plans (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, project VARCHAR(80) NOT NULL,
    task VARCHAR(80) NOT NULL, id CHAR(64) NOT NULL, payload JSON NOT NULL,
    reviewer_id VARCHAR(80) NOT NULL, receipt VARCHAR(80), PRIMARY KEY(tenant, id),
    INDEX owner_scope(tenant, owner, project, task)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_signals (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, event_id VARCHAR(80) NOT NULL,
    id CHAR(64) NOT NULL, payload JSON NOT NULL, source_ref VARCHAR(80) NOT NULL,
    job_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, pending BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY(job_id), UNIQUE KEY event_key(tenant, owner, event_id), INDEX queue(pending, job_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_current (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, project VARCHAR(80) NOT NULL,
    task VARCHAR(80) NOT NULL, version CHAR(64), revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY(tenant, owner, project, task)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_plan_sources (
    tenant VARCHAR(80) NOT NULL, id CHAR(64) NOT NULL, job_id BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY(tenant,id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_retired_versions (
    tenant VARCHAR(80) NOT NULL, id CHAR(64) NOT NULL, PRIMARY KEY(tenant,id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_releases (
    tenant VARCHAR(80) NOT NULL, owner VARCHAR(80) NOT NULL, project VARCHAR(80) NOT NULL,
    task VARCHAR(80) NOT NULL, revision BIGINT UNSIGNED NOT NULL, version CHAR(64),
    publisher VARCHAR(80) NOT NULL, published_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(tenant, owner, project, task, revision)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_catalog_revision (
    tenant VARCHAR(80) NOT NULL PRIMARY KEY, generation BIGINT UNSIGNED NOT NULL DEFAULT 0
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_worker_health (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY, alive_until DATETIME(6)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_shared_decisions (
    tenant VARCHAR(80) NOT NULL, id CHAR(64) NOT NULL, decision JSON NOT NULL,
    PRIMARY KEY(tenant,id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_verification_jobs (
    tenant VARCHAR(80) NOT NULL, verifier VARCHAR(80) NOT NULL, job_id BIGINT UNSIGNED NOT NULL,
    available_at DATETIME(6) NOT NULL,
    PRIMARY KEY(tenant,verifier,job_id), INDEX claimable(tenant,verifier,available_at,job_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_feedback (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    tenant VARCHAR(80) NOT NULL, member VARCHAR(80) NOT NULL, verifier VARCHAR(80) NOT NULL,
    project VARCHAR(80) NOT NULL, task VARCHAR(80) NOT NULL, event_id VARCHAR(80) NOT NULL,
    revision BIGINT UNSIGNED NOT NULL, version CHAR(64), evidence_ref VARCHAR(80) NOT NULL,
    failed BOOLEAN NOT NULL, available_at DATETIME(6), decision CHAR(64),
    UNIQUE KEY member_event(tenant,member,event_id),
    UNIQUE KEY scope_evidence(tenant,project,task,revision,evidence_ref,failed),
    INDEX monitoring(tenant,verifier,available_at,id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_storage_imports (
    source VARCHAR(80) NOT NULL PRIMARY KEY
  ) ENGINE=InnoDB`,
  ...accountTables,
  ...callMetricsTables,
  ...toolLibraryTables,
  ...desktopCatalogTables,
];

export const openStore = (env: NodeJS.ProcessEnv, worker = false) => {
  if (env.ANPA_MYSQL_URL && env.ANPA_SQLSERVER_URL)
    throw new Error("Configure exactly one ANPA database.");
  const sqlServer = env.ANPA_SQLSERVER_URL !== undefined;
  const url = new URL(
    sqlServer
      ? required(env.ANPA_SQLSERVER_URL, "ANPA_SQLSERVER_URL")
      : required(env.ANPA_MYSQL_URL, "ANPA_MYSQL_URL"),
  );
  const database = url.pathname.slice(1);
  const blobDirectory = env.ANPA_BLOB_DIR;
  const readObjectStore =
    env.ANPA_OBJECT_ORIGIN === undefined
      ? undefined
      : objectReader(env.ANPA_OBJECT_ORIGIN, env.ANPA_OBJECT_TOKEN);
  const restrictionPath = env.ANPA_SERVER_ONLY_FILE;
  const historyLimit = env.ANPA_RELEASE_RETENTION;
  const archive = releaseArchive(env.ANPA_RELEASE_ARCHIVE_DIR);
  const archiveRecord = recordArchive(env.ANPA_RECORD_ARCHIVE_DIR);
  const configuredMetricRetention = env.ANPA_TASK_RETENTION_DAYS;
  if (
    configuredMetricRetention !== undefined &&
    (!/^\d{1,3}$/u.test(configuredMetricRetention) ||
      Number(configuredMetricRetention) < 2 ||
      Number(configuredMetricRetention) > 365)
  )
    throw new Error("Set ANPA_TASK_RETENTION_DAYS to 2–365.");
  const metricRetention = Number(configuredMetricRetention ?? statisticsRetentionDays);
  if (archiveRecord && historyLimit !== undefined && !archive)
    throw new Error("Set ANPA_RELEASE_ARCHIVE_DIR when archiving retained releases.");
  const loadBlob = (tenant: string, owner: string, sha256: string) => {
    const parts = [tenant, owner, sha256];
    return readObjectStore
      ? readObjectStore(parts, sha256)
      : readArtifact(required(blobDirectory, "ANPA_BLOB_DIR"), parts, sha256);
  };
  const rowCeiling = env.ANPA_DATABASE_MAX_ROWS;
  const payloadCeiling = env.ANPA_DATABASE_MAX_PAYLOAD_BYTES;
  if (
    [rowCeiling, payloadCeiling].some(
      (value) => value !== undefined && !/^[1-9]\d{0,14}$/u.test(value),
    )
  )
    throw new Error("Use positive integers for ANPA database quotas.");
  const quotaTables = [
    "anpa_plans",
    "anpa_signals",
    "anpa_current",
    "anpa_plan_sources",
    "anpa_releases",
    "anpa_catalog_revision",
    "anpa_shared_decisions",
    "anpa_verification_jobs",
    "anpa_feedback",
    "anpa_retired_versions",
    "anpa_task_metrics",
    "anpa_task_usage",
    "anpa_task_content",
    "anpa_task_days",
    "anpa_accounts",
    "anpa_account_tokens",
    "anpa_gitlab_hints",
    "anpa_host_links",
    "anpa_call_metrics",
    "anpa_call_metric_writers",
    "anpa_tool_library",
    "anpa_desktop_catalog",
  ];
  const countRows = `SELECT ${quotaTables.map((table) => `(SELECT COUNT(*) FROM ${table})`).join(" + ")} AS total`;
  const jsonBytes = (column: "payload" | "decision") =>
    `COALESCE(SUM(OCTET_LENGTH(CAST(${column} AS CHAR CHARACTER SET utf8mb4))),0)`;
  const countPayloads = `SELECT
    (SELECT ${jsonBytes("payload")} FROM anpa_plans) +
    (SELECT ${jsonBytes("payload")} FROM anpa_signals) +
    (SELECT ${jsonBytes("decision")} FROM anpa_shared_decisions) +
    (SELECT ${jsonBytes("payload")} FROM anpa_task_content) +
    (SELECT ${jsonBytes("payload")} FROM anpa_tool_library) +
    (SELECT ${jsonBytes("payload")} FROM anpa_desktop_catalog) AS total`;
  if (historyLimit !== undefined && (!/^\d{1,4}$/u.test(historyLimit) || Number(historyLimit) < 2))
    throw new Error("Set ANPA_RELEASE_RETENTION to 2–9999 releases per scope.");
  if (restrictionPath !== undefined && !isAbsolute(restrictionPath))
    throw new Error("Use an absolute ANPA server-only scope declaration path.");
  const restrictedScopes = async (tenant: string) => {
    if (restrictionPath === undefined) return [];
    const policy = await readObject(restrictionPath);
    if (!Object.hasOwn(policy, tenant)) return [];
    const entries = policy[tenant];
    if (!Array.isArray(entries) || entries.length > 128)
      throw new Error("Invalid ANPA server-only scope declarations.");
    return entries.map((entry) => scope(inputRecord(entry)));
  };
  const allowDownload = (
    restricted: Awaited<ReturnType<typeof restrictedScopes>>,
    target: ReturnType<typeof scope>,
  ) => {
    if (restricted.some(({ project, task }) => project === target.project && task === target.task))
      throw new NativeRequestError(404, "ANPA capability is not downloadable.");
  };
  const downloadFilter = (
    restricted: Awaited<ReturnType<typeof restrictedScopes>>,
    prefix = "",
  ) => ({
    clause: restricted.length
      ? `AND NOT (${restricted.map(() => `(${prefix}project=? AND ${prefix}task=?)`).join(" OR ")})`
      : "",
    params: restricted.flatMap(({ project, task }) => [project, task]),
  });
  if (blobDirectory !== undefined && !isAbsolute(blobDirectory))
    throw new Error("Use an absolute ANPA artifact store path.");
  if (
    url.protocol !== (sqlServer ? "sqlserver:" : "mysql:") ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    !/^anpa_[a-z0-9_]+$/u.test(database) ||
    url.search ||
    url.hash ||
    (url.port && Number(url.port) < 1)
  )
    throw new Error("Use an ANPA database URL with a dedicated anpa_ database and no URL options.");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const socketPath = local ? env.ANPA_MYSQL_SOCKET : undefined;
  const pool = sqlServer
    ? sqlServerPool(env, url, worker)
    : createPool({
        host: url.hostname.replace(/^\[|\]$/gu, ""),
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database,
        socketPath,
        ssl: socketPath
          ? undefined
          : {
              ca: env.ANPA_MYSQL_CA ? readFileSync(env.ANPA_MYSQL_CA, "utf8") : undefined,
              rejectUnauthorized: true,
              verifyIdentity: true,
            },
        connectTimeout: 3_000,
        connectionLimit: worker ? 2 : 8,
        queueLimit: worker ? 4 : 32,
        supportBigNumbers: true,
        bigNumberStrings: true,
      });

  const transaction = async <Result>(
    operation: (connection: Awaited<ReturnType<typeof pool.getConnection>>) => Promise<Result>,
  ) => {
    const connection = await pool.getConnection();
    try {
      if (!sqlServer) await connection.query("SET SESSION innodb_lock_wait_timeout = 3");
      await connection.beginTransaction();
      const usage = async (statement: string) => {
        const [rows] = await connection.query<RowDataPacket[]>(statement);
        return BigInt(rows[0]?.total);
      };
      const ceilings = [
        [rowCeiling, countRows],
        [payloadCeiling, countPayloads],
      ] as const;
      const measurements: {
        statement: string;
        before: bigint;
        limit: bigint;
      }[] = [];
      if (archiveRecord || ceilings.some(([limit]) => limit !== undefined)) {
        const [rows] = await connection.query<RowDataPacket[]>(
          "SELECT id FROM anpa_write_budget WHERE id=1 FOR UPDATE",
        );
        if (!rows.length) throw new Error("Migrate the ANPA quota table first.");
        for (const [limit, statement] of ceilings)
          if (limit !== undefined)
            measurements.push({
              statement,
              before: await usage(statement),
              limit: BigInt(limit),
            });
      }
      const result = await operation(connection);
      for (const { statement, before, limit } of measurements) {
        const after = await usage(statement);
        if (after > before && after > limit)
          throw new NativeRequestError(507, "ANPA database quota reached.");
      }
      await connection.commit();
      return result;
    } catch (error) {
      try {
        await connection.rollback();
      } catch {
        connection.destroy();
      }
      throw error;
    } finally {
      connection.release();
    }
  };

  const conflict = () =>
    new NativeRequestError(409, "State changed or idempotency key was reused.");
  type Connection = Awaited<ReturnType<typeof pool.getConnection>>;
  const sqlSession = (connection: Pick<Connection, "execute">): NativeSqlSession => ({
    async read(statement, values) {
      const [rows] = await connection.execute<RowDataPacket[]>(
        statement,
        values === undefined ? undefined : [...values],
      );
      return rows;
    },
    async write(statement, values) {
      const [result] = await connection.execute<ResultSetHeader>(
        statement,
        values === undefined ? undefined : [...values],
      );
      return result.affectedRows;
    },
  });
  const storageTransaction = <Result>(
    operation: (connection: NativeSqlSession) => Promise<Result>,
  ) =>
    transaction(async (connection) => {
      const session = sqlSession(connection);
      const rows = await session.read("SELECT id FROM anpa_write_budget WHERE id=1 FOR UPDATE");
      if (!rows.length) throw new Error("Migrate the ANPA quota table first.");
      return operation(session);
    });
  const data: NativeSqlStore = {
    ...sqlSession(pool),
    sqlServer,
    transaction: storageTransaction,
    importOnce: async (kind, operation) => {
      const lookup = "SELECT source FROM anpa_storage_imports WHERE source=?";
      if ((await data.read(lookup, [kind])).length) return;
      await storageTransaction(async (session) => {
        if ((await session.read(lookup, [kind])).length) return;
        await operation(session);
        await session.write("INSERT INTO anpa_storage_imports(source) VALUES(?)", [kind]);
      });
    },
  };
  const lockCatalog = (connection: Connection, tenant: string) =>
    connection.execute(
      "INSERT INTO anpa_catalog_revision(tenant) VALUES(?) ON DUPLICATE KEY UPDATE generation=generation",
      [tenant],
    );
  const advance = async (
    connection: Connection,
    target: string[],
    expected: string,
    version: string | null,
    publisher: string,
  ) => {
    await connection.execute(
      "INSERT INTO anpa_current(tenant,owner,project,task) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE revision=revision",
      target,
    );
    const [updated] = await connection.execute<ResultSetHeader>(
      "UPDATE anpa_current SET version=?,revision=revision+1 WHERE tenant=? AND owner=? AND project=? AND task=? AND revision=?",
      [version, ...target, expected],
    );
    if (updated.affectedRows !== 1) throw conflict();
    const revision = (BigInt(expected) + 1n).toString();
    await connection.execute(
      "INSERT INTO anpa_releases(tenant,owner,project,task,revision,version,publisher) VALUES(?,?,?,?,?,?,?)",
      [...target, revision, version, publisher],
    );
    if (historyLimit !== undefined && BigInt(revision) > BigInt(historyLimit)) {
      const cutoff = (BigInt(revision) - BigInt(historyLimit)).toString();
      if (archive) {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT history.revision,history.version,history.publisher,plan.payload,
             DATE_FORMAT(history.published_at,'%Y-%m-%d %H:%i:%s') AS publishedAt
           FROM anpa_releases history LEFT JOIN anpa_plans plan
             ON plan.tenant=history.tenant AND plan.id=history.version
           WHERE history.tenant=? AND history.owner=? AND history.project=? AND history.task=?
             AND history.revision<=? ORDER BY history.revision LIMIT 128`,
          [...target, cutoff],
        );
        await archive(target, rows);
        if (archiveRecord) {
          for (const { version: retired } of rows) {
            if (retired !== null)
              await connection.execute(
                "INSERT IGNORE INTO anpa_retired_versions(tenant,id) VALUES(?,?)",
                [target[0], retired],
              );
          }
        }
      }
      await connection.execute(
        "DELETE FROM anpa_releases WHERE tenant=? AND owner=? AND project=? AND task=? AND revision<=? ORDER BY revision LIMIT 128",
        [...target, cutoff],
      );
    }
    if (target[1] === sharedOwner)
      await connection.execute(
        "UPDATE anpa_catalog_revision SET generation=generation+1 WHERE tenant=?",
        [key(target[0])],
      );
    return { revision, version };
  };
  const currentJoin = `LEFT JOIN anpa_plans plan ON plan.tenant=cur.tenant
      AND plan.project=cur.project AND plan.task=cur.task AND plan.id=cur.version AND plan.receipt IS NOT NULL
      AND (cur.owner=? OR plan.owner=cur.owner)`;
  const currentQuery = `SELECT cur.revision,cur.version,plan.payload FROM anpa_current cur
    ${currentJoin}
    WHERE cur.tenant=? AND cur.owner=? AND cur.project=? AND cur.task=?`;
  const remotePlan = async (actor: Actor, target: ReturnType<typeof scope>) => {
    if (
      !(await restrictedScopes(actor.tenant)).some(
        ({ project, task }) => project === target.project && task === target.task,
      )
    )
      throw new NativeRequestError(404, "ANPA remote capability is unavailable.");
    const [rows] = await pool.execute<RowDataPacket[]>(currentQuery, [
      sharedOwner,
      actor.tenant,
      sharedOwner,
      target.project,
      target.task,
    ]);
    const active = rows[0];
    if (!active?.payload || !active.version)
      throw new NativeRequestError(404, "ANPA remote capability is unavailable.");
    return {
      plan: normalizePlan(active.payload),
      version: checksum(active.version),
      revision: revisionString(String(active.revision)),
    };
  };
  const prepare = async (actor: Actor, input: Record<string, unknown>) => {
    const { project, task } = scope(input);
    allowDownload(await restrictedScopes(actor.tenant), { project, task });
    const [rows] = await pool.execute<RowDataPacket[]>(currentQuery, [
      sharedOwner,
      actor.tenant,
      actor.user,
      project,
      task,
    ]);
    const active = rows[0];
    return preparedPlan({
      revision: String(active?.revision ?? 0),
      version: active?.version ?? null,
      plan: active?.payload ?? null,
    });
  };
  const authorizeVerifier = (actor: Actor, _target: ReturnType<typeof scope>) => {
    if (actor.role !== "verifier" && actor.role !== "reviewer")
      throw new NativeRequestError(404, "Verification scope not found.");
  };
  const findBaseline = async (
    target: string[],
    revision: string,
    version: string | null,
    connection: Pick<typeof pool, "execute"> = pool,
  ) => {
    if (revision === "0" && version === null) return null;
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT plan.payload FROM anpa_releases history LEFT JOIN anpa_plans plan
         ON plan.tenant=history.tenant AND plan.id=history.version AND plan.receipt IS NOT NULL
       WHERE history.tenant=? AND history.owner=? AND history.project=? AND history.task=?
         AND history.revision=? AND history.version <=> ?`,
      [...target, revision, version],
    );
    const release = rows[0];
    if (!release || (version && !release.payload)) return undefined;
    return release.payload ? normalizePlan(release.payload) : null;
  };
  const baselineAt = async (...request: Parameters<typeof findBaseline>) => {
    const baseline = await findBaseline(...request);
    if (baseline === undefined) throw conflict();
    return baseline;
  };
  const evidenceRefs = async (
    tenant: string,
    target: ReturnType<typeof scope>,
    revision: string,
  ) => {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT evidence_ref FROM anpa_feedback WHERE tenant=? AND project=? AND task=? AND revision<=?
       ORDER BY revision DESC, evidence_ref DESC LIMIT 64`,
      [tenant, target.project, target.task, revision],
    );
    return [...new Set(rows.map(({ evidence_ref }) => key(evidence_ref)))].slice(0, 16);
  };
  const snapshot = async (actor: Actor, input: Record<string, unknown>) => {
    const target = scope(input);
    const restricted = await restrictedScopes(actor.tenant);
    allowDownload(restricted, target);
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT graph.generation,cur.owner AS audience,cur.project,cur.revision,cur.version,plan.payload,plan.owner AS sourceOwner
       FROM (SELECT ? AS tenant) anchor
       LEFT JOIN anpa_catalog_revision graph ON graph.tenant=anchor.tenant
       LEFT JOIN anpa_current cur ON cur.tenant=anchor.tenant AND cur.task=?
          AND ((cur.owner IN (?,?) AND cur.project=?) OR (cur.owner=? AND cur.project=?))
       ${currentJoin}`,
      [
        actor.tenant,
        target.task,
        sharedOwner,
        actor.user,
        target.project,
        sharedOwner,
        input.exact === true ? target.project : commonProject,
        sharedOwner,
      ],
    );
    const shared =
      rows.find((row) => row.audience === sharedOwner && row.project === commonProject) ??
      rows.find((row) => row.audience === sharedOwner && row.project === target.project);
    const active = shared ?? rows.find((row) => row.audience === actor.user);
    if (shared?.project === commonProject)
      allowDownload(restricted, { ...target, project: commonProject });
    const prepared = preparedPlan({
      revision: String(active?.revision ?? 0),
      version: active?.version ?? null,
      plan: active?.payload ?? null,
    });
    return {
      generation: revisionString(String(rows[0]?.generation ?? 0)),
      shared: Boolean(shared),
      target: {
        ...target,
        project: shared?.project === commonProject ? commonProject : target.project,
      },
      sourceOwner: active?.sourceOwner,
      prepared,
    };
  };
  const workflowForOperation = async (
    actor: Actor,
    input: { project: string; operation: string; scenario?: string },
    eligible: { project: ReadonlySet<string>; common: ReadonlySet<string> },
  ): Promise<WorkflowOperationLookup> => {
    const project = input.project === commonProject ? commonProject : key(input.project);
    const operation = key(input.operation);
    const scenario = input.scenario === undefined ? undefined : key(input.scenario);
    const scopes = [
      ...(project === commonProject ? [] : [{ project, tasks: eligible.project }]),
      { project: commonProject, tasks: eligible.common },
    ].filter(({ tasks }) => tasks.size > 0);
    if (!scopes.length) return { status: "none" };

    const restricted = await restrictedScopes(actor.tenant);
    const visible = scopes
      .map(({ project, tasks }) => {
        const hidden = new Set(
          restricted.filter((entry) => entry.project === project).map((entry) => entry.task),
        );
        return {
          project,
          tasks: [...tasks].filter((task) => !hidden.has(task)),
        };
      })
      .filter(({ tasks }) => tasks.length > 0);
    if (!visible.length) return { status: "none" };
    if (visible.reduce((total, { tasks }) => total + tasks.length, 0) > maxNetworkRoots)
      throw new NativeRequestError(413, "Too many scopes for automatic ANPA workflow lookup.");

    // Use the primary key prefix and read every eligible task in one statement
    // so a truncated page cannot make an ambiguous operation appear unique.
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT cur.project,cur.task,cur.revision,cur.version,plan.payload,approval.decision
       FROM anpa_current cur
       JOIN anpa_plans plan ON plan.tenant=cur.tenant AND plan.project=cur.project
         AND plan.task=cur.task AND plan.id=cur.version AND plan.receipt IS NOT NULL
       JOIN anpa_shared_decisions approval ON approval.tenant=plan.tenant AND approval.id=plan.id
       WHERE cur.tenant=? AND cur.owner=? AND (${visible
         .map(({ tasks }) => `(cur.project=? AND cur.task IN (${tasks.map(() => "?").join(",")}))`)
         .join(" OR ")})`,
      [actor.tenant, sharedOwner, ...visible.flatMap(({ project, tasks }) => [project, ...tasks])],
    );
    const uniqueMatch = (sourceProject: string): WorkflowOperationLookup => {
      let match: Extract<WorkflowOperationLookup, { status: "found" }> | undefined;
      for (const row of rows) {
        if (row.project !== sourceProject) continue;
        const decision = record(row.decision);
        const release = record(decision.result);
        const payload = inputRecord(row.payload);
        if (
          decision.outcome !== "approved" ||
          release.status !== "published" ||
          release.version !== row.version ||
          payload.operation !== operation ||
          (scenario !== undefined && payload.scenario !== scenario) ||
          payload.targetInput === undefined
        )
          continue;
        const { revision, version, plan } = preparedPlan({
          revision: String(row.revision),
          version: row.version,
          plan: payload,
        });
        const targetInput = plan?.targetInput;
        if (version === null || plan === null || targetInput === undefined) continue;
        if (match) return { status: "ambiguous" };
        match = {
          status: "found",
          project: sourceProject,
          task: key(row.task),
          prepared: { revision, version, plan: { ...plan, targetInput } },
        };
      }
      return match ?? { status: "none" };
    };
    const exact = uniqueMatch(project);
    return exact.status === "none" && project !== commonProject
      ? uniqueMatch(commonProject)
      : exact;
  };
  const enqueue = (actor: Actor, event: ReturnType<typeof signal>, onlyNew: boolean) => {
    if (event.reviewerId === actor.user)
      throw new NativeRequestError(400, "Independent reviewer required.");
    const payload = JSON.stringify(event);
    const plan = JSON.stringify(event.plan);
    const id = digest(
      JSON.stringify([
        actor.user,
        event.project,
        event.task,
        event.reviewerId,
        plan,
        ...(event.publication ? [event.publication, event.eventId] : []),
      ]),
    );
    const lookup = "SELECT id,payload FROM anpa_signals WHERE tenant=? AND owner=? AND event_id=?";
    const params = [actor.tenant, actor.user, event.eventId];
    const check = (row: RowDataPacket | undefined) => {
      if (!row) throw conflict();
      const previous = signal({ ...record(row.payload), consent: true });
      if (JSON.stringify(previous) === payload) return { id: checksum(row.id) };
      // A browser receipt retry may follow publication. Keep its original server-pinned baseline.
      if (
        event.browser &&
        JSON.stringify({ ...previous, publication: event.publication }) === payload
      )
        return { id: checksum(row.id) };
      throw conflict();
    };
    return transaction(async (connection) => {
      if (onlyNew) {
        const [events] = await connection.execute<RowDataPacket[]>(lookup, params);
        if (events[0]) return check(events[0]);
        const [active] = await connection.execute<RowDataPacket[]>(
          `SELECT plan.payload FROM anpa_current cur ${currentJoin}
           WHERE cur.tenant=? AND cur.owner IN (?,?) AND cur.project=? AND cur.task=?
           ORDER BY (cur.owner=?) DESC LIMIT 1`,
          [
            sharedOwner,
            actor.tenant,
            sharedOwner,
            event.publication ? sharedOwner : actor.user,
            event.project,
            event.task,
            sharedOwner,
          ],
        );
        if (active[0]?.payload) {
          const current = normalizePlan(active[0].payload);
          const incoming = normalizePlan(JSON.parse(plan));
          if (
            samePlanBody(current, incoming) ||
            (samePlanEffect(current, incoming) && !planOptimizes(current, incoming))
          )
            return null;
        }
      }
      await connection.execute(
        "INSERT INTO anpa_signals(tenant,owner,event_id,id,payload,source_ref) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE job_id=job_id",
        [...params, id, payload, event.sourceRef],
      );
      const [rows] = await connection.execute<RowDataPacket[]>(`${lookup} FOR UPDATE`, params);
      return check(rows[0]);
    });
  };
  const measuredTasks = `FROM anpa_task_metrics metric LEFT JOIN anpa_task_usage detail
    ON detail.tenant=metric.tenant AND detail.owner=metric.owner AND detail.trace_id=metric.trace_id`;
  const taskContentJoin = `LEFT JOIN anpa_task_content task_body
    ON task_body.tenant=metric.tenant AND task_body.owner=metric.owner AND task_body.trace_id=metric.trace_id`;
  const taskPageCursor = (after: unknown) => {
    if (after === undefined) return undefined;
    const input = inputRecord(after);
    const finished = Number(input.finished);
    if (
      Object.keys(input).length !== 3 ||
      typeof input.finished !== "string" ||
      !/^\d{1,15}$/u.test(input.finished) ||
      !Number.isSafeInteger(finished)
    ) {
      throw new NativeRequestError(400, "Invalid ANPA task cursor.");
    }
    return { finished, owner: key(input.owner), traceId: key(input.traceId) };
  };
  const withTaskContent = ({ payload, ...row }: RowDataPacket) => ({
    ...row,
    /** Bounded, task-specific report. Older executions only have metrics. */
    content: payload == null ? null : taskContent(payload),
  });
  const readTaskDays = async (tenant: string, limit: number, before?: string) => {
    const now = Date.now();
    const first = new Date(startOfRetainedDays(now)).toISOString().slice(0, 10);
    const last = new Date(now).toISOString().slice(0, 10);
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT metric_day AS day,runs,total_ms AS elapsedMs,measured_cost_runs AS costCoveredRuns,
       cost_micros_usd AS costMicrosUsd,passed,failed FROM anpa_task_days
       WHERE tenant=? AND metric_day>=? AND metric_day<=?${before === undefined ? "" : " AND metric_day<?"}
       ORDER BY metric_day DESC LIMIT ?`,
      before === undefined ? [tenant, first, last, limit] : [tenant, first, last, before, limit],
    );
    return rows.map((row) => ({
      ...row,
      day: row.day,
      costMicrosUsd: String(row.costCoveredRuns) === "0" ? null : row.costMicrosUsd,
    }));
  };
  const dashboardTaskWindow = async (tenant: string) => {
    const now = Date.now();
    const first = startOfRetainedDays(now, metricRetention);
    const end = Math.floor(now / taskDayMs) * taskDayMs + taskDayMs;
    const filter = downloadFilter(await restrictedScopes(tenant), "metric.");
    return {
      from: new Date(first).toISOString().slice(0, 10),
      through: new Date(now).toISOString().slice(0, 10),
      clause: `metric.tenant=? AND metric.finished_ms>=? AND metric.finished_ms<? ${filter.clause}`,
      params: [tenant, first, end, ...filter.params],
    };
  };
  return {
    data,
    close: () => pool.end(),
    pruneTaskMetrics: async () => {
      const now = Date.now();
      const detailCutoff = startOfRetainedDays(now, metricRetention);
      const summaryCutoff = new Date(startOfRetainedDays(now)).toISOString().slice(0, 10);
      let detailsDone = false;
      let summariesDone = false;
      for (let batch = 0; batch < 16; batch += 1) {
        if (!detailsDone) {
          // The migration account only needs CREATE and INSERT. Serialize both deletes
          // with metric writers so they select the same bounded set of expired traces.
          detailsDone = await transaction(async (connection) => {
            await connection.query("SELECT id FROM anpa_write_budget WHERE id=1 FOR UPDATE");
            const expired =
              "FROM anpa_task_metrics WHERE finished_ms<? ORDER BY finished_ms,tenant,owner,trace_id";
            for (const table of ["anpa_task_content", "anpa_task_usage"]) {
              await connection.execute(
                `DELETE detail FROM ${table} detail INNER JOIN (
                   SELECT ${sqlServer ? "TOP (512)" : ""} tenant,owner,trace_id ${expired} ${sqlServer ? "" : "LIMIT 512"}
                 ) batch ON batch.tenant=detail.tenant AND batch.owner=detail.owner AND batch.trace_id=detail.trace_id`,
                [detailCutoff],
              );
            }
            const [result] = await connection.execute<ResultSetHeader>(
              `DELETE ${expired} LIMIT 512`,
              [detailCutoff],
            );
            return result.affectedRows < 512;
          });
        }
        if (!summariesDone) {
          const [result] = await pool.execute<ResultSetHeader>(
            "DELETE FROM anpa_task_days WHERE metric_day<? ORDER BY metric_day,tenant LIMIT 512",
            [summaryCutoff],
          );
          summariesDone = result.affectedRows < 512;
        }
        if (detailsDone && summariesDone) return true;
      }
      return false;
    },
    "task-metric": (actor: Actor, input: Record<string, unknown>) => {
      const metric = taskMeasurement(input, Date.now(), env.ANPA_ACCEPT_TASK_IDENTITY !== "off");
      return transaction(async (connection) => {
        await connection.query("SELECT id FROM anpa_write_budget WHERE id=1 FOR UPDATE");
        const identity = [actor.tenant, actor.user, metric.traceId];
        const [matches] = await connection.execute<RowDataPacket[]>(
          "SELECT project,task,host,started_ms AS started,finished_ms AS finished,outcome FROM anpa_task_metrics WHERE tenant=? AND owner=? AND trace_id=?",
          identity,
        );
        const existing = matches[0];
        const storeContent = async () => {
          if (metric.content === undefined) return {};
          await connection.execute(
            "INSERT INTO anpa_task_content(tenant,owner,trace_id,payload) VALUES(?,?,?,?)",
            [...identity, JSON.stringify(metric.content)],
          );
          return { contentRecorded: true };
        };
        if (existing) {
          if (!metric.content) return { status: "duplicate", traceId: metric.traceId };
          if (
            existing.project !== metric.project ||
            existing.task !== metric.task ||
            existing.host !== metric.host ||
            Number(existing.started) !== metric.started ||
            Number(existing.finished) !== metric.finished ||
            existing.outcome !== metric.outcome
          ) {
            throw new NativeRequestError(
              409,
              "ANPA task content does not match the recorded execution.",
            );
          }
          const [details] = await connection.execute<RowDataPacket[]>(
            "SELECT payload FROM anpa_task_content WHERE tenant=? AND owner=? AND trace_id=?",
            identity,
          );
          const saved = details[0];
          if (
            saved &&
            JSON.stringify(taskContent(saved.payload)) !== JSON.stringify(metric.content)
          )
            throw new NativeRequestError(409, "ANPA task content is already recorded.");
          return {
            status: "duplicate",
            traceId: metric.traceId,
            ...(saved ? { contentRecorded: true } : await storeContent()),
          };
        }
        await connection.execute(
          `INSERT INTO anpa_task_metrics(tenant,owner,trace_id,project,task,host,started_ms,finished_ms,outcome,cost_micros_usd,git_user,device)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            actor.tenant,
            actor.user,
            metric.traceId,
            metric.project,
            metric.task,
            metric.host,
            metric.started,
            metric.finished,
            metric.outcome,
            metric.costMicrosUsd,
            metric.gitUser,
            metric.device,
          ],
        );
        await connection.execute(
          `INSERT INTO anpa_task_usage(tenant,owner,trace_id,git_id,ai_client,model,ai_account)
           VALUES(?,?,?,?,?,?,?)`,
          [
            actor.tenant,
            actor.user,
            metric.traceId,
            metric.gitId,
            metric.aiClient,
            metric.model,
            metric.aiAccount,
          ],
        );
        await connection.execute(
          "INSERT IGNORE INTO anpa_task_days(tenant,metric_day) VALUES(?,?)",
          [actor.tenant, metric.day],
        );
        await connection.execute(
          `UPDATE anpa_task_days SET runs=runs+1,total_ms=total_ms+?,measured_cost_runs=measured_cost_runs+?,
           cost_micros_usd=cost_micros_usd+?,passed=passed+?,failed=failed+? WHERE tenant=? AND metric_day=?`,
          [
            metric.elapsedMs,
            Number(metric.costMicrosUsd !== null),
            metric.costMicrosUsd ?? 0,
            Number(metric.outcome === "passed"),
            Number(metric.outcome === "failed"),
            actor.tenant,
            metric.day,
          ],
        );
        return { status: "recorded", traceId: metric.traceId, ...(await storeContent()) };
      });
    },
    "task-report": async (actor: Actor) => ({
      days: await readTaskDays(actor.tenant, 90),
    }),
    dashboardTaskOwners: async (tenant: string) => {
      const { from, through, clause, params } = await dashboardTaskWindow(tenant);
      const count = sqlServer ? "COUNT_BIG" : "COUNT";
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT metric.owner,${count}(*) AS runs,${count}(CASE WHEN metric.outcome='passed' THEN 1 END) AS passed,
           ${count}(CASE WHEN metric.outcome='failed' THEN 1 END) AS failed,
           SUM(CAST(metric.finished_ms-metric.started_ms AS DECIMAL(38,0))) AS elapsedMs,
           ${count}(metric.cost_micros_usd) AS costCoveredRuns,
           COALESCE(SUM(CAST(metric.cost_micros_usd AS DECIMAL(38,0))),0) AS costMicrosUsd,
           MAX(metric.finished_ms) AS lastFinished
         FROM anpa_task_metrics metric WHERE ${clause} GROUP BY metric.owner`,
        params,
      );
      const owners: DashboardTaskOwner[] = rows.map((row) => ({
        owner: key(row.owner),
        runs: analyticsCount(row.runs),
        passed: analyticsCount(row.passed),
        failed: analyticsCount(row.failed),
        elapsedMs: analyticsCount(row.elapsedMs),
        costCoveredRuns: analyticsCount(row.costCoveredRuns),
        costMicrosUsd: analyticsCount(row.costMicrosUsd),
        lastFinished: analyticsCount(row.lastFinished),
      }));
      return { from, through, owners };
    },
    dashboardUserHosts: async (tenant: string, username: string) => {
      const { clause, params } = await dashboardTaskWindow(tenant);
      const count = sqlServer ? "COUNT_BIG" : "COUNT";
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT metric.host,detail.ai_client AS aiClient,${count}(*) AS runs,
           MAX(metric.finished_ms) AS lastFinished
         ${measuredTasks}
         WHERE ${clause} AND metric.owner=?
         GROUP BY metric.host,detail.ai_client
         ORDER BY MAX(metric.finished_ms) DESC,metric.host,detail.ai_client`,
        [...params, username],
      );
      return rows.map((row) => ({
        /** Host label recorded with the retained task report. */
        host: key(row.host),
        /** Client label from the task usage record, or null when none was stored. */
        aiClient: typeof row.aiClient === "string" && row.aiClient ? row.aiClient : null,
        /** Retained task reports for this host and client. */
        runs: String(analyticsCount(row.runs)),
        /** Latest retained task completion in Unix milliseconds. */
        lastFinished: Number(analyticsCount(row.lastFinished)),
      }));
    },
    dashboardTaskRuns: async (tenant: string, owners: readonly string[], after: unknown) => {
      const cursor = taskPageCursor(after);
      if (owners.length === 0) return { entries: [] };
      if (cursor && !owners.includes(cursor.owner))
        throw new NativeRequestError(400, "Invalid ANPA task cursor.");
      const { clause, params } = await dashboardTaskWindow(tenant);
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT metric.trace_id AS traceId,metric.owner,metric.project,metric.task,metric.outcome,
           metric.started_ms AS started,metric.finished_ms AS finished,
           metric.finished_ms-metric.started_ms AS elapsedMs,task_body.payload AS payload
         FROM anpa_task_metrics metric ${taskContentJoin}
         WHERE ${clause} AND metric.owner IN (${owners.map(() => "?").join(",")})
         ${cursor ? "AND (metric.finished_ms<? OR (metric.finished_ms=? AND (metric.owner>? OR (metric.owner=? AND metric.trace_id>?))))" : ""}
         ORDER BY metric.finished_ms DESC,metric.owner,metric.trace_id LIMIT ?`,
        [
          ...params,
          ...owners,
          ...(cursor
            ? [cursor.finished, cursor.finished, cursor.owner, cursor.owner, cursor.traceId]
            : []),
          dashboardTaskPageSize + 1,
        ],
      );
      const entries = rows.slice(0, dashboardTaskPageSize).map(withTaskContent);
      const last = rows[dashboardTaskPageSize - 1];
      return {
        entries,
        ...(last && rows.length > dashboardTaskPageSize
          ? { next: { finished: String(last.finished), owner: last.owner, traceId: last.traceId } }
          : {}),
      };
    },
    dashboardGitUsers: async (tenant: string, members: string[]) => {
      const names = new Map<string, string>();
      if (!members.length || env.ANPA_ACCEPT_TASK_IDENTITY === "off") return names;
      const owners = [...new Set(members)];
      const filter = downloadFilter(await restrictedScopes(tenant), "metric.");
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT owner,gitUser FROM (
           SELECT metric.owner,metric.git_user AS gitUser,
                  ROW_NUMBER() OVER (PARTITION BY metric.owner
                                     ORDER BY metric.finished_ms DESC,metric.trace_id DESC) AS position_id
           FROM anpa_task_metrics metric
           WHERE metric.tenant=? AND metric.finished_ms>=? AND metric.git_user IS NOT NULL
             AND metric.owner IN (${owners.map(() => "?").join(",")}) ${filter.clause}
         ) ranked WHERE position_id=1`,
        [tenant, startOfRetainedDays(Date.now(), metricRetention), ...owners, ...filter.params],
      );
      for (const { owner, gitUser } of rows) {
        if (typeof owner === "string" && typeof gitUser === "string" && !/[\p{Cc}@]/u.test(gitUser))
          names.set(owner, gitUser.trim());
      }
      return names;
    },
    analyticsTasks: async (actor: Actor, input: Record<string, unknown>) => {
      if (Object.keys(input).some((field) => !["before", "limit"].includes(field)))
        throw new NativeRequestError(400, "Invalid ANPA tasks analytics query.");
      const before = input.before === undefined ? undefined : analyticsDay(input.before).day;
      const limit = input.limit === undefined ? 90 : input.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 90)
        throw new NativeRequestError(400, "Use an ANPA task analytics limit of 1 to 90.");
      const rows = await readTaskDays(actor.tenant, limit + 1, before);
      const days = rows.slice(0, limit);
      const last = days.at(-1);
      return {
        // Existing daily statistics, with an exclusive date cursor when more history exists.
        days,
        ...(rows.length > limit && last ? { next: analyticsDay(last.day).day } : {}),
      };
    },
    analyticsUsers: async (actor: Actor, input: Record<string, unknown>) => {
      const username = input.username === undefined ? undefined : key(input.username);
      const days = input.days ?? Math.min(7, metricRetention);
      const limit = input.limit ?? 32;
      const after = input.after ?? 0;
      if (
        Object.keys(input).some(
          (field) => !["username", "days", "limit", "after"].includes(field),
        ) ||
        typeof days !== "number" ||
        !Number.isInteger(days) ||
        days < 1 ||
        days > metricRetention ||
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 32 ||
        typeof after !== "number" ||
        !Number.isSafeInteger(after) ||
        after < 0
      )
        throw new NativeRequestError(400, "Invalid ANPA user analytics query.");
      const filter = downloadFilter(await restrictedScopes(actor.tenant), "metric.");
      const dimensions =
        "metric.owner,metric.git_user,detail.git_id,detail.ai_client,detail.model,detail.ai_account";
      const since = startOfRetainedDays(Date.now(), days);
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT username,gitUser,gitId,aiClient,model,aiAccount,runs,elapsedMs,failed,passed,costCoveredRuns,costMicrosUsd
         FROM (SELECT metric.owner AS username,metric.git_user AS gitUser,detail.git_id AS gitId,
           detail.ai_client AS aiClient,detail.model,detail.ai_account AS aiAccount,
           COUNT(*) AS runs,SUM(metric.finished_ms-metric.started_ms) AS elapsedMs,
           COUNT(CASE WHEN metric.outcome='failed' THEN 1 END) AS failed,
           COUNT(CASE WHEN metric.outcome='passed' THEN 1 END) AS passed,
           COUNT(metric.cost_micros_usd) AS costCoveredRuns,SUM(metric.cost_micros_usd) AS costMicrosUsd,
           ROW_NUMBER() OVER (ORDER BY ${dimensions}) AS position_id
           ${measuredTasks} WHERE metric.tenant=? AND metric.finished_ms>=?
           ${username ? "AND metric.owner=?" : ""} ${filter.clause}
           GROUP BY ${dimensions}) grouped WHERE position_id>? ORDER BY position_id LIMIT ?`,
        [actor.tenant, since, ...(username ? [username] : []), ...filter.params, after, limit + 1],
      );
      return {
        // Inclusive start of the UTC reporting period.
        from: new Date(since).toISOString().slice(0, 10),
        // Only the administrator report describes the two groups of dimensions.
        fields: {
          identity: ["username", "gitUser", "gitId"],
          usage: ["aiClient", "model", "aiAccount"],
        },
        // Authenticated username, Git and task labels, runs, time, outcomes and measured costs.
        rows: rows.slice(0, limit),
        // Send as after with the same filters to continue this report.
        ...(rows.length > limit ? { next: after + limit } : {}),
      };
    },
    "task-cost": (actor: Actor, input: Record<string, unknown>) => {
      const owner = key(input.owner);
      const traceId = key(input.traceId);
      const cost = input.costMicrosUsd;
      if (!isTaskCost(cost)) throw new NativeRequestError(400, "Invalid ANPA task cost.");
      return transaction(async (connection) => {
        await connection.query("SELECT id FROM anpa_write_budget WHERE id=1 FOR UPDATE");
        const [rows] = await connection.execute<RowDataPacket[]>(
          "SELECT finished_ms,cost_micros_usd FROM anpa_task_metrics WHERE tenant=? AND owner=? AND trace_id=? AND finished_ms>=? FOR UPDATE",
          [actor.tenant, owner, traceId, startOfRetainedDays(Date.now(), metricRetention)],
        );
        const detail = rows[0];
        if (!detail) throw new NativeRequestError(404, "ANPA task trace is unavailable.");
        if (detail.cost_micros_usd !== null) {
          if (Number(detail.cost_micros_usd) !== cost) throw conflict();
          return { status: "duplicate", traceId };
        }
        const day = new Date(Number(detail.finished_ms)).toISOString().slice(0, 10);
        await connection.execute(
          "UPDATE anpa_task_metrics SET cost_micros_usd=? WHERE tenant=? AND owner=? AND trace_id=?",
          [cost, actor.tenant, owner, traceId],
        );
        await connection.execute(
          "UPDATE anpa_task_days SET measured_cost_runs=measured_cost_runs+1,cost_micros_usd=cost_micros_usd+? WHERE tenant=? AND metric_day=?",
          [cost, actor.tenant, day],
        );
        return { status: "recorded", traceId };
      });
    },
    "task-trace": async (
      actor: Actor,
      input: Record<string, unknown>,
      includeIdentity: boolean,
    ) => {
      const traceId = key(input.traceId);
      const filter = downloadFilter(await restrictedScopes(actor.tenant), "metric.");
      const fields = includeIdentity
        ? "metric.owner,host,git_user AS gitUser,device,detail.git_id AS gitId,detail.ai_client AS aiClient,detail.model,detail.ai_account AS aiAccount,task_body.payload AS payload,"
        : "";
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT ${fields}project,task,started_ms AS started,finished_ms AS finished,outcome,
         finished_ms-started_ms AS elapsedMs,cost_micros_usd AS costMicrosUsd ${measuredTasks}
         ${includeIdentity ? taskContentJoin : ""}
         WHERE metric.tenant=? AND metric.trace_id=? AND finished_ms>=? ${filter.clause} ORDER BY metric.owner LIMIT 32`,
        [actor.tenant, traceId, startOfRetainedDays(Date.now(), metricRetention), ...filter.params],
      );
      return { traceId, entries: includeIdentity ? rows.map(withTaskContent) : rows };
    },
    analyticsStorage: async (actor: Actor) => {
      const count = sqlServer ? "COUNT_BIG" : "COUNT";
      const { tenant } = actor;
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT active_totals.distinct_count,active_totals.shared_count,
          plan_totals.plan_count,plan_totals.plan_bytes,
          signal_totals.signal_count,signal_totals.signal_bytes,decision_totals.decision_bytes,
          (SELECT ${count}(*) FROM anpa_releases WHERE tenant=?) AS release_count,
          (SELECT ${count}(*) FROM anpa_feedback WHERE tenant=?) AS feedback_count,
          (SELECT ${count}(*) FROM anpa_task_metrics WHERE tenant=?) AS task_detail_count
         FROM (SELECT ${count}(DISTINCT version) AS distinct_count,
                      ${count}(DISTINCT CASE WHEN owner=? THEN version END) AS shared_count
               FROM anpa_current WHERE tenant=? AND version IS NOT NULL) active_totals
         CROSS JOIN (SELECT ${count}(*) AS plan_count,${jsonBytes("payload")} AS plan_bytes
                     FROM anpa_plans WHERE tenant=?) plan_totals
         CROSS JOIN (SELECT ${count}(*) AS signal_count,${jsonBytes("payload")} AS signal_bytes
                     FROM anpa_signals WHERE tenant=?) signal_totals
         CROSS JOIN (SELECT ${jsonBytes("decision")} AS decision_bytes
                     FROM anpa_shared_decisions WHERE tenant=?) decision_totals`,
        [tenant, tenant, tenant, sharedOwner, tenant, tenant, tenant, tenant],
      );
      const row = rows[0];
      const planBytes = analyticsCount(row?.plan_bytes);
      const signalBytes = analyticsCount(row?.signal_bytes);
      const decisionBytes = analyticsCount(row?.decision_bytes);
      return {
        // Versions referenced by current pointers and by shared pointers, respectively.
        activeDistinctPlans: String(analyticsCount(row?.distinct_count)),
        activeSharedPlans: String(analyticsCount(row?.shared_count)),
        // Database rows currently holding plans or submitted learning signals.
        storedPlanVersions: String(analyticsCount(row?.plan_count)),
        candidateSignals: String(analyticsCount(row?.signal_count)),
        // Stored release and feedback records and task detail rows that remain under retention.
        releaseHistoryRows: String(analyticsCount(row?.release_count)),
        feedbackRecords: String(analyticsCount(row?.feedback_count)),
        retainedTaskDetails: String(analyticsCount(row?.task_detail_count)),
        // Text payload size by table and in total. This excludes indexes, files, and archived data.
        planPayloadBytes: String(planBytes),
        signalPayloadBytes: String(signalBytes),
        decisionPayloadBytes: String(decisionBytes),
        logicalPayloadBytes: String(planBytes + signalBytes + decisionBytes),
        // The database text representation determines the byte count.
        payloadEncoding: sqlServer ? "utf16le" : "utf8",
      };
    },
    analyticsCompare: async (actor: Actor, input: Record<string, unknown>) => {
      if (
        Object.keys(input).length !== 5 ||
        !["project", "task", "host", "baseline", "candidate"].every((name) =>
          Object.hasOwn(input, name),
        )
      )
        throw new NativeRequestError(400, "Use project, task, host, baseline, and candidate.");
      const target = scope(input);
      const host = key(input.host);
      const now = Date.now();
      const today = now - (now % taskDayMs);
      const retainedSince = startOfRetainedDays(now, metricRetention);
      const baseline = analyticsWindow(input.baseline, retainedSince, today);
      const candidate = analyticsWindow(input.candidate, retainedSince, today);
      if (baseline.start < candidate.end && candidate.start < baseline.end)
        throw new NativeRequestError(400, "ANPA analytics windows must not overlap.");
      allowDownload(await restrictedScopes(actor.tenant), target);
      const count = sqlServer ? "COUNT_BIG" : "COUNT";
      const queryWindow = (cohort: "baseline" | "candidate") =>
        `SELECT '${cohort}' AS cohort,${count}(*) AS runs,
           ${count}(CASE WHEN outcome='passed' THEN 1 END) AS passed,
           ${count}(CASE WHEN outcome='failed' THEN 1 END) AS failed,
           COALESCE(SUM(CASE WHEN outcome='passed' THEN finished_ms-started_ms ELSE 0 END),0) AS totalElapsed,
           ${count}(CASE WHEN outcome='passed' AND cost_micros_usd IS NOT NULL THEN 1 END) AS costCovered,
           COALESCE(SUM(CASE WHEN outcome='passed' THEN cost_micros_usd ELSE 0 END),0) AS totalCost
           FROM anpa_task_metrics WHERE tenant=? AND project=? AND task=? AND host=?
           AND finished_ms>=? AND finished_ms<?`;
      const parameters = [actor.tenant, target.project, target.task, host];
      const [rows] = await pool.execute<RowDataPacket[]>(
        `${queryWindow("baseline")} UNION ALL ${queryWindow("candidate")}`,
        [
          ...parameters,
          baseline.start,
          baseline.end,
          ...parameters,
          candidate.start,
          candidate.end,
        ],
      );
      const summarize = ({ from, to }: typeof baseline, row: RowDataPacket | undefined) => {
        const passed = analyticsCount(row?.passed);
        const failed = analyticsCount(row?.failed);
        const elapsed = analyticsCount(row?.totalElapsed);
        const covered = analyticsCount(row?.costCovered);
        const cost = analyticsCount(row?.totalCost);
        const durationMean = roundedMean(elapsed, passed);
        const costMean = covered === passed ? roundedMean(cost, covered) : null;
        return {
          durationMean,
          costMean,
          summary: {
            // Inclusive UTC window.
            from,
            to,
            // Observed runs and reported outcomes. Failures can come from host execution.
            runs: String(analyticsCount(row?.runs)),
            passed: String(passed),
            failed: String(failed),
            assessed: String(passed + failed),
            // Aggregate on reported passes. Cost totals cover only records with known cost.
            passedElapsedMs: String(elapsed),
            passedCostCoveredRuns: String(covered),
            passedCostMicrosUsd: covered === 0n ? null : String(cost),
            // Means round to the nearest millisecond or microdollar. Cost requires full coverage.
            meanPassedElapsedMs: durationMean === null ? null : String(durationMean),
            meanPassedCostMicrosUsd: costMean === null ? null : String(costMean),
          },
        };
      };
      const before = summarize(
        baseline,
        rows.find(({ cohort }) => cohort === "baseline"),
      );
      const after = summarize(
        candidate,
        rows.find(({ cohort }) => cohort === "candidate"),
      );
      return {
        // Comparison cohort and observational method.
        ...target,
        host,
        method: "observational",
        baseline: before.summary,
        candidate: after.summary,
        // Differences of the rounded per-window means, with no inference of causation.
        candidateMinusBaseline: {
          meanPassedElapsedMs: meanDelta(before.durationMean, after.durationMean),
          meanPassedCostMicrosUsd: meanDelta(before.costMean, after.costMean),
        },
      };
    },
    archive: () => {
      if (!archiveRecord)
        throw new Error("Set ANPA_RECORD_ARCHIVE_DIR to enable record archiving.");
      return transaction(async (connection) => {
        const [candidates] = await connection.query<RowDataPacket[]>(
          `SELECT plan.tenant,plan.id,plan.owner,plan.project,plan.task,plan.payload,
             plan.reviewer_id,plan.receipt,decision.decision,event.payload AS origin
           FROM anpa_plans plan
           LEFT JOIN anpa_retired_versions retired ON retired.tenant=plan.tenant AND retired.id=plan.id
           LEFT JOIN anpa_shared_decisions decision ON decision.tenant=plan.tenant AND decision.id=plan.id
           LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
           LEFT JOIN anpa_signals event ON event.job_id=source.job_id AND event.tenant=plan.tenant
           WHERE (retired.id IS NOT NULL OR (decision.id IS NOT NULL AND plan.receipt IS NULL))
             AND NOT EXISTS (SELECT 1 FROM anpa_current cur WHERE cur.tenant=plan.tenant AND cur.version=plan.id)
             AND NOT EXISTS (SELECT 1 FROM anpa_releases history WHERE history.tenant=plan.tenant AND history.version=plan.id)
             AND NOT EXISTS (SELECT 1 FROM anpa_verification_jobs verification WHERE verification.tenant=plan.tenant AND verification.job_id=source.job_id)
             AND NOT EXISTS (SELECT 1 FROM anpa_feedback observation WHERE observation.tenant=plan.tenant AND observation.version=plan.id AND observation.available_at IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM anpa_signals pending WHERE pending.tenant=plan.tenant AND pending.id=plan.id AND pending.pending=TRUE)
           ORDER BY plan.tenant,plan.id LIMIT 1`,
        );
        const [feedback] = await connection.query<RowDataPacket[]>(
          `SELECT observation.id,observation.tenant,observation.member,observation.verifier,
             observation.project,observation.task,observation.event_id,observation.revision,
             observation.version,observation.evidence_ref,observation.failed,observation.decision
           FROM anpa_feedback observation WHERE observation.available_at IS NULL AND observation.revision>0
             AND NOT EXISTS (SELECT 1 FROM anpa_current cur WHERE cur.tenant=observation.tenant AND cur.owner='@shared'
               AND cur.project=observation.project AND cur.task=observation.task AND cur.revision=observation.revision)
             AND NOT EXISTS (SELECT 1 FROM anpa_releases history WHERE history.tenant=observation.tenant AND history.owner='@shared'
               AND history.project=observation.project AND history.task=observation.task AND history.revision=observation.revision)
           ORDER BY observation.id LIMIT 32`,
        );
        let attachments = 0;
        for (const candidate of candidates) {
          const tenant = key(candidate.tenant);
          const owner = key(candidate.owner);
          for (const asset of normalizePlan(candidate.payload).assets ?? []) {
            if (asset.store !== "blob") continue;
            const blob = await loadBlob(tenant, owner, asset.sha256);
            await archiveRecord([tenant, owner, "blob", asset.sha256], [blob]);
            attachments += 1;
          }
          await archiveRecord([tenant, "candidate", checksum(candidate.id)], [candidate]);
          const params = [tenant, candidate.id];
          await connection.execute("DELETE FROM anpa_plan_sources WHERE tenant=? AND id=?", params);
          await connection.execute(
            "DELETE FROM anpa_shared_decisions WHERE tenant=? AND id=?",
            params,
          );
          await connection.execute(
            "DELETE FROM anpa_retired_versions WHERE tenant=? AND id=?",
            params,
          );
          await connection.execute("DELETE FROM anpa_plans WHERE tenant=? AND id=?", params);
        }
        for (const observation of feedback) {
          const id = revisionString(observation.id);
          await archiveRecord(
            [key(observation.tenant), "feedback", id],
            [
              {
                ...observation,
                id,
                revision: revisionString(observation.revision),
              },
            ],
          );
          await connection.execute("DELETE FROM anpa_feedback WHERE id=?", [id]);
        }
        return {
          candidates: candidates.length,
          feedback: feedback.length,
          attachments,
        };
      });
    },
    migrate: async () => {
      for (const query of tables) await pool.query(query);
      if (sqlServer) {
        await pool.query(`IF COL_LENGTH(N'anpa_call_metrics', N'last_call_at') IS NULL
          BEGIN TRY
            ALTER TABLE anpa_call_metrics ADD last_call_at BIGINT NULL;
          END TRY
          BEGIN CATCH
            IF ERROR_NUMBER() <> 2705 THROW;
          END CATCH;`);
      } else {
        const [columns] = await pool.query<RowDataPacket[]>(
          `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='anpa_call_metrics' AND COLUMN_NAME='last_call_at'`,
        );
        if (!columns.length) {
          try {
            await pool.query("ALTER TABLE anpa_call_metrics ADD COLUMN last_call_at BIGINT NULL");
          } catch (error) {
            if (
              typeof error !== "object" ||
              error === null ||
              !("code" in error) ||
              error.code !== "ER_DUP_FIELDNAME"
            )
              throw error;
          }
        }
      }
      await pool.query("INSERT IGNORE INTO anpa_write_budget(id) VALUES(1)");
      await pool.query("INSERT IGNORE INTO anpa_worker_health(id) VALUES(1)");
    },
    workerHeartbeat: () =>
      pool.execute(
        "UPDATE anpa_worker_health SET alive_until=UTC_TIMESTAMP(6)+INTERVAL 30 SECOND WHERE id=1",
      ),
    workerReady: async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM anpa_worker_health WHERE id=1 AND alive_until>UTC_TIMESTAMP(6)",
      );
      return rows.length === 1;
    },
    "queue-status": async (actor: Actor) => {
      const counts = await Promise.all([
        pool.execute<RowDataPacket[]>(
          "SELECT COUNT(*) AS total FROM anpa_signals WHERE tenant=? AND pending=TRUE",
          [actor.tenant],
        ),
        pool.execute<RowDataPacket[]>(
          "SELECT COUNT(*) AS total FROM anpa_verification_jobs WHERE tenant=?",
          [actor.tenant],
        ),
        pool.execute<RowDataPacket[]>(
          "SELECT COUNT(*) AS total FROM anpa_feedback WHERE tenant=? AND available_at IS NOT NULL",
          [actor.tenant],
        ),
      ]);
      return {
        learning: revisionString(String(counts[0][0][0]?.total ?? 0)),
        verification: revisionString(String(counts[1][0][0]?.total ?? 0)),
        monitoring: revisionString(String(counts[2][0][0]?.total ?? 0)),
      };
    },
    verificationBacklog: async (tenant: string) => {
      const [[drafts], [jobs]] = await Promise.all([
        pool.execute<RowDataPacket[]>(
          `SELECT JSON_VALUE(event.payload,'$.draftBlock') AS blocker,COUNT(*) AS total
           FROM anpa_plans plan
           LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
           LEFT JOIN anpa_signals event ON event.tenant=source.tenant AND event.job_id=source.job_id
           WHERE plan.tenant=? AND plan.reviewer_id=?
           GROUP BY JSON_VALUE(event.payload,'$.draftBlock')`,
          [tenant, unassignedReviewer],
        ),
        pool.execute<RowDataPacket[]>(
          `SELECT DISTINCT JSON_VALUE(event.payload,'$.verificationBlock') AS blocker
           FROM anpa_verification_jobs job
           JOIN anpa_signals event ON event.job_id=job.job_id AND event.tenant=job.tenant
           WHERE job.tenant=?`,
          [tenant],
        ),
      ]);
      return {
        unassigned: drafts.reduce((total, row) => total + BigInt(row.total), 0n).toString(),
        drafts: Object.fromEntries(
          drafts
            .filter(({ blocker }) => isDraftBlock(blocker))
            .map((row) => [row.blocker, String(row.total)]),
        ),
        blockers: jobs.flatMap(({ blocker }) => (isVerificationBlocker(blocker) ? [blocker] : [])),
      };
    },
    dashboardPlans: async (tenant: string, after?: ReturnType<typeof scope>) => {
      const filter = downloadFilter(await restrictedScopes(tenant), "cur.");
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT cur.project,cur.task,cur.revision,cur.version,plan.payload,plan.reviewer_id AS reviewerId,
                event.payload AS origin,decision.decision,history.published_at AS publishedAt,
                JSON_VALUE(event.payload,'$.browser') AS browserPolicy
         FROM anpa_current cur ${currentJoin}
         LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
         LEFT JOIN anpa_signals event ON event.tenant=plan.tenant AND event.job_id=source.job_id
          AND event.owner=plan.owner
         LEFT JOIN anpa_shared_decisions decision ON decision.tenant=plan.tenant AND decision.id=plan.id
         LEFT JOIN anpa_releases history ON history.tenant=cur.tenant AND history.owner=cur.owner
          AND history.project=cur.project AND history.task=cur.task AND history.revision=cur.revision
         WHERE cur.tenant=? AND cur.owner=? AND plan.receipt IS NOT NULL ${filter.clause}
         ${after ? "AND (cur.project>? OR (cur.project=? AND cur.task>?))" : ""}
         ORDER BY cur.project,cur.task LIMIT ${dashboardPlanPageSize + 1}`,
        [
          sharedOwner,
          tenant,
          sharedOwner,
          ...filter.params,
          ...(after ? [after.project, after.project, after.task] : []),
        ],
      );
      const entries = rows.slice(0, dashboardPlanPageSize).map(dashboardPlanRow);
      const last = entries.at(-1);
      const next = rows.length > dashboardPlanPageSize && last ? scope(last) : undefined;
      return { entries, next };
    },
    dashboardPlanVersions: async (
      tenant: string,
      target: ReturnType<typeof scope>,
      before?: string,
    ) => {
      allowDownload(await restrictedScopes(tenant), target);
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT recent.project,recent.task,recent.revision,recent.version,plan.payload,plan.reviewer_id AS reviewerId,
                event.payload AS origin,decision.decision,recent.publishedAt,
                cur.version AS activeVersion,JSON_VALUE(event.payload,'$.browser') AS browserPolicy
         FROM (
           SELECT tenant,project,task,version,MAX(revision) AS revision,MAX(published_at) AS publishedAt
           FROM anpa_releases WHERE tenant=? AND owner=? AND project=? AND task=? AND version IS NOT NULL
           GROUP BY tenant,project,task,version
         ) recent
         JOIN anpa_plans plan ON plan.tenant=recent.tenant AND plan.project=recent.project
          AND plan.task=recent.task AND plan.id=recent.version AND plan.receipt IS NOT NULL
         LEFT JOIN anpa_current cur ON cur.tenant=recent.tenant AND cur.owner=?
          AND cur.project=recent.project AND cur.task=recent.task
         LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
         LEFT JOIN anpa_signals event ON event.tenant=plan.tenant AND event.job_id=source.job_id
          AND event.owner=plan.owner
         LEFT JOIN anpa_shared_decisions decision ON decision.tenant=plan.tenant AND decision.id=plan.id
         ${before === undefined ? "" : "WHERE recent.revision<CAST(? AS DECIMAL(20,0))"}
         ORDER BY recent.revision DESC LIMIT ${dashboardPlanPageSize + 1}`,
        [
          tenant,
          sharedOwner,
          target.project,
          target.task,
          sharedOwner,
          ...(before === undefined ? [] : [before]),
        ],
      );
      const entries = rows.slice(0, dashboardPlanPageSize).map((row) => ({
        ...dashboardPlanRow(row),
        active: row.activeVersion === row.version,
      }));
      const next = rows.length > dashboardPlanPageSize ? entries.at(-1)?.revision : undefined;
      return { entries, next };
    },
    dashboardPlanDrafts: async (
      tenant: string,
      target: ReturnType<typeof scope> | undefined,
      after: string | undefined,
    ) => {
      const filter = downloadFilter(await restrictedScopes(tenant), "plan.");
      // Only an explicit shared publication exposes draft contents. Unassigned drafts
      // contribute their scope and progress so administrators can see the blocker.
      const shared = "JSON_VALUE(event.payload,'$.publication.consent')='true'";
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT plan.project,plan.task,plan.id AS version,plan.reviewer_id AS reviewerId,
                CASE WHEN ${shared} THEN plan.payload ELSE NULL END AS payload,
                event.payload AS origin,decision.decision,
                CASE WHEN job.job_id IS NULL THEN 0 ELSE 1 END AS queued,
                JSON_VALUE(event.payload,'$.browser') AS browserPolicy,
                CASE
                  WHEN JSON_VALUE(decision.decision,'$.result.status')='rejected' THEN 'rejected'
                  WHEN plan.reviewer_id=? THEN 'awaiting_reviewer'
                  WHEN job.available_at>UTC_TIMESTAMP(6)
                    AND JSON_VALUE(event.payload,'$.verificationBlock') IS NULL THEN 'replaying'
                  ELSE 'waiting'
                END AS phase,
                COALESCE(JSON_VALUE(event.payload,'$.verificationBlock'),
                         JSON_VALUE(event.payload,'$.draftBlock')) AS blocker
         FROM anpa_plans plan
         JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
         JOIN anpa_signals event ON event.tenant=plan.tenant AND event.job_id=source.job_id
           AND event.owner=plan.owner
         LEFT JOIN anpa_verification_jobs job ON job.tenant=event.tenant AND job.job_id=event.job_id
           AND job.verifier=plan.reviewer_id
         LEFT JOIN anpa_shared_decisions decision ON decision.tenant=plan.tenant AND decision.id=plan.id
         WHERE plan.tenant=? AND plan.receipt IS NULL AND (${shared} OR plan.reviewer_id=?)
         ${filter.clause}
         ${target ? "AND plan.project=? AND plan.task=?" : ""}
         ${after === undefined ? "" : "AND plan.id>?"}
         ORDER BY plan.id LIMIT ${dashboardPlanPageSize + 1}`,
        [
          unassignedReviewer,
          tenant,
          unassignedReviewer,
          ...filter.params,
          ...(target ? [target.project, target.task] : []),
          ...(after === undefined ? [] : [after]),
        ],
      );
      const entries = rows.slice(0, dashboardPlanPageSize).map(dashboardPlanDraftRow);
      const next = rows.length > dashboardPlanPageSize ? entries.at(-1)?.version : undefined;
      return { entries, next };
    },
    browserProgress: async (tenant: string, browser: string) => {
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT CASE
            WHEN decision.id IS NOT NULL THEN JSON_VALUE(decision.decision,'$.result.status')
            WHEN event.pending=TRUE THEN 'learning'
            WHEN job.available_at>UTC_TIMESTAMP(6) AND JSON_VALUE(event.payload,'$.verificationBlock') IS NULL
              THEN 'replaying'
            ELSE 'waiting'
          END AS phase,
          CASE WHEN decision.id IS NULL
            THEN COALESCE(JSON_VALUE(event.payload,'$.verificationBlock'), JSON_VALUE(event.payload,'$.draftBlock'))
            ELSE NULL END AS blocker
         FROM anpa_signals event
         LEFT JOIN anpa_verification_jobs job ON job.tenant=event.tenant AND job.job_id=event.job_id
         LEFT JOIN anpa_shared_decisions decision ON decision.tenant=event.tenant AND decision.id=event.id
         WHERE event.tenant=? AND JSON_VALUE(event.payload,'$.browser')=?
         ORDER BY event.job_id DESC LIMIT 1`,
        [tenant, browser],
      );
      const latest = rows[0];
      return { phase: latest?.phase ?? "observing", blocker: latest?.blocker ?? null };
    },
    ready: () =>
      pool.query(
        `SELECT event.job_id FROM anpa_signals event
         LEFT JOIN anpa_plan_sources source ON source.job_id=event.job_id
         LEFT JOIN anpa_catalog_revision graph ON graph.tenant=event.tenant
         LEFT JOIN anpa_shared_decisions decision ON decision.tenant=event.tenant AND decision.id=event.id
         LEFT JOIN anpa_verification_jobs verification ON verification.job_id=event.job_id
         LEFT JOIN anpa_worker_health worker ON worker.id=1
         LEFT JOIN anpa_task_usage detail ON detail.tenant=event.tenant AND detail.owner=event.owner AND detail.trace_id=event.event_id
         LEFT JOIN anpa_feedback feedback ON feedback.tenant=event.tenant LIMIT 0`,
      ),
    feedback: async (
      actor: Actor,
      event: NonNullable<ReturnType<typeof feedbackSignal>>,
      verifier: string,
    ) => {
      const target = [actor.tenant, sharedOwner, event.project, event.task];
      const failed = event.outcome === "failed";
      await transaction(async (connection) => {
        await baselineAt(target, event.revision, event.version, connection);
        await connection.execute(
          `INSERT INTO anpa_feedback(tenant,member,verifier,project,task,event_id,revision,version,evidence_ref,failed,available_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,IF(?,UTC_TIMESTAMP(6),NULL)) ON DUPLICATE KEY UPDATE id=id`,
          [
            actor.tenant,
            actor.user,
            verifier,
            event.project,
            event.task,
            event.eventId,
            event.revision,
            event.version,
            event.evidenceRef,
            failed,
            failed && event.version !== null,
          ],
        );
      });
      return { status: "recorded" };
    },
    "monitor-next": async (actor: Actor) => {
      const observation = await transaction(async (connection) => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT id,project,task,revision,version,evidence_ref FROM anpa_feedback
           WHERE tenant=? AND verifier=? AND available_at<=UTC_TIMESTAMP(6)
           ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [actor.tenant, actor.user],
        );
        const row = rows[0];
        if (!row) return undefined;
        await connection.execute(
          "UPDATE anpa_feedback SET available_at=UTC_TIMESTAMP(6)+INTERVAL 180 SECOND WHERE id=?",
          [row.id],
        );
        return row;
      });
      if (!observation) return {};
      const target = scope(observation);
      authorizeVerifier(actor, target);
      const id = revisionString(observation.id);
      const revision = revisionString(observation.revision);
      const version = checksum(observation.version);
      const params = [actor.tenant, sharedOwner, target.project, target.task];
      const [decisions] = await pool.execute<RowDataPacket[]>(
        "SELECT decision FROM anpa_shared_decisions WHERE tenant=? AND id=?",
        [actor.tenant, version],
      );
      const decision = decisions[0]?.decision;
      if (decision?.method !== "automated" || decision.result?.revision !== revision)
        return { id, ...target };
      const [current] = await pool.execute<RowDataPacket[]>(currentQuery, [sharedOwner, ...params]);
      const active = current[0];
      if (!active || BigInt(active.revision) < BigInt(revision)) throw conflict();
      if (BigInt(active.revision) > BigInt(revision)) {
        const proof = digest(JSON.stringify({ id, ...target, revision, version, status: "stale" }));
        await pool.execute(
          "UPDATE anpa_feedback SET available_at=NULL,decision=? WHERE id=? AND available_at IS NOT NULL",
          [proof, id],
        );
        return { id, ...target, status: "stale" };
      }
      if (active.version !== version) throw conflict();
      const previousRevision = (BigInt(revision) - 1n).toString();
      const [previous] = await pool.execute<RowDataPacket[]>(
        "SELECT version FROM anpa_releases WHERE tenant=? AND owner=? AND project=? AND task=? AND revision=?",
        [...params, previousRevision],
      );
      if (previousRevision !== "0" && !previous[0]) throw conflict();
      return {
        id,
        ...target,
        plan: await baselineAt(params, revision, version),
        baseline: await baselineAt(params, previousRevision, previous[0]?.version ?? null),
        references: [key(observation.evidence_ref)],
      };
    },
    "monitor-result": (actor: Actor, input: Record<string, unknown>) =>
      transaction(async (connection) => {
        const id = revisionString(input.id);
        const proof = checksum(input.verification);
        const target = scope(input);
        authorizeVerifier(actor, target);
        const params = [actor.tenant, sharedOwner, target.project, target.task];
        if (input.regression === true) await lockCatalog(connection, actor.tenant);
        const [rows] = await connection.execute<RowDataPacket[]>(
          "SELECT revision,version,available_at FROM anpa_feedback WHERE tenant=? AND verifier=? AND project=? AND task=? AND id=? AND failed=TRUE FOR UPDATE",
          [actor.tenant, actor.user, target.project, target.task, id],
        );
        const observation = rows[0];
        if (!observation) throw new NativeRequestError(404, "Monitoring observation not found.");
        if (!observation.available_at) return { status: "already_checked" };
        if (input.notApplicable === true) {
          if (input.regression !== undefined)
            throw new NativeRequestError(400, "Conflicting monitoring verdicts.");
          const [decisions] = await connection.execute<RowDataPacket[]>(
            "SELECT decision FROM anpa_shared_decisions WHERE tenant=? AND id=?",
            [actor.tenant, observation.version],
          );
          const decision = decisions[0]?.decision;
          if (
            decision?.method === "automated" &&
            decision.result?.revision === revisionString(observation.revision)
          )
            throw new NativeRequestError(409, "This observation requires regression evidence.");
        } else if (typeof input.regression !== "boolean") {
          throw new NativeRequestError(400, "A monitoring verdict is required.");
        }
        let result: {
          status: string;
          revision?: string;
          version?: string | null;
        } = {
          status: input.notApplicable === true ? "not_applicable" : "retained",
        };
        if (input.regression === true) {
          const [active] = await connection.execute<RowDataPacket[]>(
            `SELECT cur.revision,cur.version,decision.decision FROM anpa_current cur
             JOIN anpa_shared_decisions decision ON decision.tenant=cur.tenant AND decision.id=cur.version
             WHERE cur.tenant=? AND cur.owner=? AND cur.project=? AND cur.task=? FOR UPDATE OF cur`,
            params,
          );
          const revision = revisionString(observation.revision);
          if (
            active[0]?.revision === revision &&
            active[0].version === observation.version &&
            active[0].decision?.method === "automated" &&
            active[0].decision.result?.revision === revision
          ) {
            const [history] = await connection.execute<RowDataPacket[]>(
              "SELECT version FROM anpa_releases WHERE tenant=? AND owner=? AND project=? AND task=? AND revision=?",
              [...params, (BigInt(revision) - 1n).toString()],
            );
            if (revision !== "1" && !history[0]) throw conflict();
            result = {
              status: "rolled_back",
              ...(await advance(
                connection,
                params,
                revision,
                history[0]?.version ?? null,
                actor.user,
              )),
            };
          } else result = { status: "stale" };
        }
        await connection.execute(
          "UPDATE anpa_feedback SET available_at=NULL,decision=? WHERE id=?",
          [proof, id],
        );
        return result;
      }),
    submit: (actor: Actor, input: Record<string, unknown>) => enqueue(actor, signal(input), false),
    finish: async (actor: Actor, event: ReturnType<typeof signal>) => {
      const queued = await enqueue(actor, event, true);
      return queued ? { status: "queued", ...queued } : { status: "skipped" };
    },
    work: () =>
      transaction(async (connection) => {
        const [rows] = await connection.query<RowDataPacket[]>(
          "SELECT job_id,tenant,owner,id,payload FROM anpa_signals WHERE pending=TRUE ORDER BY job_id LIMIT 1 FOR UPDATE SKIP LOCKED",
        );
        const job = rows[0];
        if (!job) return false;
        const event = signal({ ...record(job.payload), consent: true });
        await connection.execute(
          "INSERT INTO anpa_plans(tenant,owner,project,task,id,payload,reviewer_id) VALUES(?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id",
          [
            job.tenant,
            job.owner,
            event.project,
            event.task,
            job.id,
            JSON.stringify(event.plan),
            event.reviewerId,
          ],
        );
        if (event.evidence || event.publication || event.draftBlock) {
          await connection.execute(
            "INSERT INTO anpa_plan_sources(tenant,id,job_id) VALUES(?,?,?) ON DUPLICATE KEY UPDATE job_id=job_id",
            [job.tenant, job.id, job.job_id],
          );
        }
        if (event.automated)
          await connection.execute(
            "INSERT INTO anpa_verification_jobs(tenant,verifier,job_id,available_at) VALUES(?,?,?,UTC_TIMESTAMP(6))",
            [job.tenant, event.reviewerId, job.job_id],
          );
        await connection.execute("UPDATE anpa_signals SET pending=FALSE WHERE job_id=?", [
          job.job_id,
        ]);
        return true;
      }),
    "promote-drafts": (actor: Actor) =>
      transaction(async (connection) => {
        if (actor.role !== "verifier" && actor.role !== "reviewer")
          throw new NativeRequestError(403, "Independent reviewer required.");
        const [rows] = await connection.execute<RowDataPacket[]>(
          actor.role === "reviewer"
            ? `SELECT plan.id,plan.owner,plan.payload,source.job_id,event.payload AS origin
           FROM anpa_plans plan
           JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
           JOIN anpa_signals event ON event.tenant=plan.tenant AND event.job_id=source.job_id
             AND event.owner=plan.owner
           WHERE plan.tenant=? AND plan.receipt IS NULL AND plan.owner<>?
             AND plan.reviewer_id IN (?,?)
             AND (plan.reviewer_id=? OR JSON_VALUE(event.payload,'$.draftBlock') IS NOT NULL)
           ORDER BY plan.id LIMIT 32`
            : `SELECT plan.id,plan.owner,plan.payload,source.job_id,event.payload AS origin
           FROM anpa_plans plan
           JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
           JOIN anpa_signals event ON event.tenant=plan.tenant AND event.job_id=source.job_id
             AND event.owner=plan.owner
           WHERE plan.tenant=? AND plan.receipt IS NULL AND plan.owner<>?
             AND (plan.reviewer_id=? OR JSON_VALUE(event.payload,'$.draftBlock') IS NOT NULL)
           ORDER BY plan.id LIMIT 32`,
          actor.role === "reviewer"
            ? [actor.tenant, actor.user, unassignedReviewer, actor.user, unassignedReviewer]
            : [actor.tenant, actor.user, unassignedReviewer],
        );
        let promoted = 0;
        for (const row of rows) {
          if (typeof row.id !== "string" || row.job_id == null || row.origin == null) continue;
          const jobId = String(row.job_id);
          const origin = record(row.origin);
          const plan = normalizePlan(row.payload);
          const sourceRef =
            typeof origin.sourceRef === "string" ? origin.sourceRef : digest(row.id).slice(0, 32);
          const evidence =
            origin.evidence && typeof origin.evidence === "object"
              ? origin.evidence
              : Object.fromEntries(plan.acceptance.map((name) => [name, sourceRef]));
          const publication = origin.publication ?? {
            consent: true,
            revision: "0",
            version: null,
          };
          const automated = actor.role === "verifier";
          const next = {
            ...origin,
            reviewerId: actor.user,
            automated,
            publication,
            evidence,
            draftBlock: undefined,
          };
          await connection.execute("UPDATE anpa_plans SET reviewer_id=? WHERE tenant=? AND id=?", [
            actor.user,
            actor.tenant,
            row.id,
          ]);
          await connection.execute("UPDATE anpa_signals SET payload=? WHERE job_id=?", [
            JSON.stringify(next),
            jobId,
          ]);
          if (automated)
            await connection.execute(
              "INSERT INTO anpa_verification_jobs(tenant,verifier,job_id,available_at) VALUES(?,?,?,UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE verifier=VALUES(verifier), available_at=UTC_TIMESTAMP(6)",
              [actor.tenant, actor.user, jobId],
            );
          promoted++;
        }
        return { promoted };
      }),
    "review-next": (actor: Actor, input: Record<string, unknown> = {}) =>
      transaction(async (connection) => {
        if (actor.role !== "reviewer")
          throw new NativeRequestError(403, "Independent reviewer required.");
        const skipped = new Set<string>();
        if (input.skip !== undefined) {
          if (!Array.isArray(input.skip) || input.skip.length > 256)
            throw new NativeRequestError(400, "Expected an ANPA review skip list.");
          for (const item of input.skip) skipped.add(key(item));
        }
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT plan.id FROM anpa_plans plan
           JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
           JOIN anpa_signals event ON event.tenant=plan.tenant AND event.job_id=source.job_id
             AND event.owner=plan.owner
           WHERE plan.tenant=? AND plan.reviewer_id=? AND plan.receipt IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM anpa_shared_decisions decision
               WHERE decision.tenant=plan.tenant AND decision.id=plan.id
             )
             AND (JSON_VALUE(event.payload,'$.automated') IS NULL
               OR JSON_VALUE(event.payload,'$.automated')<>'true')
           ORDER BY plan.id LIMIT 32`,
          [actor.tenant, actor.user],
        );
        const next = rows.find((row) => typeof row.id === "string" && !skipped.has(row.id));
        return next ? { id: key(next.id) } : {};
      }),
    "verify-next": (actor: Actor) =>
      transaction(async (connection) => {
        const [jobs] = await connection.execute<RowDataPacket[]>(
          `SELECT job_id FROM anpa_verification_jobs
         WHERE tenant=? AND verifier=? AND available_at<=UTC_TIMESTAMP(6)
         ORDER BY available_at,job_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [actor.tenant, actor.user],
        );
        const job = jobs[0];
        if (!job) return {};
        await connection.execute(
          `UPDATE anpa_verification_jobs SET available_at=UTC_TIMESTAMP(6)+INTERVAL 180 SECOND
         WHERE tenant=? AND verifier=? AND job_id=?`,
          [actor.tenant, actor.user, job.job_id],
        );
        const [events] = await connection.execute<RowDataPacket[]>(
          "SELECT id,payload FROM anpa_signals WHERE tenant=? AND job_id=? FOR UPDATE",
          [actor.tenant, job.job_id],
        );
        const event = events[0];
        const id = checksum(event?.id);
        const now = Date.now();
        await connection.execute("UPDATE anpa_signals SET payload=? WHERE job_id=?", [
          JSON.stringify({
            ...record(event?.payload),
            verificationBlock: null,
            verificationProgress: { stage: "claimed", claimedAt: now, updatedAt: now },
          }),
          job.job_id,
        ]);
        return { id };
      }),
    recordVerificationStatus: (
      actor: Actor,
      candidate: unknown,
      status: string,
      reported: unknown,
    ) =>
      transaction(async (connection) => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT job_id,payload FROM anpa_signals
           WHERE tenant=? AND id=? AND EXISTS (
             SELECT 1 FROM anpa_verification_jobs job WHERE job.tenant=anpa_signals.tenant
             AND job.job_id=anpa_signals.job_id AND job.verifier=? AND job.available_at>UTC_TIMESTAMP(6)
           ) FOR UPDATE`,
          [actor.tenant, checksum(candidate), actor.user],
        );
        const item = rows[0];
        if (!item || rows.length !== 1) return false;
        const event = record(item.payload);
        const progress =
          event.verificationProgress === undefined ? {} : record(event.verificationProgress);
        const blocker = isVerificationBlocker(status) ? status : null;
        let checks = progress.checks;
        if (reported !== undefined) {
          const values = inputRecord(reported);
          const names = new Set(normalizePlan(event.plan).acceptance);
          if (
            status !== "recording" ||
            Object.entries(values).some(
              ([name, value]) => !names.has(name) || typeof value !== "boolean",
            )
          )
            throw new NativeRequestError(400, "Invalid ANPA verification check results.");
          checks = values;
        }
        await connection.execute("UPDATE anpa_signals SET payload=? WHERE job_id=?", [
          JSON.stringify({
            ...event,
            verificationBlock: blocker,
            verificationProgress: {
              ...progress,
              stage: blocker ? progress.stage : status,
              updatedAt: Date.now(),
              checks,
            },
          }),
          item.job_id,
        ]);
        return true;
      }),
    prepare,
    workflowForOperation,
    remotePlan,
    sync: async (actor: Actor, input: Record<string, unknown>) => {
      const { target, generation, shared, prepared } = await snapshot(actor, input);
      const published =
        shared && prepared.version && prepared.plan
          ? [
              {
                ...target,
                revision: prepared.revision,
                version: prepared.version,
                plan: prepared.plan,
              },
            ]
          : [];
      return {
        catalog: buildCatalog(actor.tenant),
        generation,
        shared,
        route: capabilityRoute(target),
        shard: buildNetwork(published),
        prepared,
        /** Resolved plan scope after shared and common-plan lookup. */
        target,
      };
    },
    history: async (actor: Actor, input: Record<string, unknown>) => {
      const target =
        input.project === undefined && input.task === undefined ? undefined : scope(input);
      const before =
        target && input.before !== undefined ? revisionString(input.before) : undefined;
      if (before !== undefined && BigInt(before) < 1n)
        throw new NativeRequestError(400, "ANPA history cursor is out of range.");
      const restricted = await restrictedScopes(actor.tenant);
      if (target) allowDownload(restricted, target);
      const filter = downloadFilter(restricted, "history.");
      let cursor:
        | (ReturnType<typeof scope> & { revision: string; publishedAt: string })
        | undefined;
      if (!target && input.before !== undefined) {
        try {
          if (typeof input.before !== "string" || !/^[\w-]{1,512}$/u.test(input.before))
            throw new Error("Invalid cursor.");
          const value = inputRecord(
            JSON.parse(Buffer.from(input.before, "base64url").toString("utf8")),
          );
          const revision = revisionString(value.revision);
          if (
            typeof value.publishedAt !== "string" ||
            !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/u.test(value.publishedAt)
          )
            throw new Error("Invalid timestamp.");
          cursor = {
            ...scope(value),
            revision,
            publishedAt: value.publishedAt,
          };
        } catch {
          throw new NativeRequestError(400, "Invalid ANPA history cursor.");
        }
      }
      const publishedAt = "DATE_FORMAT(history.published_at,'%Y-%m-%d %H:%i:%s')";
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT history.project,history.task,history.revision,history.version,history.publisher,
           ${publishedAt} AS publishedAt,
           prior_release.revision AS previousRevision,prior_release.version AS previousVersion,
           plan.owner AS contributor,plan.reviewer_id AS reviewer,plan.receipt,
           event.event_id AS sourceEventId,event.source_ref AS sourceRef
         FROM anpa_releases history
         LEFT JOIN anpa_releases prior_release ON prior_release.tenant=history.tenant
           AND prior_release.owner=history.owner AND prior_release.project=history.project
           AND prior_release.task=history.task AND prior_release.revision=history.revision-1
         LEFT JOIN anpa_plans plan ON plan.tenant=history.tenant AND plan.id=history.version
           AND plan.project=history.project AND plan.task=history.task
         LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
         LEFT JOIN anpa_signals event ON event.job_id=source.job_id AND event.tenant=plan.tenant
           AND event.owner=plan.owner
         WHERE history.tenant=? AND history.owner=? ${target ? "AND history.project=? AND history.task=?" : filter.clause}
         ${before === undefined ? "" : "AND history.revision<CAST(? AS DECIMAL(20,0))"}
         ${
           cursor
             ? `AND (${publishedAt}<? OR (${publishedAt}=? AND (history.project>? OR
          (history.project=? AND (history.task>? OR (history.task=? AND history.revision<CAST(? AS DECIMAL(20,0))))))))`
             : ""
         }
         ORDER BY ${target ? "history.revision DESC" : "publishedAt DESC,history.project,history.task,history.revision DESC"} LIMIT ${historyPageSize + 1}`,
        [
          actor.tenant,
          sharedOwner,
          ...(target ? [target.project, target.task] : filter.params),
          ...(before === undefined ? [] : [before]),
          ...(cursor
            ? [
                cursor.publishedAt,
                cursor.publishedAt,
                cursor.project,
                cursor.project,
                cursor.task,
                cursor.task,
                cursor.revision,
              ]
            : []),
        ],
      );
      const entries = rows.slice(0, historyPageSize).map((row) => ({
        ...scope(row),
        revision: revisionString(row.revision),
        version: row.version,
        status: row.version === null ? "withdrawn" : "activated",
        publisher: row.publisher,
        publishedAt: row.publishedAt,
        previous:
          row.previousRevision === null
            ? null
            : {
                revision: revisionString(row.previousRevision),
                version: row.previousVersion,
              },
        contributor: row.contributor,
        reviewer: row.reviewer,
        receipt: row.receipt,
        sourceEventId: row.sourceEventId,
        sourceRef: row.sourceRef,
      }));
      const last = entries.at(-1);
      return {
        ...target,
        entries,
        next:
          rows.length > historyPageSize && last
            ? target
              ? last.revision
              : Buffer.from(
                  JSON.stringify({
                    ...scope(last),
                    revision: last.revision,
                    publishedAt: last.publishedAt,
                  }),
                ).toString("base64url")
            : null,
      };
    },
    catalog: async (actor: Actor, input: Record<string, unknown>) => {
      const cursor = input.after === undefined ? undefined : scope(inputRecord(input.after));
      const filter = downloadFilter(await restrictedScopes(actor.tenant));
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT project,task FROM anpa_current
         WHERE tenant=? AND owner=? AND version IS NOT NULL
         ${filter.clause}
         ${cursor ? "AND (project>? OR (project=? AND task>?))" : ""}
         ORDER BY project,task LIMIT ${catalogPageSize + 1}`,
        [
          actor.tenant,
          sharedOwner,
          ...filter.params,
          ...(cursor ? [cursor.project, cursor.project, cursor.task] : []),
        ],
      );
      const entries = rows.slice(0, catalogPageSize).map((row) => {
        const target = scope(row);
        return { ...target, route: capabilityRoute(target) };
      });
      const last = entries.at(-1);
      return {
        catalog: buildCatalog(actor.tenant),
        entries,
        next: rows.length > catalogPageSize && last ? scope(last) : null,
      };
    },
    network: async (actor: Actor) => {
      const filter = downloadFilter(await restrictedScopes(actor.tenant), "cur.");
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT cur.project,cur.task,cur.revision,cur.version,plan.payload FROM anpa_current cur
         JOIN anpa_plans plan ON plan.tenant=cur.tenant AND plan.owner=cur.owner
          AND plan.project=cur.project AND plan.task=cur.task AND plan.id=cur.version AND plan.receipt IS NOT NULL
         WHERE cur.tenant=? AND cur.owner=? ${filter.clause} ORDER BY cur.project,cur.task LIMIT ?`,
        [actor.tenant, actor.user, ...filter.params, maxNetworkRoots + 1],
      );
      if (rows.length > maxNetworkRoots)
        throw new NativeRequestError(413, "Too many active scopes for one ANPA index.");
      return buildNetwork(
        rows.map((row) => ({
          ...scope(row),
          revision: revisionString(row.revision),
          version: checksum(row.version),
          plan: normalizePlan(row.payload),
        })),
      );
    },
    artifact: async (actor: Actor, input: Record<string, unknown>) => {
      const revision = revisionString(input.revision);
      const version = checksum(input.version);
      const id = key(input.id);
      const current = input.shared === true ? await snapshot(actor, input) : undefined;
      if (current && !current.shared) throw conflict();
      const active = current?.prepared ?? (await prepare(actor, input));
      if (active.revision !== revision || active.version !== version) throw conflict();
      const asset = active.plan?.assets?.find((candidate) => candidate.id === id);
      if (asset?.store !== "blob" || (!blobDirectory && !readObjectStore))
        throw new NativeRequestError(404, "ANPA artifact is unavailable in its configured store.");
      const owner = current ? key(current.sourceOwner) : actor.user;
      return loadBlob(actor.tenant, owner, asset.sha256);
    },
    candidate: async (actor: Actor, input: Record<string, unknown>) => {
      const id = key(input.id);
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT plan.project,plan.task,plan.owner,plan.payload,plan.receipt,event.payload AS origin,decision.decision
         FROM anpa_plans plan LEFT JOIN anpa_shared_decisions decision ON decision.tenant=plan.tenant AND decision.id=plan.id
         LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
         LEFT JOIN anpa_signals event ON event.job_id=source.job_id AND event.tenant=plan.tenant AND event.owner=plan.owner
         WHERE plan.tenant=? AND plan.id=? AND plan.reviewer_id=?`,
        [actor.tenant, id, actor.user],
      );
      const candidate = rows[0];
      if (!candidate) throw new NativeRequestError(404, "Candidate not found.");
      if (actor.role !== "verifier")
        allowDownload(await restrictedScopes(actor.tenant), scope(candidate));
      const origin = candidate.origin && signal({ ...record(candidate.origin), consent: true });
      if (Boolean(origin?.automated) !== (actor.role === "verifier"))
        throw new NativeRequestError(404, "Candidate not found.");
      const publication = origin?.publication;
      const target = scope(candidate);
      let verificationContext:
        | { status: "stale" }
        | {
            baseline: Awaited<ReturnType<typeof baselineAt>>;
            references: string[];
          }
        | undefined;
      if (actor.role === "verifier" && publication) {
        const params = [actor.tenant, sharedOwner, target.project, target.task];
        const baseline = await findBaseline(params, publication.revision, publication.version);
        if (baseline === undefined) {
          const [current] = await pool.execute<RowDataPacket[]>(currentQuery, [
            sharedOwner,
            ...params,
          ]);
          if (BigInt(current[0]?.revision ?? "0") <= BigInt(publication.revision)) throw conflict();
          verificationContext = { status: "stale" };
        } else {
          verificationContext = {
            baseline,
            references: await evidenceRefs(actor.tenant, target, publication.revision),
          };
        }
      }
      const currentOwner = publication ? sharedOwner : candidate.owner;
      const [active] = await pool.execute<RowDataPacket[]>(currentQuery, [
        sharedOwner,
        actor.tenant,
        currentOwner,
        target.project,
        target.task,
      ]);
      return {
        id,
        project: candidate.project,
        task: candidate.task,
        plan: candidate.payload,
        current: active[0]?.payload ?? null,
        reviewed: candidate.receipt !== null,
        ...(origin
          ? {
              origin: {
                sourceRef: origin.sourceRef,
                evidence: origin.evidence,
                ...(origin.browser ? { browser: origin.browser } : {}),
              },
              publication,
              ...verificationContext,
            }
          : {}),
        ...(candidate.decision ? { decision: candidate.decision } : {}),
      };
    },
    review: (
      actor: Actor,
      input: Record<string, unknown>,
      publishBrowser?: (
        session: NativeSqlSession,
        candidate: {
          browser: string;
          owner: string;
          plan: ReturnType<typeof normalizePlan>;
        },
      ) => Promise<unknown>,
    ) =>
      transaction(async (connection) => {
        const id = key(input.id);
        const receipt = key(input.receipt);
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT plan.payload,plan.receipt,plan.owner,plan.project,plan.task,event.payload AS origin,source.job_id
           FROM anpa_plans plan LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
           LEFT JOIN anpa_signals event ON event.job_id=source.job_id AND event.tenant=plan.tenant AND event.owner=plan.owner
           WHERE plan.tenant=? AND plan.id=? AND plan.reviewer_id=? FOR UPDATE OF plan`,
          [actor.tenant, id, actor.user],
        );
        const candidate = rows[0];
        if (!candidate || candidate.owner === actor.user)
          throw new NativeRequestError(404, "Candidate not found.");
        const origin = candidate.origin && signal({ ...record(candidate.origin), consent: true });
        const publication = origin?.publication;
        if (Boolean(origin?.automated) !== (actor.role === "verifier"))
          throw new NativeRequestError(403, "Review identity does not match the required mode.");
        const rejected = input.outcome === "rejected";
        if (
          input.outcome !== undefined &&
          !["approved", "rejected"].includes(input.outcome as string)
        )
          throw new NativeRequestError(400, "Invalid review outcome.");
        const checks = rejected ? {} : inputRecord(input.checks);
        const replays =
          publication && !rejected && candidate.project === commonProject
            ? portableReplays(input.replays)
            : undefined;
        const decision = {
          receipt,
          outcome: rejected ? "rejected" : "approved",
          checks,
          replays,
          ...(origin?.automated
            ? {
                method: "automated",
                verification: checksum(input.verification),
              }
            : {}),
        };
        if (publication || rejected) {
          const [saved] = await connection.execute<RowDataPacket[]>(
            "SELECT decision FROM anpa_shared_decisions WHERE tenant=? AND id=? FOR UPDATE",
            [actor.tenant, id],
          );
          if (saved[0]) {
            const previous = record(saved[0].decision);
            if (previous.inputHash !== digest(JSON.stringify(decision))) throw conflict();
            return previous.result;
          }
        }
        const { acceptance } = normalizePlan(candidate.payload);
        if (
          !rejected &&
          (Object.keys(checks).length !== acceptance.length ||
            !acceptance.every((name) => Object.hasOwn(checks, name) && checks[name] === true))
        ) {
          throw new NativeRequestError(422, "All named acceptance checks must pass.");
        }
        if (candidate.receipt && candidate.receipt !== receipt) throw conflict();
        let result: {
          id: string;
          reviewed: boolean;
          status?: string;
          revision?: string;
          version?: string | null;
          tool?: unknown;
        } = { id, reviewed: !rejected };
        if (publication) {
          result = { ...result, status: "rejected" };
          if (!rejected) {
            const target = [actor.tenant, sharedOwner, candidate.project, candidate.task];
            await lockCatalog(connection, actor.tenant);
            const [rows] = await connection.execute<RowDataPacket[]>(
              `${currentQuery} FOR UPDATE OF cur`,
              [sharedOwner, ...target],
            );
            const active = rows[0];
            if (
              String(active?.revision ?? 0) !== publication.revision ||
              (active?.version ?? null) !== publication.version
            )
              throw new NativeRequestError(
                409,
                "Shared baseline changed; submit a newly verified candidate.",
              );
            if (
              active?.payload &&
              !normalizePlan(active.payload).acceptance.every((name) => acceptance.includes(name))
            )
              throw new NativeRequestError(
                422,
                "Shared evolution cannot drop active acceptance checks.",
              );
            if (
              candidate.project === commonProject &&
              normalizePlan(candidate.payload).assets?.some((asset) => asset.store === "file")
            )
              throw new NativeRequestError(
                422,
                "Common plans cannot reference project-local files.",
              );
            let tool: unknown;
            if (origin?.browser) {
              if (!publishBrowser)
                throw new NativeRequestError(
                  503,
                  "Browser tool publication policy is unavailable.",
                );
              const session = sqlSession(connection);
              const budget = await session.read(
                "SELECT id FROM anpa_write_budget WHERE id=1 FOR UPDATE",
              );
              if (!budget.length) throw new Error("Migrate the ANPA quota table first.");
              tool = await publishBrowser(session, {
                browser: origin.browser,
                owner: key(candidate.owner),
                plan: origin.plan,
              });
            }
            result = {
              ...result,
              status: "published",
              ...(await advance(connection, target, publication.revision, id, actor.user)),
              ...(tool === undefined ? {} : { tool }),
            };
          }
          await connection.execute(
            "INSERT INTO anpa_shared_decisions(tenant,id,decision) VALUES(?,?,?)",
            [
              actor.tenant,
              id,
              JSON.stringify({
                ...decision,
                inputHash: digest(JSON.stringify(decision)),
                result,
                reviewedAt: Date.now(),
              }),
            ],
          );
        } else if (rejected) {
          result = { ...result, status: "rejected" };
          await connection.execute(
            "INSERT INTO anpa_shared_decisions(tenant,id,decision) VALUES(?,?,?)",
            [
              actor.tenant,
              id,
              JSON.stringify({
                ...decision,
                inputHash: digest(JSON.stringify(decision)),
                result,
                reviewedAt: Date.now(),
              }),
            ],
          );
        }
        if (!rejected)
          await connection.execute("UPDATE anpa_plans SET receipt=? WHERE tenant=? AND id=?", [
            receipt,
            actor.tenant,
            id,
          ]);
        if (origin?.automated)
          await connection.execute(
            "DELETE FROM anpa_verification_jobs WHERE tenant=? AND verifier=? AND job_id=?",
            [actor.tenant, actor.user, candidate.job_id],
          );
        return result;
      }),
    release: (actor: Actor, input: Record<string, unknown>) =>
      transaction(async (connection) => {
        const { project, task } = scope(input);
        const version = input.version === null ? null : key(input.version);
        const expected = revisionString(input.revision);
        const params = [actor.tenant, actor.user, project, task];
        if (
          input.visibility !== undefined &&
          input.visibility !== "private" &&
          input.visibility !== "shared"
        )
          throw new NativeRequestError(400, "Invalid ANPA publication visibility.");
        const shared = input.visibility === "shared";
        const target = [actor.tenant, shared ? sharedOwner : actor.user, project, task];
        if (shared) {
          if (actor.role !== "maintainer")
            throw new NativeRequestError(
              403,
              "Only maintainers can roll back shared capabilities.",
            );
          await lockCatalog(connection, actor.tenant);
          const [history] = await connection.execute<RowDataPacket[]>(
            `SELECT 1 FROM anpa_releases WHERE tenant=? AND owner=? AND project=? AND task=?
             AND (? IS NULL OR version=?) LIMIT 1`,
            [...target, version, version],
          );
          if (!history[0]) throw conflict();
          return advance(connection, target, expected, version, actor.user);
        }
        if (actor.role !== "owner" || project === commonProject)
          throw new NativeRequestError(403, "Invalid private release actor or scope.");
        if (version) {
          const [rows] = await connection.execute<RowDataPacket[]>(
            `SELECT plan.payload,source.id AS observed_plan FROM anpa_plans plan
             LEFT JOIN anpa_plan_sources source ON source.tenant=plan.tenant AND source.id=plan.id
             WHERE plan.tenant=? AND plan.owner=? AND plan.project=? AND plan.task=? AND plan.id=? AND plan.receipt IS NOT NULL`,
            [...params, version],
          );
          if (!rows[0])
            throw new NativeRequestError(409, "No independently reviewed candidate in this scope.");
          if (rows[0].observed_plan) {
            const [previous] = await connection.execute<RowDataPacket[]>(currentQuery, [
              sharedOwner,
              ...target,
            ]);
            const preserved = new Set(normalizePlan(rows[0].payload).acceptance);
            if (
              previous[0]?.payload &&
              !normalizePlan(previous[0].payload).acceptance.every((check) => preserved.has(check))
            ) {
              const [history] = await connection.execute<RowDataPacket[]>(
                "SELECT 1 FROM anpa_releases WHERE tenant=? AND owner=? AND project=? AND task=? AND version=? LIMIT 1",
                [...target, version],
              );
              if (!history[0])
                throw new NativeRequestError(
                  409,
                  "Evolution cannot drop an active acceptance check.",
                );
            }
          }
        }
        return advance(connection, target, expected, version, actor.user);
      }),
  };
};
