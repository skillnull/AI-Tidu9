import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  createDesktopCatalog,
  desktopCatalogTables,
  isCatalogOperation,
  parseDesktopCapabilityIndex,
} from "./desktop/catalog.js";
import { capability } from "./desktop/recipe.js";
import { digest, NativeRequestError } from "./plan.js";
import { sqlServerDDL, sqlServerStatement } from "./sqlserver.js";
import type { Actor, NativeSqlSession, NativeSqlStore } from "./storage.js";

const owner = { tenant: "team-a", user: "author", role: "owner" } as const;
const member = { ...owner, user: "recipient" };
const reviewer = { ...owner, user: "review-a", role: "reviewer" } as const;
const maintainer = { ...owner, user: "publisher", role: "maintainer" } as const;
const proposal = {
  capability,
  version: "1.0.0",
  actions: ["AXPress", "AXIncrement"],
  proof: digest("private-evidence"),
  consent: true,
};
const approval = { decision: "approved", evidenceRef: "independent-check" };

async function setup(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "anpa-catalog-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { run } = createDesktopCatalog(root);
  const reviewers = [owner.user, reviewer.user, "review-b"];
  const submit = async (input = proposal) => {
    const result = await run("capability-submit", owner, input, reviewers);
    assert.ok("id" in result && typeof result.id === "string");
    assert.match(result.id, /^[a-f0-9]{64}$/u);
    return { id: result.id };
  };
  const list = async (actor: Actor = member) =>
    createDesktopCatalog(root).run("capability-catalog", actor, {});
  return { root, run, reviewers, submit, list };
}

