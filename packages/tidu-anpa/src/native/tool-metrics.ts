import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { inputRecord, key, NativeRequestError } from "./plan.js";
import { startOfRetainedDays, taskDayMs } from "./task-metrics.js";
import { toolId, toolVersion } from "./tool-reference.js";

type Kind = "operation" | "tool";
type Measurement = {
  tenant: string;
  username: string;
  kind: Kind;
  name: string;
  version?: string;
  elapsedMs: number;
  status: number;
};
type Series = { day: number; kind: Kind; name: string; version: string; username: string };
type Bucket = Series & {
  tenant: string;
  succeeded: number;
  failed: number;
  throttled: number;
  elapsedMs: number;
  histogram: number[];
};

const limits = {
  reportDays: 30,
  pendingGroups: 2048,
  batchSize: 128,
  flushMs: 250,
  reportPage: 64,
  pruneRows: 512,
  pruneIntervalMs: 60_000,
};
const latencyBounds = [
  1,
  5,
  10,
  25,
  50,
  100,
  250,
  500,
  1000,
  2500,
  5000,
  10_000,
  30_000,
  60_000,
  120_000,
  180_000,
  300_000,
  600_000,
  3_600_000,
  taskDayMs,
];
const histogramColumns = latencyBounds.map((_, index) => `latency_${index}`);
const valueColumns = ["succeeded", "failed", "throttled", "elapsed_ms", ...histogramColumns];
const metricsSchema = {
  version: 2,
  applicationId: 0x414e504d,
  definitions: (perUser: boolean) => [
    [
      "CREATE TABLE anpa_call_metrics (",
      "  tenant TEXT NOT NULL, day INTEGER NOT NULL, kind TEXT NOT NULL,",
      "  name TEXT NOT NULL, version TEXT NOT NULL,",
      ...(perUser ? ["  username TEXT NOT NULL,"] : []),
      ...valueColumns.map((column) => `  ${column} INTEGER NOT NULL,`),
      `  PRIMARY KEY (tenant, day DESC, kind, name, version${perUser ? ", username" : ""})`,
      ") WITHOUT ROWID",
    ].join("\n"),
    "CREATE INDEX anpa_call_metrics_expiry ON anpa_call_metrics(day)",
  ],
};
const utcDay = () => Math.floor(Date.now() / taskDayMs);
const dayLabel = (day: number) => new Date(day * taskDayMs).toISOString().slice(0, 10);
const oldestRetainedDay = (now: number) => startOfRetainedDays(now) / taskDayMs;

const kindOf = (value: unknown): Kind => {
  if (value !== "operation" && value !== "tool")
    throw new NativeRequestError(400, "Invalid ANPA metric kind.");
  return value;
};

const integer = (value: unknown, min: number, max: number, field: string) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new NativeRequestError(400, `Invalid ANPA metric ${field}.`);
  return value;
};

const reportDay = (value: unknown, today: number) => {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    const day = Date.parse(value) / taskDayMs;
    if (Number.isSafeInteger(day) && day >= 0 && day <= today && dayLabel(day) === value)
      return day;
  }
  throw new NativeRequestError(400, "Use a valid UTC through date from 1970-01-01 through today.");
};

const invalidCursor = () => new NativeRequestError(400, "Invalid ANPA metric report cursor.");

const cursorInput = (value: unknown, today: number) => {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,1024}$/u.test(value)) throw invalidCursor();
  try {
    const parsed = inputRecord(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (typeof parsed.tag !== "string") throw invalidCursor();
    const filters: unknown = JSON.parse(parsed.tag);
    if (!Array.isArray(filters) || ![6, 8].includes(filters.length)) throw invalidCursor();
    return { encoded: value, parsed, through: integer(filters[2], 0, today, "day") };
  } catch {
    throw invalidCursor();
  }
};

