import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { type GitLabHint, gitLabHint } from "./gitlab-account.js";
import { checksum, digest, key, NativeRequestError } from "./plan.js";
import type { Actor, NativeSqlSession, NativeSqlStore } from "./storage.js";
import { existingPrivateDatabaseFile, privateDatabaseFile } from "./tool-metrics.js";

export const accountRoles: readonly string[] = ["member", "stats", "admin"];
const applicationId = 0x414e5041;
const managedName = /^anpa-[0-9a-f]{32}$/u;

export const accountTables = [
  `CREATE TABLE IF NOT EXISTS anpa_accounts (
    tenant VARCHAR(80) NOT NULL, username VARCHAR(80) NOT NULL,
    account_role VARCHAR(80) NOT NULL DEFAULT 'member'
      CHECK(account_role IN ('member','stats','admin')),
    PRIMARY KEY(tenant,username)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_account_tokens (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    tenant VARCHAR(80) NOT NULL, username VARCHAR(80) NOT NULL,
    UNIQUE KEY account_token_owner(tenant,username)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_gitlab_hints (
    tenant VARCHAR(80) NOT NULL, username VARCHAR(80) NOT NULL,
    origin VARCHAR(255) NOT NULL, gitlab_user VARCHAR(80) NOT NULL,
    PRIMARY KEY(tenant,username)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS anpa_host_links (
    tenant VARCHAR(80) NOT NULL, username VARCHAR(80) NOT NULL,
    status VARCHAR(80) NOT NULL, diagnosis VARCHAR(80) NOT NULL,
    hosts JSON NOT NULL, registered_ms BIGINT NOT NULL,
    reported_ms BIGINT NOT NULL, diagnosed_ms BIGINT NOT NULL,
    PRIMARY KEY(tenant,username)
  ) ENGINE=InnoDB`,
];

/** How long the service waits after registration or the last report before diagnosing a missing host. */
export const hostLinkGraceMs = 300_000;
/** Interval the bridge should wait before the next repair attempt. */
export const hostLinkRetryMs = 60_000;
const hostLinkName = /^[a-z][a-z0-9-]{0,31}$/u;
const hostLinkStatuses = new Set([
  "connected",
  "failed",
  "exhausted",
  "disabled",
  "conflict",
  "unchecked",
  "busy",
  "missing",
]);

export type ReportedHostLink = {
  /** Detected host identifier reported by the local bridge. */
  host: string;
  /** Last local connection status for that host. */
  status: string;
};

type HostLinkRow = {
  status?: unknown;
  diagnosis?: unknown;
  hosts?: unknown;
  registered_ms?: unknown;
  reported_ms?: unknown;
  diagnosed_ms?: unknown;
};

const hostLinkTime = (value: unknown) => {
  const time = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isSafeInteger(time) && time > 0 ? time : null;
};

const storedHostLinks = (value: unknown): ReportedHostLink[] => {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
    const host = "host" in entry ? entry.host : undefined;
    const status = "status" in entry ? entry.status : undefined;
    return typeof host === "string" && typeof status === "string" ? [{ host, status }] : [];
  });
};

export const reportedHostLinks = (value: unknown): ReportedHostLink[] => {
  if (!Array.isArray(value) || value.length > 16)
    throw new NativeRequestError(400, "invalid_request");
  const seen = new Set<string>();
  return value.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry))
      throw new NativeRequestError(400, "invalid_request");
    const host = "host" in entry ? entry.host : undefined;
    const status = "status" in entry ? entry.status : undefined;
    if (
      Object.keys(entry).some((field) => field !== "host" && field !== "status") ||
      typeof host !== "string" ||
      typeof status !== "string" ||
      !hostLinkName.test(host) ||
      !hostLinkStatuses.has(status) ||
      seen.has(host)
    )
      throw new NativeRequestError(400, "invalid_request");
    seen.add(host);
    return { host, status };
  });
};

