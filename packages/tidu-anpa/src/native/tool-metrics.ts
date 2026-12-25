import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { BusinessAccounts } from "./dashboard.js";
import { canonicalProject, commonProject, inputRecord, key, NativeRequestError } from "./plan.js";
import type { NativeSqlSession, NativeSqlStore, NativeSqlValue } from "./storage.js";
import { startOfRetainedDays, taskDayMs } from "./task-metrics.js";
import { toolId, toolVersion } from "./tool-reference.js";

type Kind = "operation" | "tool" | "plan";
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
  lastCallAt: number;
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
const seriesColumns = ["tenant", "day", "kind", "name", "version", "username"] as const;
const writeColumns = [...seriesColumns, ...valueColumns, "last_call_at"];
const countSeriesQuery = `SELECT COUNT(*) AS total FROM (SELECT 1 AS present FROM anpa_call_metrics
  WHERE tenant = ? AND day BETWEEN ? AND ? GROUP BY day, kind, name, version) series`;

export const callMetricsTables = [
  `CREATE TABLE IF NOT EXISTS anpa_call_metrics (
    tenant VARCHAR(80) NOT NULL, day INT NOT NULL, kind VARCHAR(80) NOT NULL,
    name VARCHAR(80) NOT NULL, version VARCHAR(80) NOT NULL, username VARCHAR(80) NOT NULL,
    ${valueColumns.map((column) => `${column} BIGINT NOT NULL`).join(", ")},
    last_call_at BIGINT NULL,
    PRIMARY KEY(tenant,day,kind,name,version,username), INDEX call_metric_expiry(day)
  ) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin`,
  `CREATE TABLE IF NOT EXISTS anpa_call_metric_writers (
    writer_id CHAR(64) NOT NULL PRIMARY KEY, batch_number BIGINT NOT NULL,
    last_day INT NOT NULL, INDEX call_metric_writer_expiry(last_day)
  ) ENGINE=InnoDB`,
] as const;

const metricsSchema = {
  version: 3,
  applicationId: 0x414e504d,
  definitions: (perUser: boolean, timestamps: boolean) => [
    [
      "CREATE TABLE anpa_call_metrics (",
      "  tenant TEXT NOT NULL, day INTEGER NOT NULL, kind TEXT NOT NULL,",
      "  name TEXT NOT NULL, version TEXT NOT NULL,",
      ...(perUser ? ["  username TEXT NOT NULL,"] : []),
      ...valueColumns.map((column) => `  ${column} INTEGER NOT NULL,`),
      ...(timestamps ? ["  last_call_at INTEGER,"] : []),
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
  if (value !== "operation" && value !== "tool" && value !== "plan")
    throw new NativeRequestError(400, "Invalid ANPA metric kind.");
  return value;
};

const metricName = (kind: Kind, value: unknown) => {
  if (kind === "tool") return toolId(value);
  // Shared common plans use the reserved project name @common.
  if (kind === "plan") return canonicalProject(value);
  return key(value);
};

const metricFilterName = (kind: Kind | undefined, value: unknown) => {
  if (kind === "tool") return toolId(value);
  if (kind === "operation") return key(value);
  if (kind === "plan" || value === commonProject) return canonicalProject(value);
  return key(value);
};

const hitCursorName = (value: unknown) => (value === commonProject ? commonProject : key(value));

const metricVersion = (kind: Kind, value: unknown) => {
  if (kind === "tool") return toolVersion(value);
  if (kind === "plan") return key(value);
  return "";
};

const storedVersion = (kind: Kind, value: unknown) =>
  kind === "operation" ? "" : metricVersion(kind, value);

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
  businessOnly: boolean,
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
  const name = input.name === undefined ? undefined : metricFilterName(kind, input.name);
  const version =
    input.version === undefined
      ? undefined
      : kind === "plan"
        ? key(input.version)
        : toolVersion(input.version);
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
    businessOnly ? `dashboard:${tenant}` : tenant,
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
      name: metricName(kind, parsed.name),
      version: storedVersion(kind, parsed.version),
      username: parsed.username === undefined ? "" : key(parsed.username),
    };
    if (encodeCursor(tag, row) !== encoded) throw invalidCursor();
    return row;
  } catch {
    throw invalidCursor();
  }
};

const readBigCount = (value: unknown) => {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/u.test(value)) return BigInt(value);
  throw new Error("Invalid stored ANPA metric counter.");
};

