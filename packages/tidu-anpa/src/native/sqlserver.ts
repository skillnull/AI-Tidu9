import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type * as Sql from "mssql";
import type { Pool, PoolConnection, QueryResult } from "mysql2/promise";
import { NativeRequestError } from "./plan.js";

export const sqlServerDDL = (statement: string) => {
  const name = /^CREATE TABLE IF NOT EXISTS (anpa_\w+)/u.exec(statement)?.[1];
  if (!name) throw new Error("Unsupported ANPA schema statement.");
  const indexes: string[] = [];
  const ddl = statement
    .replace(/^CREATE TABLE IF NOT EXISTS /u, "CREATE TABLE ")
    .replace(/,\s*INDEX (\w+)(\([\w, ]+\))/gu, (_, index: string, columns: string) => {
      indexes.push(`CREATE INDEX ${index} ON ${name}${columns};`);
      return "";
    })
    .replace(/UNIQUE KEY (\w+)\(/gu, "CONSTRAINT $1 UNIQUE(")
    .replace(/BIGINT UNSIGNED NOT NULL AUTO_INCREMENT/gu, "BIGINT IDENTITY(1,1) NOT NULL")
    .replace(/BIGINT UNSIGNED/gu, "BIGINT")
    .replace(/TINYINT UNSIGNED/gu, "TINYINT")
    .replace(/VARCHAR\(80\)|CHAR\(64\)/gu, "$& COLLATE Latin1_General_100_BIN2")
    .replace(/\bJSON NOT NULL\b/gu, "NVARCHAR(MAX) NOT NULL")
    .replace(/\bBOOLEAN\b/gu, "BIT")
    .replace(/DEFAULT TRUE/gu, "DEFAULT 1")
    .replace(/DATETIME\(6\)/gu, "DATETIME2(6)")
    .replace(/TIMESTAMP DEFAULT CURRENT_TIMESTAMP/gu, "DATETIME2(6) DEFAULT SYSUTCDATETIME()")
    .replace(/ ENGINE=InnoDB(?: DEFAULT CHARACTER SET ascii COLLATE ascii_bin)?$/u, "");
  return `IF OBJECT_ID(N'${name}', N'U') IS NULL BEGIN ${ddl}; ${indexes.join(" ")} END;`;
};

export const sqlServerStatement = (statement: string) => {
  const optionalInsert =
    / ON DUPLICATE KEY UPDATE \w+=\w+$/u.test(statement) || statement.startsWith("INSERT IGNORE ");
  let index = 0;
  let sql = statement
    .replace(/\?/gu, () => `@arg${index++}`)
    .replace(/ ON DUPLICATE KEY UPDATE \w+=\w+$/u, "")
    .replace(/^INSERT IGNORE /u, "INSERT ")
    .replace(
      /UTC_TIMESTAMP\(6\)\+INTERVAL (30|180) SECOND/gu,
      "DATEADD(SECOND,$1,SYSUTCDATETIME())",
    )
    .replace(/UTC_TIMESTAMP\(6\)/gu, "SYSUTCDATETIME()")
    .replace(
      /IF\((@arg\d+),SYSUTCDATETIME\(\),NULL\)/gu,
      "CASE WHEN $1=1 THEN SYSUTCDATETIME() ELSE NULL END",
    )
    .replace(/\b(TRUE|FALSE)\b/gu, (value) => (value === "TRUE" ? "1" : "0"))
    .replace(
      /DATE_FORMAT\(history\.published_at,'%Y-%m-%d %H:%i:%s'\)/gu,
      "CONVERT(varchar(19),history.published_at,120)",
    )
    .replace(
      /OCTET_LENGTH\(CAST\((\w+) AS CHAR CHARACTER SET utf8mb4\)\)/gu,
      "CONVERT(bigint,DATALENGTH($1))",
    )
    .replace(/COUNT\(\*\)/gu, "COUNT_BIG(*)")
    .replace(/(history\.version) <=> (@arg\d+)/gu, "($1=$2 OR ($1 IS NULL AND $2 IS NULL))")
    .replace(
      /ORDER BY \(cur\.owner=(@arg\d+)\) DESC/gu,
      "ORDER BY CASE WHEN cur.owner=$1 THEN 1 ELSE 0 END DESC",
    );

  const lock = / FOR UPDATE(?: OF (cur|plan)| (SKIP LOCKED))?$/u.exec(sql);
  if (lock) {
    sql = sql.slice(0, lock.index);
    const target =
      lock[1] === "cur"
        ? "anpa_current cur"
        : lock[1] === "plan"
          ? "anpa_plans plan"
          : /\bFROM (anpa_\w+)/u.exec(sql)?.[1];
    if (!target) throw new Error("Unsupported ANPA SQL Server lock target.");
    sql = sql.replace(
      `FROM ${target}`,
      `FROM ${target} WITH (${lock[2] ? "UPDLOCK,READPAST,READCOMMITTEDLOCK" : "UPDLOCK,HOLDLOCK"})`,
    );
  }
  const limit = / LIMIT (\d+|@arg\d+)$/u.exec(sql);
  if (limit) {
    sql = sql.slice(0, limit.index);
    if (
      sql.startsWith("DELETE FROM anpa_releases ") ||
      sql.startsWith("DELETE FROM anpa_task_metrics ") ||
      sql.startsWith("DELETE FROM anpa_task_days ") ||
      sql.startsWith("DELETE FROM anpa_call_metrics ") ||
      sql.startsWith("DELETE FROM anpa_call_metric_writers ")
    ) {
      sql = `WITH pruned AS (${sql.replace(/^DELETE FROM/u, `SELECT TOP (${limit[1]}) * FROM`)}) DELETE FROM pruned`;
    } else sql = sql.replace(/^SELECT /u, `SELECT TOP (${limit[1]}) `);
  }
  sql = sql
    .replace(/\b(plan|event|source|history)\./gu, "[$1].")
    .replace(/\b(anpa_\w+) (plan|event|source|history)(?=\s|$)/gu, "$1 [$2]");
  if (
    sql.startsWith("INSERT INTO anpa_catalog_revision(") ||
    sql.startsWith("INSERT INTO anpa_current(") ||
    sql.startsWith("INSERT INTO anpa_signals(")
  ) {
    const [name, predicate] = sql.startsWith("INSERT INTO anpa_catalog_revision(")
      ? ["anpa_catalog_revision", "tenant=@arg0"]
      : sql.startsWith("INSERT INTO anpa_signals(")
        ? ["anpa_signals", "tenant=@arg0 AND owner=@arg1 AND event_id=@arg2"]
        : ["anpa_current", "tenant=@arg0 AND owner=@arg1 AND project=@arg2 AND task=@arg3"];
    return `IF NOT EXISTS (SELECT 1 FROM ${name} WITH (UPDLOCK,HOLDLOCK) WHERE ${predicate}) ${sql};`;
  }
  return optionalInsert
    ? `BEGIN TRY ${sql}; END TRY BEGIN CATCH IF ERROR_NUMBER() NOT IN (2601,2627) THROW; END CATCH;`
    : sql;
};

const jsonColumns = new Set(["payload", "origin", "decision"]);
const numberColumns = new Set([
  "revision",
  "previousRevision",
  "generation",
  "job_id",
  "id",
  "runs",
  "elapsedMs",
  "costCoveredRuns",
  "costMicrosUsd",
  "passed",
  "failed",
  "started",
  "finished",
]);

export const sqlServerPool = (
  env: NodeJS.ProcessEnv,
  url: URL,
  worker: boolean,
): Pick<Pool, "getConnection" | "execute" | "query" | "end"> => {
  const require = createRequire(import.meta.url);
  let driver: typeof Sql;
  try {
    driver = require("mssql") as typeof Sql;
  } catch (error) {
    throw new Error("SQL Server requires the mssql driver.", { cause: error });
  }
  const pool = new driver.ConnectionPool({
    server: url.hostname.replace(/^\[|\]$/gu, ""),
    port: Number(url.port || 1433),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    connectionTimeout: 3000,
    requestTimeout: 5000,
    options: {
      encrypt: true,
      trustServerCertificate: false,
      abortTransactionOnError: false,
      cryptoCredentialsDetails: env.ANPA_SQLSERVER_CA
        ? { ca: readFileSync(env.ANPA_SQLSERVER_CA) }
        : undefined,
    },
    pool: { max: worker ? 2 : 8, min: 0, acquireTimeoutMillis: 3000 },
  });
  pool.on("error", () => {});
  let inFlight = 0;
  const enter = () => {
    if (++inFlight <= (worker ? 6 : 40)) return;
    inFlight--;
    throw new NativeRequestError(503, "ANPA database queue is full.");
  };
  const run = async <Result extends QueryResult>(
    request: Sql.Request,
    statement: string,
    values: readonly unknown[] = [],
  ) => {
    const migration = statement.startsWith("CREATE TABLE ");
    const sql = migration ? sqlServerDDL(statement) : sqlServerStatement(statement);
    for (const [index, value] of values.entries()) {
      const type =
        typeof value === "number"
          ? value >= -2147483648 && value <= 2147483647
            ? driver.Int
            : driver.BigInt
          : typeof value === "boolean"
            ? driver.Bit
            : typeof value === "string" && value.length > 4000
              ? driver.NVarChar(driver.MAX)
              : driver.NVarChar;
      request.input(`arg${index}`, type, value);
    }
    const result = await request.query(sql);
    const rows = result.recordset?.map((row: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [
          column,
          jsonColumns.has(column) && typeof value === "string" && /^[{[]/u.test(value)
            ? JSON.parse(value)
            : numberColumns.has(column) && (typeof value === "number" || typeof value === "bigint")
              ? String(value)
              : value,
        ]),
      ),
    );
    return [rows ?? { affectedRows: result.rowsAffected[0] ?? 0 }, []] as unknown as [Result, []];
  };
  const execute = async <Result extends QueryResult>(
    statement: string,
    values?: readonly unknown[],
  ) => {
    enter();
    try {
      await pool.connect();
      return await run<Result>(pool.request(), statement, values);
    } finally {
      inFlight--;
    }
  };
  return {
    execute,
    query: execute,
    end: async () => {
      await pool.close();
    },
    getConnection: async () => {
      enter();
      try {
        await pool.connect();
        const transaction = pool.transaction();
        const bound = <Result extends QueryResult>(
          statement: string,
          values?: readonly unknown[],
        ) => run<Result>(transaction.request(), statement, values);
        const connection = {
          beginTransaction: async () => {
            await transaction.begin();
            await transaction.request().batch("SET LOCK_TIMEOUT 3000; SET XACT_ABORT OFF;");
          },
          commit: () => transaction.commit(),
          rollback: () => transaction.rollback(),
          execute: bound,
          query: bound,
          destroy: () => {},
          release: () => {
            inFlight--;
          },
        };
        return connection as unknown as PoolConnection;
      } catch (error) {
        inFlight--;
        throw error;
      }
    },
  } as unknown as Pick<Pool, "getConnection" | "execute" | "query" | "end">;
};