const hostLinkView = (username: string, row: HostLinkRow | undefined) => {
  const hosts = storedHostLinks(row?.hosts);
  const linked = row?.status === "linked" || hosts.some((entry) => entry.status === "connected");
  return {
    /** Account whose host connection the service is tracking. */
    username,
    /** Service-owned connection state: pending, repairing, or linked. */
    status: linked ? "linked" : typeof row?.status === "string" ? row.status : "pending",
    /** Latest diagnosis: pending, linked, missing_report, or unlinked. */
    diagnosis: linked ? "linked" : typeof row?.diagnosis === "string" ? row.diagnosis : "pending",
    /** Whether at least one reported host is connected. */
    linked,
    /** Whether the service still wants the local bridge to repair the connection. */
    repair: !linked,
    /** Milliseconds the bridge should wait before the next repair attempt. */
    retryAfterMs: hostLinkRetryMs,
    /** Hosts last reported by the local bridge. */
    hosts,
    /** Registration time in Unix milliseconds, or null when unknown. */
    registeredAt: hostLinkTime(row?.registered_ms),
    /** Latest bridge report time in Unix milliseconds, or null when none exists. */
    reportedAt: hostLinkTime(row?.reported_ms),
    /** Latest service diagnosis time in Unix milliseconds, or null when none exists. */
    diagnosedAt: hostLinkTime(row?.diagnosed_ms),
  };
};

const nextHostLinkState = (
  hosts: readonly ReportedHostLink[],
  previous: HostLinkRow | undefined,
  now: number,
) => {
  const linked = hosts.some((entry) => entry.status === "connected");
  return {
    status: linked ? "linked" : previous?.status === "repairing" ? "repairing" : "pending",
    diagnosis: linked ? "linked" : hosts.length ? "unlinked" : "missing_report",
    hosts: JSON.stringify(hosts),
    reported_ms: now,
  };
};

const overdueHostLink = (row: HostLinkRow, now: number) => {
  if (row.status === "linked") return false;
  const reported = hostLinkTime(row.reported_ms);
  const registered = hostLinkTime(row.registered_ms) ?? 0;
  return now - (reported ?? registered) >= hostLinkGraceMs;
};

const readGitLabHints = (
  rows: readonly { username?: unknown; origin?: unknown; gitlab_user?: unknown }[],
) =>
  new Map(
    rows.map(({ username, origin, gitlab_user }) => [
      key(username),
      gitLabHint({ origin, username: gitlab_user }),
    ]),
  );

export const accountInfo = (actor: Actor, role?: string) => ({
  /** Tenant selected by the authenticated service, never by the client. */
  tenant: actor.tenant,
  /** Stable identifier used to grant permissions and attribute usage. */
  username: actor.user,
  /** Effective account permission, independent of the host or AI account. */
  role: actor.bootstrapAdmin ? "admin" : actor.role === "owner" ? (role ?? "member") : actor.role,
});

const accountConfiguration = (
  registrationTenant: string | undefined,
  actors: ReadonlyMap<string, Actor>,
) => {
  const tenant = registrationTenant === undefined ? undefined : key(registrationTenant);
  const owners = new Map<string, Actor>();
  for (const actor of actors.values()) {
    if (managedName.test(actor.user)) throw new Error("Reserved ANPA account username.");
    if (actor.role !== "owner") continue;
    const id = JSON.stringify([actor.tenant, actor.user]);
    if (owners.has(id) && owners.get(id)?.bootstrapAdmin !== actor.bootstrapAdmin)
      throw new Error("Conflicting ANPA administrator configuration.");
    owners.set(id, actor);
  }
  return { tenant, owners };
};

const registrationCredential = (
  tenant: string | undefined,
  token: string,
  actors: ReadonlyMap<string, Actor>,
) => {
  if (!tenant) throw new NativeRequestError(404, "not_found");
  const hash = digest(token);
  if (!/^anpa_kit_[A-Za-z0-9_-]{43}$/u.test(token) || actors.has(hash))
    throw new NativeRequestError(400, "Invalid ANPA registration credential.");
  return { tenant, hash };
};