const readCount = (value: unknown) => {
  const count = Number(readBigCount(value));
  if (!Number.isSafeInteger(count)) throw new Error("Invalid stored ANPA metric counter.");
  return count;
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

const verifyDatabaseFile = async (path: string, writable: boolean) => {
  const handle = await open(
    path,
    (writable ? constants.O_WRONLY | constants.O_CREAT : constants.O_RDONLY) |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW,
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

export const privateDatabaseFile = (path: string) => verifyDatabaseFile(path, true);

export const existingPrivateDatabaseFile = async (path: string) => {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA database path.");
  try {
    await verifyDatabaseFile(path, false);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
};

const normalizeDefinition = (sql: string) => sql.replace(/\s+/gu, "").toLowerCase();

const metricLayout = (database: DatabaseSync) => {
  const version = database.prepare("PRAGMA main.user_version").get()?.user_version;
  const applicationId = database.prepare("PRAGMA main.application_id").get()?.application_id;
  const unversioned = version === 0 && applicationId === 0;
  const current =
    version === metricsSchema.version && applicationId === metricsSchema.applicationId;
  const perUser = current || (version === 2 && applicationId === metricsSchema.applicationId);
  const legacy = version === 1 && applicationId === metricsSchema.applicationId;
  if (!unversioned && !perUser && !legacy)
    throw new Error("Unsupported ANPA call metrics database application or schema version.");

  const objects = database.prepare("SELECT sql FROM main.sqlite_schema ORDER BY name").all();
  const fresh = unversioned && objects.length === 0;
  const expected = metricsSchema.definitions(perUser, current);
  if (
    !fresh &&
    (objects.length !== expected.length ||
      expected.some((definition, index) => {
        const sql = objects[index]?.sql;
        return (
          typeof sql !== "string" || normalizeDefinition(sql) !== normalizeDefinition(definition)
        );
      }))
  )
    throw new Error("Unsupported ANPA call metrics database layout.");
  return { current, perUser, fresh };
};

const migrateMetrics = (database: DatabaseSync) => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const { current, perUser, fresh } = metricLayout(database);
    if (!current) {
      if (perUser) {
        database.exec("ALTER TABLE anpa_call_metrics ADD COLUMN last_call_at INTEGER");
      } else {
        if (!fresh)
          database.exec(`DROP INDEX anpa_call_metrics_expiry;
          ALTER TABLE anpa_call_metrics RENAME TO legacy_metrics;`);
        for (const definition of metricsSchema.definitions(true, true)) database.exec(definition);
        // The earliest layout stored neither callers nor exact call times.
        if (!fresh)
          database.exec(`INSERT INTO anpa_call_metrics
          SELECT tenant, day, kind, name, version, '', ${valueColumns.join(", ")}, NULL FROM legacy_metrics;
          DROP TABLE legacy_metrics;`);
      }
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

const metricBuffer = (accepting: () => boolean, inFlightGroups = () => 0) => {
  const pending = new Map<string, Bucket>();
  const dropped = new Map<string, number>();

  const record = (measurement: Measurement) => {
    if (
      !accepting() ||
      !Number.isFinite(measurement.elapsedMs) ||
      measurement.elapsedMs < 0 ||
      !Number.isInteger(measurement.status) ||
      measurement.status < 100 ||
      measurement.status > 599
    )
      return;
    const completedAt = Date.now();
    let identity: Series & { tenant: string };
    try {
      const kind = kindOf(measurement.kind);
      identity = {
        tenant: key(measurement.tenant),
        username: key(measurement.username),
        day: Math.floor(completedAt / taskDayMs),
        kind,
        name: metricName(kind, measurement.name),
        version: storedVersion(kind, measurement.version),
      };
    } catch {
      return;
    }
    const id = JSON.stringify(identity);
    let bucket = pending.get(id);
    if (!bucket) {
      if (pending.size + inFlightGroups() >= limits.pendingGroups) {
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
        lastCallAt: completedAt,
      };
      pending.set(id, bucket);
    }
    if (measurement.status >= 200 && measurement.status < 300) bucket.succeeded++;
    else if (measurement.status === 429) bucket.throttled++;
    else bucket.failed++;
    const elapsedMs = Math.min(Math.round(measurement.elapsedMs), taskDayMs);
    bucket.elapsedMs += elapsedMs;
    bucket.lastCallAt = Math.max(bucket.lastCallAt, completedAt);
    const index = latencyBounds.findIndex((ceiling) => ceiling >= elapsedMs);
    const count = bucket.histogram[index];
    if (count !== undefined) bucket.histogram[index] = count + 1;
  };
  return { pending, dropped, record };
};

type MetricsEngine = "sqlite" | "mysql" | "sqlserver";

const businessMetricsFilter = (engine: MetricsEngine, accounts: BusinessAccounts) => {
  if (!accounts.usernames.size && !accounts.directoryEnabled) return { clause: "1=0", params: [] };
  const names = [...accounts.usernames];
  // Keep a single bound parameter for the roster regardless of its size.
  const membership = {
    sqlite: "username IN (SELECT value FROM json_each(?))",
    mysql:
      "username IN (SELECT account_name FROM JSON_TABLE(?, '$[*]' COLUMNS (account_name VARCHAR(80) PATH '$')) AS roster)",
    sqlserver: "CHARINDEX(CONCAT('|',username,'|'), ? COLLATE Latin1_General_100_BIN2)>0",
  }[engine];
  const roster = engine === "sqlserver" ? `|${names.join("|")}|` : JSON.stringify(names);
  if (!accounts.directoryEnabled) return { clause: membership, params: [roster] };
  // Directory identities use the reserved dir- prefix followed by exactly 64 lowercase hex digits.
  const directory = {
    sqlite:
      "length(username)=68 AND username GLOB 'dir-*' AND substr(username,5) NOT GLOB '*[^0-9a-f]*'",
    mysql: "REGEXP_LIKE(username, '^dir-[0-9a-f]{64}$', 'c')",
    sqlserver:
      "LEN(username)=68 AND username LIKE 'dir-%' AND SUBSTRING(username,5,64) NOT LIKE '%[^0-9a-f]%'",
  }[engine];
  return { clause: `(${membership} OR (${directory}))`, params: [roster] };
};

const reportQuery = (
  tenant: string,
  input: Record<string, unknown>,
  engine: MetricsEngine,
  accounts?: BusinessAccounts,
) => {
  const today = utcDay();
  const cursorArgument = cursorInput(input.after, today);
  const filters = reportFilters(tenant, input, today, cursorArgument, accounts !== undefined);
  const cursor = decodeCursor(cursorArgument, filters);
  const clauses = ["tenant = ?", "day >= ?", "day <= ?"];
  const bindings: NativeSqlValue[] = [
    tenant,
    Math.max(filters.from, oldestRetainedDay(today * taskDayMs)),
    filters.through,
  ];
  if (accounts) {
    const audience = businessMetricsFilter(engine, accounts);
    clauses.push(audience.clause);
    bindings.push(...audience.params);
  }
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
  const keys: (keyof Series)[] = ["kind", "name", "version"];
  if (filters.byUser) keys.push("username");
  if (cursor) {
    bindings.push(cursor.day, cursor.day);
    const startsAfter = keys.map((field, index) => {
      const prefix = keys.slice(0, index);
      bindings.push(...prefix.map((previous) => cursor[previous]), cursor[field]);
      return `(${[...prefix.map((previous) => `${previous} = ?`), `${field} > ?`].join(" AND ")})`;
    });
    clauses.push(`(day < ? OR (day = ? AND (${startsAfter.join(" OR ")})))`);
  }
  const sortKeys = keys.join(", ");
  const counters = valueColumns.map((column) => `SUM(${column}) AS ${column}`).join(", ");
  const statement = `SELECT day, ${sortKeys}, ${counters}, MAX(last_call_at) AS last_call_at
    FROM anpa_call_metrics WHERE ${clauses.join(" AND ")}
    GROUP BY day, ${sortKeys} ORDER BY day DESC, ${sortKeys} LIMIT ?`;
  return { statement, bindings: [...bindings, filters.take + 1], filters };
};

const dashboardCallQuery = (tenant: string, engine: MetricsEngine, accounts: BusinessAccounts) => {
  const through = utcDay();
  const from = oldestRetainedDay(through * taskDayMs);
  const audience = businessMetricsFilter(engine, accounts);
  const seriesCount = engine === "sqlserver" ? "COUNT_BIG" : "COUNT";
  const statement = `SELECT ${seriesCount}(*) AS dailySeries, COALESCE(SUM(succeeded),0) AS succeeded,
       COALESCE(SUM(failed),0) AS failed, COALESCE(SUM(throttled),0) AS throttled
    FROM (SELECT SUM(CAST(succeeded AS DECIMAL(38,0))) AS succeeded,
                 SUM(CAST(failed AS DECIMAL(38,0))) AS failed,
                 SUM(CAST(throttled AS DECIMAL(38,0))) AS throttled
          FROM anpa_call_metrics WHERE tenant=? AND kind='operation' AND day BETWEEN ? AND ?
          AND ${audience.clause} GROUP BY day,name,version) AS series`;
  return { statement, params: [key(tenant), from, through, ...audience.params], from, through };
};

const usagePage = 16;

type UsageCursor = { kind: "tool" | "plan"; name: string; version: string };

const usageKind = (value: unknown): UsageCursor["kind"] => {
  const kind = kindOf(value);
  if (kind === "operation") throw new NativeRequestError(400, "Invalid ANPA item usage kind.");
  return kind;
};

const decodeUsageCursor = (after: unknown): UsageCursor | undefined => {
  if (after === undefined) return;
  if (typeof after !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/u.test(after))
    throw new NativeRequestError(400, "Invalid ANPA item usage cursor.");
  try {
    const parsed = inputRecord(JSON.parse(Buffer.from(after, "base64url").toString("utf8")));
    const kind = usageKind(parsed.kind);
    return {
      kind,
      name: metricName(kind, parsed.name),
      version: storedVersion(kind, parsed.version),
    };
  } catch {
    throw new NativeRequestError(400, "Invalid ANPA item usage cursor.");
  }
};

const encodeUsageCursor = ({ kind, name, version }: UsageCursor) =>
  Buffer.from(JSON.stringify({ kind, name, version })).toString("base64url");

const itemUsageQuery = (
  tenant: string,
  engine: MetricsEngine,
  accounts: BusinessAccounts,
  username?: string,
  after?: UsageCursor,
  take?: number,
) => {
  const through = utcDay();
  const from = oldestRetainedDay(through * taskDayMs);
  const audience = businessMetricsFilter(engine, accounts);
  const usageSum =
    engine === "sqlite"
      ? "COALESCE(SUM(succeeded + failed + throttled), 0)"
      : "COALESCE(SUM(CAST(succeeded AS DECIMAL(38,0)) + CAST(failed AS DECIMAL(38,0)) + CAST(throttled AS DECIMAL(38,0))), 0)";
  const clauses = [
    "tenant = ?",
    "day BETWEEN ? AND ?",
    "kind IN ('tool', 'plan')",
    audience.clause,
  ];
  const params: NativeSqlValue[] = [key(tenant), from, through, ...audience.params];
  if (username !== undefined) {
    clauses.push("username = ?");
    params.push(username);
  }
  if (after) {
    clauses.push(
      "(kind > ? OR (kind = ? AND name > ?) OR (kind = ? AND name = ? AND version > ?))",
    );
    params.push(after.kind, after.kind, after.name, after.kind, after.name, after.version);
  }
  const statement = `SELECT kind, name, version, ${usageSum} AS uses,
      MAX(day) AS day, MAX(last_call_at) AS last_call_at
    FROM anpa_call_metrics WHERE ${clauses.join(" AND ")}
    GROUP BY kind, name, version ORDER BY kind, name, version${take === undefined ? "" : " LIMIT ?"}`;
  return {
    statement,
    params: take === undefined ? params : [...params, take],
    from,
    through,
  };
};

const usageEntries = (rows: Record<string, unknown>[]) =>
  rows.map((row) => {
    const kind = usageKind(row.kind);
    const day = row.day == null ? undefined : readCount(row.day);
    return {
      /** Published item kind: a library tool or a shared CodePlan. */
      kind,
      /** Tool identifier, or the CodePlan project. */
      name: metricName(kind, row.name),
      /** Tool version, or the CodePlan task. */
      version: storedVersion(kind, row.version),
      /** Calls recorded for this item in the retention window. */
      uses: readCount(row.uses),
      /** Latest UTC date that recorded a use, or omitted when no day is stored. */
      ...(day === undefined ? {} : { day: dayLabel(day) }),
      /** Latest completion time in Unix milliseconds, or null for date-only history. */
      lastCallAt: row.last_call_at == null ? null : readCount(row.last_call_at),
    };
  });

const usageReport = (
  from: number,
  through: number,
  rows: Record<string, unknown>[],
  take?: number,
) => {
  const entries = usageEntries(take === undefined ? rows : rows.slice(0, take));
  const last = entries.at(-1);
  return {
    from: dayLabel(from),
    through: dayLabel(through),
    entries,
    ...(take !== undefined && rows.length > take && last ? { next: encodeUsageCursor(last) } : {}),
  };
};

type ItemHitFilter = {
  kind: "tool" | "plan";
  name?: string;
  version?: string;
  username?: string;
  tools?: { name: string; version: string }[];
};
type HitCursor = { day: number; at: number; username: string; name: string; version: string };

const decodeHitCursor = (after: unknown): HitCursor | undefined => {
  if (after === undefined) return;
  if (typeof after !== "string" || !/^[a-zA-Z0-9_-]{1,512}$/u.test(after))
    throw new NativeRequestError(400, "Invalid ANPA item hit cursor.");
  try {
    const parsed = inputRecord(JSON.parse(Buffer.from(after, "base64url").toString("utf8")));
    return {
      day: integer(parsed.day, 0, utcDay(), "day"),
      at: integer(parsed.at, 0, Number.MAX_SAFE_INTEGER, "at"),
      username: key(parsed.username),
      name: hitCursorName(parsed.name),
      version: key(parsed.version),
    };
  } catch {
    throw new NativeRequestError(400, "Invalid ANPA item hit cursor.");
  }
};

const encodeHitCursor = ({ day, at, username, name, version }: HitCursor) =>
  Buffer.from(JSON.stringify({ day, at, username, name, version })).toString("base64url");

const itemHitQuery = (
  tenant: string,
  engine: MetricsEngine,
  accounts: BusinessAccounts,
  filter: ItemHitFilter,
  after?: HitCursor,
) => {
  const through = utcDay();
  const from = oldestRetainedDay(through * taskDayMs);
  const audience = businessMetricsFilter(engine, accounts);
  const usageSum =
    engine === "sqlite"
      ? "COALESCE(SUM(succeeded + failed + throttled), 0)"
      : "COALESCE(SUM(CAST(succeeded AS DECIMAL(38,0)) + CAST(failed AS DECIMAL(38,0)) + CAST(throttled AS DECIMAL(38,0))), 0)";
  const clauses = ["tenant = ?", "day BETWEEN ? AND ?", "kind = ?", audience.clause];
  const params: NativeSqlValue[] = [key(tenant), from, through, filter.kind, ...audience.params];
  if (filter.name !== undefined) {
    clauses.push("name = ?");
    params.push(filter.name);
  }
  if (filter.version !== undefined) {
    clauses.push("version = ?");
    params.push(filter.version);
  }
  if (filter.username !== undefined) {
    clauses.push("username = ?");
    params.push(filter.username);
  }
  if (filter.tools) {
    if (!filter.tools.length) clauses.push("1=0");
    else {
      const membership = {
        sqlite: "(name || '@' || version) IN (SELECT value FROM json_each(?))",
        mysql:
          "CONCAT(name, '@', version) IN (SELECT tool_key FROM JSON_TABLE(?, '$[*]' COLUMNS (tool_key VARCHAR(160) PATH '$')) AS roster)",
        sqlserver:
          "CHARINDEX(CONCAT('|', name, '@', version, '|'), ? COLLATE Latin1_General_100_BIN2)>0",
      }[engine];
      const roster =
        engine === "sqlserver"
          ? `|${filter.tools.map((tool) => `${tool.name}@${tool.version}`).join("|")}|`
          : JSON.stringify(filter.tools.map((tool) => `${tool.name}@${tool.version}`));
      clauses.push(membership);
      params.push(roster);
    }
  }
  if (after) {
    clauses.push(
      "(COALESCE(last_call_at, day * ?) < ? OR (COALESCE(last_call_at, day * ?) = ? AND (day < ? OR (day = ? AND (username > ? OR (username = ? AND (name > ? OR (name = ? AND version > ?))))))))",
    );
    params.push(
      taskDayMs,
      after.at,
      taskDayMs,
      after.at,
      after.day,
      after.day,
      after.username,
      after.username,
      after.name,
      after.name,
      after.version,
    );
  }
  const statement = `SELECT day, username, kind, name, version, ${usageSum} AS uses,
      MAX(last_call_at) AS last_call_at
    FROM anpa_call_metrics WHERE ${clauses.join(" AND ")}
    GROUP BY day, username, kind, name, version
    ORDER BY COALESCE(MAX(last_call_at), day * ${taskDayMs}) DESC, day DESC, username, name, version
    LIMIT ?`;
  return { statement, params: [...params, usagePage + 1], from, through };
};

const hitEntries = (rows: Record<string, unknown>[]) =>
  rows.map((row) => {
    const kind = usageKind(row.kind);
    const day = readCount(row.day);
    const lastCallAt = row.last_call_at == null ? null : readCount(row.last_call_at);
    return {
      day,
      lastCallAt,
      entry: {
        /** UTC date of the recorded uses. */
        day: dayLabel(day),
        /** Latest completion time in this user-day group, or null for date-only history. */
        lastCallAt,
        /** Authenticated account that used the item. */
        username: key(row.username),
        kind,
        name: metricName(kind, row.name),
        version: storedVersion(kind, row.version),
        uses: readCount(row.uses),
      },
    };
  });

const userActivityQuery = (tenant: string, engine: MetricsEngine, accounts: BusinessAccounts) => {
  const through = utcDay();
  const from = oldestRetainedDay(through * taskDayMs);
  const audience = businessMetricsFilter(engine, accounts);
  return {
    statement: `SELECT username, MAX(day) AS day, MAX(last_call_at) AS last_call_at
      FROM anpa_call_metrics WHERE tenant = ? AND day BETWEEN ? AND ? AND ${audience.clause}
      GROUP BY username`,
    params: [key(tenant), from, through, ...audience.params] as NativeSqlValue[],
  };
};

const userActivityEntries = (rows: Record<string, unknown>[]) =>
  rows.map((row) => {
    const day = row.day == null ? undefined : readCount(row.day);
    return {
      /** Authenticated account that produced the latest retained call. */
      username: key(row.username),
      /** Latest UTC date with a recorded call, or omitted when no day is stored. */
      ...(day === undefined ? {} : { day: dayLabel(day) }),
      /** Latest completion time in Unix milliseconds, or null for date-only history. */
      lastCallAt: row.last_call_at == null ? null : readCount(row.last_call_at),
    };
  });

const userCallsQuery = (
  tenant: string,
  engine: MetricsEngine,
  username: string,
  accounts: BusinessAccounts,
) => {
  const through = utcDay();
  const from = oldestRetainedDay(through * taskDayMs);
  const audience = businessMetricsFilter(engine, accounts);
  return {
    statement: `SELECT name, SUM(succeeded) AS succeeded, SUM(failed) AS failed, SUM(throttled) AS throttled,
        MAX(day) AS day, MAX(last_call_at) AS last_call_at
      FROM anpa_call_metrics
      WHERE tenant = ? AND username = ? AND kind = 'operation' AND day BETWEEN ? AND ? AND ${audience.clause}
      GROUP BY name
      ORDER BY COALESCE(MAX(last_call_at), MAX(day) * ${taskDayMs}) DESC, name`,
    params: [key(tenant), key(username), from, through, ...audience.params] as NativeSqlValue[],
  };
};

const userCallEntries = (rows: Record<string, unknown>[]) =>
  rows.map((row) => {
    const succeeded = readCount(row.succeeded);
    const failed = readCount(row.failed);
    const throttled = readCount(row.throttled);
    const day = row.day == null ? undefined : readCount(row.day);
    return {
      /** API operation recorded for this account. */
      name: key(row.name),
      /** Retained calls across success, failure, and rate limits. */
      calls: succeeded + failed + throttled,
      /** Successful retained calls. */
      succeeded,
      /** Failed retained calls. */
      failed,
      /** Rate-limited retained calls. */
      throttled,
      /** Latest completion time in Unix milliseconds, or null for date-only history. */
      lastCallAt: row.last_call_at == null ? null : readCount(row.last_call_at),
      /** Latest UTC date with a recorded call, or omitted when no day is stored. */
      ...(day === undefined ? {} : { day: dayLabel(day) }),
    };
  });

const hitReport = (from: number, through: number, rows: Record<string, unknown>[]) => {
  const hits = hitEntries(rows.slice(0, usagePage));
  const last = hits.at(-1);
  return {
    from: dayLabel(from),
    through: dayLabel(through),
    entries: hits.map(({ entry }) => entry),
    ...(rows.length > usagePage && last
      ? {
          next: encodeHitCursor({
            day: last.day,
            at: last.lastCallAt ?? last.day * taskDayMs,
            username: last.entry.username,
            name: last.entry.name,
            version: last.entry.version,
          }),
        }
      : {}),
  };
};

const readItemHitFilter = (input: Record<string, unknown>): ItemHitFilter => {
  const kind = usageKind(input.kind);
  const tools = Array.isArray(input.tools)
    ? input.tools.map((tool) => {
        const identity = inputRecord(tool);
        return { name: toolId(identity.name), version: toolVersion(identity.version) };
      })
    : undefined;
  return {
    kind,
    ...(input.name === undefined ? {} : { name: metricName(kind, input.name) }),
    ...(input.version === undefined ? {} : { version: storedVersion(kind, input.version) }),
    ...(input.username === undefined ? {} : { username: key(input.username) }),
    ...(tools === undefined ? {} : { tools }),
  };
};

const callDashboard = (from: number, through: number, row: Record<string, unknown> | undefined) => {
  if (!row) throw new Error("Missing ANPA dashboard call totals.");
  return {
    from: dayLabel(from),
    through: dayLabel(through),
    dailySeries: String(readBigCount(row.dailySeries)),
    kind: "operation" as const,
    succeeded: String(readBigCount(row.succeeded)),
    failed: String(readBigCount(row.failed)),
    throttled: String(readBigCount(row.throttled)),
    persistedOnly: true,
  };
};

const reportRows = (
  rows: Record<string, unknown>[],
  filters: ReturnType<typeof reportFilters>,
  buffered: boolean,
  dropped: number,
) => {
  const series = rows.slice(0, filters.take).map((row) => {
    const kind = kindOf(row.kind);
    return {
      row,
      day: readCount(row.day),
      kind,
      name: metricName(kind, row.name),
      version: storedVersion(kind, row.version),
      username: row.username ? key(row.username) : "",
    };
  });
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
      /** UTC epoch milliseconds of the latest observed completion in this group. */
      lastCallAt: row.last_call_at == null ? null : readCount(row.last_call_at),
      ...stats(row),
    })),
    // Forward as the next exclusive report cursor.
    ...(rows.length > filters.take && last ? { next: encodeCursor(filters.tag, last) } : {}),
    // This tenant has pending calls beyond the bounded report flush.
    ...(buffered ? { bufferedInThisProcess: true } : {}),
    // Count dropped when the process reached its buffer's group limit.
    droppedInThisProcess: dropped,
  };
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

  const placeholders = writeColumns.map(() => "?").join(", ");
  const additions = valueColumns.map((column) => `${column} = ${column} + excluded.${column}`);
  additions.push("last_call_at = MAX(COALESCE(last_call_at, 0), excluded.last_call_at)");
  const upsert = database.prepare(
    `INSERT INTO anpa_call_metrics (${writeColumns.join(", ")}) VALUES (${placeholders})
     ON CONFLICT (tenant, day, kind, name, version, username) DO UPDATE SET ${additions.join(", ")}`,
  );
  const countSeries = database.prepare(countSeriesQuery);
  const removeExpired = database.prepare(
    `DELETE FROM anpa_call_metrics WHERE (tenant, day, kind, name, version, username) IN (
       SELECT tenant, day, kind, name, version, username FROM anpa_call_metrics
       WHERE day < ? ORDER BY day LIMIT ?
     )`,
  );
  let closePromise: Promise<void> | undefined;
  const { pending, dropped, record } = metricBuffer(() => closePromise === undefined);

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
        upsert.run(...metricValues(row));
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

  const report = (
    requestTenant: string,
    input: Record<string, unknown>,
    accounts?: BusinessAccounts,
  ) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const tenant = key(requestTenant);
    const { statement, bindings, filters } = reportQuery(tenant, input, "sqlite", accounts);
    flush(limits.batchSize);
    const buffered = Array.from(pending.values()).some((sample) => sample.tenant === tenant);
    return reportRows(
      database.prepare(statement).all(...bindings),
      filters,
      buffered,
      dropped.get(tenant) ?? 0,
    );
  };
  const dashboard = (tenant: string, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = dashboardCallQuery(tenant, "sqlite", accounts);
    const statement = database.prepare(query.statement);
    statement.setReadBigInts(true);
    return callDashboard(query.from, query.through, statement.get(...query.params));
  };
  const itemUsage = (tenant: string, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = itemUsageQuery(key(tenant), "sqlite", accounts);
    flush(limits.batchSize);
    return usageReport(
      query.from,
      query.through,
      database.prepare(query.statement).all(...query.params),
    );
  };
  const userHits = (
    tenant: string,
    username: unknown,
    accounts: BusinessAccounts,
    after?: unknown,
  ) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = itemUsageQuery(
      key(tenant),
      "sqlite",
      accounts,
      key(username),
      decodeUsageCursor(after),
      usagePage + 1,
    );
    flush(limits.batchSize);
    return usageReport(
      query.from,
      query.through,
      database.prepare(query.statement).all(...query.params),
      usagePage,
    );
  };
  const userActivity = (tenant: string, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = userActivityQuery(key(tenant), "sqlite", accounts);
    flush(limits.batchSize);
    return userActivityEntries(database.prepare(query.statement).all(...query.params));
  };
  const userCalls = (tenant: string, username: unknown, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = userCallsQuery(key(tenant), "sqlite", key(username), accounts);
    flush(limits.batchSize);
    return userCallEntries(database.prepare(query.statement).all(...query.params));
  };
  const itemHits = (tenant: string, input: Record<string, unknown>, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = itemHitQuery(
      key(tenant),
      "sqlite",
      accounts,
      readItemHitFilter(input),
      decodeHitCursor(input.after),
    );
    flush(limits.batchSize);
    return hitReport(
      query.from,
      query.through,
      database.prepare(query.statement).all(...query.params),
    );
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
  return {
    record,
    report,
    dashboard,
    itemUsage,
    userHits,
    itemHits,
    userActivity,
    userCalls,
    storage,
    close,
  };
};

