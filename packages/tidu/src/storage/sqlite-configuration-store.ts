import type { DatabaseSync } from "node:sqlite";

import {
  type CapabilitySpecialistConfiguration,
  type ConfigurationMode,
  createDefaultConfiguration,
  DEFAULT_VIRTUAL_MODEL_ID,
  type ExpertServiceConfiguration,
  MODEL_ROUTING_CAPABILITIES,
  type TiduConfiguration,
  validateConfiguration,
} from "../config/index.js";
import { TiduError } from "../core/index.js";
import type {
  ActiveConfiguration,
  ConfigurationDraft,
  ConfigurationStore,
  ConfigurationWorkspace,
  SaveConfigurationDraftInput,
} from "./types.js";

const normalizeCapabilities = (capabilities: readonly string[]): string[] => [
  ...new Set(capabilities.map((capability) => capability.trim()).filter(Boolean)),
];

const normalizeSpecialists = (
  specialists: readonly CapabilitySpecialistConfiguration[],
): CapabilitySpecialistConfiguration[] =>
  specialists.map((specialist) => ({
    host: specialist.host,
    source: specialist.source,
    model: specialist.model.trim(),
    capabilities: normalizeCapabilities(specialist.capabilities),
    inputCostPerMillionTokens: specialist.inputCostPerMillionTokens ?? null,
    outputCostPerMillionTokens: specialist.outputCostPerMillionTokens ?? null,
  }));

interface ConfigurationRow {
  /** Stored configuration mode. */
  mode: ConfigurationMode;
  /** Stored JSON payload. */
  payload_json: string;
  /** Stored revision. */
  revision: number;
  /** Stored ISO update timestamp. */
  updated_at: string;
}

interface ExpertDraftPayload {
  /** Settings that exist only in expert mode. */
  expertServices: ExpertServiceConfiguration;
}

const normalizeConfiguration = (configuration: TiduConfiguration): TiduConfiguration => ({
  ...configuration,
  activeProfileId:
    configuration.activeProfileId.trim() === "managed-default"
      ? DEFAULT_VIRTUAL_MODEL_ID
      : configuration.activeProfileId.trim(),
  virtualModelName: configuration.virtualModelName.trim(),
  modelSelection: {
    source: configuration.modelSelection?.source ?? "official",
    model: configuration.modelSelection?.model.trim() || "current",
  },
  capabilityCompletion: {
    enabled: configuration.capabilityCompletion?.enabled ?? false,
    mainCapabilities: normalizeCapabilities(
      configuration.capabilityCompletion?.mainCapabilities ?? MODEL_ROUTING_CAPABILITIES,
    ),
    specialists: normalizeSpecialists(configuration.capabilityCompletion?.specialists ?? []),
    maximumSpecialists: configuration.capabilityCompletion?.maximumSpecialists ?? 2,
    hostPolicies: Object.fromEntries(
      Object.entries(configuration.capabilityCompletion?.hostPolicies ?? {}).map(
        ([host, policy]) => [
          host,
          {
            mainModel: {
              source: policy.mainModel.source,
              model: policy.mainModel.model.trim(),
            },
            mainCapabilities: normalizeCapabilities(policy.mainCapabilities),
            specialists: normalizeSpecialists(policy.specialists),
            maximumSpecialists: policy.maximumSpecialists,
          },
        ],
      ),
    ),
  },
  ...(configuration.expertServices
    ? {
        expertServices: {
          ...configuration.expertServices,
          host: configuration.expertServices.host.trim(),
        },
      }
    : {}),
});

const assertValidConfiguration = (
  configuration: TiduConfiguration,
  expectedMode: ConfigurationMode,
): TiduConfiguration => {
  const normalizedConfiguration = normalizeConfiguration(configuration);
  const validation = validateConfiguration(normalizedConfiguration, expectedMode);
  if (!validation.valid) {
    throw new TiduError("CONFIGURATION_INVALID", "Configuration validation failed.", {
      details: { issues: validation.issues },
    });
  }
  return normalizedConfiguration;
};

const parseActiveConfiguration = (
  payload: string,
  expectedMode: ConfigurationMode,
): TiduConfiguration => {
  const configuration = JSON.parse(payload) as TiduConfiguration;
  return assertValidConfiguration(configuration, expectedMode);
};

const readSharedConfiguration = (row: ConfigurationRow): TiduConfiguration => {
  const storedConfiguration = JSON.parse(row.payload_json) as Partial<TiduConfiguration>;
  const sharedConfiguration: TiduConfiguration = {
    schemaVersion: "1",
    activeMode: "managed",
    activeProfileId: storedConfiguration.activeProfileId ?? DEFAULT_VIRTUAL_MODEL_ID,
    virtualModelName: storedConfiguration.virtualModelName ?? "九门赛博提督",
    modelSelection: storedConfiguration.modelSelection ?? {
      source: "official",
      model: "current",
    },
    capabilityCompletion:
      storedConfiguration.capabilityCompletion ??
      createDefaultConfiguration("managed").capabilityCompletion,
  };
  return assertValidConfiguration(sharedConfiguration, "managed");
};