const reportFilters = (
  tenant: string,
  input: Record<string, unknown>,
  today: number,
  cursor: ReturnType<typeof cursorInput>,
) => {
  if (
    Object.keys(input).some(
      (field) =>
        ![
          "through",
          "days",
          "kind",
          "name",
          "version",
          "limit",
          "after",
          "username",
          "byUser",
        ].includes(field),
    )
  )
    throw new NativeRequestError(400, "Unexpected ANPA metric report argument.");
  const through =
    input.through === undefined ? (cursor?.through ?? today) : reportDay(input.through, today);
  const days = input.days === undefined ? 7 : integer(input.days, 1, limits.reportDays, "days");
  const kind = input.kind === undefined ? undefined : kindOf(input.kind);
  const name =
    input.name === undefined ? undefined : kind === "tool" ? toolId(input.name) : key(input.name);
  const version = input.version === undefined ? undefined : toolVersion(input.version);
  if (version !== undefined && kind === "operation")
    throw new NativeRequestError(400, "An ANPA operation metric has no tool version.");
  const take =
    input.limit === undefined
      ? limits.reportPage
      : integer(input.limit, 1, limits.reportPage, "limit");
  const from = Math.max(0, through - days + 1);
  // The cursor is bound to the authenticated tenant and the exact report filters.
  const username = input.username === undefined ? undefined : key(input.username);
  if (input.byUser !== undefined && typeof input.byUser !== "boolean")
    throw new NativeRequestError(400, "Use a boolean byUser filter.");
  const byUser = input.byUser === true || username !== undefined;
  const tag = JSON.stringify([
    tenant,
    from,
    through,
    kind,
    name,
    version,
    ...(byUser ? [username, true] : []),
  ]);
  return { from, through, kind, name, version, take, tag, username, byUser };
};

const encodeCursor = (tag: string, { day, kind, name, version, username }: Series) =>
  Buffer.from(
    JSON.stringify({ tag, day, kind, name, version, ...(username ? { username } : {}) }),
  ).toString("base64url");

const decodeCursor = (
  cursor: ReturnType<typeof cursorInput>,
  { from, through, tag }: ReturnType<typeof reportFilters>,
): Series | undefined => {
  if (!cursor) return;
  const { parsed, encoded } = cursor;
  try {
    if (parsed.tag !== tag) throw invalidCursor();
    const kind = kindOf(parsed.kind);
    const row = {
      day: integer(parsed.day, from, through, "day"),
      kind,
      name: kind === "tool" ? toolId(parsed.name) : key(parsed.name),
      version: kind === "tool" ? toolVersion(parsed.version) : "",
      username: parsed.username === undefined ? "" : key(parsed.username),
    };
    if (encodeCursor(tag, row) !== encoded) throw invalidCursor();
    return row;
  } catch {
    throw invalidCursor();
  }
};

const readCount = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid stored ANPA metric counter.");
  return value;
};

const stats = (row: Record<string, unknown>) => {
  const succeeded = readCount(row.succeeded);
  const failed = readCount(row.failed);
  const throttled = readCount(row.throttled);
  const calls = succeeded + failed + throttled;
  const elapsedMs = readCount(row.elapsed_ms);
  let accumulated = 0;
  let p95Ms: number | null = null;
  if (calls > 0) {
    const rank = Math.ceil(calls * 0.95);
    for (const [index, ceiling] of latencyBounds.entries()) {
      const column = histogramColumns[index];
      if (column === undefined) throw new Error("Invalid ANPA metric histogram schema.");
      accumulated += readCount(row[column]);
      if (accumulated >= rank) {
        p95Ms = ceiling;
        break;
      }
    }
  }
  return {
    // Calls are split into successful, failed and rate-limited outcomes.
    calls,
    succeeded,
    failed,
    throttled,
    // Sum and average of observed request durations, not saved time.
    elapsedMs,
    averageMs: calls === 0 ? null : Math.round((elapsedMs / calls) * 100) / 100,
    // An upper bound of the observed P95 latency bucket.
    p95Ms,
  };
};