const grantRequest = (
  actor: Actor,
  input: Record<string, unknown>,
  owners: ReadonlyMap<string, Actor>,
) => {
  const username = key(input.username);
  const role = input.role;
  if (Object.keys(input).length !== 2 || typeof role !== "string" || !accountRoles.includes(role))
    throw new NativeRequestError(400, "Use a username and member, stats or admin role.");
  const target = owners.get(JSON.stringify([actor.tenant, username]));
  if (target?.bootstrapAdmin) throw new NativeRequestError(403, "Protected administrator.");
  return { username, role, target };
};

const ownerOf = (tenant: string, user: string): Actor => ({
  tenant,
  user,
  role: "owner",
});

const newUsername = () => `anpa-${randomUUID().replaceAll("-", "")}`;

type RosterAccount = {
  /** Effective privileges for administration and reporting. */
  role: string;
  /** Whether the account was registered, configured, or imported into storage. */
  source: "registered" | "configured" | "bootstrap" | "stored";
};

const accountRoster = (
  tenant: string,
  owners: ReadonlyMap<string, Actor>,
  rows: readonly { username?: unknown; account_role?: unknown }[],
) => {
  const byUser = new Map<string, RosterAccount>();
  for (const owner of owners.values()) {
    if (owner.tenant === tenant)
      byUser.set(owner.user, {
        role: accountInfo(owner).role,
        source: owner.bootstrapAdmin ? "bootstrap" : "configured",
      });
  }
  for (const row of rows) {
    const username = key(row.username);
    const role = row.account_role;
    if (typeof role !== "string" || !accountRoles.includes(role))
      throw new Error("Invalid ANPA database account role.");
    const existing = byUser.get(username);
    if (existing?.source !== "bootstrap")
      byUser.set(username, {
        role,
        source: existing?.source ?? (managedName.test(username) ? "registered" : "stored"),
      });
  }
  return byUser;
};

type AccountKind = "business" | "operations";

const orderedRoster = (roster: ReadonlyMap<string, RosterAccount>, kind: AccountKind) =>
  [...roster.entries()]
    .filter(([, account]) => (account.source === "bootstrap" ? "operations" : "business") === kind)
    .sort(([left], [right]) => (left === right ? 0 : left < right ? -1 : 1));
const accountPageSize = 32;
const accountDashboard = (roster: ReadonlyMap<string, RosterAccount>) => {
  const entries = orderedRoster(roster, "business");
  const byRole = { member: 0, stats: 0, admin: 0 };
  for (const [, { role }] of entries) {
    if (role === "member" || role === "stats" || role === "admin") byRole[role]++;
  }
  const members = entries
    .slice(0, accountPageSize)
    .map(([username, account]) => ({ username, ...account }));
  return { total: entries.length, byRole, members, truncated: entries.length > members.length };
};
const accountPage = (
  roster: ReadonlyMap<string, RosterAccount>,
  after: string | undefined,
  kind: AccountKind = "business",
) => {
  const page = orderedRoster(roster, kind)
    .filter(([username]) => after === undefined || username > after)
    .slice(0, accountPageSize + 1);
  const members = page
    .slice(0, accountPageSize)
    .map(([username, account]) => ({ username, ...account }));
  const last = members.at(-1);
  return { members, ...(last && page.length > accountPageSize ? { next: last.username } : {}) };
};

const staticRoster = (tenant: string, actors: ReadonlyMap<string, Actor>) =>
  accountRoster(tenant, accountConfiguration(undefined, actors).owners, []);

export const staticAccountDashboard = (tenant: string, actors: ReadonlyMap<string, Actor>) =>
  accountDashboard(staticRoster(tenant, actors));

export const staticAccountPage = (
  tenant: string,
  actors: ReadonlyMap<string, Actor>,
  after: string | undefined,
  kind: AccountKind = "business",
) => accountPage(staticRoster(tenant, actors), after, kind);