const readExpertServices = (row: ConfigurationRow): ExpertServiceConfiguration => {
  const storedPayload = JSON.parse(row.payload_json) as Partial<
    TiduConfiguration & ExpertDraftPayload
  >;
  const defaultExpertServices = createDefaultConfiguration("expert").expertServices;
  if (storedPayload.expertServices !== undefined) {
    return storedPayload.expertServices;
  }
  if (defaultExpertServices === undefined) {
    throw new TiduError("INTERNAL_ERROR", "Expert service defaults are unavailable.");
  }
  return defaultExpertServices;
};

const createDraft = (
  mode: ConfigurationMode,
  row: ConfigurationRow,
  sharedConfiguration: TiduConfiguration,
  expertServices: ExpertServiceConfiguration,
): ConfigurationDraft => ({
  mode,
  revision: row.revision,
  configuration: assertValidConfiguration(
    {
      ...sharedConfiguration,
      activeMode: mode,
      ...(mode === "expert" ? { expertServices } : {}),
    },
    mode,
  ),
  updatedAt: row.updated_at,
});

const toActiveConfiguration = (row: ConfigurationRow): ActiveConfiguration => ({
  revision: row.revision,
  configuration: parseActiveConfiguration(row.payload_json, row.mode),
  updatedAt: row.updated_at,
});

const throwRevisionConflict = (): never => {
  throw new TiduError(
    "CONFIGURATION_CONFLICT",
    "Configuration changed after it was loaded. Refresh before retrying.",
  );
};