const sqliteBusy = (error: unknown) => {
  if (typeof error !== "object" || error === null || !("errcode" in error)) return false;
  return typeof error.errcode === "number" && [5, 6].includes(error.errcode & 255);
};

export const privateDatabaseFile = async (path: string) => {
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
      throw new Error("Use a private ANPA database file.");
  } finally {
    await handle.close();
  }
};

const normalizeDefinition = (sql: string) => sql.replace(/\s+/gu, "").toLowerCase();

const migrateMetrics = (database: DatabaseSync) => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const version = database.prepare("PRAGMA main.user_version").get()?.user_version;
    const applicationId = database.prepare("PRAGMA main.application_id").get()?.application_id;
    const unversioned = version === 0 && applicationId === 0;
    const current =
      version === metricsSchema.version && applicationId === metricsSchema.applicationId;
    const legacy = version === 1 && applicationId === metricsSchema.applicationId;
    if (!unversioned && !current && !legacy)
      throw new Error("Unsupported ANPA call metrics database application or schema version.");

    const objects = database.prepare("SELECT sql FROM main.sqlite_schema ORDER BY name").all();
    const fresh = unversioned && objects.length === 0;
    const expected = metricsSchema.definitions(current);
    if (
      !fresh &&
      (objects.length !== expected.length ||
        expected.some((definition, index) => {
          const sql = objects[index]?.sql;
          return (
            typeof sql !== "string" || normalizeDefinition(sql) !== normalizeDefinition(definition)
          );
        }))
    ) {
      throw new Error("Unsupported ANPA call metrics database layout.");
    }

    if (!current) {
      if (!fresh)
        database.exec(`DROP INDEX anpa_call_metrics_expiry;
        ALTER TABLE anpa_call_metrics RENAME TO legacy_metrics;`);
      for (const definition of metricsSchema.definitions(true)) database.exec(definition);
      // Historical aggregates cannot be attributed to a particular member.
      if (!fresh)
        database.exec(`INSERT INTO anpa_call_metrics
        SELECT tenant, day, kind, name, version, '', ${valueColumns.join(", ")} FROM legacy_metrics;
        DROP TABLE legacy_metrics;`);
      database.exec(`PRAGMA main.application_id = ${metricsSchema.applicationId};`);
      database.exec(`PRAGMA main.user_version = ${metricsSchema.version};`);
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "ANPA call metrics migration failed.");
    }
    throw error;
  }
};