const sqlBatchRows = 64;
const columnsForInsert = writeColumns.join(", ");
const sqlRowParameters = writeColumns.map(() => "?").join(", ");
const metricValues = (row: Bucket): NativeSqlValue[] => [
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
  row.lastCallAt,
];

const insertMetrics = async (
  connection: NativeSqlSession,
  rows: NativeSqlValue[][],
  /** An undefined dialect uses a strict migration insert. */
  sqlServer?: boolean,
) => {
  if (!rows.length) return;
  const values = rows.map(() => `(${sqlRowParameters})`).join(", ");
  const insert = `INSERT INTO anpa_call_metrics (${columnsForInsert}) VALUES ${values}`;
  if (sqlServer === undefined) {
    await connection.write(insert, rows.flat());
  } else if (sqlServer) {
    const keyMatch = seriesColumns
      .map((column) => `target.${column} = incoming.${column}`)
      .join(" AND ");
    const additions = valueColumns.map(
      (column) => `target.${column} = target.${column} + incoming.${column}`,
    );
    additions.push(`target.last_call_at = CASE
      WHEN target.last_call_at IS NULL OR target.last_call_at < incoming.last_call_at
      THEN incoming.last_call_at ELSE target.last_call_at END`);
    const incoming = writeColumns.map((column) => `incoming.${column}`).join(", ");
    await connection.write(
      `MERGE anpa_call_metrics WITH (HOLDLOCK) AS target
      USING (VALUES ${values}) AS incoming (${columnsForInsert})
      ON ${keyMatch}
      WHEN MATCHED THEN UPDATE SET ${additions.join(", ")}
      WHEN NOT MATCHED THEN INSERT (${columnsForInsert}) VALUES (${incoming});`,
      rows.flat(),
    );
  } else {
    const additions = valueColumns.map(
      (column) => `${column} = anpa_call_metrics.${column} + incoming.${column}`,
    );
    additions.push(
      "last_call_at = GREATEST(COALESCE(anpa_call_metrics.last_call_at, 0), incoming.last_call_at)",
    );
    await connection.write(
      `${insert} AS incoming ON DUPLICATE KEY UPDATE ${additions.join(", ")}`,
      rows.flat(),
    );
  }
};

