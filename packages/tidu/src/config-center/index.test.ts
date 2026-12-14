import assert from "node:assert/strict";
import test from "node:test";

import { createDefaultConfiguration } from "../config/index.js";
import { PRODUCT } from "../core/index.js";
import { IN_MEMORY_DATABASE_PATH, openNodeSqliteStorage } from "../storage/index.js";
import { createConfigCenterBootstrap } from "./index.js";

test("creates a configuration-center bootstrap with isolated drafts", async () => {
  const managedConfiguration = createDefaultConfiguration("managed");
  const expertConfiguration = createDefaultConfiguration("expert");
  const bootstrap = await createConfigCenterBootstrap({
    configurationStore: {
      activateDraft: async () => {
        throw new Error("not used");
      },
      loadWorkspace: async () => ({
        active: { configuration: managedConfiguration, revision: 1, updatedAt: "test" },
        drafts: {
          managed: {
            configuration: managedConfiguration,
            mode: "managed",
            revision: 1,
            updatedAt: "test",
          },
          expert: {
            configuration: expertConfiguration,
            mode: "expert",
            revision: 1,
            updatedAt: "test",
          },
        },
      }),
      rollbackActive: async () => {
        throw new Error("not used");
      },
      saveDraft: async () => {
        throw new Error("not used");
      },
    },
    provider: "sqlite",
    schemaVersion: "2",
  });

  assert.equal(bootstrap.product.name, PRODUCT.name);
  assert.equal(bootstrap.runtime.status, "ok");
  assert.deepEqual(bootstrap.runtime.provider, {
    configured: false,
    type: null,
    model: null,
  });
  assert.equal(bootstrap.storage.provider, "sqlite");
  assert.equal(bootstrap.configuration.workspace.active.configuration.activeMode, "managed");
  assert.equal(bootstrap.configuration.workspace.drafts.expert.mode, "expert");
  assert.equal(bootstrap.configuration.editable, true);
  assert.equal(bootstrap.clients.privacy, "metadata-only");
  assert.deepEqual(
    bootstrap.clients.clients.map((client) => client.id),
    ["codex", "cursor", "openai-cli", "ollama"],
  );
});

test("exposes provider status without credentials or endpoint details", async () => {
  const configuration = createDefaultConfiguration("managed");
  const bootstrap = await createConfigCenterBootstrap(
    {
      configurationStore: {
        activateDraft: async () => {
          throw new Error("not used");
        },
        loadWorkspace: async () => ({
          active: { configuration, revision: 1, updatedAt: "test" },
          drafts: {
            managed: { configuration, mode: "managed", revision: 1, updatedAt: "test" },
            expert: {
              configuration: createDefaultConfiguration("expert"),
              mode: "expert",
              revision: 1,
              updatedAt: "test",
            },
          },
        }),
        rollbackActive: async () => {
          throw new Error("not used");
        },
        saveDraft: async () => {
          throw new Error("not used");
        },
      },
      provider: "sqlite",
      schemaVersion: "2",
    },
    { type: "openai-compatible", model: "gpt-example" },
  );

  assert.deepEqual(bootstrap.runtime.provider, {
    configured: true,
    type: "openai-compatible",
    model: "gpt-example",
  });
  assert.equal("apiKey" in bootstrap.runtime.provider, false);
  assert.equal("baseUrl" in bootstrap.runtime.provider, false);
});

test("returns the committed revision from a mutation even after another save", async () => {
  const storage = await openNodeSqliteStorage({ databasePath: IN_MEMORY_DATABASE_PATH });
  try {
    const store = storage.configurationStore;
    const initial = await store.loadWorkspace();
    const saved = await store.saveDraft({
      mode: "managed",
      expectedRevision: initial.drafts.managed.revision,
      configuration: { ...createDefaultConfiguration(), virtualModelName: "First draft" },
    });
    await store.saveDraft({
      mode: "managed",
      expectedRevision: saved.drafts.managed.revision,
      configuration: { ...createDefaultConfiguration(), virtualModelName: "Newer draft" },
    });

    const reply = await createConfigCenterBootstrap(
      storage,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      saved,
    );
    assert.deepEqual(reply.configuration.workspace.drafts.managed, saved.drafts.managed);
    await assert.rejects(
      store.activateDraft("managed", reply.configuration.workspace.drafts.managed.revision),
      {
        code: "CONFIGURATION_CONFLICT",
      },
    );
  } finally {
    storage.close();
  }
});