// Store serialized JSON between calls and commit a copy only after the transaction succeeds.
function sqlFixture() {
  const rows = new Map<string, string>();
  let pending = Promise.resolve();
  const session = (records: Map<string, string>, locked: boolean): NativeSqlSession => ({
    async read(statement, [tenant] = []) {
      assert.ok(typeof tenant === "string");
      assert.equal(
        statement,
        `SELECT payload FROM anpa_desktop_catalog WHERE tenant=?${locked ? " FOR UPDATE" : ""}`,
      );
      if (locked) assert.match(sqlServerStatement(statement), /WITH \(UPDLOCK,HOLDLOCK\)/u);
      const payload = records.get(tenant);
      return payload === undefined ? [] : [{ payload: JSON.parse(payload) }];
    },
    async write(statement, values = []) {
      assert.ok(locked);
      const insert = statement.startsWith("INSERT INTO anpa_desktop_catalog(tenant,payload)");
      const [tenant, payload] = insert ? values : [...values].reverse();
      assert.ok(typeof tenant === "string");
      assert.ok(typeof payload === "string");
      if (insert && records.has(tenant)) {
        assert.match(statement, /ON DUPLICATE KEY UPDATE tenant=tenant$/u);
        assert.match(sqlServerStatement(statement), /2601,2627/u);
        return 0;
      }
      if (!insert) {
        assert.equal(statement, "UPDATE anpa_desktop_catalog SET payload=? WHERE tenant=?");
        assert.ok(records.has(tenant));
      }
      records.set(tenant, payload);
      return 1;
    },
  });
  const store: NativeSqlStore = {
    ...session(rows, false),
    sqlServer: false,
    importOnce: async () => assert.fail("Import is per tenant, never a global migration."),
    transaction(operation) {
      const result = pending.then(async () => {
        const working = new Map(rows);
        const value = await operation(session(working, true));
        for (const [tenant, payload] of working) rows.set(tenant, payload);
        return value;
      });
      pending = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
  return { store, rows };
}

test("desktop releases reach every member of the tenant only after independent review and publication", async (context) => {
  const { root, run, submit, list } = await setup(context);
  const entry = await submit();
  assert.deepEqual(await list(), { capabilities: [] });
  assert.deepEqual(await run("capability-next", reviewer, {}), {
    ...entry,
    status: "pending_review",
  });
  const inspected = await run("capability-inspect", reviewer, entry);
  assert.ok(inspected && typeof inspected === "object" && "submittedAt" in inspected);
  assert.equal(typeof inspected.submittedAt, "number");
  assert.deepEqual(inspected, {
    ...entry,
    capability,
    version: proposal.version,
    actions: ["AXIncrement", "AXPress"],
    proof: proposal.proof,
    submitter: owner.user,
    reviewerId: reviewer.user,
    status: "pending_review",
    submittedAt: inspected.submittedAt,
  });
  await assert.rejects(run("capability-publish", maintainer, entry), { status: 409 });
  await assert.rejects(run("capability-retire", maintainer, entry), { status: 409 });
  const decision = { ...entry, ...approval };
  assert.deepEqual(await run("capability-review", reviewer, decision), {
    ...entry,
    status: "approved",
  });
  assert.deepEqual(await list(), { capabilities: [] });
  for (const user of [owner.user, reviewer.user]) {
    await assert.rejects(run("capability-publish", { ...maintainer, user }, entry), {
      status: 403,
    });
  }
  for (const attempt of [1, 2]) {
    assert.deepEqual(
      await run("capability-publish", maintainer, entry),
      { ...entry, status: "published" },
      `publish attempt ${attempt}`,
    );
  }
  const published = {
    capabilities: [
      { ...entry, capability, version: proposal.version, actions: ["AXIncrement", "AXPress"] },
    ],
  };
  assert.deepEqual(await list(), published);
  assert.deepEqual(await list(owner), published);
  const index = await run("capability-index", member, {});
  const body = {
    format: "anpa",
    schemaVersion: 1,
    kind: "capability-catalog",
    tenant: owner.tenant,
    ...published,
  };
  assert.deepEqual(index, { ...body, sha256: digest(JSON.stringify(body)) });
  assert.deepEqual(parseDesktopCapabilityIndex(index), index);
  assert.throws(() => parseDesktopCapabilityIndex({ ...index, tenant: "team-b" }), /digest/u);
  await assert.rejects(run("capability-index", reviewer, {}), { status: 403 });
  await assert.rejects(run("capability-index", member, { tenant: "team-b" }), { status: 400 });
  const [release] = published.capabilities;
  assert.ok(release);
  for (const extra of [
    { proof: proposal.proof },
    { reviewerId: reviewer.user },
    { application: "org.example.app" },
    { executable: "/path" },
    { capability: "other" },
    { actions: ["AXPrivate.Name"] },
    { actions: ["AXPress", "AXPress"] },
    { id: "invalid" },
    { version: "invalid" },
  ]) {
    const forged = { ...body, capabilities: [{ ...release, ...extra }] };
    assert.throws(() =>
      parseDesktopCapabilityIndex({ ...forged, sha256: digest(JSON.stringify(forged)) }),
    );
  }
  assert.deepEqual(await list({ ...member, tenant: "team-b" }), { capabilities: [] });
  await assert.rejects(run("capability-inspect", { ...reviewer, tenant: "team-b" }, entry), {
    status: 404,
  });
  await assert.rejects(run("capability-retire", { ...maintainer, tenant: "team-b" }, entry), {
    status: 404,
  });
  assert.deepEqual(await run("capability-retire", maintainer, entry), {
    ...entry,
    status: "retired",
  });
  assert.deepEqual(await list(), { capabilities: [] });
  await assert.rejects(run("capability-publish", maintainer, entry), { status: 409 });
  await assert.rejects(submit({ ...proposal, proof: digest("different") }), { status: 409 });
  const [file] = await readdir(root);
  assert.ok(file);
  assert.equal((await stat(join(root, file))).mode & 0o777, 0o600);
});

test("a member cannot self-approve, override a rejection or assign a reviewer", async (context) => {
  const { run, reviewers, submit, list } = await setup(context);
  assert.ok(isCatalogOperation("capability-submit"));
  assert.equal(isCatalogOperation("constructor"), false);
  await assert.rejects(run("capability-submit", owner, proposal, [owner.user]), { status: 403 });
  await assert.rejects(run("capability-submit", reviewer, proposal, reviewers), { status: 403 });
  const entry = await submit();
  const decision = { ...entry, ...approval };
  await assert.rejects(run("capability-review", owner, decision), { status: 403 });
  await assert.rejects(run("capability-inspect", member, entry), { status: 403 });
  for (const user of [owner.user, "review-b"]) {
    await assert.rejects(run("capability-review", { ...reviewer, user }, decision), {
      status: 404,
    });
    await assert.rejects(run("capability-inspect", { ...reviewer, user }, entry), { status: 404 });
  }
  for (const evidenceRef of [undefined, "../path", proposal.proof]) {
    await assert.rejects(run("capability-review", reviewer, { ...decision, evidenceRef }), {
      status: 400,
    });
  }
  const rejection = { ...decision, decision: "rejected" };
  assert.deepEqual(await run("capability-review", reviewer, rejection), {
    ...entry,
    status: "rejected",
  });
  await assert.rejects(run("capability-review", reviewer, decision), { status: 409 });
  await assert.rejects(run("capability-publish", maintainer, entry), { status: 409 });
  assert.deepEqual(await list(), { capabilities: [] });
});

test("the catalog rejects private context, executables, malformed actions and missing consent", async (context) => {
  const { root, run, reviewers } = await setup(context);
  for (const input of [
    { application: "org.example.client" },
    { example: { control: "customer" } },
    { executable: "/path" },
    { reviewerId: reviewer.user },
    { tenant: "another" },
    { capability: "desktop.private" },
    { version: "../1.0.0" },
    { proof: "not-an-evidence-digest" },
    { actions: [] },
    { actions: Array(13).fill("AXPress") },
    ...[
      null,
      0,
      "press",
      "AX../../work",
      "AXPress;run",
      "AXorg.example",
      "AXPress\n",
      "AXPress Owner",
      "AXPress123",
      `AX${"Name".repeat(12)}`,
    ].map((value) => ({ actions: [value] })),
  ]) {
    await assert.rejects(run("capability-submit", owner, { ...proposal, ...input }, reviewers), {
      status: 400,
    });
  }
  for (const consent of [false, undefined, "true"]) {
    await assert.rejects(run("capability-submit", owner, { ...proposal, consent }, reviewers), {
      status: 403,
    });
  }
  await assert.rejects(run("capability-catalog", member, { tenant: "another" }), { status: 400 });
  assert.deepEqual(await readdir(root), []);
});

test("concurrent writers cannot replace a release or lose a proposal", async (context) => {
  const { run, submit, list } = await setup(context);
  const [first, duplicate, alternate] = await Promise.all([
    submit(),
    submit({ ...proposal, actions: ["AXIncrement", "AXPress", "AXPress"] }),
    submit({ ...proposal, actions: ["AXShowMenu", "AXIncrement"] }),
  ]);
  assert.deepEqual(first, duplicate);
  assert.notEqual(first.id, alternate.id);
  await Promise.all(
    [first, alternate].map((entry) =>
      run("capability-review", reviewer, { ...entry, ...approval }),
    ),
  );
  const releases = await Promise.allSettled(
    [first, alternate].map((entry) => run("capability-publish", maintainer, entry)),
  );
  assert.equal(releases.filter(({ status }) => status === "fulfilled").length, 1);
  const failure = releases.find((result) => result.status === "rejected");
  assert.equal(failure?.reason.status, 409);
  const catalog = await list();
  assert.ok(
    "capabilities" in catalog &&
      Array.isArray(catalog.capabilities) &&
      catalog.capabilities.length === 1,
  );
});

test("different actions extend one version and a retired action can return in a later patch", async (context) => {
  const { run, submit, list } = await setup(context);
  const publish = async (actions: string[], version = proposal.version) => {
    const entry = await submit({ ...proposal, version, actions });
    await run("capability-review", reviewer, { ...entry, ...approval });
    await run("capability-publish", maintainer, entry);
    return { ...entry, capability, actions, version };
  };
  const [press, menu] = await Promise.all([publish(["AXPress"]), publish(["AXShowMenu"])]);
  const initial = await list();
  assert.ok("capabilities" in initial);
  assert.deepEqual(new Set(initial.capabilities), new Set([press, menu]));
  await run("capability-retire", maintainer, { id: press.id });
  assert.deepEqual(await list(), { capabilities: [menu] });
  await assert.rejects(submit({ ...proposal, actions: ["AXPress", "AXIncrement"] }), {
    status: 409,
  });
  const newer = await publish(["AXPress"], "1.0.1");
  assert.deepEqual(await list(), { capabilities: [menu, newer] });
});

test("desktop dashboard pages include every status and expose actions only for active releases", async (context) => {
  const { root, run, submit } = await setup(context);
  const catalog = createDesktopCatalog(root);
  const submitted = [];
  for (let index = 0; index < 18; index++) {
    submitted.push(await submit({ ...proposal, version: `1.0.${index}` }));
  }
  const [published, retired, rejected] = submitted;
  assert.ok(published && retired && rejected);
  for (const entry of [published, retired]) {
    await run("capability-review", reviewer, { ...entry, ...approval });
    await run("capability-publish", maintainer, entry);
  }
  await run("capability-retire", maintainer, retired);
  await run("capability-review", reviewer, { ...rejected, ...approval, decision: "rejected" });

  const first = await catalog.dashboardPage(owner.tenant);
  assert.equal(first.entries.length, 16);
  assert.equal(first.next, first.entries.at(-1)?.id);
  const next = await catalog.dashboardPage(owner.tenant, first.next);
  assert.equal(next.next, undefined);
  const entries = [...first.entries, ...next.entries];
  assert.deepEqual(
    entries.map(({ id }) => id),
    submitted.map(({ id }) => id).sort(),
  );
  const publishedView = entries.find(({ id }) => id === published.id);
  assert.equal(typeof publishedView?.submittedAt, "number");
  assert.deepEqual(publishedView, {
    ...published,
    capability,
    version: "1.0.0",
    status: "published",
    actions: ["AXIncrement", "AXPress"],
    submittedAt: publishedView?.submittedAt,
  });
  assert.equal(entries.find(({ id }) => id === retired.id)?.status, "retired");
  assert.equal(entries.find(({ id }) => id === rejected.id)?.status, "rejected");
  assert.equal(entries.filter((entry) => "actions" in entry).length, 1);
  assert.doesNotMatch(JSON.stringify(entries), /proof|evidenceRef|submitter|reviewerId/u);
  assert.deepEqual(await catalog.dashboardPage("team-b", first.next), { entries: [] });
  await assert.rejects(catalog.dashboardPage(owner.tenant, { id: first.next }), { status: 400 });
});

test("SQL catalog transactions serialize conflicting releases and exclude retired bindings", async () => {
  const [table] = desktopCatalogTables;
  assert.match(sqlServerDDL(table), /payload NVARCHAR\(MAX\) NOT NULL/u);
  const { store, rows } = sqlFixture();
  const { run } = createDesktopCatalog(store);
  const index = async (actor: Actor = member) =>
    parseDesktopCapabilityIndex(
      await createDesktopCatalog(store).run("capability-index", actor, {}),
    );
  assert.deepEqual((await index()).capabilities, []);
  await assert.rejects(run("capability-submit", owner, proposal, []), { status: 403 });
  assert.equal(rows.size, 0);
  const submit = async (proof: string) => {
    const entry = await run("capability-submit", owner, { ...proposal, proof }, [reviewer.user]);
    assert.ok("id" in entry);
    return { id: entry.id };
  };
  const [first, duplicate, second] = await Promise.all([
    submit(proposal.proof),
    submit(proposal.proof),
    submit(digest("another")),
  ]);
  assert.deepEqual(first, duplicate);
  assert.notDeepEqual(first, second);
  assert.equal(rows.size, 1);
  await assert.rejects(run("capability-inspect", member, first), { status: 403 });
  await assert.rejects(run("capability-inspect", { ...reviewer, tenant: "other" }, first), {
    status: 404,
  });
  await Promise.all(
    [first, second].map((entry) => run("capability-review", reviewer, { ...entry, ...approval })),
  );
  assert.deepEqual((await index()).capabilities, []);
  const result = await Promise.allSettled(
    [first, second].map((entry) => run("capability-publish", maintainer, entry)),
  );
  assert.equal(result.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(result.find((item) => item.status === "rejected")?.reason.status, 409);
  const { capabilities } = await index();
  assert.equal(capabilities.length, 1);
  assert.deepEqual(await run("capability-catalog", member, {}), { capabilities });
  assert.deepEqual((await index({ ...member, tenant: "other" })).capabilities, []);
  const [release] = capabilities;
  assert.ok(release);
  await run("capability-retire", maintainer, { id: release.id });
  assert.deepEqual((await index()).capabilities, []);
  await assert.rejects(submit(digest("again")), { status: 409 });
});

test("legacy import is explicit, tenant-scoped, one-time and preserves all decisions", async (context) => {
  const { root, submit, run } = await setup(context);
  const { store, rows } = sqlFixture();
  const sql = createDesktopCatalog(store, root);
  const migrate = (actor: Actor = maintainer) => sql.run("capability-import", actor, {});
  await assert.rejects(migrate(owner), { status: 403 });
  await assert.rejects(migrate(), { status: 404 });
  await assert.rejects(createDesktopCatalog(store).run("capability-import", maintainer, {}), {
    status: 404,
  });
  await assert.rejects(run("capability-import", maintainer, {}), { status: 404 });
  await assert.rejects(sql.run("capability-import", maintainer, { directory: "private" }), {
    status: 400,
  });
  const retired = await submit();
  const active = await submit({ ...proposal, version: "1.0.1" });
  const pending = await submit({ ...proposal, version: "1.0.2" });
  for (const entry of [retired, active]) {
    await run("capability-review", reviewer, { ...entry, ...approval });
    await run("capability-publish", maintainer, entry);
  }
  await run("capability-retire", maintainer, retired);
  await assert.rejects(migrate({ ...maintainer, tenant: "other" }), { status: 404 });
  assert.deepEqual(await sql.run("capability-catalog", member, {}), { capabilities: [] });
  const file = join(root, `${digest(owner.tenant)}.json`);
  const original = await readFile(file, "utf8");
  await writeFile(file, original.replace("AXPress", "AXShowMenu"));
  await assert.rejects(migrate(), { status: 503 });
  await writeFile(file, original);
  assert.equal(rows.size, 0);
  const { store: occupied, rows: occupiedRows } = sqlFixture();
  const empty = JSON.stringify({ schemaVersion: 1, entries: [] });
  occupiedRows.set(owner.tenant, empty);
  await assert.rejects(
    createDesktopCatalog(occupied, root).run("capability-import", maintainer, {}),
    {
      status: 409,
    },
  );
  assert.equal(occupiedRows.get(owner.tenant), empty);
  const results = await Promise.allSettled([migrate(), migrate()]);
  assert.deepEqual(results.find((item) => item.status === "fulfilled")?.value, {
    imported: true,
    count: 3,
  });
  assert.equal(results.find((item) => item.status === "rejected")?.reason.status, 409);
  assert.equal(rows.size, 1);
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual(
    await sql.run("capability-index", member, {}),
    await run("capability-index", member, {}),
  );
  for (const entry of [retired, active, pending]) {
    assert.deepEqual(
      await sql.run("capability-inspect", reviewer, entry),
      await run("capability-inspect", reviewer, entry),
    );
  }
  await assert.rejects(sql.run("capability-publish", maintainer, retired), { status: 409 });
  await sql.run("capability-retire", maintainer, active);
  await assert.rejects(migrate(), { status: 409 });
  assert.deepEqual(await sql.run("capability-catalog", member, {}), { capabilities: [] });
});

test("SQL errors, invalid payloads and quotas never fall back to a configured file catalog", async (context) => {
  const { root, submit, run } = await setup(context);
  const entry = await submit();
  await run("capability-review", reviewer, { ...entry, ...approval });
  await run("capability-publish", maintainer, entry);
  const { store, rows } = sqlFixture();
  const sql = createDesktopCatalog(store, root);
  for (const data of [
    "null",
    "invalid",
    JSON.stringify({ schemaVersion: 1, entries: [], context: "hidden" }),
    JSON.stringify({ schemaVersion: 1, entries: Array(257).fill({}) }),
    JSON.stringify({ schemaVersion: 1, entries: ["a".repeat(1_048_576)] }),
  ]) {
    rows.set(member.tenant, data);
    await assert.rejects(sql.run("capability-catalog", member, {}), { status: 503 });
    await assert.rejects(sql.run("capability-index", member, {}), { status: 503 });
    await assert.rejects(sql.run("capability-retire", maintainer, entry), { status: 503 });
    assert.equal(rows.get(member.tenant), data);
  }
  store.read = async () => {
    throw new Error("offline");
  };
  store.transaction = async () => {
    throw new NativeRequestError(507, "quota");
  };
  await assert.rejects(sql.run("capability-catalog", member, {}), { status: 503 });
  await assert.rejects(sql.run("capability-retire", maintainer, entry), { status: 507 });
  const legacy = parseDesktopCapabilityIndex(await run("capability-index", member, {}));
  assert.equal(legacy.capabilities.length, 1);
});

test("catalog fails closed on untrusted directories, links and altered evidence", {
  skip: process.platform === "win32",
}, async (context) => {
  const { root, submit, list } = await setup(context);
  assert.throws(() => createDesktopCatalog("relative"));
  const link = join(root, "link");
  await symlink(root, link, "dir");
  await assert.rejects(createDesktopCatalog(link).run("capability-catalog", owner, {}), {
    status: 503,
  });
  await chmod(root, 0o755);
  await assert.rejects(submit(), { status: 503 });
  await chmod(root, 0o700);
  await submit();
  const name = (await readdir(root)).find((value) => value.endsWith(".json"));
  assert.ok(name);
  const file = join(root, name);
  const original = await readFile(file, "utf8");
  await writeFile(file, original.replace("AXPress", "AXShowMenu"));
  await assert.rejects(list(), { status: 503 });
  await writeFile(file, original.replace('"submitter"', '"publishedBy":"publisher","submitter"'));
  await assert.rejects(list(), { status: 503 });
});