const importSqliteCallMetrics = async (store: NativeSqlStore, path: string) => {
  if (!(await existingPrivateDatabaseFile(path))) return;
  await store.importOnce("calls", async (connection) => {
    const { DatabaseSync } = await import("node:sqlite");
    const source = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      source.exec("PRAGMA busy_timeout = 2000; BEGIN;");
      const { current, perUser, fresh } = metricLayout(source);
      if (fresh) return;
      const columns = [
        "tenant",
        "day",
        "kind",
        "name",
        "version",
        perUser ? "username" : "'' AS username",
        ...valueColumns,
        current ? "last_call_at" : "NULL AS last_call_at",
      ].join(", ");
      let batch: NativeSqlValue[][] = [];
      for (const row of source.prepare(`SELECT ${columns} FROM anpa_call_metrics`).iterate()) {
        const kind = kindOf(row.kind);
        batch.push([
          key(row.tenant),
          readCount(row.day),
          kind,
          metricName(kind, row.name),
          storedVersion(kind, row.version),
          row.username === "" ? "" : key(row.username),
          ...valueColumns.map((column) => readCount(row[column])),
          row.last_call_at == null ? null : readCount(row.last_call_at),
        ]);
        if (batch.length < sqlBatchRows) continue;
        await insertMetrics(connection, batch);
        batch = [];
      }
      await insertMetrics(connection, batch);
    } finally {
      source.close();
    }
  });
};

