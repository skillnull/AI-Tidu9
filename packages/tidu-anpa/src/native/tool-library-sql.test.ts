import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { digest } from "./plan.js";
import { sqlServerDDL, sqlServerStatement } from "./sqlserver.js";
import type { NativeSqlSession, NativeSqlStore } from "./storage.js";
import { createToolLibrary, parseToolIndex, type ToolCallObservation } from "./tool-library.js";
import { toolLibraryTables } from "./tool-library-sql.js";

const member = { tenant: "team", role: "owner", user: "member" };
const publisher = { ...member, role: "maintainer", user: "operator" };
const identity = { id: "reader", version: "1.0.0" };
const manifest = {
  ...identity,
  description: "读取选中的条目",
  inputs: { item: "string" },
  outputs: { id: "string", version: "string", inputs: "object" },
};
const route = { capability: "item.read", target: "selection", inputs: {}, resources: [] };
const call = { ...identity, inputs: { item: route.target } };

// Exercise actual parameterized queries locally. Only DDL, locks and the clock differ in SQLite.
const fixture = async (context: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-staging-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const db = new DatabaseSync(":memory:");
  context.after(() => db.close());
  for (const ddl of toolLibraryTables) {
    const translated = sqlServerDDL(ddl);
    assert.match(translated, /payload NVARCHAR\(MAX\) NOT NULL/u);
    assert.match(translated, /CREATE INDEX anpa_tool_dispatch ON anpa_tool_library/u);
    assert.doesNotMatch(translated, /ENGINE=|\bJSON\b|UNSIGNED|UNIQUE KEY/u);
    db.exec(
      ddl
        .replace(/,\s*INDEX \w+\([\w, ]+\)/gu, "")
        .replace(/UNIQUE KEY \w+/gu, "UNIQUE")
        .replace(/ ENGINE=.+$/u, ""),
    );
  }
  const prepare = (statement: string) => {
    const translated = sqlServerStatement(statement);
    assert.doesNotMatch(translated, /\?|LIMIT |FOR UPDATE|UTC_TIMESTAMP/u);
    if (statement.includes("FOR UPDATE")) assert.match(translated, /UPDLOCK,HOLDLOCK/u);
    return db.prepare(
      statement.replace(/ FOR UPDATE$/u, "").replace("UTC_TIMESTAMP(6)", "CURRENT_TIMESTAMP"),
    );
  };
  const session: NativeSqlSession = {
    read: async (statement, values = []) =>
      prepare(statement)
        .all(...values)
        .map((row) => {
          if (typeof row.payload === "string") {
            // A JSON column is free to change object key order.
            const payload = Object.fromEntries(Object.entries(JSON.parse(row.payload)).reverse());
            return { ...row, payload };
          }
          return row;
        }),
    write: async (statement, values = []) => Number(prepare(statement).run(...values).changes),
  };
  let pending = Promise.resolve();
  const database: NativeSqlStore = {
    ...session,
    sqlServer: false,
    importOnce: async () => assert.fail("The staging directory must never auto-import."),
    transaction: (operation) => {
      const result = pending.then(async () => {
        db.exec("BEGIN");
        try {
          const value = await operation(session);
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
      pending = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
  const stage = async (reference = identity, extra: Record<string, unknown> = {}) => {
    const directory = join(root, member.tenant, digest(reference.id).slice(0, 2), reference.id);
    await mkdir(directory, { recursive: true });
    const record = {
      ...manifest,
      ...reference,
      dispatch: { capability: route.capability, targetInput: "item" },
      members: [member.user],
      readOnly: true,
      executable: "/bin/cat",
      ...extra,
    };
    await writeFile(join(directory, `${reference.version}.json`), JSON.stringify(record));
    return record;
  };
  const events: ToolCallObservation[] = [];
  const online = createToolLibrary(
    undefined,
    "1",
    (event) => {
      events.push(event);
    },
    database,
  );
  const staging = createToolLibrary(root, "1", undefined, database);
  return { root, stage, db, events, online, staging };
};

test("only immutable published SQL records authorize tools, indexing and automatic calls", async (context) => {
  const { stage, staging, online, events } = await fixture(context);
  const record = await stage();
  assert.deepEqual(await staging.run("tool-list", member, {}), { tools: [] });
  assert.deepEqual(await staging.route(member, route), { status: "continue_in_host" });
  await assert.rejects(staging.run("tool-call", member, call), { status: 404 });
  await assert.rejects(staging.run("tool-publish", member, identity), { status: 403 });
  await assert.rejects(online.run("tool-publish", publisher, identity), { status: 404 });
  await assert.rejects(staging.run("tool-publish", publisher, record), { status: 400 });
  const releases = await Promise.allSettled(
    Array.from({ length: 3 }, () => staging.run("tool-publish", publisher, identity)),
  );
  assert.equal(releases.filter((release) => release.status === "fulfilled").length, 1);
  for (const release of releases) {
    if (release.status === "fulfilled")
      assert.deepEqual(release.value, { ...identity, status: "published" });
    else assert.equal(release.reason.status, 409);
  }
  await stage(identity, { description: "staged edit", members: ["other"] });
  assert.deepEqual(await staging.run("tool-resolve", member, identity), manifest);
  assert.deepEqual(await online.storage(member.tenant, {}), {
    toolVersions: 1,
    recordBytes: Buffer.byteLength(JSON.stringify(record)),
  });
  const index = parseToolIndex(await online.run("tool-index", member, {}));
  assert.deepEqual(index.tools, [manifest]);
  assert.throws(() => parseToolIndex({ ...index, tools: [] }), /digest mismatch/u);
  const dispatch = { capability: route.capability, inputs: call.inputs };
  for (const stranger of [
    { ...member, user: "other" },
    { ...member, tenant: "other" },
  ]) {
    assert.deepEqual(await staging.run("tool-list", stranger, {}), { tools: [] });
    assert.deepEqual(await online.run("tool-capabilities", stranger, {}), { capabilities: [] });
    assert.deepEqual(await online.route(stranger, route), { status: "continue_in_host" });
    await assert.rejects(online.run("tool-dispatch", stranger, dispatch), { status: 404 });
    await assert.rejects(online.run("tool-call", stranger, call), { status: 404 });
  }
  const result = { ...identity, outputs: call };
  assert.deepEqual(await online.run("tool-call", member, call), result);
  assert.deepEqual(await online.run("tool-dispatch", member, dispatch), result);
  assert.deepEqual(await online.route(member, route), { ...result, status: "tool_executed" });
  assert.deepEqual(
    events.map(({ status }) => status),
    [200, 200, 200],
  );
  await assert.rejects(online.run("tool-retire", member, identity), { status: 403 });
  await assert.rejects(online.run("tool-retire", { ...publisher, tenant: "other" }, identity), {
    status: 404,
  });
  assert.deepEqual(await online.run("tool-retire", publisher, identity), {
    ...identity,
    status: "retired",
  });
  await assert.rejects(staging.run("tool-publish", publisher, identity), { status: 409 });
  await assert.rejects(online.run("tool-call", member, call), { status: 404 });
  await assert.rejects(online.run("tool-resolve", member, identity), { status: 404 });
  assert.deepEqual(await online.route(member, route), { status: "continue_in_host" });
  assert.deepEqual(await online.run("tool-capabilities", member, {}), { capabilities: [] });
  assert.deepEqual(parseToolIndex(await online.run("tool-index", member, {})).tools, []);
  assert.deepEqual(await online.storage(member.tenant, {}), { toolVersions: 0, recordBytes: 0 });
  assert.equal(events.length, 3);
});

test("SQL publication rejects forged, linked, reserved or damaged records", async (context) => {
  const { root, stage, staging, online, db } = await fixture(context);
  await stage();
  await symlink(join(root, member.tenant), join(root, "other"), "dir");
  await assert.rejects(staging.run("tool-publish", { ...publisher, tenant: "other" }, identity), {
    status: 404,
  });
  await assert.rejects(createToolLibrary(root).run("tool-publish", publisher, identity), {
    status: 404,
  });
  for (const extra of [
    { dispatch: { capability: "desktop.control" } },
    { dispatch: { capability: "item.read", targetInput: "unknown" } },
    { schemaVersion: 2 },
    { readOnly: false },
    { executable: "relative-path" },
    { members: [member.user, member.user] },
  ]) {
    await stage(identity, extra);
    await assert.rejects(staging.run("tool-publish", publisher, identity), { status: 409 });
  }
  const reserved = { ...identity, id: "desktop.control" };
  await stage(reserved);
  await assert.rejects(staging.run("tool-publish", publisher, reserved), { status: 409 });
  const record = await stage();
  await staging.run("tool-publish", publisher, identity);
  db.prepare("UPDATE anpa_tool_library SET payload=?").run(
    JSON.stringify({ ...record, members: ["other"] }),
  );
  await assert.rejects(online.run("tool-call", { ...member, user: "other" }, call), {
    status: 409,
  });
  await assert.rejects(online.run("tool-index", member, {}), { status: 409 });
  await assert.rejects(online.route(member, route), { status: 409 });
});

test("SQL pages retain v1 cursors and seek past retired versions", async (context) => {
  const { stage, staging, online } = await fixture(context);
  for (let patch = 0; patch < 18; patch++) {
    const reference = { ...identity, version: `1.0.${patch}` };
    await stage(reference, patch === 16 ? { members: [] } : {});
    await staging.run("tool-publish", publisher, reference);
  }
  const first = parseToolIndex(await online.run("tool-index", member, {}));
  assert.equal(first.tools.length, 16);
  assert.ok(first.next);
  await online.run("tool-retire", publisher, identity);
  const after = { after: first.next };
  const last = parseToolIndex(await online.run("tool-index", member, after));
  assert.deepEqual(last.tools, [{ ...manifest, version: "1.0.17" }]);
  assert.equal(last.next, undefined);
  await assert.rejects(online.run("tool-list", { ...member, tenant: "other" }, after), {
    status: 400,
  });
  assert.deepEqual(await online.route(member, route), {
    ...identity,
    version: "1.0.17",
    outputs: { ...call, version: "1.0.17" },
    status: "tool_executed",
  });
});
