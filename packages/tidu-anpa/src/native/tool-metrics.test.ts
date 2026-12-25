import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { NativeSqlSession, NativeSqlStore, NativeSqlValue } from "./storage.js";
import { taskDayMs } from "./task-metrics.js";
import { openSqlToolMetrics, openToolMetrics } from "./tool-metrics.js";

const applicationId = 0x414e504d;

const createFixture = async (path: string) => {
  await writeFile(path, "", { mode: 0o600 });
  return new DatabaseSync(path);
};

const seedLegacyMetrics = (
  database: DatabaseSync,
  day = Math.floor(Date.now() / taskDayMs),
  tenant = "demo",
  username?: string,
) => {
  const histogram = Array.from({ length: 20 }, (_, index) => `latency_${index}`);
  database.exec(
    `CREATE TABLE IF NOT EXISTS anpa_call_metrics (
       tenant TEXT NOT NULL, day INTEGER NOT NULL, kind TEXT NOT NULL,
       name TEXT NOT NULL, version TEXT NOT NULL,
       ${username ? "username TEXT NOT NULL," : ""}
       succeeded INTEGER NOT NULL, failed INTEGER NOT NULL, throttled INTEGER NOT NULL,
       elapsed_ms INTEGER NOT NULL,
       ${histogram.map((column) => `${column} INTEGER NOT NULL`).join(",")},
       PRIMARY KEY (tenant, day DESC, kind, name, version${username ? ", username" : ""})
     ) WITHOUT ROWID;
     CREATE INDEX IF NOT EXISTS anpa_call_metrics_expiry ON anpa_call_metrics(day);`,
  );
  database
    .prepare(
      `INSERT INTO anpa_call_metrics VALUES
       (?,?,'tool','report-summary','1.2.3',${username ? "?," : ""}2,1,1,700,${histogram.map(() => "?").join(",")})`,
    )
    .run(
      tenant,
      day,
      ...(username ? [username] : []),
      ...histogram.map((_, index) => (index === 9 ? 4 : 0)),
    );
};

const inspectHeader = (path: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      applicationId: database.prepare("PRAGMA application_id").get()?.application_id,
      version: database.prepare("PRAGMA user_version").get()?.user_version,
      journalMode: database.prepare("PRAGMA journal_mode").get()?.journal_mode,
    };
  } finally {
    database.close();
  }
};

const inspectStoredSeries = (path: string, tenant: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database
      .prepare("SELECT COUNT(*) AS total FROM anpa_call_metrics WHERE tenant = ?")
      .get(tenant)?.total;
  } finally {
    database.close();
  }
};