export const openToolMetrics = async (path: string) => {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA metric database path.");
  await privateDatabaseFile(path);
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path, { allowExtension: false });
  try {
    database.exec("PRAGMA busy_timeout = 2000;");
    migrateMetrics(database);
    database.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 15;",
    );
  } catch (error) {
    database.close();
    throw error;
  }

  const writeColumns = ["tenant", "day", "kind", "name", "version", "username", ...valueColumns];
  const placeholders = writeColumns.map(() => "?").join(", ");
  const additions = valueColumns.map((column) => `${column} = ${column} + excluded.${column}`);
  const upsert = database.prepare(
    `INSERT INTO anpa_call_metrics (${writeColumns.join(", ")}) VALUES (${placeholders})
     ON CONFLICT (tenant, day, kind, name, version, username) DO UPDATE SET ${additions.join(", ")}`,
  );
  const countSeries = database.prepare(
    `SELECT COUNT(*) AS total FROM (SELECT 1 FROM anpa_call_metrics
      WHERE tenant = ? AND day BETWEEN ? AND ? GROUP BY day, kind, name, version)`,
  );
  const removeExpired = database.prepare(
    `DELETE FROM anpa_call_metrics WHERE (tenant, day, kind, name, version, username) IN (
       SELECT tenant, day, kind, name, version, username FROM anpa_call_metrics
       WHERE day < ? ORDER BY day LIMIT ?
     )`,
  );
  const pending = new Map<string, Bucket>();
  const dropped = new Map<string, number>();
  let closePromise: Promise<void> | undefined;

  const flush = (limit: number) => {
    const batch: [string, Bucket][] = [];
    for (const item of pending) {
      batch.push(item);
      if (batch.length >= limit) break;
    }
    if (!batch.length) return true;
    let transaction = false;
    try {
      database.exec("BEGIN IMMEDIATE");
      transaction = true;
      for (const [, row] of batch) {
        upsert.run(
          row.tenant,
          row.day,
          row.kind,
          row.name,
          row.version,
          row.username,
          row.succeeded,
          row.failed,
          row.throttled,
          row.elapsedMs,
          ...row.histogram,
        );
      }
      database.exec("COMMIT");
      transaction = false;
    } catch (error) {
      if (transaction) database.exec("ROLLBACK");
      if (sqliteBusy(error)) return false;
      throw error;
    }
    for (const [id] of batch) pending.delete(id);
    return true;
  };

  let nextPrune = Date.now() + limits.pruneIntervalMs;
  let pruneFailed = false;
  const pruneExpired = () => {
    const now = Date.now();
    if (now < nextPrune) return;
    try {
      const { changes } = removeExpired.run(oldestRetainedDay(now), limits.pruneRows);
      // A full batch may leave a backlog. Continue on the next maintenance tick.
      if (changes < limits.pruneRows) nextPrune = now + limits.pruneIntervalMs;
      pruneFailed = false;
    } catch (error) {
      if (sqliteBusy(error)) return;
      if (!pruneFailed)
        process.stderr.write("ANPA call metrics retention cleanup failed; retrying.\n");
      pruneFailed = true;
      nextPrune = now + limits.pruneIntervalMs;
    }
  };

  let writeFailed = false;
  const timer = setInterval(() => {
    try {
      const flushed = flush(limits.batchSize);
      writeFailed = false;
      if (flushed) pruneExpired();
    } catch (error) {
      if (sqliteBusy(error)) return;
      if (!writeFailed) process.stderr.write("ANPA call metrics could not be stored; retrying.\n");
      writeFailed = true;
    }
  }, limits.flushMs).unref();

  const record = (measurement: Measurement) => {
    if (
      closePromise ||
      !Number.isFinite(measurement.elapsedMs) ||
      measurement.elapsedMs < 0 ||
      !Number.isInteger(measurement.status) ||
      measurement.status < 100 ||
      measurement.status > 599
    )
      return;
    let identity: Omit<Bucket, "succeeded" | "failed" | "throttled" | "elapsedMs" | "histogram">;
    try {
      const kind = kindOf(measurement.kind);
      identity = {
        tenant: key(measurement.tenant),
        username: key(measurement.username),
        day: utcDay(),
        kind,
        name: kind === "tool" ? toolId(measurement.name) : key(measurement.name),
        version: kind === "tool" ? toolVersion(measurement.version) : "",
      };
    } catch {
      return;
    }
    const id = JSON.stringify(identity);
    let bucket = pending.get(id);
    if (!bucket) {
      if (pending.size >= limits.pendingGroups) {
        if (dropped.has(identity.tenant) || dropped.size < limits.pendingGroups)
          dropped.set(identity.tenant, (dropped.get(identity.tenant) ?? 0) + 1);
        return;
      }
      bucket = {
        ...identity,
        succeeded: 0,
        failed: 0,
        throttled: 0,
        elapsedMs: 0,
        histogram: latencyBounds.map(() => 0),
      };
      pending.set(id, bucket);
    }
    if (measurement.status >= 200 && measurement.status < 300) bucket.succeeded++;
    else if (measurement.status === 429) bucket.throttled++;
    else bucket.failed++;
    const elapsedMs = Math.min(Math.round(measurement.elapsedMs), taskDayMs);
    bucket.elapsedMs += elapsedMs;
    const index = latencyBounds.findIndex((ceiling) => ceiling >= elapsedMs);
    const count = bucket.histogram[index];
    if (count !== undefined) bucket.histogram[index] = count + 1;
  };

  const report = (requestTenant: string, input: Record<string, unknown>) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const tenant = key(requestTenant);
    const today = utcDay();
    const cursorArgument = cursorInput(input.after, today);
    const filters = reportFilters(tenant, input, today, cursorArgument);
    const cursor = decodeCursor(cursorArgument, filters);
    flush(limits.batchSize);
    const buffered = Array.from(pending.values()).some((sample) => sample.tenant === tenant);
    const clauses = ["tenant = ?", "day >= ?", "day <= ?"];
    const bindings: SQLInputValue[] = [
      tenant,
      Math.max(filters.from, oldestRetainedDay(today * taskDayMs)),
      filters.through,
    ];
    for (const [field, value] of [
      ["kind", filters.kind],
      ["name", filters.name],
      ["version", filters.version],
      ["username", filters.username],
    ] as const) {
      if (value === undefined) continue;
      clauses.push(`${field} = ?`);
      bindings.push(value);
    }
    const sortKeys = filters.byUser ? "kind, name, version, username" : "kind, name, version";
    if (cursor) {
      clauses.push(
        `(day < ? OR (day = ? AND (${sortKeys}) > (${filters.byUser ? "?, ?, ?, ?" : "?, ?, ?"})))`,
      );
      bindings.push(cursor.day, cursor.day, cursor.kind, cursor.name, cursor.version);
      if (filters.byUser) bindings.push(cursor.username);
    }
    const counters = valueColumns.map((column) => `SUM(${column}) AS ${column}`).join(", ");
    const rows = database
      .prepare(
        `SELECT day, ${sortKeys}, ${counters} FROM anpa_call_metrics WHERE ${clauses.join(" AND ")}
         GROUP BY day, ${sortKeys} ORDER BY day DESC, ${sortKeys} LIMIT ?`,
      )
      .all(...bindings, filters.take + 1);
    const series = rows.slice(0, filters.take).map((row) => ({
      row,
      day: readCount(row.day),
      kind: kindOf(row.kind),
      name: key(row.name),
      version: row.kind === "tool" ? toolVersion(row.version) : "",
      username: row.username ? key(row.username) : "",
    }));
    const last = series.at(-1);
    return {
      // Inclusive UTC dates covered by the report.
      from: dayLabel(filters.from),
      through: dayLabel(filters.through),
      // Daily counters for each selected kind and version.
      rows: series.map(({ row, day, kind, name, version, username }) => ({
        day: dayLabel(day),
        // A null username denotes a pre-attribution aggregate, never a member.
        ...(filters.byUser ? { username: username || null } : {}),
        kind,
        name,
        version: version || null,
        ...stats(row),
      })),
      // Forward as the next exclusive report cursor.
      ...(rows.length > filters.take && last ? { next: encodeCursor(filters.tag, last) } : {}),
      // This tenant has pending calls beyond the bounded report flush.
      ...(buffered ? { bufferedInThisProcess: true } : {}),
      // Count dropped when the process reached its buffer's group limit.
      droppedInThisProcess: dropped.get(tenant) ?? 0,
    };
  };

  const close = () => {
    closePromise ??= (async () => {
      clearInterval(timer);
      try {
        for (let attempt = 0; attempt < 20; attempt++) {
          if (flush(limits.pendingGroups)) return;
          await delay(25);
        }
        throw new Error("ANPA call metrics remained busy at shutdown.");
      } finally {
        database.close();
      }
    })();
    return closePromise;
  };
  const storage = (requestTenant: string) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const now = Date.now();
    const row = countSeries.get(
      key(requestTenant),
      oldestRetainedDay(now),
      Math.floor(now / taskDayMs),
    );
    // Number of this tenant's persisted daily series within the retention window.
    return { dailySeries: readCount(row?.total) };
  };
  return { record, report, storage, close };
};

export type ToolMetrics = Awaited<ReturnType<typeof openToolMetrics>>;
