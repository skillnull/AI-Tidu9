import { digest, inputRecord, NativeRequestError } from "./plan.js";
import type { NativeSqlSession, NativeSqlStore } from "./storage.js";
import { type ToolReference, toolIdentity } from "./tool-reference.js";

export const toolLibraryTables = [
  `CREATE TABLE IF NOT EXISTS anpa_tool_library(
    tenant VARCHAR(80) NOT NULL,tool_id VARCHAR(80) NOT NULL,tool_version VARCHAR(80) NOT NULL,
    entry_no BIGINT UNSIGNED NOT NULL,capability VARCHAR(80) NULL,payload JSON NOT NULL,sha256 CHAR(64) NOT NULL,
    publisher VARCHAR(80) NOT NULL,published_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    retired BOOLEAN NOT NULL DEFAULT 0,retired_by VARCHAR(80) NULL,retired_at DATETIME(6) NULL,
    PRIMARY KEY(tenant,tool_id,tool_version),
    UNIQUE KEY anpa_tool_order(tenant,entry_no),
    INDEX anpa_tool_directory(tenant,retired,entry_no),
    INDEX anpa_tool_dispatch(tenant,retired,capability,entry_no)
  ) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin`,
];

// Native JSON columns can reorder object keys. Bind the canonical record to its tenant and route.
const fingerprint = (tenant: string, capability: string | null, payload: object) =>
  digest(
    JSON.stringify([tenant, capability, payload], (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    ),
  );

const versionKey = "tenant=? AND tool_id=? AND tool_version=?";
const columns = "tool_id,tool_version,entry_no,capability,payload,sha256,published_at";
const publishedTime = (value: unknown) => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
};
const activeTenant = "tenant=? AND retired=FALSE";
const invalidRecord = () => new NativeRequestError(409, "Invalid published ANPA tool record.");

export const sqlToolLibrary = (database: NativeSqlStore, tenant: string) => {
  const decode = (row: Record<string, unknown>) => {
    const record = inputRecord(row.payload);
    const identity = toolIdentity(record);
    const position = Number(row.entry_no);
    if (
      !Number.isSafeInteger(position) ||
      position < 1 ||
      identity.id !== row.tool_id ||
      identity.version !== row.tool_version ||
      (row.capability !== null && typeof row.capability !== "string") ||
      fingerprint(tenant, row.capability, record) !== row.sha256
    )
      throw invalidRecord();
    return { identity, record, position, publishedAt: publishedTime(row.published_at) };
  };
  const read = async ({ id, version }: ToolReference) => {
    const [row] = await database.read(
      `SELECT ${columns} FROM anpa_tool_library WHERE ${versionKey} AND retired=FALSE`,
      [tenant, id, version],
    );
    return row ? decode(row).record : undefined;
  };
  const page = async (after: number, count: number, capability?: string) => {
    const filter = capability === undefined ? "" : " AND capability=?";
    const rows = await database.read(
      `SELECT ${columns} FROM anpa_tool_library WHERE ${activeTenant}${filter} AND entry_no>? ORDER BY entry_no LIMIT ?`,
      capability === undefined ? [tenant, after, count] : [tenant, capability, after, count],
    );
    return rows.map(decode);
  };
  const versions = async (id: string, after: string, count: number) =>
    (
      await database.read(
        `SELECT ${columns} FROM anpa_tool_library WHERE ${activeTenant} AND tool_id=? AND tool_version>? ORDER BY tool_version LIMIT ?`,
        [tenant, id, after, count],
      )
    ).map(decode);
  const dashboard = async (count: number) => {
    const rows = await database.read(
      `SELECT ${columns},COUNT(*) OVER () AS total FROM anpa_tool_library WHERE ${activeTenant} ORDER BY entry_no LIMIT ?`,
      [tenant, count],
    );
    const total = Number(rows[0]?.total ?? 0);
    if (!Number.isSafeInteger(total) || total < rows.length) throw invalidRecord();
    return { total, entries: rows.map(decode) };
  };
  const dashboardFamilies = async (group: "tool" | "capability", after: string, count: number) => {
    const column = group === "tool" ? "tool_id" : "capability";
    const rows = await database.read(
      `SELECT t.tool_id,t.tool_version,t.entry_no,t.capability,t.payload,t.sha256,t.published_at
       FROM anpa_tool_library t
       JOIN (
         SELECT MAX(entry_no) AS newest FROM anpa_tool_library
         WHERE ${activeTenant} AND ${column}>?
         GROUP BY ${column} ORDER BY ${column} LIMIT ?
       ) groups_page ON groups_page.newest=t.entry_no
       WHERE t.tenant=? ORDER BY t.${column}`,
      [tenant, after, count, tenant],
    );
    return rows.map(decode);
  };
  const publish = (
    publisher: string,
    { id, version }: ToolReference,
    record: Record<string, unknown>,
    capability: string | null,
    reviewSession?: NativeSqlSession,
  ) => {
    const insert = async (session: NativeSqlSession) => {
      const existing = await session.read(
        `SELECT entry_no,sha256,retired FROM anpa_tool_library WHERE ${versionKey} FOR UPDATE`,
        [tenant, id, version],
      );
      const sha256 = fingerprint(tenant, capability, record);
      if (reviewSession && existing[0]?.sha256 === sha256 && !existing[0].retired)
        return { id, version, status: "published" as const };
      if (existing.length)
        throw new NativeRequestError(409, "ANPA tool version has already been published.");
      // NativeSqlStore serializes writers. Never recycle positions, including retired versions.
      const [last] = await session.read(
        "SELECT MAX(entry_no) AS latest FROM anpa_tool_library WHERE tenant=?",
        [tenant],
      );
      const position = Number(last?.latest ?? 0) + 1;
      if (!Number.isSafeInteger(position) || position < 1) throw invalidRecord();
      const changed = await session.write(
        `INSERT INTO anpa_tool_library(tenant,tool_id,tool_version,entry_no,capability,payload,sha256,publisher)
         VALUES(?,?,?,?,?,?,?,?)`,
        [tenant, id, version, position, capability, JSON.stringify(record), sha256, publisher],
      );
      if (changed !== 1) throw new NativeRequestError(409, "ANPA tool publication failed.");
      // Only return the immutable public identity and its committed lifecycle state.
      return { id, version, status: "published" as const };
    };
    return reviewSession ? insert(reviewSession) : database.transaction(insert);
  };
  const retire = (user: string, { id, version }: ToolReference) =>
    database.transaction(async (session) => {
      const changed = await session.write(
        `UPDATE anpa_tool_library SET retired=TRUE,retired_by=?,retired_at=UTC_TIMESTAMP(6) WHERE ${versionKey} AND retired=FALSE`,
        [user, tenant, id, version],
      );
      if (changed !== 1) throw new NativeRequestError(404, "ANPA library tool is unavailable.");
      return { id, version, status: "retired" as const };
    });
  return { read, page, versions, publish, retire, dashboard, dashboardFamilies };
};