test("metric schema v3 retains historical totals, attribution and unknown call times", async (context) => {
  const now = Date.UTC(2026, 11, 15, 12);
  context.mock.method(Date, "now", () => now);
  const today = Math.floor(now / taskDayMs);
  const historicalDate = (daysAgo: number) =>
    new Date((today - daysAgo) * taskDayMs).toISOString().slice(0, 10);
  const directory = await mkdtemp(join(tmpdir(), "anpa-metric-schema-"));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const freshPath = join(directory, "fresh.sqlite");
  const fresh = await openToolMetrics(freshPath);
  assert.deepEqual(fresh.report("demo", {}).rows, []);
  await fresh.close();
  const currentHeader = { applicationId, version: 3, journalMode: "wal" };
  assert.deepEqual(inspectHeader(freshPath), currentHeader);

  const versionedPath = join(directory, "versioned.sqlite");
  const versioned = await createFixture(versionedPath);
  seedLegacyMetrics(versioned);
  versioned.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1;`);
  versioned.close();
  const migrated = await openToolMetrics(versionedPath);
  try {
    const historical = migrated.report("demo", { byUser: true });
    assert.equal(historical.rows[0]?.calls, 4);
    assert.equal(historical.rows[0]?.username, null);
    assert.equal(historical.rows[0]?.lastCallAt, null);
  } finally {
    await migrated.close();
  }
  assert.deepEqual(inspectHeader(versionedPath), currentHeader);

  const attributedPath = join(directory, "attributed.sqlite");
  const attributed = await createFixture(attributedPath);
  seedLegacyMetrics(attributed, today, "demo", "member");
  attributed.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = 2;`);
  attributed.close();
  const attributedUpgrade = await openToolMetrics(attributedPath);
  try {
    const [row] = attributedUpgrade.report("demo", { byUser: true }).rows;
    assert.equal(row?.username, "member");
    assert.equal(row?.calls, 4);
    assert.equal(row?.lastCallAt, null);
  } finally {
    await attributedUpgrade.close();
  }
  assert.deepEqual(inspectHeader(attributedPath), currentHeader);

  const legacyPath = join(directory, "legacy.sqlite");
  const legacy = await createFixture(legacyPath);
  try {
    seedLegacyMetrics(legacy);
    seedLegacyMetrics(legacy, today - 45);
    seedLegacyMetrics(legacy, today - 46);
  } finally {
    legacy.close();
  }
  assert.deepEqual(inspectHeader(legacyPath), {
    applicationId: 0,
    version: 0,
    journalMode: "delete",
  });

  const upgraded = await openToolMetrics(legacyPath);
  try {
    const before = upgraded.report("demo", {}).rows[0];
    assert.equal(before?.calls, 4);
    assert.equal(before?.succeeded, 2);
    assert.equal(before?.elapsedMs, 700);
    assert.equal(before?.p95Ms, 2500);
    assert.equal(upgraded.storage("demo").dailySeries, 3);
    const past = upgraded.report("demo", { through: historicalDate(45), days: 5, limit: 1 });
    assert.equal(past.through, historicalDate(45));
    assert.equal(past.rows[0]?.day, historicalDate(45));
    assert.equal(past.rows[0]?.calls, 4);
    assert.ok(past.next);
    const next = upgraded.report("demo", { days: 5, limit: 1, after: past.next });
    assert.equal(next.through, past.through);
    assert.equal(next.rows[0]?.day, historicalDate(46));
    assert.throws(
      () => upgraded.report("demo", { through: historicalDate(44), days: 5, after: past.next }),
      /Invalid ANPA metric report cursor/u,
    );
    assert.throws(
      () => upgraded.report("foreign", { days: 5, after: past.next }),
      /report cursor/u,
    );
    assert.equal(upgraded.report("demo", { through: "1970-01-01", days: 30 }).from, "1970-01-01");
    for (const through of ["1969-12-31", "2026-02-30", "2026-12-16"])
      assert.throws(() => upgraded.report("demo", { through }), /valid UTC through date/u);
    upgraded.record({
      tenant: "demo",
      username: "member",
      kind: "tool",
      name: "report-summary",
      version: "1.2.3",
      status: 200,
      elapsedMs: 300,
    });
  } finally {
    await upgraded.close();
  }
  assert.deepEqual(inspectHeader(legacyPath), currentHeader);
  const reopened = await openToolMetrics(legacyPath);
  try {
    const after = reopened.report("demo", {}).rows[0];
    assert.equal(after?.calls, 5);
    assert.equal(after?.lastCallAt, now);
    assert.equal(after?.succeeded, 3);
    assert.equal(after?.elapsedMs, 1000);
    const split = reopened.report("demo", { byUser: true, limit: 1 });
    assert.equal(split.rows[0]?.username, null);
    assert.equal(split.rows[0]?.calls, 4);
    assert.ok(split.next);
    const page = reopened.report("demo", { byUser: true, after: split.next });
    assert.equal(page.rows[0]?.username, "member");
    assert.equal(page.rows[0]?.calls, 1);
    assert.throws(
      () => reopened.report("demo", { username: "other", after: split.next }),
      /cursor/u,
    );
    assert.deepEqual(reopened.report("demo", { username: "other" }).rows, []);
    assert.equal(reopened.storage("demo").dailySeries, 3);
    assert.equal(reopened.report("demo", { through: historicalDate(45) }).rows.length, 2);
  } finally {
    await reopened.close();
  }
});

