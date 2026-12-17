import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { digest, key, NativeRequestError } from "./plan.js";
import type { Actor } from "./storage.js";
import { privateDatabaseFile } from "./tool-metrics.js";

const roles = ["member", "stats", "admin"];
const applicationId = 0x414e5041;
const managedName = /^anpa-[0-9a-f]{32}$/u;

export const accountInfo = (actor: Actor, role?: string) => ({
  /** Tenant selected by the authenticated service, never by the client. */
  tenant: actor.tenant,
  /** Stable identifier used to grant permissions and attribute usage. */
  username: actor.user,
  /** Effective account permission, independent of the host or AI account. */
  role: actor.bootstrapAdmin ? "admin" : actor.role === "owner" ? (role ?? "member") : actor.role,
});

export const openAccounts = async (
  path: string,
  registrationTenant: string | undefined,
  actors: ReadonlyMap<string, Actor>,
) => {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA_ACCOUNTS_FILE path.");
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
    });
    const lookup = database.prepare("SELECT tenant, username FROM accounts WHERE token_hash=?");
    const permissions = database.prepare("SELECT role FROM accounts WHERE tenant=? AND username=?");
    const find = (hash: string): Actor | undefined => {
      const row = lookup.get(hash);
      if (!row) return;
      return { tenant: key(row.tenant), user: key(row.username), role: "owner" };
    };
    const info = (actor: Actor) => {
      if (actor.role !== "owner" || actor.bootstrapAdmin) return accountInfo(actor);
      const role = permissions.get(actor.tenant, actor.user)?.role;
      return accountInfo(actor, typeof role === "string" ? role : undefined);
    };
    const register = (token: string) => {
      if (!tenant) throw new NativeRequestError(404, "not_found");
      if (!/^anpa_kit_[A-Za-z0-9_-]{43}$/u.test(token) || actors.has(digest(token)))
        throw new NativeRequestError(400, "Invalid ANPA registration credential.");
      const hash = digest(token);
      return transaction(() => {
        const known = find(hash);
        if (known) {
          if (known.tenant !== tenant) throw new NativeRequestError(403, "forbidden");
          return known;
        }
        const user = `anpa-${randomUUID().replaceAll("-", "")}`;
        database
          .prepare("INSERT INTO accounts(tenant, username, token_hash) VALUES(?,?,?)")
          .run(tenant, user, hash);
        return { tenant, user, role: "owner" } as const;
      });
    };
    const grant = (actor: Actor, input: Record<string, unknown>) =>
      transaction(() => {
        if (info(actor).role !== "admin") throw new NativeRequestError(403, "forbidden");
        const username = key(input.username);
        const role = input.role;
        if (Object.keys(input).length !== 2 || typeof role !== "string" || !roles.includes(role))
          throw new NativeRequestError(400, "Use a username and member, stats or admin role.");
        const target = owners.get(JSON.stringify([actor.tenant, username]));
        if (target?.bootstrapAdmin) throw new NativeRequestError(403, "Protected administrator.");
        if (!target && !permissions.get(actor.tenant, username))
          throw new NativeRequestError(404, "Unknown ANPA username.");
        database
          .prepare(`INSERT INTO accounts(tenant, username, role) VALUES(?,?,?)
        ON CONFLICT(tenant, username) DO UPDATE SET role=excluded.role`)
          .run(actor.tenant, username, role);
        return accountInfo({ tenant: actor.tenant, user: username, role: "owner" }, role);
      });
    return { find, register, info, grant, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
};
