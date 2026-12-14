import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAgentKernel } from "../agent/index.js";
import { createDefaultConfiguration } from "../config/index.js";
import {
  IN_MEMORY_DATABASE_PATH,
  type NodeSqliteStorageOptions,
  openNodeSqliteStorage,
  STORAGE_CONTRACT_VERSION,
  STORAGE_SCHEMA_VERSION,
} from "./index.js";
import { createSqliteTaskCapsuleStore } from "./sqlite-task-capsule-store.js";

test("rejects mistyped database paths before resolving the personal database", async () => {
  const invalidOptions = {
    path: IN_MEMORY_DATABASE_PATH,
    get databasePath(): string {
      throw new Error("An unknown storage option must be rejected before the path is read.");
    },
  } satisfies NodeSqliteStorageOptions & { path: string };
  await assert.rejects(openNodeSqliteStorage(invalidOptions), { code: "CONFIGURATION_INVALID" });
  await assert.rejects(openNodeSqliteStorage({ databasePath: "" }), {
    code: "CONFIGURATION_INVALID",
  });
});

test("initializes isolated in-memory storage", async () => {
  const storage = await openNodeSqliteStorage({
    databasePath: IN_MEMORY_DATABASE_PATH,
  });

  try {
    assert.equal(STORAGE_CONTRACT_VERSION, "1");
    assert.equal(storage.location, IN_MEMORY_DATABASE_PATH);
    assert.equal(storage.provider, "sqlite");
    assert.equal(storage.schemaVersion, STORAGE_SCHEMA_VERSION);
  } finally {
    storage.close();
  }
});