test("local dashboard calls use the business roster for totals and paged operations", async (context) => {
  const first = Date.UTC(2026, 11, 15, 12, 0, 0, 123);
  let now = first;
  context.mock.method(Date, "now", () => now);
  const directory = await mkdtemp(join(tmpdir(), "anpa-business-metrics-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const metrics = await openToolMetrics(join(directory, "calls.sqlite"));
  try {
    const team = { usernames: new Set(["member"]), directoryEnabled: true };
    const call = { tenant: "demo", kind: "operation" as const, elapsedMs: 12 };
    metrics.record({ ...call, name: "catalog", username: "member", status: 200 });
    now += 400;
    metrics.record({ ...call, name: "catalog", username: "member", status: 200 });
    const memberLastCall = now;
    now += 200;
    metrics.record({ ...call, name: "catalog", username: "operator", status: 500 });
    metrics.record({ ...call, name: "whoami", username: `dir-${"a".repeat(64)}`, status: 429 });
    metrics.record({ ...call, name: "whoami", username: `dir-${"x".repeat(64)}`, status: 500 });
    const page = metrics.report("demo", { kind: "operation", limit: 1 }, team);
    assert.ok(page.next);
    assert.equal(page.rows[0]?.name, "catalog");
    assert.equal(page.rows[0]?.failed, 0);
    assert.equal(page.rows[0]?.lastCallAt, memberLastCall);
    assert.throws(() => metrics.report("demo", { kind: "operation", after: page.next }), /cursor/u);
    const next = metrics.report("demo", { kind: "operation", after: page.next }, team);
    assert.equal(next.rows[0]?.name, "whoami");
    assert.equal(next.rows[0]?.calls, 1);
    const { dailySeries, succeeded, failed, throttled } = metrics.dashboard("demo", team);
    assert.deepEqual(
      { dailySeries, succeeded, failed, throttled },
      {
        dailySeries: "2",
        succeeded: "2",
        failed: "0",
        throttled: "1",
      },
    );
    assert.equal(metrics.report("demo", { kind: "operation" }).rows[0]?.failed, 1);
  } finally {
    await metrics.close();
  }
});

test("metric migration leaves foreign databases and incompatible schemas untouched", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-incompatible-schema-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const fixtures = [
    {
      setup: "CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES ('keep');",
      match: /layout/u,
    },
    {
      setup: "ALTER TABLE anpa_call_metrics ADD COLUMN unexpected INTEGER;",
      match: /layout/u,
      legacy: true,
    },
    {
      setup: `PRAGMA application_id = ${applicationId}; PRAGMA user_version = 4;`,
      match: /schema version/u,
      legacy: true,
    },
    { setup: "PRAGMA application_id = 1234;", match: /database application/u, legacy: true },
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const path = join(directory, `incompatible-${index}.sqlite`);
    const database = await createFixture(path);
    try {
      if (fixture.legacy) seedLegacyMetrics(database);
      database.exec(fixture.setup);
    } finally {
      database.close();
    }
    const bytes = await readFile(path);
    await assert.rejects(openToolMetrics(path), fixture.match);
    assert.deepEqual(await readFile(path), bytes);
    assert.equal(inspectHeader(path).journalMode, "delete");
  }
});

test("relational metrics import reads legacy aggregates without changing source files", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-metric-import-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const stored: NativeSqlValue[][] = [];
  const session: NativeSqlSession = {
    read: async () => assert.fail("The legacy reader must only insert rows."),
    write: async (statement, values) => {
      assert.match(statement, /^INSERT INTO anpa_call_metrics /u);
      if (!values) assert.fail("Expected passed legacy call aggregates.");
      stored.push([...values]);
      return 1;
    },
  };
  let imported = false;
  const store: NativeSqlStore = {
    ...session,
    sqlServer: false,
    transaction: async () => assert.fail("An idle metrics writer must not open a transaction."),
    importOnce: async (kind, operation) => {
      assert.equal(kind, "calls");
      await operation(session);
      imported = true;
    },
  };
  const missing = join(directory, "missing.sqlite");
  await (await openSqlToolMetrics(store, missing)).close();
  assert.equal(imported, false);
  await assert.rejects(readFile(missing), { code: "ENOENT" });

  const path = join(directory, "legacy.sqlite");
  const legacy = await createFixture(path);
  const day = Math.floor(Date.now() / taskDayMs);
  seedLegacyMetrics(legacy, day);
  legacy.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1;`);
  legacy.close();
  const original = await readFile(path);
  await (await openSqlToolMetrics(store, path)).close();
  assert.equal(imported, true);
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0]?.slice(0, 10), [
    "demo",
    day,
    "tool",
    "report-summary",
    "1.2.3",
    "",
    2,
    1,
    1,
    700,
  ]);
  assert.equal(stored[0]?.[19], 4);
  assert.deepEqual(await readFile(path), original);
});

test("timed retention keeps the latest 90 UTC days without pruning during migration", async (context) => {
  const now = Date.UTC(2026, 11, 15, 12);
  context.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const today = Math.floor(now / taskDayMs);
  const day = (age: number) => new Date((today - age) * taskDayMs).toISOString().slice(0, 10);
  const directory = await mkdtemp(join(tmpdir(), "anpa-metric-retention-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "legacy.sqlite");
  const legacy = await createFixture(path);
  try {
    for (const age of [0, 45, 89, 90, 120]) seedLegacyMetrics(legacy, today - age);
    for (const age of [45, 90]) seedLegacyMetrics(legacy, today - age, "foreign");
  } finally {
    legacy.close();
  }

  const migrated = await openToolMetrics(path);
  try {
    assert.equal(inspectStoredSeries(path, "demo"), 5);
    assert.equal(inspectStoredSeries(path, "foreign"), 2);
    assert.equal(migrated.storage("demo").dailySeries, 3);
    assert.equal(migrated.storage("foreign").dailySeries, 1);
    assert.deepEqual(migrated.report("demo", { through: day(120) }).rows, []);
  } finally {
    await migrated.close();
  }

  const running = await openToolMetrics(path);
  try {
    context.mock.timers.tick(59_999);
    assert.equal(inspectStoredSeries(path, "demo"), 5);
    assert.equal(inspectStoredSeries(path, "foreign"), 2);
    context.mock.timers.tick(1);
    assert.equal(inspectStoredSeries(path, "demo"), 3);
    assert.equal(inspectStoredSeries(path, "foreign"), 1);
    assert.deepEqual(running.report("demo", { through: day(90), days: 30 }).rows, []);
    assert.deepEqual(running.report("demo", { through: day(120) }).rows, []);
    assert.equal(running.report("demo", { through: day(89) }).rows[0]?.day, day(89));
    assert.equal(running.report("demo", { through: day(45) }).rows[0]?.calls, 4);
    assert.equal(running.report("foreign", { through: day(45) }).rows[0]?.calls, 4);
    assert.throws(() => running.report("demo", { days: 31 }), /Invalid ANPA metric days/u);
  } finally {
    await running.close();
  }
});

test("published tool and plan hits aggregate by item and by user", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-item-usage-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const metrics = await openToolMetrics(join(directory, "calls.sqlite"));
  try {
    const team = { usernames: new Set(["member", "other"]), directoryEnabled: false };
    metrics.record({
      tenant: "demo",
      username: "member",
      kind: "tool",
      name: "report-summary",
      version: "1.2.3",
      status: 200,
      elapsedMs: 20,
    });
    metrics.record({
      tenant: "demo",
      username: "member",
      kind: "tool",
      name: "report-summary",
      version: "1.2.3",
      status: 200,
      elapsedMs: 18,
    });
    metrics.record({
      tenant: "demo",
      username: "other",
      kind: "plan",
      name: "sample",
      version: "recovery",
      status: 200,
      elapsedMs: 9,
    });
    metrics.record({
      tenant: "demo",
      username: "operator",
      kind: "plan",
      name: "sample",
      version: "recovery",
      status: 200,
      elapsedMs: 9,
    });
    metrics.record({
      tenant: "demo",
      username: "member",
      kind: "operation",
      name: "sync",
      status: 200,
      elapsedMs: 11,
    });
    metrics.record({
      tenant: "demo",
      username: "member",
      kind: "operation",
      name: "sync",
      status: 500,
      elapsedMs: 7,
    });
    const usage = metrics.itemUsage("demo", team);
    assert.deepEqual(
      usage.entries.map(({ kind, name, version, uses }) => ({ kind, name, version, uses })),
      [
        { kind: "plan", name: "sample", version: "recovery", uses: 1 },
        { kind: "tool", name: "report-summary", version: "1.2.3", uses: 2 },
      ],
    );
    assert.ok(usage.entries.every((entry) => typeof entry.lastCallAt === "number"));
    assert.deepEqual(
      metrics.userHits("demo", "member", team).entries.map(({ kind, name, version, uses }) => ({
        kind,
        name,
        version,
        uses,
      })),
      [{ kind: "tool", name: "report-summary", version: "1.2.3", uses: 2 }],
    );
    assert.equal(typeof metrics.userHits("demo", "member", team).entries[0]?.lastCallAt, "number");
    assert.deepEqual(
      metrics.userHits("demo", "other", team).entries.map(({ kind, name, version, uses }) => ({
        kind,
        name,
        version,
        uses,
      })),
      [{ kind: "plan", name: "sample", version: "recovery", uses: 1 }],
    );
    assert.equal(typeof metrics.userHits("demo", "other", team).entries[0]?.lastCallAt, "number");
    assert.deepEqual(
      metrics.userCalls("demo", "member", team).map(({ name, calls, succeeded, failed }) => ({
        name,
        calls,
        succeeded,
        failed,
      })),
      [{ name: "sync", calls: 2, succeeded: 1, failed: 1 }],
    );
    assert.deepEqual(metrics.userCalls("demo", "other", team), []);
    assert.equal(metrics.report("demo", { kind: "plan" }).rows[0]?.version, "recovery");
    const toolHits = metrics.itemHits(
      "demo",
      { kind: "tool", name: "report-summary", version: "1.2.3" },
      team,
    );
    assert.equal(toolHits.entries[0]?.username, "member");
    assert.equal(toolHits.entries[0]?.uses, 2);
    assert.equal(typeof toolHits.entries[0]?.lastCallAt, "number");
    const planHits = metrics.itemHits(
      "demo",
      { kind: "plan", name: "sample", version: "recovery" },
      team,
    );
    assert.deepEqual(
      planHits.entries.map(({ username, uses }) => ({ username, uses })),
      [{ username: "other", uses: 1 }],
    );
  } finally {
    await metrics.close();
  }
});

test("common project plan hits keep the reserved @common name", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "anpa-common-plan-hits-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const metrics = await openToolMetrics(join(directory, "calls.sqlite"));
  try {
    const team = { usernames: new Set(["member", "other"]), directoryEnabled: false };
    metrics.record({
      tenant: "demo",
      username: "member",
      kind: "plan",
      name: "@common",
      version: "use-current-chrome",
      status: 200,
      elapsedMs: 9,
    });
    metrics.record({
      tenant: "demo",
      username: "other",
      kind: "plan",
      name: "@common",
      version: "use-current-chrome",
      status: 200,
      elapsedMs: 11,
    });
    assert.deepEqual(
      metrics.itemUsage("demo", team).entries.map(({ kind, name, version, uses }) => ({
        kind,
        name,
        version,
        uses,
      })),
      [{ kind: "plan", name: "@common", version: "use-current-chrome", uses: 2 }],
    );
    assert.deepEqual(
      metrics
        .itemHits("demo", { kind: "plan", name: "@common", version: "use-current-chrome" }, team)
        .entries.map(({ username, uses }) => ({ username, uses }))
        .sort((left, right) => left.username.localeCompare(right.username)),
      [
        { username: "member", uses: 1 },
        { username: "other", uses: 1 },
      ],
    );
    assert.deepEqual(
      metrics.userHits("demo", "member", team).entries.map(({ kind, name, version, uses }) => ({
        kind,
        name,
        version,
        uses,
      })),
      [{ kind: "plan", name: "@common", version: "use-current-chrome", uses: 1 }],
    );
    assert.equal(
      metrics.report("demo", { kind: "plan", name: "@common" }).rows[0]?.name,
      "@common",
    );
    assert.throws(
      () =>
        metrics.itemHits(
          "demo",
          { kind: "plan", name: "@other", version: "use-current-chrome" },
          team,
        ),
      /lowercase identifier/u,
    );
    const crowd = {
      usernames: new Set(Array.from({ length: 17 }, (_, index) => `caller${index + 1}`)),
      directoryEnabled: false,
    };
    for (const username of crowd.usernames) {
      metrics.record({
        tenant: "demo",
        username,
        kind: "plan",
        name: "@common",
        version: "paged-chrome",
        status: 200,
        elapsedMs: 8,
      });
    }
    const firstPage = metrics.itemHits(
      "demo",
      { kind: "plan", name: "@common", version: "paged-chrome" },
      crowd,
    );
    assert.equal(firstPage.entries.length, 16);
    assert.equal(typeof firstPage.next, "string");
    const secondPage = metrics.itemHits(
      "demo",
      { kind: "plan", name: "@common", version: "paged-chrome", after: firstPage.next },
      crowd,
    );
    assert.equal(secondPage.entries.length, 1);
    assert.equal(secondPage.next, undefined);
  } finally {
    await metrics.close();
  }
});