export const openSqlToolMetrics = async (store: NativeSqlStore, legacyPath?: string) => {
  if (legacyPath !== undefined) await importSqliteCallMetrics(store, legacyPath);

  const writer = randomBytes(32).toString("hex");
  let batchNumber = 0;
  let batch: { number: number; rows: Bucket[] } | undefined;
  let flushing: Promise<boolean> | undefined;
  let closePromise: Promise<void> | undefined;
  const { pending, dropped, record } = metricBuffer(
    () => closePromise === undefined,
    () => batch?.rows.length ?? 0,
  );
  const commitBatch = async ({ number, rows }: { number: number; rows: Bucket[] }) =>
    store.transaction(async (connection) => {
      const [previous] = await connection.read(
        "SELECT batch_number FROM anpa_call_metric_writers WHERE writer_id=?",
        [writer],
      );
      // A connection can fail after the commit. Retrying the same batch must not add it twice.
      if (previous && readCount(previous.batch_number) >= number) return;
      for (let position = 0; position < rows.length; position += sqlBatchRows) {
        const chunk = rows.slice(position, position + sqlBatchRows).map(metricValues);
        await insertMetrics(connection, chunk, store.sqlServer);
      }
      if (previous)
        await connection.write(
          "UPDATE anpa_call_metric_writers SET batch_number=?,last_day=? WHERE writer_id=?",
          [number, utcDay(), writer],
        );
      else
        await connection.write(
          "INSERT INTO anpa_call_metric_writers(writer_id,batch_number,last_day) VALUES(?,?,?)",
          [writer, number, utcDay()],
        );
    });

  let writeFailed = false;
  const flush = (limit = limits.batchSize): Promise<boolean> => {
    if (flushing) return flushing;
    if (!batch) {
      const rows: Bucket[] = [];
      for (const [id, row] of pending) {
        // Events arriving during the write accumulate in a new bucket.
        pending.delete(id);
        rows.push(row);
        if (rows.length === limit) break;
      }
      if (!rows.length) return Promise.resolve(true);
      batch = { number: ++batchNumber, rows };
    }
    flushing = commitBatch(batch)
      .then(() => {
        batch = undefined;
        writeFailed = false;
        return true;
      })
      .catch(() => {
        if (!writeFailed)
          process.stderr.write("ANPA call metrics could not be stored; retrying.\n");
        writeFailed = true;
        return false;
      })
      .finally(() => {
        flushing = undefined;
      });
    return flushing;
  };

  let nextPrune = Date.now() + limits.pruneIntervalMs;
  let pruning: Promise<void> | undefined;
  let pruneFailed = false;
  const pruneExpired = () => {
    const now = Date.now();
    if (now < nextPrune || pruning || closePromise) return;
    const oldest = oldestRetainedDay(now);
    pruning = store
      .transaction(async (connection) => {
        const removed = await connection.write(
          "DELETE FROM anpa_call_metrics WHERE day < ? ORDER BY day LIMIT ?",
          [oldest, limits.pruneRows],
        );
        const removedWriters = await connection.write(
          "DELETE FROM anpa_call_metric_writers WHERE last_day < ? ORDER BY last_day LIMIT ?",
          [oldest, limits.pruneRows],
        );
        if (Math.max(removed, removedWriters) < limits.pruneRows)
          nextPrune = now + limits.pruneIntervalMs;
        pruneFailed = false;
      })
      .catch(() => {
        if (!pruneFailed)
          process.stderr.write("ANPA call metrics retention cleanup failed; retrying.\n");
        pruneFailed = true;
        nextPrune = now + limits.pruneIntervalMs;
      })
      .finally(() => {
        pruning = undefined;
      });
  };
  const timer = setInterval(() => {
    if (flushing) return;
    void flush().then((flushed) => {
      if (flushed) pruneExpired();
    });
  }, limits.flushMs).unref();

  const engine = store.sqlServer ? "sqlserver" : "mysql";
  const report = async (
    requestTenant: string,
    input: Record<string, unknown>,
    accounts?: BusinessAccounts,
  ) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const tenant = key(requestTenant);
    const { statement, bindings, filters } = reportQuery(tenant, input, engine, accounts);
    await flush();
    const rows = await store.read(statement, bindings);
    const buffered =
      (batch?.rows.some((sample) => sample.tenant === tenant) ?? false) ||
      Array.from(pending.values()).some((sample) => sample.tenant === tenant);
    return reportRows(rows, filters, buffered, dropped.get(tenant) ?? 0);
  };
  const dashboard = async (tenant: string, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = dashboardCallQuery(tenant, engine, accounts);
    const [row] = await store.read(query.statement, query.params);
    return callDashboard(query.from, query.through, row);
  };
  const itemUsage = async (tenant: string, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = itemUsageQuery(key(tenant), engine, accounts);
    await flush();
    return usageReport(query.from, query.through, await store.read(query.statement, query.params));
  };
  const userHits = async (
    tenant: string,
    username: unknown,
    accounts: BusinessAccounts,
    after?: unknown,
  ) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = itemUsageQuery(
      key(tenant),
      engine,
      accounts,
      key(username),
      decodeUsageCursor(after),
      usagePage + 1,
    );
    await flush();
    return usageReport(
      query.from,
      query.through,
      await store.read(query.statement, query.params),
      usagePage,
    );
  };
  const userActivity = async (tenant: string, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = userActivityQuery(key(tenant), engine, accounts);
    await flush();
    return userActivityEntries(await store.read(query.statement, query.params));
  };
  const userCalls = async (tenant: string, username: unknown, accounts: BusinessAccounts) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = userCallsQuery(key(tenant), engine, key(username), accounts);
    await flush();
    return userCallEntries(await store.read(query.statement, query.params));
  };
  const itemHits = async (
    tenant: string,
    input: Record<string, unknown>,
    accounts: BusinessAccounts,
  ) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const query = itemHitQuery(
      key(tenant),
      engine,
      accounts,
      readItemHitFilter(input),
      decodeHitCursor(input.after),
    );
    await flush();
    return hitReport(query.from, query.through, await store.read(query.statement, query.params));
  };
  const storage = async (requestTenant: string) => {
    if (closePromise) throw new NativeRequestError(503, "ANPA tool metrics are closing.");
    const now = Date.now();
    const [row] = await store.read(countSeriesQuery, [
      key(requestTenant),
      oldestRetainedDay(now),
      Math.floor(now / taskDayMs),
    ]);
    return { dailySeries: readCount(row?.total) };
  };
  const close = () => {
    closePromise ??= (async () => {
      clearInterval(timer);
      await pruning;
      const deadline = Date.now() + 5_000;
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await flush(limits.pendingGroups)) && !batch && !pending.size) return;
        if (Date.now() >= deadline) break;
        await delay(25);
      }
      throw new Error("ANPA call metrics could not be flushed before shutdown.");
    })();
    return closePromise;
  };
  return {
    record,
    report,
    dashboard,
    itemUsage,
    userHits,
    itemHits,
    userActivity,
    userCalls,
    storage,
    close,
  };
};

export type ToolMetrics = Awaited<
  ReturnType<typeof openToolMetrics> | ReturnType<typeof openSqlToolMetrics>
>;
