import type { NativeSqlStore } from "./storage.js";
import { startOfRetainedDays, taskDayMs } from "./task-metrics.js";

export const dashboardSection = async <Result>(
  tenant: string,
  read?: (tenant: string) => Result | Promise<Result>,
) => {
  if (!read) return { status: "disabled" as const };
  try {
    return { status: "available" as const, summary: await read(tenant) };
  } catch {
    return { status: "unavailable" as const };
  }
};

const count = (value: unknown) => {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/u.test(value)) return BigInt(value);
  throw new Error("Invalid ANPA dashboard count.");
};

const date = (time: number) => new Date(time).toISOString().slice(0, 10);

export const dashboardApiCalls = async (database: NativeSqlStore, tenant: string) => {
  const now = Date.now();
  const first = startOfRetainedDays(now);
  const seriesCount = database.sqlServer ? "COUNT_BIG" : "COUNT";
  const [row] = await database.read(
    `SELECT ${seriesCount}(*) AS dailySeries,COALESCE(SUM(succeeded),0) AS succeeded,
            COALESCE(SUM(failed),0) AS failed,COALESCE(SUM(throttled),0) AS throttled
     FROM (SELECT SUM(CAST(succeeded AS DECIMAL(38,0))) AS succeeded,
                  SUM(CAST(failed AS DECIMAL(38,0))) AS failed,
                  SUM(CAST(throttled AS DECIMAL(38,0))) AS throttled
           FROM anpa_call_metrics WHERE tenant=? AND kind=? AND day BETWEEN ? AND ?
           GROUP BY day,name,version) AS series`,
    [tenant, "operation", first / taskDayMs, Math.floor(now / taskDayMs)],
  );
  if (!row) throw new Error("Missing ANPA dashboard call totals.");
  return {
    from: date(first),
    through: date(now),
    dailySeries: String(count(row.dailySeries)),
    kind: "operation" as const,
    succeeded: String(count(row.succeeded)),
    failed: String(count(row.failed)),
    throttled: String(count(row.throttled)),
  };
};

export const dashboardTasks = (days: readonly Record<string, unknown>[]) => {
  const totals = {
    runs: 0n,
    passed: 0n,
    failed: 0n,
    elapsedMs: 0n,
    costCoveredRuns: 0n,
    costMicrosUsd: 0n,
  };
  const now = Date.now();
  for (const day of days) {
    totals.runs += count(day.runs);
    totals.passed += count(day.passed);
    totals.failed += count(day.failed);
    totals.elapsedMs += count(day.elapsedMs);
    totals.costCoveredRuns += count(day.costCoveredRuns);
    if (day.costMicrosUsd !== null) totals.costMicrosUsd += count(day.costMicrosUsd);
  }
  return {
    from: date(startOfRetainedDays(now)),
    through: date(now),
    runs: String(totals.runs),
    passed: String(totals.passed),
    failed: String(totals.failed),
    elapsedMs: String(totals.elapsedMs),
    costCoveredRuns: String(totals.costCoveredRuns),
    costMicrosUsd: totals.costCoveredRuns === 0n ? null : String(totals.costMicrosUsd),
  };
};