export const createSqliteConfigurationStore = (database: DatabaseSync): ConfigurationStore => {
  const transact = <Result>(write: boolean, operation: () => Result): Result => {
    database.exec(write ? "BEGIN IMMEDIATE;" : "BEGIN;");
    try {
      const result = operation();
      database.exec("COMMIT;");
      return result;
    } catch (error) {
      database.exec("ROLLBACK;");
      throw error;
    }
  };

  const initialize = (): void => {
    const insertDraft = database.prepare(`
      INSERT OR IGNORE INTO tidu_configuration_drafts
        (mode, revision, payload_json, updated_at)
      VALUES (?, 1, ?, ?)
    `);
    const insertActive = database.prepare(`
      INSERT OR IGNORE INTO tidu_active_configuration
        (singleton, mode, revision, payload_json, updated_at)
      VALUES (1, ?, 1, ?, ?)
    `);
    const initializedAt = new Date().toISOString();
    const managedConfiguration = createDefaultConfiguration("managed");
    const expertConfiguration = createDefaultConfiguration("expert");

    transact(true, () => {
      insertDraft.run("managed", JSON.stringify(managedConfiguration), initializedAt);
      insertDraft.run(
        "expert",
        JSON.stringify({ expertServices: expertConfiguration.expertServices }),
        initializedAt,
      );
      insertActive.run("managed", JSON.stringify(managedConfiguration), initializedAt);
    });
  };

  const loadDraftRows = (): Record<ConfigurationMode, ConfigurationRow> => {
    const rows = database
      .prepare(
        "SELECT mode, revision, payload_json, updated_at FROM tidu_configuration_drafts ORDER BY mode",
      )
      .all() as unknown as ConfigurationRow[];
    const drafts = Object.fromEntries(rows.map((row) => [row.mode, row])) as Partial<
      Record<ConfigurationMode, ConfigurationRow>
    >;
    if (drafts.managed === undefined || drafts.expert === undefined) {
      throw new TiduError("INTERNAL_ERROR", "Configuration storage is incomplete.");
    }
    return { managed: drafts.managed, expert: drafts.expert };
  };

  const readWorkspace = (): ConfigurationWorkspace => {
    const draftRows = loadDraftRows();
    const activeRow = database
      .prepare(`
        SELECT mode, revision, payload_json, updated_at
        FROM tidu_active_configuration
        WHERE singleton = 1
      `)
      .get() as ConfigurationRow | undefined;
    if (activeRow === undefined) {
      throw new TiduError("INTERNAL_ERROR", "Configuration storage is incomplete.");
    }
    const sharedConfiguration = readSharedConfiguration(draftRows.managed);
    const expertServices = readExpertServices(draftRows.expert);
    return {
      active: toActiveConfiguration(activeRow),
      drafts: {
        managed: createDraft("managed", draftRows.managed, sharedConfiguration, expertServices),
        expert: createDraft("expert", draftRows.expert, sharedConfiguration, expertServices),
      },
    };
  };

  const loadWorkspace = async (): Promise<ConfigurationWorkspace> => transact(false, readWorkspace);

  const saveDraft = async (input: SaveConfigurationDraftInput): Promise<ConfigurationWorkspace> => {
    const configuration = assertValidConfiguration(input.configuration, input.mode);
    const sharedPayload: TiduConfiguration = {
      schemaVersion: configuration.schemaVersion,
      activeMode: "managed",
      activeProfileId: configuration.activeProfileId,
      virtualModelName: configuration.virtualModelName,
      modelSelection: configuration.modelSelection,
      capabilityCompletion: configuration.capabilityCompletion,
    };
    return transact(true, () => {
      const draftRows = loadDraftRows();
      if (draftRows[input.mode].revision !== input.expectedRevision) {
        throwRevisionConflict();
      }
      const updatedAt = new Date().toISOString();
      const expertPayload: ExpertDraftPayload = {
        expertServices: configuration.expertServices ?? readExpertServices(draftRows.expert),
      };
      database
        .prepare(`
          UPDATE tidu_configuration_drafts
          SET revision = revision + 1, payload_json = ?, updated_at = ?
          WHERE mode = 'managed'
        `)
        .run(JSON.stringify(sharedPayload), updatedAt);
      database
        .prepare(`
          UPDATE tidu_configuration_drafts
          SET revision = revision + 1, payload_json = ?, updated_at = ?
          WHERE mode = 'expert'
        `)
        .run(JSON.stringify(expertPayload), updatedAt);
      return readWorkspace();
    });
  };

  const activateDraft = async (
    mode: ConfigurationMode,
    expectedDraftRevision: number,
    expectedActiveRevision?: number,
  ): Promise<ConfigurationWorkspace> =>
    transact(true, () => {
      const workspace = readWorkspace();
      const draft = workspace.drafts[mode];
      if (
        draft.revision !== expectedDraftRevision ||
        (expectedActiveRevision !== undefined &&
          workspace.active.revision !== expectedActiveRevision)
      ) {
        throwRevisionConflict();
      }
      const activatedAt = new Date().toISOString();
      database
        .prepare(`
        INSERT INTO tidu_configuration_history
          (mode, revision, payload_json, activated_at)
        SELECT mode, revision, payload_json, updated_at
        FROM tidu_active_configuration
        WHERE singleton = 1
      `)
        .run();
      database
        .prepare(`
        UPDATE tidu_active_configuration
        SET mode = ?, revision = revision + 1, payload_json = ?, updated_at = ?
        WHERE singleton = 1
      `)
        .run(mode, JSON.stringify(draft.configuration), activatedAt);
      return readWorkspace();
    });

  const readPreviousActive = () => {
    const row = database
      .prepare(`
          SELECT history_id, mode, revision, payload_json, activated_at AS updated_at
          FROM tidu_configuration_history
          ORDER BY history_id DESC
          LIMIT 1
        `)
      .get() as (ConfigurationRow & { history_id: number }) | undefined;
    if (row === undefined) {
      throw new TiduError("CONFIGURATION_CONFLICT", "No known-good configuration is available.");
    }
    return { row, configuration: parseActiveConfiguration(row.payload_json, row.mode) };
  };

  const rollbackActive: ConfigurationStore["rollbackActive"] = async (
    expectedActiveRevision,
    prepareRestore,
  ) => {
    const readMatchingRevision = (expected?: number): number => {
      const active = database
        .prepare("SELECT revision FROM tidu_active_configuration WHERE singleton = 1")
        .get();
      const revision = active?.revision;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision)) {
        throw new TiduError("INTERNAL_ERROR", "Configuration storage is incomplete.");
      }
      if (expected !== undefined && revision !== expected) {
        throwRevisionConflict();
      }
      return revision;
    };
    const preview =
      prepareRestore === undefined
        ? undefined
        : transact(false, () => ({
            revision: readMatchingRevision(expectedActiveRevision),
            candidate: readPreviousActive(),
          }));
    const publish =
      preview === undefined ? undefined : await prepareRestore?.(preview.candidate.configuration);

    return transact(true, () => {
      const expected = preview?.revision ?? expectedActiveRevision;
      if (expected !== undefined) readMatchingRevision(expected);
      const { row: previousRow, configuration } = readPreviousActive();
      const restoredAt = new Date().toISOString();
      database
        .prepare(`
        UPDATE tidu_active_configuration
        SET mode = ?, revision = revision + 1, payload_json = ?, updated_at = ?
        WHERE singleton = 1
      `)
        .run(previousRow.mode, JSON.stringify(configuration), restoredAt);
      database
        .prepare("DELETE FROM tidu_configuration_history WHERE history_id = ?")
        .run(previousRow.history_id);
      const restored = readWorkspace();
      publish?.();
      return restored;
    });
  };

  initialize();
  return { activateDraft, loadWorkspace, rollbackActive, saveDraft };
};
