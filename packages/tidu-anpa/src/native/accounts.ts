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
];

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
    });
    const lookup = database.prepare("SELECT tenant, username FROM accounts WHERE token_hash=?");
    const permissions = database.prepare("SELECT role FROM accounts WHERE tenant=? AND username=?");
    const find = (hash: string): Actor | undefined => {
      const row = lookup.get(hash);
      if (!row) return;
      return ownerOf(key(row.tenant), key(row.username));
    };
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
          return known;
        }
        const user = newUsername();
        database
          .prepare("INSERT INTO accounts(tenant, username, token_hash) VALUES(?,?,?)")
          .run(credential.tenant, user, credential.hash);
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
        return known;
      }
      const username = newUsername();
      await insertSqlAccount(transaction, credential.tenant, username, "member", credential.hash);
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
    close: () => undefined,
  };
};