const businessAccountNames = (roster: ReadonlyMap<string, RosterAccount>) =>
  new Set(orderedRoster(roster, "business").map(([username]) => username));

export const staticBusinessAccountNames = (tenant: string, actors: ReadonlyMap<string, Actor>) =>
  businessAccountNames(staticRoster(tenant, actors));

export const openAccounts = async (
  path: string,
  registrationTenant: string | undefined,
  actors: ReadonlyMap<string, Actor>,
) => {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA_ACCOUNTS_FILE path.");
  const { tenant, owners } = accountConfiguration(registrationTenant, actors);
  await privateDatabaseFile(path);
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path, { allowExtension: false });
  const transaction = <Result>(operation: () => Result) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  try {
    database.exec("PRAGMA busy_timeout = 2000");
    transaction(() => {
      const app = database.prepare("PRAGMA application_id").get()?.application_id;
      const version = database.prepare("PRAGMA user_version").get()?.user_version;
      if (app === 0 && version === 0 && !database.prepare("SELECT 1 FROM sqlite_schema").get()) {
        database.exec(`CREATE TABLE accounts (
          tenant TEXT NOT NULL, username TEXT NOT NULL, token_hash TEXT UNIQUE,
          role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','stats','admin')),
          PRIMARY KEY (tenant, username)
        ) WITHOUT ROWID;
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = 1;`);
      } else if (app !== applicationId || version !== 1) {
        throw new Error("Unsupported ANPA accounts database.");
      }
      database.exec(`CREATE TABLE IF NOT EXISTS gitlab_hints (
        tenant TEXT NOT NULL, username TEXT NOT NULL, origin TEXT NOT NULL, gitlab_user TEXT NOT NULL,
        PRIMARY KEY (tenant, username)
      ) WITHOUT ROWID;`);
      database.exec(`CREATE TABLE IF NOT EXISTS host_links (
        tenant TEXT NOT NULL, username TEXT NOT NULL, status TEXT NOT NULL, diagnosis TEXT NOT NULL,
        hosts TEXT NOT NULL, registered_ms INTEGER NOT NULL, reported_ms INTEGER NOT NULL,
        diagnosed_ms INTEGER NOT NULL, PRIMARY KEY (tenant, username)
      ) WITHOUT ROWID;`);
    });
    const lookup = database.prepare("SELECT tenant, username FROM accounts WHERE token_hash=?");
    const namedLookup = database.prepare("SELECT tenant, username FROM accounts WHERE username=?");
    const permissions = database.prepare("SELECT role FROM accounts WHERE tenant=? AND username=?");
    const find = (hash: string): Actor | undefined => {
      const row = lookup.get(hash);
      if (!row) return;
      return ownerOf(key(row.tenant), key(row.username));
    };
    const named = (username: string) =>
      namedLookup.all(username).map((row) => ownerOf(key(row.tenant), key(row.username)));
    const info = (actor: Actor) => {
      if (actor.role !== "owner" || actor.bootstrapAdmin) return accountInfo(actor);
      const role = permissions.get(actor.tenant, actor.user)?.role;
      return accountInfo(actor, typeof role === "string" ? role : undefined);
    };
    const register = (token: string) => {
      const credential = registrationCredential(tenant, token, actors);
      return transaction(() => {
        const known = find(credential.hash);
        if (known) {
          if (known.tenant !== credential.tenant) throw new NativeRequestError(403, "forbidden");
          database
            .prepare(`INSERT OR IGNORE INTO host_links(
              tenant, username, status, diagnosis, hosts, registered_ms, reported_ms, diagnosed_ms
            ) VALUES(?,?,?,?,?,?,?,?)`)
            .run(known.tenant, known.user, "pending", "pending", "[]", Date.now(), 0, 0);
          return known;
        }
        const user = newUsername();
        database
          .prepare("INSERT INTO accounts(tenant, username, token_hash) VALUES(?,?,?)")
          .run(credential.tenant, user, credential.hash);
        database
          .prepare(`INSERT OR IGNORE INTO host_links(
            tenant, username, status, diagnosis, hosts, registered_ms, reported_ms, diagnosed_ms
          ) VALUES(?,?,?,?,?,?,?,?)`)
          .run(credential.tenant, user, "pending", "pending", "[]", Date.now(), 0, 0);
        return ownerOf(credential.tenant, user);
      });
    };
    const grant = (actor: Actor, input: Record<string, unknown>) =>
      transaction(() => {
        if (info(actor).role !== "admin") throw new NativeRequestError(403, "forbidden");
        const { username, role, target } = grantRequest(actor, input, owners);
        if (!target && !permissions.get(actor.tenant, username))
          throw new NativeRequestError(404, "Unknown ANPA username.");
        database
          .prepare(`INSERT INTO accounts(tenant, username, role) VALUES(?,?,?)
        ON CONFLICT(tenant, username) DO UPDATE SET role=excluded.role`)
          .run(actor.tenant, username, role);
        return accountInfo(ownerOf(actor.tenant, username), role);
      });
    const roster = (tenant: string) =>
      accountRoster(
        tenant,
        owners,
        database
          .prepare("SELECT username, role AS account_role FROM accounts WHERE tenant=?")
          .all(tenant),
      );
    return {
      find,
      named,
      register,
      info,
      grant,
      dashboard: (tenant: string) => accountDashboard(roster(tenant)),
      users: (tenant: string, after: string | undefined) => accountPage(roster(tenant), after),
      businessAccountNames: (tenant: string) => businessAccountNames(roster(tenant)),
      gitLabHints: (tenant: string) =>
        readGitLabHints(
          database
            .prepare("SELECT username,origin,gitlab_user FROM gitlab_hints WHERE tenant=?")
            .all(tenant),
        ),
      setGitLabHint: (actor: Actor, hint: GitLabHint) =>
        transaction(() => {
          const updated = database
            .prepare(`INSERT INTO gitlab_hints(tenant,username,origin,gitlab_user)
            VALUES(?,?,?,?) ON CONFLICT(tenant,username) DO UPDATE SET origin=excluded.origin,
            gitlab_user=excluded.gitlab_user WHERE origin<>excluded.origin OR gitlab_user<>excluded.gitlab_user`)
            .run(actor.tenant, actor.user, hint.origin, hint.username);
          return Number(updated.changes) ? "updated" : "unchanged";
        }),
      hostLink: (tenant: string, username: string) =>
        hostLinkView(
          username,
          database
            .prepare(
              "SELECT status,diagnosis,hosts,registered_ms,reported_ms,diagnosed_ms FROM host_links WHERE tenant=? AND username=?",
            )
            .get(tenant, username),
        ),
      reportHostLink: (actor: Actor, hosts: unknown) =>
        transaction(() => {
          const reported = reportedHostLinks(hosts);
          const now = Date.now();
          const previous = database
            .prepare(
              "SELECT status,diagnosis,hosts,registered_ms,reported_ms,diagnosed_ms FROM host_links WHERE tenant=? AND username=?",
            )
            .get(actor.tenant, actor.user);
          const next = nextHostLinkState(reported, previous, now);
          database
            .prepare(`INSERT INTO host_links(
              tenant, username, status, diagnosis, hosts, registered_ms, reported_ms, diagnosed_ms
            ) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(tenant, username) DO UPDATE SET status=excluded.status, diagnosis=excluded.diagnosis,
              hosts=excluded.hosts, reported_ms=excluded.reported_ms`)
            .run(
              actor.tenant,
              actor.user,
              next.status,
              next.diagnosis,
              next.hosts,
              hostLinkTime(previous?.registered_ms) ?? now,
              next.reported_ms,
              hostLinkTime(previous?.diagnosed_ms) ?? 0,
            );
          return hostLinkView(actor.user, {
            ...next,
            registered_ms: hostLinkTime(previous?.registered_ms) ?? now,
            diagnosed_ms: previous?.diagnosed_ms,
          });
        }),
      diagnoseHostLinks: (now: number) =>
        transaction(() => {
          for (const row of database.prepare("SELECT tenant, username FROM accounts").all()) {
            const tenant = key(row.tenant);
            const username = key(row.username);
            database
              .prepare(`INSERT OR IGNORE INTO host_links(
                tenant, username, status, diagnosis, hosts, registered_ms, reported_ms, diagnosed_ms
              ) VALUES(?,?,?,?,?,?,?,?)`)
              .run(tenant, username, "pending", "pending", "[]", 0, 0, 0);
            const current = database
              .prepare(
                "SELECT status,diagnosis,hosts,registered_ms,reported_ms,diagnosed_ms FROM host_links WHERE tenant=? AND username=?",
              )
              .get(tenant, username);
            if (!current || !overdueHostLink(current, now)) continue;
            database
              .prepare(
                "UPDATE host_links SET status=?, diagnosis=?, diagnosed_ms=? WHERE tenant=? AND username=?",
              )
              .run(
                "repairing",
                hostLinkTime(current.reported_ms) ? "unlinked" : "missing_report",
                now,
                tenant,
                username,
              );
          }
        }),
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
};

const findSqlAccount = async (session: NativeSqlSession, hash: string) => {
  const [row] = await session.read(
    `SELECT a.tenant, a.username FROM anpa_accounts a
     JOIN anpa_account_tokens t ON a.tenant=t.tenant AND a.username=t.username WHERE t.token_hash=?`,
    [hash],
  );
  return row ? ownerOf(key(row.tenant), key(row.username)) : undefined;
};

const findSqlNamed = async (session: NativeSqlSession, username: string) =>
  (
    await session.read("SELECT tenant, username FROM anpa_accounts WHERE username=?", [username])
  ).map((row) => ownerOf(key(row.tenant), key(row.username)));

const sqlAccountRole = async (session: NativeSqlSession, tenant: string, username: string) => {
  const [row] = await session.read(
    "SELECT account_role FROM anpa_accounts WHERE tenant=? AND username=?",
    [tenant, username],
  );
  if (row === undefined) return undefined;
  if (typeof row.account_role !== "string" || !accountRoles.includes(row.account_role))
    throw new Error("Invalid ANPA database account role.");
  return row.account_role;
};

const sqlAccountInfo = async (session: NativeSqlSession, actor: Actor) => {
  if (actor.role !== "owner" || actor.bootstrapAdmin) return accountInfo(actor);
  return accountInfo(actor, await sqlAccountRole(session, actor.tenant, actor.user));
};

const insertSqlAccount = async (
  session: NativeSqlSession,
  tenant: string,
  username: string,
  role: string,
  hash: string | null,
) => {
  await session.write("INSERT INTO anpa_accounts(tenant,username,account_role) VALUES(?,?,?)", [
    tenant,
    username,
    role,
  ]);
  if (hash !== null)
    await session.write(
      "INSERT INTO anpa_account_tokens(token_hash,tenant,username) VALUES(?,?,?)",
      [hash, tenant, username],
    );
};

const insertSqlHostLink = async (
  session: NativeSqlSession,
  tenant: string,
  username: string,
  registeredMs: number,
) => {
  const [existing] = await session.read(
    "SELECT username FROM anpa_host_links WHERE tenant=? AND username=?",
    [tenant, username],
  );
  if (existing) return;
  await session.write(
    `INSERT INTO anpa_host_links(
      tenant,username,status,diagnosis,hosts,registered_ms,reported_ms,diagnosed_ms
    ) VALUES(?,?,?,?,?,?,?,?)`,
    [tenant, username, "pending", "pending", "[]", registeredMs, 0, 0],
  );
};

const readSqlHostLink = async (session: NativeSqlSession, tenant: string, username: string) => {
  const [row] = await session.read(
    `SELECT status,diagnosis,hosts,registered_ms,reported_ms,diagnosed_ms
     FROM anpa_host_links WHERE tenant=? AND username=?`,
    [tenant, username],
  );
  return row;
};

const importAccounts = async (database: NativeSqlStore, path: string) => {
  if (!(await existingPrivateDatabaseFile(path))) return;
  await database.importOnce("accounts", async (transaction) => {
    const { DatabaseSync } = await import("node:sqlite");
    const legacy = new DatabaseSync(path, { allowExtension: false, readOnly: true });
    try {
      const legacyApp = legacy.prepare("PRAGMA application_id").get()?.application_id;
      const legacyVersion = legacy.prepare("PRAGMA user_version").get()?.user_version;
      const table = legacy
        .prepare("SELECT type FROM sqlite_schema WHERE name='accounts'")
        .get()?.type;
      if (legacyApp !== applicationId || legacyVersion !== 1 || table !== "table")
        throw new Error("Unsupported ANPA accounts database.");
      for (const row of legacy
        .prepare(
          "SELECT tenant, username, token_hash, role FROM accounts ORDER BY tenant, username",
        )
        .iterate()) {
        const tenant = key(row.tenant);
        const username = key(row.username);
        const hash = row.token_hash === null ? null : checksum(row.token_hash);
        const role = row.role;
        if (typeof role !== "string" || !accountRoles.includes(role))
          throw new Error("Invalid ANPA legacy account role.");
        const [existing] = await transaction.read(
          `SELECT a.account_role, t.token_hash FROM anpa_accounts a
           LEFT JOIN anpa_account_tokens t ON a.tenant=t.tenant AND a.username=t.username
           WHERE a.tenant=? AND a.username=?`,
          [tenant, username],
        );
        if (existing) {
          if (existing.account_role !== role || existing.token_hash !== hash)
            throw new Error("Conflicting ANPA account already exists in the database.");
          continue;
        }
        if (hash !== null && (await findSqlAccount(transaction, hash)))
          throw new Error("Conflicting ANPA account credential already exists in the database.");
        await insertSqlAccount(transaction, tenant, username, role, hash);
      }
    } finally {
      legacy.close();
    }
  });
};

export const openSqlAccounts = async (
  database: NativeSqlStore,
  registrationTenant: string | undefined,
  actors: ReadonlyMap<string, Actor>,
  legacyPath?: string,
) => {
  const { tenant, owners } = accountConfiguration(registrationTenant, actors);
  if (legacyPath !== undefined) await importAccounts(database, legacyPath);
  const register = (token: string) => {
    const credential = registrationCredential(tenant, token, actors);
    return database.transaction(async (transaction) => {
      const known = await findSqlAccount(transaction, credential.hash);
      if (known) {
        if (known.tenant !== credential.tenant) throw new NativeRequestError(403, "forbidden");
        await insertSqlHostLink(transaction, known.tenant, known.user, Date.now());
        return known;
      }
      const username = newUsername();
      await insertSqlAccount(transaction, credential.tenant, username, "member", credential.hash);
      await insertSqlHostLink(transaction, credential.tenant, username, Date.now());
      return ownerOf(credential.tenant, username);
    });
  };
  const grant = (actor: Actor, input: Record<string, unknown>) =>
    database.transaction(async (transaction) => {
      if ((await sqlAccountInfo(transaction, actor)).role !== "admin")
        throw new NativeRequestError(403, "forbidden");
      const { username, role, target } = grantRequest(actor, input, owners);
      const existing = await sqlAccountRole(transaction, actor.tenant, username);
      if (!target && existing === undefined)
        throw new NativeRequestError(404, "Unknown ANPA username.");
      if (existing === undefined) {
        await insertSqlAccount(transaction, actor.tenant, username, role, null);
      } else {
        await transaction.write(
          "UPDATE anpa_accounts SET account_role=? WHERE tenant=? AND username=?",
          [role, actor.tenant, username],
        );
      }
      return accountInfo(ownerOf(actor.tenant, username), role);
    });
  const roster = async (tenant: string) =>
    accountRoster(
      tenant,
      owners,
      await database.read("SELECT username, account_role FROM anpa_accounts WHERE tenant=?", [
        tenant,
      ]),
    );
  return {
    find: (hash: string) => findSqlAccount(database, hash),
    named: (username: string) => findSqlNamed(database, username),
    register,
    info: (actor: Actor) => sqlAccountInfo(database, actor),
    grant,
    dashboard: async (tenant: string) => accountDashboard(await roster(tenant)),
    users: async (tenant: string, after: string | undefined) =>
      accountPage(await roster(tenant), after),
    businessAccountNames: async (tenant: string) => businessAccountNames(await roster(tenant)),
    gitLabHints: async (tenant: string) =>
      readGitLabHints(
        await database.read(
          "SELECT username,origin,gitlab_user FROM anpa_gitlab_hints WHERE tenant=?",
          [tenant],
        ),
      ),
    setGitLabHint: (actor: Actor, hint: GitLabHint) =>
      database.transaction(async (transaction) => {
        const identity = [actor.tenant, actor.user];
        const [current] = await transaction.read(
          "SELECT origin,gitlab_user FROM anpa_gitlab_hints WHERE tenant=? AND username=? FOR UPDATE",
          identity,
        );
        if (current?.origin === hint.origin && current.gitlab_user === hint.username)
          return "unchanged";
        if (current) {
          await transaction.write(
            "UPDATE anpa_gitlab_hints SET origin=?,gitlab_user=? WHERE tenant=? AND username=?",
            [hint.origin, hint.username, ...identity],
          );
        } else {
          await transaction.write(
            "INSERT INTO anpa_gitlab_hints(tenant,username,origin,gitlab_user) VALUES(?,?,?,?)",
            [...identity, hint.origin, hint.username],
          );
        }
        return "updated";
      }),
    hostLink: async (tenant: string, username: string) =>
      hostLinkView(username, await readSqlHostLink(database, tenant, username)),
    reportHostLink: (actor: Actor, hosts: unknown) =>
      database.transaction(async (transaction) => {
        const reported = reportedHostLinks(hosts);
        const now = Date.now();
        const previous = await readSqlHostLink(transaction, actor.tenant, actor.user);
        const next = nextHostLinkState(reported, previous, now);
        const registeredMs = hostLinkTime(previous?.registered_ms) ?? now;
        if (previous) {
          await transaction.write(
            `UPDATE anpa_host_links SET status=?,diagnosis=?,hosts=?,reported_ms=?
             WHERE tenant=? AND username=?`,
            [next.status, next.diagnosis, next.hosts, next.reported_ms, actor.tenant, actor.user],
          );
        } else {
          await transaction.write(
            `INSERT INTO anpa_host_links(
              tenant,username,status,diagnosis,hosts,registered_ms,reported_ms,diagnosed_ms
            ) VALUES(?,?,?,?,?,?,?,?)`,
            [
              actor.tenant,
              actor.user,
              next.status,
              next.diagnosis,
              next.hosts,
              registeredMs,
              next.reported_ms,
              0,
            ],
          );
        }
        return hostLinkView(actor.user, {
          ...next,
          registered_ms: registeredMs,
          diagnosed_ms: previous?.diagnosed_ms,
        });
      }),
    diagnoseHostLinks: (now: number) =>
      database.transaction(async (transaction) => {
        const members = await transaction.read("SELECT tenant, username FROM anpa_accounts");
        for (const member of members) {
          const tenant = key(member.tenant);
          const username = key(member.username);
          await insertSqlHostLink(transaction, tenant, username, 0);
          const current = await readSqlHostLink(transaction, tenant, username);
          if (!current || !overdueHostLink(current, now)) continue;
          await transaction.write(
            "UPDATE anpa_host_links SET status=?, diagnosis=?, diagnosed_ms=? WHERE tenant=? AND username=?",
            [
              "repairing",
              hostLinkTime(current.reported_ms) ? "unlinked" : "missing_report",
              now,
              tenant,
              username,
            ],
          );
        }
      }),
    close: () => undefined,
  };
};