test("creates and reopens a persistent SQLite database", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-storage-"));
  const databasePath = join(temporaryDirectory, "nested", "tidu.db");

  try {
    const firstConnection = await openNodeSqliteStorage({ databasePath });
    firstConnection.close();
    assert.equal(existsSync(databasePath), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(databasePath).mode & 0o777, 0o600);
    }

    const secondConnection = await openNodeSqliteStorage({ databasePath });
    assert.equal(secondConnection.schemaVersion, STORAGE_SCHEMA_VERSION);
    secondConnection.close();
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("shares entry fields across drafts without changing the active configuration", async () => {
  const storage = await openNodeSqliteStorage({
    databasePath: IN_MEMORY_DATABASE_PATH,
  });

  try {
    const initialWorkspace = await storage.configurationStore.loadWorkspace();
    const expertDraft = initialWorkspace.drafts.expert;
    const updatedWorkspace = await storage.configurationStore.saveDraft({
      mode: "expert",
      expectedRevision: expertDraft.revision,
      configuration: {
        ...createDefaultConfiguration("expert"),
        activeProfileId: "expert-custom",
        virtualModelName: "九门专家入口",
      },
    });

    assert.equal(updatedWorkspace.active.configuration.activeMode, "managed");
    assert.equal(
      updatedWorkspace.drafts.managed.revision,
      initialWorkspace.drafts.managed.revision + 1,
    );
    assert.equal(updatedWorkspace.drafts.managed.configuration.virtualModelName, "九门专家入口");
    assert.equal(updatedWorkspace.drafts.expert.configuration.virtualModelName, "九门专家入口");

    const activatedWorkspace = await storage.configurationStore.activateDraft(
      "expert",
      updatedWorkspace.drafts.expert.revision,
    );
    assert.equal(activatedWorkspace.active.configuration.activeMode, "expert");
    assert.equal(activatedWorkspace.active.configuration.virtualModelName, "九门专家入口");

    await assert.rejects(
      storage.configurationStore.rollbackActive(initialWorkspace.active.revision),
      {
        code: "CONFIGURATION_CONFLICT",
      },
    );
    await assert.rejects(
      storage.configurationStore.rollbackActive(
        activatedWorkspace.active.revision,
        async (candidate) => {
          assert.deepEqual(candidate, initialWorkspace.active.configuration);
          return () => {
            throw new Error("simulated catalog write failure");
          };
        },
      ),
      /simulated catalog write failure/u,
    );
    assert.deepEqual(
      (await storage.configurationStore.loadWorkspace()).active,
      activatedWorkspace.active,
    );
    const rolledBackWorkspace = await storage.configurationStore.rollbackActive(
      activatedWorkspace.active.revision,
    );
    assert.equal(rolledBackWorkspace.active.configuration.activeMode, "managed");
    assert.equal(
      rolledBackWorkspace.active.configuration.virtualModelName,
      initialWorkspace.active.configuration.virtualModelName,
    );
  } finally {
    storage.close();
  }
});

test("preserves the exact user-selected capabilities when normalizing editable policies", async () => {
  const storage = await openNodeSqliteStorage({
    databasePath: IN_MEMORY_DATABASE_PATH,
  });

  try {
    const initialWorkspace = await storage.configurationStore.loadWorkspace();
    const saved = await storage.configurationStore.saveDraft({
      mode: "managed",
      expectedRevision: initialWorkspace.drafts.managed.revision,
      configuration: {
        ...createDefaultConfiguration("managed"),
        capabilityCompletion: {
          enabled: true,
          mainCapabilities: ["vision"],
          specialists: [],
          maximumSpecialists: 1,
          hostPolicies: {
            codex: {
              mainModel: { source: "official", model: "current" },
              mainCapabilities: ["reasoning"],
              specialists: [
                {
                  host: "cursor",
                  source: "official",
                  model: "auto",
                  capabilities: ["code"],
                },
              ],
              maximumSpecialists: 1,
            },
          },
        },
      },
    });

    assert.deepEqual(saved.drafts.managed.configuration.capabilityCompletion.mainCapabilities, [
      "vision",
    ]);
    assert.deepEqual(
      saved.drafts.managed.configuration.capabilityCompletion.hostPolicies?.codex?.mainCapabilities,
      ["reasoning"],
    );
    assert.deepEqual(
      saved.drafts.managed.configuration.capabilityCompletion.hostPolicies?.codex?.specialists[0]
        ?.capabilities,
      ["code"],
    );
  } finally {
    storage.close();
  }
});

test("rejects invalid drafts and stale revisions without changing persisted state", async () => {
  const storage = await openNodeSqliteStorage({
    databasePath: IN_MEMORY_DATABASE_PATH,
  });

  try {
    const initialWorkspace = await storage.configurationStore.loadWorkspace();
    await assert.rejects(
      storage.configurationStore.saveDraft({
        mode: "expert",
        expectedRevision: initialWorkspace.drafts.expert.revision,
        configuration: {
          ...createDefaultConfiguration("expert"),
          virtualModelName: " ",
        },
      }),
      { code: "CONFIGURATION_INVALID" },
    );
    await assert.rejects(
      storage.configurationStore.saveDraft({
        mode: "managed",
        expectedRevision: 999,
        configuration: createDefaultConfiguration("managed"),
      }),
      { code: "CONFIGURATION_CONFLICT" },
    );
    await assert.rejects(
      storage.configurationStore.saveDraft({
        mode: "managed",
        expectedRevision: initialWorkspace.drafts.managed.revision,
        configuration: {
          ...createDefaultConfiguration("managed"),
          capabilityCompletion: {
            enabled: true,
            mainCapabilities: ["text"],
            specialists: [],
            maximumSpecialists: 1,
            hostPolicies: {
              codex: {
                mainModel: { source: "official", model: "current" },
                mainCapabilities: ["text"],
                specialists: [
                  {
                    host: "codex",
                    source: "official",
                    model: "gpt-5.6-sol",
                    capabilities: ["code"],
                  },
                ],
                maximumSpecialists: 1,
              },
            },
          },
        },
      }),
      { code: "CONFIGURATION_INVALID" },
    );

    const unchangedWorkspace = await storage.configurationStore.loadWorkspace();
    assert.deepEqual(unchangedWorkspace, initialWorkspace);
  } finally {
    storage.close();
  }
});

test("rejects a database created by a newer schema", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-storage-newer-"));
  const databasePath = join(temporaryDirectory, "tidu.db");

  try {
    const storage = await openNodeSqliteStorage({ databasePath });
    storage.close();

    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(databasePath);
    database
      .prepare("UPDATE tidu_metadata SET value = ? WHERE key = ?")
      .run(String(Number(STORAGE_SCHEMA_VERSION) + 1), "schema_version");
    database.close();

    await assert.rejects(openNodeSqliteStorage({ databasePath }), /not supported/u);
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("upgrades an earlier schema in place without losing existing metadata", async () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "ai-tidu9-storage-upgrade-"));
  const databasePath = join(temporaryDirectory, "tidu.db");
  const storageDirectory = new URL("../../storage/", import.meta.url);

  try {
    const { DatabaseSync } = await import("node:sqlite");
    const earlierDatabase = new DatabaseSync(databasePath);
    for (const migrationFile of [
      "migrations/0001-initialize-metadata.sql",
      "migrations/0002-isolate-configuration-drafts.sql",
      "migrations/0003-add-task-capsules.sql",
    ]) {
      earlierDatabase.exec(readFileSync(new URL(migrationFile, storageDirectory), "utf8"));
    }
    earlierDatabase
      .prepare("INSERT INTO tidu_metadata (key, value) VALUES (?, ?)")
      .run("upgrade_marker", "preserved");
    earlierDatabase.close();

    const upgradedStorage = await openNodeSqliteStorage({ databasePath });
    assert.equal(upgradedStorage.schemaVersion, STORAGE_SCHEMA_VERSION);
    upgradedStorage.close();

    const verifiedDatabase = new DatabaseSync(databasePath);
    const marker = verifiedDatabase
      .prepare("SELECT value FROM tidu_metadata WHERE key = ?")
      .get("upgrade_marker") as { value: string };
    const historyTable = verifiedDatabase
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("tidu_configuration_history");
    assert.equal(marker.value, "preserved");
    assert.notEqual(historyTable, undefined);
    verifiedDatabase.close();
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
});

test("filters enterprise task owners in SQLite before applying the result limit", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(IN_MEMORY_DATABASE_PATH);
  const owner = { identityId: "employee-one", scopeId: "scope-one" };
  const otherOwner = { identityId: "employee-two", scopeId: "scope-two" };
  try {
    for (const migration of ["0001-initialize-metadata.sql", "0003-add-task-capsules.sql"]) {
      database.exec(
        readFileSync(new URL(`../../storage/migrations/${migration}`, import.meta.url), "utf8"),
      );
    }
    const store = createSqliteTaskCapsuleStore(database);
    const kernel = createAgentKernel({
      store,
      planner: {
        understand: async (task) => ({
          objective: task.goal.objective,
          acceptanceCriteria: [],
          constraints: [],
          assumptions: [],
          requiredCapabilities: [],
        }),
        plan: async () => ({
          revision: 1,
          steps: [{ id: "prepare", title: "Prepare", kind: "reason" }],
        }),
      },
      worker: { execute: async () => ({ summary: "Done" }) },
    });
    const owned = await kernel.createTask({ goal: "Plan employee work", enterpriseOwner: owner });
    const other = await kernel.createTask({
      goal: "Plan separate work",
      enterpriseOwner: otherOwner,
    });
    database
      .prepare("UPDATE tidu_task_capsules SET updated_at = ? WHERE task_id = ?")
      .run("2000-01-01T00:00:00.000Z", owned.task.taskId);
    assert.deepEqual(
      (await kernel.listTasks(1)).map((task) => task.taskId),
      [other.task.taskId],
    );
    assert.deepEqual(
      (await kernel.listTasks(1, owner)).map((task) => task.taskId),
      [owned.task.taskId],
    );
  } finally {
    database.close();
  }
});
