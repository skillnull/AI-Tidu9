import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { endpointUrl, record, required } from "../client.js";
import { isPackageCommand, packageCommand } from "../deployment.js";
import {
  accountInfo,
  openAccounts,
  openSqlAccounts,
  staticAccountDashboard,
  staticAccountPage,
  staticBusinessAccountNames,
} from "./accounts.js";
import {
  browserCheck,
  browserPlan,
  describeBrowserSteps,
  matchesBrowserPlan,
  readBrowserPublication,
} from "./browser-learning.js";
import {
  clientModuleLimit,
  loadClientAgentModule,
  loadClientAgentPlan,
} from "./client-agent-plan.js";
import {
  type BusinessAccounts,
  dashboardGitLabAccount,
  dashboardGitLabBindings,
  dashboardProgress,
  dashboardSection,
  dashboardTaskMembers,
  dashboardTasks,
  dashboardTaskUsers,
  isBusinessAccount,
} from "./dashboard.js";
import { sendDashboardPage, sendDashboardScript, sendDashboardStyles } from "./dashboard-page.js";
import {
  createDashboardSessions,
  dashboardAccountOf,
  dashboardAccountSecret,
} from "./dashboard-session.js";
import {
  type CatalogOperation,
  catalogOperations,
  createDesktopCatalog,
  isCatalogOperation,
  parseDesktopCapabilityIndex,
} from "./desktop/catalog.js";
import { macDesktop } from "./desktop/macos.js";
import { capability as desktopCapability } from "./desktop/recipe.js";
import {
  createDesktopRegistry,
  type DesktopOperation,
  desktopOperations,
  isDesktopOperation,
} from "./desktop/registry.js";
import { createDesktopTasks, isDeviceRequest } from "./desktop/task.js";
import { directoryIdentity } from "./directory.js";
import { gitLabHint } from "./gitlab-account.js";
import { continueInHost, routeHostAction, workflowRouteResult } from "./host-route.js";
import {
  buildNetworkEntry,
  buildSharedEntry,
  maxNetworkBytes,
  networkEntryOperation,
  sharedIndexOperation,
} from "./network.js";
import {
  checksum,
  commonProject,
  digest,
  distillObservation,
  feedbackSignal,
  finishSignal,
  inputRecord,
  isVerificationBlocker,
  isVerificationStage,
  key,
  NativeRequestError,
  normalizePlan,
  observationFromTaskContent,
  preparedPlan,
  revisionString,
  scope,
  unassignedReviewer,
} from "./plan.js";
import { remoteExecution } from "./remote-execution.js";
import {
  loadSigningKey,
  sealDocument,
  signatureNonce,
  signResponse,
  validSignatureNonce,
  verifyResponse,
} from "./signature.js";
import {
  type Actor,
  type DashboardPlanDraft,
  type DashboardPlanRecord,
  loadActors,
  openStore,
} from "./storage.js";
import { startOfRetainedDays, taskContent } from "./task-metrics.js";
import { createToolCandidateStore } from "./tool-candidates.js";
import { createToolLibrary, toolLibraryRoles } from "./tool-library.js";
import { openSqlToolMetrics, openToolMetrics } from "./tool-metrics.js";
import type { ToolRunner } from "./tool-reference.js";
import {
  decidePlanReview,
  planReviewChecks,
  publishApprovedCapabilities,
  publishApprovedTools,
  reviewPendingCapability,
  reviewPendingPlan,
  reviewPendingTool,
  startReviewLoop,
} from "./tool-review.js";

const profile = {
  /** Command name of the installed service package. */
  service: packageCommand,
  /** Version of the native service protocol. */
  protocol: 1,
} as const;
const endpoints = {
  health: "/v1/anpa/health",
  demo: "/v1/anpa/demo",
  ready: "/v1/anpa/ready",
  sharedEntry: "/v1/anpa/entry.anpa",
} as const;
const loopback = "127.0.0.1";
const defaultPort = 9651;
export const nativeOrigin = (endpoint: string | undefined) =>
  endpoint === undefined ? `http://${loopback}:${defaultPort}` : endpointUrl(endpoint);
export const defaultRetryLimit = 5;
export const validRetryLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 20;
const operations = {
  route: "owner",
  observe: "owner",
  prepare: "owner",
  sync: "owner",
  "retry-policy": "owner",
  "offline-sync": "owner",
  catalog: "owner",
  history: "maintainer",
  "queue-status": "maintainer",
  "task-metric": "owner",
  "gitlab-hint": "owner",
  "host-link": "owner",
  "client-agent": "owner",
  "client-module": "owner",
  "task-report": "maintainer",
  "task-cost": "maintainer",
  "task-trace": "maintainer",
  network: "owner",
  [networkEntryOperation]: "owner",
  artifact: "owner",
  finish: "owner",
  feedback: "owner",
  "feedback-account": "owner",
  submit: "owner",
  release: "owner",
  candidate: "reviewer",
  review: "reviewer",
  "review-next": "reviewer",
  "verify-next": "verifier",
  "verify-status": "verifier",
  "monitor-next": "verifier",
  "monitor-result": "verifier",
  "remote-prepare": "owner",
  "remote-execute": "owner",
} as const;
type ToolLibraryOperation = keyof typeof toolLibraryRoles;
const candidateOperations = {
  "tool-candidate-capture": "owner",
  "tool-candidates": "owner",
  "tool-candidate": "owner",
  "tool-candidate-next": "reviewer",
  "tool-candidate-review": "reviewer",
} as const;
type CandidateOperation = keyof typeof candidateOperations;
const reviewEnqueueActions = new Set([
  "finish",
  "submit",
  "observe",
  "review",
  "tool-candidate-capture",
  "tool-candidate-review",
  "desktop-finish",
  "desktop-share",
  "desktop-verify",
  "capability-submit",
  "capability-review",
]);
type Operation =
  | keyof typeof operations
  | DesktopOperation
  | CatalogOperation
  | ToolLibraryOperation
  | CandidateOperation
  | "analytics"
  | "dashboard"
  | "users"
  | "whoami"
  | "permissions"
  | "register";
type NativeOperation = Operation | typeof sharedIndexOperation;
const isToolLibraryOperation = (value: string): value is ToolLibraryOperation =>
  Object.hasOwn(toolLibraryRoles, value);
const isCandidateOperation = (value: string): value is CandidateOperation =>
  Object.hasOwn(candidateOperations, value);
/** Business roles that may open the web dashboard. */
const dashboardRoles = new Set(["member", "stats", "admin"]);
/** Dashboard sections a non-admin account may request. */
const memberDashboardSections = new Set([
  "plans",
  "plan-versions",
  "tools",
  "tool-families",
  "capabilities",
  "tool-versions",
  "capability-versions",
  "desktop",
  "desktop-families",
  "desktop-versions",
]);
const prefix = "/v1/anpa/";
const demoResult = () => ({
  sample: "synthetic",
  passed: [2, 3].reduce((sum, value) => sum + value) === 5,
  persisted: false,
});

export const serveNative = async (args: string[]) => {
  if (process.env.ANPA_CLIENT_AGENT === undefined) process.env.ANPA_CLIENT_AGENT = "server";
  const configuredLimit = process.env.ANPA_RETRY_LIMIT;
  const retryLimit = configuredLimit === undefined ? defaultRetryLimit : Number(configuredLimit);
  if (
    (configuredLimit !== undefined && !/^\d{1,2}$/u.test(configuredLimit)) ||
    !validRetryLimit(retryLimit)
  )
    throw new Error("ANPA_RETRY_LIMIT must be an integer from 0 to 20.");
  const signingPath = process.env.ANPA_SIGNING_KEY_FILE;
  const signingKey = signingPath === undefined ? undefined : loadSigningKey(signingPath, true);
  const directory = directoryIdentity(process.env);
  const remotePolicy = process.env.ANPA_REMOTE_EXECUTION_FILE;
  if (remotePolicy !== undefined && !isAbsolute(remotePolicy))
    throw new Error("Use an absolute ANPA_REMOTE_EXECUTION_FILE path.");
  const { values } = parseArgs({ args, options: { port: { type: "string" } } });
  const port = Number(values.port ?? defaultPort);
  if (values.port !== undefined && !/^\d{1,5}$/u.test(values.port)) {
    throw new Error("Use a TCP port between 0 and 65535.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Use a TCP port between 0 and 65535.");
  }
  const toolDirectory = process.env.ANPA_TOOL_LIBRARY_DIR;
  const candidateDirectory = process.env.ANPA_TOOL_CANDIDATES_DIR;
  const browserPolicyPath = process.env.ANPA_BROWSER_LEARNING_FILE;
  const browserPublication =
    browserPolicyPath === undefined ? undefined : await readBrowserPublication(browserPolicyPath);
  const candidates =
    candidateDirectory === undefined ? undefined : createToolCandidateStore(candidateDirectory);
  const desktopPolicy = process.env.ANPA_DESKTOP_POLICY_FILE;
  const catalogDirectory = process.env.ANPA_CAPABILITY_CATALOG_DIR;
  const teamOrigin = process.env.ANPA_CAPABILITY_ORIGIN;
  const team =
    teamOrigin === undefined
      ? undefined
      : async (
          operation: "capability-catalog" | "capability-submit",
          data: Record<string, unknown>,
        ) => {
          if (operation === "capability-catalog") {
            try {
              const index = await callNative(teamOrigin, "capability-index", data, undefined, 2500);
              return parseDesktopCapabilityIndex(index);
            } catch (error) {
              // Pre-index servers still authorize the original online catalog request.
              if (!(error instanceof NativeRequestError) || error.status !== 404) throw error;
            }
          }
          return callNative(teamOrigin, operation, data, undefined, 2500);
        };
  if (desktopPolicy !== undefined && !candidates)
    throw new Error("Desktop learning requires ANPA_TOOL_CANDIDATES_DIR.");
  const desktop =
    desktopPolicy !== undefined && candidates
      ? createDesktopRegistry(desktopPolicy, candidates, macDesktop, team)
      : undefined;
  const desktopTasks = desktop ? createDesktopTasks() : undefined;
  const metricsPath = process.env.ANPA_ANALYTICS_FILE;
  const accountsPath = process.env.ANPA_ACCOUNTS_FILE;
  const registrationTenant = process.env.ANPA_REGISTRATION_TENANT;
  const gitLabBindingsFile = process.env.ANPA_GITLAB_BINDINGS_FILE;
  const initialGitLabBindings = await dashboardGitLabBindings(gitLabBindingsFile);
  const readGitLabBindings = () =>
    gitLabBindingsFile === undefined
      ? Promise.resolve(initialGitLabBindings)
      : dashboardGitLabBindings(gitLabBindingsFile);
  const acceptGitLabHints = process.env.ANPA_ACCEPT_TASK_IDENTITY !== "off";
  const databaseConfigured =
    process.env.ANPA_MYSQL_URL !== undefined || process.env.ANPA_SQLSERVER_URL !== undefined;
  if (registrationTenant !== undefined && !databaseConfigured && !accountsPath)
    throw new Error("ANPA registration requires a database or ANPA_ACCOUNTS_FILE.");
  const taskMetricsEnabled =
    (process.env.ANPA_TASK_METRICS ?? (databaseConfigured ? "on" : "off")) === "on";
  const actors =
    databaseConfigured ||
    catalogDirectory !== undefined ||
    toolDirectory !== undefined ||
    candidates !== undefined ||
    metricsPath !== undefined ||
    accountsPath !== undefined
      ? loadActors(required(process.env.ANPA_IDENTITIES_FILE, "ANPA_IDENTITIES_FILE"))
      : new Map<string, never>();
  const state = databaseConfigured ? { store: openStore(process.env) } : undefined;
  let teamCatalog: ReturnType<typeof createDesktopCatalog> | undefined;
  try {
    await state?.store.ready();
    if (state)
      await state.store.data.read(
        `SELECT account.account_role, token.token_hash, metric.succeeded, writer.batch_number,
                imported.source, tools.retired, desktop_catalog.payload, task_body.payload AS task_body,
                gitlab_hint.gitlab_user
         FROM anpa_accounts account
         LEFT JOIN anpa_account_tokens token ON token.tenant=account.tenant AND token.username=account.username
         LEFT JOIN anpa_call_metrics metric ON metric.tenant=account.tenant AND metric.username=account.username
         LEFT JOIN anpa_call_metric_writers writer ON 1=0
         LEFT JOIN anpa_storage_imports imported ON 1=0
         LEFT JOIN anpa_tool_library tools ON 1=0
         LEFT JOIN anpa_desktop_catalog desktop_catalog ON 1=0
         LEFT JOIN anpa_gitlab_hints gitlab_hint ON 1=0
         LEFT JOIN anpa_task_content task_body ON 1=0 LIMIT 0`,
      );
    teamCatalog = state
      ? createDesktopCatalog(state.store.data, catalogDirectory)
      : catalogDirectory === undefined
        ? undefined
        : createDesktopCatalog(catalogDirectory);
  } catch {
    await state?.store.close();
    throw new Error("ANPA database unavailable or not migrated.");
  }
  const verifiers = new Map<string, Map<string, string>>();
  const verifierHeartbeat = new Map<string, number>();
  const verifierKey = (tenant: string, name: string) => JSON.stringify([tenant, name]);
  const projectVerifiers = (tenant: string, project: string) =>
    verifiers.get(JSON.stringify([tenant, project]));
  const resolveVerifier = (tenant: string, project: string, task: string, owner?: string) => {
    const exact = projectVerifiers(tenant, project)?.get(task);
    if (exact && exact !== owner) return exact;
    const projectWide = projectVerifiers(tenant, project)?.get("*");
    if (projectWide && projectWide !== owner) return projectWide;
    const tenantWide = projectVerifiers(tenant, "*")?.get("*");
    if (tenantWide && tenantWide !== owner) return tenantWide;
    return undefined;
  };
  const independentReviewers = (tenant: string, user: string) =>
    [
      ...new Set(
        Array.from(actors.values())
          .filter(
            (actor) => actor.tenant === tenant && actor.role === "reviewer" && actor.user !== user,
          )
          .map(({ user }) => user),
      ),
    ].sort();
  for (const actor of actors.values()) {
    if (directory && actor.user.startsWith("dir-")) {
      await state?.store.close();
      throw new Error("Static ANPA identities cannot use the reserved directory identity prefix.");
    }
    for (const { project, task } of actor.scopes ?? []) {
      const tasks = projectVerifiers(actor.tenant, project) ?? new Map<string, string>();
      const existing = tasks.get(task);
      if (existing && existing !== actor.user) {
        await state?.store.close();
        throw new Error("ANPA requires one verifier identity per automatic scope.");
      }
      tasks.set(task, actor.user);
      verifiers.set(JSON.stringify([actor.tenant, project]), tasks);
    }
  }
  let metrics:
    | Awaited<ReturnType<typeof openToolMetrics> | ReturnType<typeof openSqlToolMetrics>>
    | undefined;
  let accounts:
    | Awaited<ReturnType<typeof openAccounts> | ReturnType<typeof openSqlAccounts>>
    | undefined;
  let library: ReturnType<typeof createToolLibrary> | undefined;
  const closeAnalytics = async () => {
    accounts?.close();
    try {
      await metrics?.close();
    } catch {
      process.stderr.write("ANPA could not flush all buffered call statistics.\n");
    }
  };
  try {
    if (state) {
      accounts = await openSqlAccounts(state.store.data, registrationTenant, actors, accountsPath);
      metrics = await openSqlToolMetrics(state.store.data, metricsPath);
    } else {
      if (accountsPath !== undefined)
        accounts = await openAccounts(accountsPath, registrationTenant, actors);
      if (metricsPath !== undefined) metrics = await openToolMetrics(metricsPath);
    }
    if (state || toolDirectory !== undefined)
      library = createToolLibrary(
        toolDirectory,
        undefined,
        metrics === undefined ? undefined : (call) => metrics?.record(call),
        state?.store.data,
      );
  } catch (error) {
    await closeAnalytics();
    await state?.store.close();
    throw error;
  }
  const readBusinessAccounts = async (tenant: string): Promise<BusinessAccounts> => ({
    usernames: await (accounts?.businessAccountNames(tenant) ??
      staticBusinessAccountNames(tenant, actors)),
    directoryEnabled: directory !== undefined,
  });
  const dashboardSessions = createDashboardSessions();
  const namedDashboardAccount = async (username: string, tenant?: string) => {
    const matches = new Map<string, Actor>();
    for (const configured of actors.values()) {
      if (configured.user === username) matches.set(configured.tenant, configured);
    }
    if (accounts) {
      for (const stored of await accounts.named(username)) {
        if (!matches.has(stored.tenant)) matches.set(stored.tenant, stored);
      }
    }
    if (tenant !== undefined) return matches.get(tenant);
    if (registrationTenant !== undefined) {
      const preferred = matches.get(key(registrationTenant));
      if (preferred) return preferred;
    }
    if (matches.size !== 1) return undefined;
    const [only] = matches.values();
    return only;
  };
  let readiness: Promise<boolean> | undefined;
  const workerReady = () => {
    if (!state) return Promise.resolve(false);
    readiness ??= state.store
      .workerReady()
      .catch(() => false)
      .finally(() => {
        readiness = undefined;
      });
    return readiness;
  };
  const dashboardPlanView = (tenant: string, entry: DashboardPlanRecord | DashboardPlanDraft) => {
    const { project, task, revision, version, plan, browserPolicy, verification } = entry;
    const { reviewer, ...progress } = verification;
    const verifier = resolveVerifier(tenant, project, task) === reviewer ? reviewer : undefined;
    const lastPollAt =
      verifier === undefined ? undefined : verifierHeartbeat.get(verifierKey(tenant, verifier));
    const browserSteps =
      plan &&
      browserPublication?.tenant === tenant &&
      browserPublication.id === browserPolicy &&
      browserPublication.policy.target.project === project &&
      browserPublication.policy.target.task === task &&
      matchesBrowserPlan(browserPublication.policy, plan)
        ? describeBrowserSteps(browserPublication.policy)
        : undefined;
    return {
      project,
      task,
      revision,
      version,
      steps: plan?.steps,
      checkpoints: plan?.checkpoints,
      acceptance: plan?.acceptance,
      appliesWhen: plan?.appliesWhen,
      excludesWhen: plan?.excludesWhen,
      stopWhen: plan?.stopWhen,
      browserSteps: browserSteps || undefined,
      verification: {
        ...progress,
        assigned: reviewer !== undefined,
        verifier,
        lastPollAt,
        online: lastPollAt !== undefined && Date.now() - lastPollAt < 180_000,
      },
      ...("phase" in entry ? { phase: entry.phase, blocker: entry.blocker } : {}),
    };
  };
  const readDashboardPlans = async (tenant: string, after?: ReturnType<typeof scope>) => {
    if (!state) throw new NativeRequestError(404, "ANPA plan storage is unavailable.");
    const { entries, next } = await state.store.dashboardPlans(tenant, after);
    return {
      entries: await withPlanUses(
        tenant,
        entries.map((entry) => ({ ...dashboardPlanView(tenant, entry), active: true })),
      ),
      next,
    };
  };
  const itemUses = async (tenant: string) =>
    metrics === undefined
      ? undefined
      : metrics.itemUsage(tenant, await readBusinessAccounts(tenant));
  type UsageRow = {
    kind: string;
    name: string;
    version: string;
    uses: number;
    lastCallAt?: number | null;
    day?: string;
  };
  const sumUses = (rows: UsageRow[], match: (row: UsageRow) => boolean) =>
    rows.reduce((total, row) => (match(row) ? total + row.uses : total), 0);
  const latestUse = (rows: UsageRow[], match: (row: UsageRow) => boolean) => {
    let lastCallAt: number | null = null;
    let day: string | undefined;
    for (const row of rows) {
      if (!match(row)) continue;
      if (typeof row.lastCallAt === "number")
        lastCallAt = lastCallAt === null ? row.lastCallAt : Math.max(lastCallAt, row.lastCallAt);
      if (typeof row.day === "string" && (day === undefined || row.day > day)) day = row.day;
    }
    return {
      /** Latest completion time in Unix milliseconds, or null for unused or date-only history. */
      lastCallAt,
      ...(day === undefined ? {} : { day }),
    };
  };
  const withPlanUses = async <Entry extends { project: string; task: string }>(
    tenant: string,
    entries: Entry[],
  ) => {
    const usage = await itemUses(tenant);
    if (!usage) return entries;
    return entries.map((entry) => {
      const match = (row: UsageRow) =>
        row.kind === "plan" && row.name === entry.project && row.version === entry.task;
      return {
        ...entry,
        /** Calls that applied this published plan during retention. */
        uses: sumUses(usage.entries, match),
        ...latestUse(usage.entries, match),
        /** Query used to expand this plan's usage times and callers. */
        usageScope: { kind: "plan", name: entry.project, version: entry.task },
      };
    });
  };
  const withToolUses = async <Entry extends { id: string; version: string; capability?: string }>(
    tenant: string,
    entries: Entry[],
    mode: "version" | "tool" | "capability",
  ) => {
    const usage = await itemUses(tenant);
    if (!usage) return entries;
    const index = mode === "capability" && library ? await library.publishedIndex(tenant) : [];
    return entries.map((entry) => {
      const match = (row: UsageRow) => {
        if (row.kind !== "tool") return false;
        if (mode === "version") return row.name === entry.id && row.version === entry.version;
        if (mode === "tool") return row.name === entry.id;
        return index.some(
          (tool) =>
            tool.capability === entry.capability &&
            tool.id === row.name &&
            tool.version === row.version,
        );
      };
      return {
        ...entry,
        /** Calls recorded for this published tool, tool family, or shared capability. */
        uses: sumUses(usage.entries, match),
        ...latestUse(usage.entries, match),
        /** Query used to expand this item's usage times and callers. */
        usageScope:
          mode === "capability"
            ? { kind: "capability", capability: entry.capability }
            : mode === "tool"
              ? { kind: "tool", name: entry.id }
              : { kind: "tool", name: entry.id, version: entry.version },
      };
    });
  };
  const withDesktopUses = async <Entry extends { capability: string }>(
    tenant: string,
    entries: Entry[],
  ) => {
    const usage = await itemUses(tenant);
    if (!usage) return entries;
    const index = library ? await library.publishedIndex(tenant) : [];
    return entries.map((entry) => {
      const match = (row: UsageRow) => {
        if (row.kind !== "tool") return false;
        return index.some(
          (tool) =>
            tool.capability === entry.capability &&
            tool.id === row.name &&
            tool.version === row.version,
        );
      };
      return {
        ...entry,
        /** Calls recorded for tools that provide this desktop capability. */
        uses: sumUses(usage.entries, match),
        ...latestUse(usage.entries, match),
        /** Query used to expand this desktop capability's usage times and callers. */
        usageScope: { kind: "capability", capability: entry.capability },
      };
    });
  };
  const publishedCapabilityNames = async (tenant: string) => {
    if (!library) return [];
    const index = await library.publishedIndex(tenant);
    return [
      ...new Set(
        index.flatMap((tool) =>
          [tool.capability, tool.id].filter(
            (value): value is string => typeof value === "string" && value.length > 0,
          ),
        ),
      ),
    ];
  };
  const syncPublishedCandidates = async (tenant: string) => {
    if (!candidates || !library) return;
    await candidates.syncPublished(tenant, await publishedCapabilityNames(tenant));
  };
  const unpublishedCandidatesPage = async (tenant: string, after?: unknown) => {
    if (!candidates) return { entries: [] };
    const published = new Set(await publishedCapabilityNames(tenant));
    const entries: Awaited<ReturnType<typeof candidates.dashboardPage>>["entries"] = [];
    let cursor = after;
    for (;;) {
      const page = await candidates.dashboardPage(tenant, cursor);
      for (const entry of page.entries) {
        const names = [entry.operation, entry.capability].filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        );
        if (names.some((name) => published.has(name))) continue;
        entries.push(entry);
        if (entries.length >= 16)
          return {
            entries,
            /** Cursor for the next unpublished candidate page. */
            next: { member: entry.member, id: entry.id },
          };
      }
      if (page.next === undefined) return { entries };
      if (JSON.stringify(page.next) === JSON.stringify(cursor)) return { entries };
      cursor = page.next;
    }
  };
  const withDashboardGitUsers = async <Candidate extends { member: string }>(
    tenant: string,
    entries: Candidate[],
  ) => {
    const names = await state?.store
      .dashboardGitUsers(
        tenant,
        entries.map(({ member }) => member),
      )
      .catch(() => undefined);
    return entries.map((candidate) => ({
      ...candidate,
      /** Most recently shared Git display name for this member. */
      gitUser: names?.get(candidate.member) || null,
    }));
  };
  const readGitLabHints = async (tenant: string) =>
    (acceptGitLabHints ? await accounts?.gitLabHints(tenant) : undefined) ?? new Map();
  const withGitLab = async <Member extends { username: string }>(
    tenant: string,
    members: Member[],
  ) => {
    const [bindings, hints] = await Promise.all([readGitLabBindings(), readGitLabHints(tenant)]);
    return bindings.has(tenant) || hints.size
      ? members.map((member) => {
          const hint = hints.get(member.username);
          const gitLab = dashboardGitLabAccount(bindings, tenant, member.username, hint) ?? null;
          return {
            ...member,
            gitLab,
            gitLabHint: null,
          };
        })
      : members;
  };
  const withAccountTimes = async <Member extends { username: string }>(
    tenant: string,
    members: Member[],
  ) => {
    const linked = await withGitLab(tenant, members);
    if (!metrics) return linked.map((member) => ({ ...member, lastCallAt: null }));
    const activity = new Map(
      (await metrics.userActivity(tenant, await readBusinessAccounts(tenant))).map((row) => [
        row.username,
        row,
      ]),
    );
    return linked.map((member) => {
      const row = activity.get(member.username);
      return {
        ...member,
        /** Latest retained call completion in Unix milliseconds, or null when none is stored. */
        lastCallAt: row?.lastCallAt ?? null,
        ...(row?.day === undefined ? {} : { day: row.day }),
      };
    });
  };
  let requestReview = () => {};
  const server = createServer(
    { requestTimeout: 5_000, headersTimeout: 4_000 },
    async (request, response) => {
      if (desktopTasks && request.url?.startsWith(desktopTasks.prefix)) {
        try {
          await desktopTasks.handle(request, response);
        } catch {
          response.destroy();
        }
        return;
      }
      const nonce = request.headers["anpa-nonce"];
      const received = metrics === undefined ? undefined : performance.now();
      let measured: { tenant: string; username: string; name: string } | undefined;
      let enqueueReview = false;
      const send = (status: number, body: unknown) => {
        const bytes = Buffer.from(JSON.stringify(body), "utf8");
        const signature =
          status >= 200 && status < 300 && signingKey && request.url && validSignatureNonce(nonce)
            ? signResponse(signingKey, request.url, status, nonce, bytes)
            : undefined;
        response.writeHead(status, {
          "cache-control": "no-store",
          "content-type": "application/json; charset=utf-8",
          ...(signature ? { "anpa-signature": signature } : {}),
        });
        response.end(bytes);
        if (metrics && measured && received !== undefined)
          metrics.record({
            ...measured,
            kind: "operation",
            elapsedMs: performance.now() - received,
            status,
          });
        if (enqueueReview && status >= 200 && status < 300) requestReview();
      };
      const noBody =
        !request.headers["transfer-encoding"] &&
        [undefined, "0"].includes(request.headers["content-length"]);
      const valid = request.method === "GET" && noBody;
      const dashboardPath = request.url?.split("?")[0];
      if (request.method === "GET" && dashboardPath === `${prefix}dashboard`) {
        if (!valid) return send(400, { error: "invalid_request" });
        return sendDashboardPage(response);
      }
      if (request.method === "GET" && dashboardPath === `${prefix}dashboard.css`) {
        if (!valid) return send(400, { error: "invalid_request" });
        return sendDashboardStyles(response);
      }
      if (request.method === "GET" && dashboardPath === `${prefix}dashboard.js`) {
        if (!valid) return send(400, { error: "invalid_request" });
        return sendDashboardScript(response);
      }
      if (request.url === endpoints.ready) {
        if (!valid) return send(400, { error: "invalid_request" });
        const ready = await Promise.race([workerReady(), delay(2_000, false, { ref: false })]);
        return send(ready ? 200 : 503, { ...profile, ready });
      }
      if (request.url === endpoints.sharedEntry)
        return send(valid ? 200 : 400, valid ? buildSharedEntry() : { error: "invalid_request" });
      const known = request.url === endpoints.health || request.url === endpoints.demo;
      if (known) {
        send(
          valid ? 200 : 400,
          valid
            ? {
                ...profile,
                ...(request.url === endpoints.demo ? demoResult() : {}),
              }
            : { error: "invalid_request" },
        );
        return;
      }
      const requested = request.url?.startsWith(prefix) ? request.url.slice(prefix.length) : "";
      const sharedIndex = requested === sharedIndexOperation;
      const operation = sharedIndex ? "catalog" : requested;
      const toolOperation = isToolLibraryOperation(operation);
      const candidateOperation = isCandidateOperation(operation);
      const enabled = isCatalogOperation(operation)
        ? teamCatalog
        : isDesktopOperation(operation)
          ? desktop
          : operation === "register"
            ? accounts && registrationTenant
            : operation === "permissions" ||
                operation === "gitlab-hint" ||
                operation === "host-link"
              ? accounts
              : operation === "client-agent" || operation === "client-module"
                ? actors.size > 0 || accounts
                : operation === "whoami"
                  ? actors.size > 0
                  : operation === "route"
                    ? actors.size > 0 || accounts || directory
                    : operation === "observe"
                      ? state || candidates
                      : candidateOperation
                        ? candidates
                        : operation === "analytics"
                          ? state || library || metrics
                          : toolOperation
                            ? library
                            : operation === networkEntryOperation
                              ? state || library || teamCatalog
                              : state && Object.hasOwn(operations, operation);
      const action = operation as Operation;
      enqueueReview = reviewEnqueueActions.has(action);
      const adminView = action === "dashboard" || action === "users";
      if (!enabled && !adminView) return send(404, { error: "not_found" });
      const auth = request.headers.authorization;
      const ticket = request.headers["anpa-dashboard-session"];
      const secret = auth?.startsWith("Bearer ")
        ? auth.slice(7)
        : auth === undefined && adminView && request.method === "POST"
          ? dashboardSessions.open(ticket, request.headers.cookie)
          : undefined;
      const accountSession = secret ? dashboardAccountOf(secret) : undefined;
      const token = accountSession ? undefined : secret;
      const hash = token && token.length <= 512 ? digest(token) : undefined;
      let actor = hash ? actors.get(hash) : undefined;
      if (!actor && hash && accounts) {
        try {
          actor = await accounts.find(hash);
        } catch {
          return send(503, { error: "accounts_unavailable" });
        }
      }
      if (!actor && accountSession) {
        try {
          actor = await namedDashboardAccount(accountSession.username, accountSession.tenant);
        } catch {
          return send(503, { error: "accounts_unavailable" });
        }
      }
      if (
        !actor &&
        token &&
        token.length <= 8192 &&
        directory &&
        action !== "register" &&
        !token.startsWith("anpa_kit_")
      ) {
        try {
          actor = await directory(token);
        } catch {
          return send(503, { error: "directory_unavailable" });
        }
      }
      const usernameLogin =
        action === "dashboard" &&
        request.method === "POST" &&
        auth === undefined &&
        ticket === "create" &&
        !actor;
      if (!actor && action !== "register" && !usernameLogin)
        return send(401, { error: "unauthorized" });
      let dashboardViewer: string | undefined;
      const admitDashboard = async (viewer: Actor) => {
        try {
          dashboardViewer = ((await accounts?.info(viewer)) ?? accountInfo(viewer)).role;
        } catch {
          send(503, { error: "accounts_unavailable" });
          return false;
        }
        if (
          action === "users" ? dashboardViewer !== "admin" : !dashboardRoles.has(dashboardViewer)
        ) {
          send(403, { error: "forbidden" });
          return false;
        }
        return true;
      };
      if (adminView && actor && !(await admitDashboard(actor))) return;
      if (metrics && actor && action !== "analytics" && !adminView)
        measured = {
          tenant: actor.tenant,
          username: actor.user,
          name: requested,
        };
      if (action === "task-metric" && !taskMetricsEnabled) return send(404, { error: "not_found" });
      if (
        actor &&
        action !== "analytics" &&
        !adminView &&
        action !== "task-trace" &&
        action !== "permissions" &&
        action !== "whoami" &&
        action !== "register"
      ) {
        const role = isCatalogOperation(action)
          ? catalogOperations[action]
          : isDesktopOperation(action)
            ? desktopOperations[action]
            : isToolLibraryOperation(action)
              ? toolLibraryRoles[action]
              : isCandidateOperation(action)
                ? candidateOperations[action]
                : operations[action];
        if (
          actor.role !== (role === "member" ? "owner" : role) &&
          !(
            actor.role === "reviewer" &&
            ["tool-candidate", "desktop-inspect", "monitor-next", "monitor-result"].includes(action)
          ) &&
          !(actor.role === "verifier" && ["candidate", "review"].includes(action)) &&
          !(actor.role === "maintainer" && ["release", "sync", "catalog"].includes(action))
        )
          return send(403, { error: "forbidden" });
      }
      const length = Number(request.headers["content-length"]);
      if (
        request.method !== "POST" ||
        request.headers["content-type"] !== "application/json" ||
        !Number.isSafeInteger(length) ||
        length < 2 ||
        length > 32_768 ||
        request.headers["transfer-encoding"]
      ) {
        return send(400, { error: "invalid_request" });
      }
      let input: Record<string, unknown>;
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > length) throw new Error("Invalid request size.");
          chunks.push(bytes);
        }
        input = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        return send(400, { error: "invalid_json" });
      }
      try {
        if (action === "register") {
          if (!accounts || !token || Object.keys(input).some((field) => field !== "gitLabHint"))
            return send(400, { error: "invalid_request" });
          const hint =
            acceptGitLabHints && input.gitLabHint !== undefined
              ? gitLabHint(input.gitLabHint)
              : undefined;
          const registered = await accounts.register(token);
          if (hint) await accounts.setGitLabHint(registered, hint);
          measured = {
            tenant: registered.tenant,
            username: registered.user,
            name: requested,
          };
          return send(200, await accounts.info(registered));
        }
        if (!actor) {
          if (!usernameLogin) return send(401, { error: "unauthorized" });
          if (Object.keys(input).length !== 1 || typeof input.username !== "string")
            return send(401, { error: "unauthorized" });
          try {
            actor = await namedDashboardAccount(key(input.username));
          } catch (error) {
            if (error instanceof NativeRequestError) return send(400, { error: "invalid_request" });
            return send(503, { error: "accounts_unavailable" });
          }
          if (!actor) return send(401, { error: "unauthorized" });
          if (!(await admitDashboard(actor))) return;
        }
        if (!actor) return send(401, { error: "unauthorized" });
        const signedIn = actor;
        if (action === "gitlab-hint") {
          if (!accounts) return send(404, { error: "not_found" });
          if (!acceptGitLabHints) return send(200, { status: "disabled" });
          return send(200, { status: await accounts.setGitLabHint(signedIn, gitLabHint(input)) });
        }
        if (action === "host-link") {
          if (!accounts) return send(404, { error: "not_found" });
          if (Object.keys(input).length !== 1 || !Object.hasOwn(input, "hosts"))
            return send(400, { error: "invalid_request" });
          return send(200, await accounts.reportHostLink(signedIn, input.hosts));
        }
        if (action === "client-agent") {
          if (Object.keys(input).length) return send(400, { error: "invalid_request" });
          return send(200, await loadClientAgentPlan());
        }
        if (action === "client-module") {
          if (Object.keys(input).length !== 1 || typeof input.id !== "string")
            return send(400, { error: "invalid_request" });
          try {
            return send(200, await loadClientAgentModule(input.id));
          } catch {
            return send(404, { error: "not_found" });
          }
        }
        if (action === "users") {
          const kind = input.kind === undefined ? "business" : input.kind;
          if (
            (kind !== "business" && kind !== "operations") ||
            Object.keys(input).some((field) => field !== "after" && field !== "kind")
          )
            return send(400, { error: "invalid_request" });
          const after = input.after === undefined ? undefined : key(input.after);
          const { tenant } = signedIn;
          if (kind === "operations")
            return send(200, { tenant, ...staticAccountPage(tenant, actors, after, kind) });
          const page = accounts
            ? await accounts.users(tenant, after)
            : staticAccountPage(tenant, actors, after);
          return send(200, {
            tenant,
            ...page,
            members: await withAccountTimes(tenant, page.members),
          });
        }
        if (action === "dashboard") {
          const { tenant } = signedIn;
          if (Object.keys(input).length === 1 && Object.hasOwn(input, "username")) {
            try {
              if (key(input.username) !== signedIn.user)
                return send(401, { error: "unauthorized" });
            } catch (error) {
              if (error instanceof NativeRequestError)
                return send(400, { error: "invalid_request" });
              throw error;
            }
            delete input.username;
          }
          if (
            dashboardViewer !== "admin" &&
            Object.keys(input).length &&
            (typeof input.section !== "string" || !memberDashboardSections.has(input.section))
          )
            return send(403, { error: "forbidden" });
          if (Object.keys(input).length) {
            const { section, after } = input;
            const fields = [
              "section",
              "after",
              ...(section === "plan-versions" || section === "plan-drafts"
                ? ["project", "task"]
                : []),
              ...(section === "task-users" ? ["username"] : []),
              ...(section === "task-runs" ? ["userKey"] : []),
              ...(section === "api-call-users" ? ["day", "name"] : []),
              ...(section === "user-hits" || section === "user-access" ? ["username"] : []),
              ...(section === "item-hits"
                ? ["kind", "name", "version", "capability", "username"]
                : []),
              ...(section === "tool-versions" ? ["tool"] : []),
              ...(section === "desktop-versions" || section === "capability-versions"
                ? ["capability"]
                : []),
            ];
            if (Object.keys(input).some((field) => !fields.includes(field)))
              return send(400, { error: "invalid_request" });
            switch (section) {
              case "plans": {
                const cursor = after === undefined ? undefined : inputRecord(after);
                if (cursor && Object.keys(cursor).length !== 2)
                  return send(400, { error: "invalid_request" });
                return send(200, await readDashboardPlans(tenant, cursor && scope(cursor)));
              }
              case "plan-versions": {
                if (!state) return send(404, { error: "not_found" });
                const before = after === undefined ? undefined : revisionString(after);
                if (before !== undefined && BigInt(before) < 1n)
                  return send(400, { error: "invalid_request" });
                const { entries, next } = await state.store.dashboardPlanVersions(
                  tenant,
                  scope(input),
                  before,
                );
                return send(200, {
                  entries: await withPlanUses(
                    tenant,
                    entries.map((entry) => ({
                      ...dashboardPlanView(tenant, entry),
                      /** Whether this is the currently active shared version. */
                      active: entry.active,
                    })),
                  ),
                  next,
                });
              }
              case "plan-drafts": {
                if (!state) return send(404, { error: "not_found" });
                const target =
                  input.project === undefined && input.task === undefined
                    ? undefined
                    : scope(input);
                const { entries, next } = await state.store.dashboardPlanDrafts(
                  tenant,
                  target,
                  after === undefined ? undefined : checksum(after),
                );
                return send(200, {
                  entries: entries.map((entry) => dashboardPlanView(tenant, entry)),
                  next,
                });
              }
              case "tools": {
                if (!library) return send(404, { error: "not_found" });
                const page = await library.dashboardPage(tenant, after);
                return send(200, {
                  ...page,
                  entries: await withToolUses(tenant, page.entries, "version"),
                });
              }
              case "tool-families":
              case "capabilities": {
                if (!library) return send(404, { error: "not_found" });
                const page = await library.dashboardFamilies(
                  tenant,
                  section === "tool-families" ? "tool" : "capability",
                  after,
                );
                return send(200, {
                  ...page,
                  entries: await withToolUses(
                    tenant,
                    page.entries,
                    section === "tool-families" ? "tool" : "capability",
                  ),
                });
              }
              case "tool-versions": {
                if (!library) return send(404, { error: "not_found" });
                const page = await library.dashboardVersions(tenant, input.tool, after);
                return send(200, {
                  ...page,
                  entries: await withToolUses(tenant, page.entries, "version"),
                });
              }
              case "capability-versions": {
                if (!library) return send(404, { error: "not_found" });
                const page = await library.dashboardCapabilityVersions(
                  tenant,
                  input.capability,
                  after,
                );
                return send(200, {
                  ...page,
                  entries: await withToolUses(tenant, page.entries, "version"),
                });
              }
              case "candidates": {
                if (!candidates) return send(404, { error: "not_found" });
                await syncPublishedCandidates(tenant);
                const { entries, next } = await unpublishedCandidatesPage(tenant, after);
                return send(200, { entries: await withDashboardGitUsers(tenant, entries), next });
              }
              case "desktop": {
                if (!teamCatalog) return send(404, { error: "not_found" });
                const page = await teamCatalog.dashboardPage(tenant, after);
                return send(200, {
                  ...page,
                  entries: await withDesktopUses(tenant, page.entries),
                });
              }
              case "desktop-families": {
                if (after !== undefined) return send(400, { error: "invalid_request" });
                if (!teamCatalog) return send(404, { error: "not_found" });
                const page = await teamCatalog.dashboardFamilies(tenant);
                return send(200, {
                  ...page,
                  entries: await withDesktopUses(tenant, page.entries),
                });
              }
              case "desktop-versions": {
                if (!teamCatalog) return send(404, { error: "not_found" });
                const page = await teamCatalog.dashboardVersions(tenant, input.capability, after);
                return send(200, {
                  ...page,
                  entries: await withDesktopUses(tenant, page.entries),
                });
              }
              case "api-calls": {
                if (!metrics) return send(404, { error: "not_found" });
                const { rows, next } = await metrics.report(
                  tenant,
                  { kind: "operation", days: 7, after },
                  await readBusinessAccounts(tenant),
                );
                return send(200, { rows, next });
              }
              case "api-call-users": {
                if (!metrics) return send(404, { error: "not_found" });
                const { day, name } = input;
                if (typeof day !== "string" || typeof name !== "string")
                  return send(400, { error: "invalid_request" });
                const { rows, next } = await metrics.report(
                  tenant,
                  { kind: "operation", days: 1, through: day, name, byUser: true, after },
                  await readBusinessAccounts(tenant),
                );
                const callers = rows.flatMap((row) =>
                  row.username ? [{ ...row, username: row.username }] : [],
                );
                return send(200, { rows: await withGitLab(tenant, callers), next });
              }
              case "user-hits": {
                if (!metrics) return send(404, { error: "not_found" });
                if (typeof input.username !== "string")
                  return send(400, { error: "invalid_request" });
                return send(
                  200,
                  await metrics.userHits(
                    tenant,
                    input.username,
                    await readBusinessAccounts(tenant),
                    after,
                  ),
                );
              }
              case "user-access": {
                if (typeof input.username !== "string")
                  return send(400, { error: "invalid_request" });
                if (!metrics && !state) return send(404, { error: "not_found" });
                const username = key(input.username);
                const audience = await readBusinessAccounts(tenant);
                if (!isBusinessAccount(audience, username))
                  return send(200, {
                    /** Requested account. */
                    username,
                    /** Latest retained call completion, or null when none is stored. */
                    lastCallAt: null,
                    /** Retained API operations for this account. */
                    operations: [],
                    /** Hosts identified from retained task reports. */
                    hosts: [],
                    /** Service-owned host connection state. */
                    linkStatus: "pending",
                    /** Latest host-connection diagnosis. */
                    diagnosis: "pending",
                    /** Hosts last reported by the local bridge. */
                    links: [],
                  });
                const operations = metrics
                  ? await metrics.userCalls(tenant, username, audience)
                  : [];
                const hosts = state ? await state.store.dashboardUserHosts(tenant, username) : [];
                const link = accounts ? await accounts.hostLink(tenant, username) : undefined;
                const lastCallAt = operations.reduce<number | null>(
                  (latest, operation) =>
                    typeof operation.lastCallAt === "number" &&
                    (latest === null || operation.lastCallAt > latest)
                      ? operation.lastCallAt
                      : latest,
                  null,
                );
                return send(200, {
                  /** Requested business account. */
                  username,
                  /** Latest retained call completion, or null when none is stored. */
                  lastCallAt,
                  /** Retained API operations for this account. */
                  operations,
                  /** Hosts identified from retained task reports. */
                  hosts,
                  /** Service-owned host connection state. */
                  linkStatus: link?.status ?? "pending",
                  /** Latest host-connection diagnosis. */
                  diagnosis: link?.diagnosis ?? "pending",
                  /** Hosts last reported by the local bridge. */
                  links: (link?.hosts ?? []).map((entry) => ({
                    /** Detected host identifier reported by the local bridge. */
                    host: entry.host,
                    /** Last local connection status for that host. */
                    status: entry.status,
                    /** Latest bridge report time in Unix milliseconds, or null. */
                    reportedAt: link?.reportedAt ?? null,
                  })),
                });
              }
              case "item-hits": {
                if (!metrics) return send(404, { error: "not_found" });
                const kind = input.kind;
                if (kind !== "plan" && kind !== "tool" && kind !== "capability")
                  return send(400, { error: "invalid_request" });
                const username = input.username === undefined ? undefined : key(input.username);
                if (kind === "capability") {
                  if (typeof input.capability !== "string" || !library)
                    return send(400, { error: "invalid_request" });
                  const tools = (await library.publishedIndex(tenant))
                    .filter((tool) => tool.capability === input.capability)
                    .map((tool) => ({ name: tool.id, version: tool.version }));
                  const hits = await metrics.itemHits(
                    tenant,
                    { kind: "tool", tools, username, after },
                    await readBusinessAccounts(tenant),
                  );
                  return send(200, {
                    ...hits,
                    entries: await withGitLab(tenant, hits.entries),
                  });
                }
                if (typeof input.name !== "string") return send(400, { error: "invalid_request" });
                const hits = await metrics.itemHits(
                  tenant,
                  {
                    kind,
                    name: input.name,
                    ...(input.version === undefined ? {} : { version: input.version }),
                    username,
                    after,
                  },
                  await readBusinessAccounts(tenant),
                );
                return send(200, {
                  ...hits,
                  entries: await withGitLab(tenant, hits.entries),
                });
              }
              case "task-users": {
                if (!state) return send(404, { error: "not_found" });
                const [audience, { owners }, hints, bindings] = await Promise.all([
                  readBusinessAccounts(tenant),
                  state.store.dashboardTaskOwners(tenant),
                  readGitLabHints(tenant),
                  readGitLabBindings(),
                ]);
                return send(
                  200,
                  dashboardTaskUsers(bindings, tenant, audience, owners, hints, {
                    cursor: after,
                    username: input.username,
                  }),
                );
              }
              case "task-runs": {
                if (!state) return send(404, { error: "not_found" });
                const [audience, bindings, hints] = await Promise.all([
                  readBusinessAccounts(tenant),
                  readGitLabBindings(),
                  readGitLabHints(tenant),
                ]);
                const members = dashboardTaskMembers(bindings, tenant, hints, input.userKey).filter(
                  (username) => isBusinessAccount(audience, username),
                );
                return send(200, await state.store.dashboardTaskRuns(tenant, members, after));
              }
              default:
                return send(400, { error: "invalid_request" });
            }
          }
          const admin = signedIn;
          const callMetrics = metrics;
          let audience: Promise<BusinessAccounts> | undefined;
          const business = () => (audience ??= readBusinessAccounts(tenant));
          const [
            account,
            plans,
            toolCandidates,
            publishedTools,
            desktopCapabilities,
            apiCalls,
            tasks,
          ] = await Promise.all([
            dashboardSection(tenant, async (selectedTenant) => {
              const summary = await (accounts?.dashboard(selectedTenant) ??
                staticAccountDashboard(selectedTenant, actors));
              return {
                ...summary,
                members: await withAccountTimes(selectedTenant, summary.members),
              };
            }),
            dashboardSection(
              tenant,
              state &&
                (async () => {
                  const [counts, queue, backlog, details] = await Promise.all([
                    state.store.analyticsStorage(admin),
                    state.store["queue-status"](admin),
                    state.store.verificationBacklog(tenant),
                    dashboardSection(tenant, async (selectedTenant) => {
                      const { entries, next } = await readDashboardPlans(selectedTenant);
                      return { entries, truncated: next !== undefined };
                    }),
                  ]);
                  const configured = new Set(
                    Array.from(actors.values())
                      .filter((item) => item.tenant === tenant && item.role === "verifier")
                      .map((item) => verifierKey(tenant, item.user)),
                  );
                  const now = Date.now();
                  const online = [...configured].filter(
                    (name) => now - (verifierHeartbeat.get(name) ?? 0) < 180_000,
                  );
                  const browser =
                    browserPublication?.tenant === tenant
                      ? {
                          ...(await state.store.browserProgress(tenant, browserPublication.id)),
                          online: online.includes(
                            verifierKey(
                              tenant,
                              resolveVerifier(
                                tenant,
                                browserPublication.policy.target.project,
                                browserPublication.policy.target.task,
                              ) ?? "",
                            ),
                          ),
                        }
                      : undefined;
                  const {
                    activeDistinctPlans,
                    activeSharedPlans,
                    storedPlanVersions,
                    candidateSignals,
                    releaseHistoryRows,
                  } = counts;
                  return {
                    activeDistinctPlans,
                    activeSharedPlans,
                    storedPlanVersions,
                    candidateSignals,
                    releaseHistoryRows,
                    queue,
                    details:
                      details.status === "available"
                        ? { status: details.status, ...details.summary }
                        : { status: "unavailable" },
                    ...(browser ? { browser } : {}),
                    verifier: {
                      ...backlog,
                      configured: configured.size,
                      online: online.length,
                    },
                  };
                }),
            ),
            dashboardSection(
              tenant,
              candidates &&
                (async (selectedTenant) => {
                  await syncPublishedCandidates(selectedTenant);
                  const summary = await candidates.dashboard(selectedTenant);
                  return {
                    ...summary,
                    candidates: await withDashboardGitUsers(selectedTenant, summary.candidates),
                  };
                }),
            ),
            dashboardSection(
              tenant,
              library &&
                (async (selectedTenant) => {
                  const summary = await library.dashboard(selectedTenant);
                  return {
                    ...summary,
                    tools: await withToolUses(selectedTenant, summary.tools, "version"),
                  };
                }),
            ),
            dashboardSection(
              tenant,
              teamCatalog &&
                (async (selectedTenant) => {
                  const summary = await teamCatalog.dashboard(selectedTenant);
                  return {
                    ...summary,
                    ...(Array.isArray(summary.capabilities)
                      ? {
                          capabilities: await withDesktopUses(selectedTenant, summary.capabilities),
                        }
                      : {}),
                  };
                }),
            ),
            dashboardSection(
              tenant,
              callMetrics &&
                (async (selectedTenant) => callMetrics.dashboard(selectedTenant, await business())),
            ),
            dashboardSection(
              tenant,
              state &&
                (async () => {
                  const [window, accounts] = await Promise.all([
                    state.store.dashboardTaskOwners(tenant),
                    business(),
                  ]);
                  return {
                    ...dashboardTasks(window, accounts),
                    collectionEnabled: taskMetricsEnabled,
                  };
                }),
            ),
          ]);
          if (ticket === "create") {
            const session = dashboardSessions.issue(
              token ?? dashboardAccountSecret(signedIn.tenant, signedIn.user),
              request.headers.cookie,
            );
            if (!session) return send(400, { error: "invalid_dashboard_session" });
            response.setHeader("anpa-dashboard-session", session.ticket);
            if (session.cookie) response.setHeader("set-cookie", session.cookie);
          }
          if (dashboardViewer !== "admin") {
            return send(200, {
              tenant,
              /** Authenticated dashboard role and username for the current account. */
              account: { role: dashboardViewer, username: signedIn.user },
              plans,
              publishedTools,
              desktopCapabilities,
            });
          }
          return send(200, {
            tenant,
            account: { role: "admin", ...account },
            progress: dashboardProgress({
              plans,
              toolCandidates,
              publishedTools,
              desktopCapabilities,
              tasks,
            }),
            plans,
            toolCandidates,
            publishedTools,
            desktopCapabilities,
            apiCalls,
            tasks,
          });
        }
        if (action === "whoami") {
          if (Object.keys(input).length) return send(400, { error: "invalid_request" });
          return send(200, (await accounts?.info(signedIn)) ?? accountInfo(signedIn));
        }
        if (action === "permissions") {
          if (!accounts) return send(404, { error: "not_found" });
          return send(200, await accounts.grant(signedIn, input));
        }
        if (action === "task-trace") {
          const role = ((await accounts?.info(signedIn)) ?? accountInfo(signedIn)).role;
          if (!["maintainer", "admin"].includes(role)) return send(403, { error: "forbidden" });
          if (!state) return send(404, { error: "not_found" });
          return send(200, await state.store["task-trace"](signedIn, input, role === "admin"));
        }
        if (action === "analytics") {
          const { view, ...query } = input;
          const role = ((await accounts?.info(signedIn)) ?? accountInfo(signedIn)).role;
          const personal =
            view === "users" ||
            (view === "calls" && (query.username !== undefined || query.byUser === true));
          const summary = view === "tasks" || view === "calls";
          if (
            personal
              ? role !== "admin"
              : role !== "maintainer" && !(summary && ["stats", "admin"].includes(role))
          )
            return send(403, { error: "forbidden" });
          if (view === "calls") {
            if (!metrics) throw new NativeRequestError(404, "ANPA call statistics are disabled.");
            return send(200, {
              view,
              ...(await metrics.report(signedIn.tenant, query)),
            });
          }
          if (view === "storage") {
            if (Object.keys(query).some((field) => field !== "after"))
              throw new NativeRequestError(400, "Invalid ANPA storage analytics query.");
            const [plans, tools, callMetrics] = await Promise.all([
              state?.store.analyticsStorage(signedIn),
              library?.storage(signedIn.tenant, query),
              metrics?.storage(signedIn.tenant),
            ]);
            return send(200, {
              view,
              plans: plans ?? null,
              tools: tools ?? null,
              callMetrics: callMetrics ?? null,
            });
          }
          if (view === "users" || view === "tasks" || view === "compare") {
            if (!state) throw new NativeRequestError(404, "ANPA task statistics are unavailable.");
            if (view === "users")
              return send(200, {
                view,
                ...(await state.store.analyticsUsers(signedIn, query)),
              });
            if (view === "tasks") {
              return send(200, {
                view,
                ...(await state.store.analyticsTasks(signedIn, query)),
              });
            }
            return send(200, {
              view,
              ...(await state.store.analyticsCompare(signedIn, query)),
            });
          }
          throw new NativeRequestError(
            400,
            "Use an ANPA analytics view: calls, storage, tasks, users, or compare.",
          );
        }
        if (isCatalogOperation(action)) {
          if (!teamCatalog) return send(404, { error: "not_found" });
          return send(
            200,
            await teamCatalog.run(
              action,
              signedIn,
              input,
              independentReviewers(signedIn.tenant, signedIn.user),
            ),
          );
        }
        if (isDesktopOperation(action)) {
          if (!desktop) return send(404, { error: "not_found" });
          const port = request.socket.localPort;
          const local = isDeviceRequest(request);
          return send(
            200,
            await desktop.run(
              action,
              signedIn,
              input,
              independentReviewers(signedIn.tenant, signedIn.user),
              desktopTasks && port && local ? (task) => desktopTasks.issue(task, port) : undefined,
            ),
          );
        }
        if (isToolLibraryOperation(action)) {
          if (!library) return send(404, { error: "not_found" });
          return send(200, await library.run(action, signedIn, input));
        }
        const captureObservation = async (observationInput: Record<string, unknown>) => {
          const skipped = { status: "skipped" } as const;
          if (
            (observationInput.outcome !== "passed" && observationInput.outcome !== "observed") ||
            observationInput.consent !== true
          )
            return { tools: skipped, workflow: skipped };
          const browser =
            observationInput.outcome === "observed" &&
            browserPublication?.tenant === signedIn.tenant &&
            browserPublication.id === observationInput.browser
              ? browserPublication
              : undefined;
          if (
            observationInput.browser !== undefined &&
            (!browser || observationInput.workflow !== undefined)
          )
            return { tools: skipped, workflow: { status: "policy_missing" } };
          const recordTools = async () => {
            if (observationInput.tools === undefined || !candidates) return skipped;
            const reviewers = independentReviewers(signedIn.tenant, signedIn.user);
            const reviewer = observationInput.reviewerId ?? reviewers[0] ?? unassignedReviewer;
            if (
              observationInput.reviewerId !== undefined &&
              !reviewers.some((name) => name === reviewer)
            )
              return { status: "reviewer_required" };
            return candidates.capture(signedIn, {
              eventId: observationInput.eventId,
              evidenceRef: observationInput.evidenceRef,
              reviewerId: reviewer,
              ...(observationInput.scope === undefined
                ? {}
                : scope(inputRecord(observationInput.scope))),
              consent: true,
              outcome: "passed",
              observation: observationInput.tools,
            });
          };
          const recordWorkflow = async () => {
            if (!state || (!browser && observationInput.workflow === undefined)) return skipped;
            const workflow: Record<string, unknown> = browser
              ? {
                  ...browser.policy.target,
                  visiblePlan: browserPlan(browser.policy),
                  evidence: { [browserCheck]: checksum(observationInput.evidenceRef) },
                }
              : inputRecord(observationInput.workflow);
            const observation = browser ? undefined : inputRecord(workflow.observation);
            if (
              !browser &&
              (observation?.operation === undefined ||
                observation.scenario === undefined ||
                observation.targetInput === undefined)
            )
              return skipped;
            const target = scope({
              project: workflow.project ?? commonProject,
              task: workflow.task ?? observation?.scenario,
            });
            const verifier = resolveVerifier(
              signedIn.tenant,
              target.project,
              target.task,
              signedIn.user,
            );
            const reviewer = independentReviewers(signedIn.tenant, signedIn.user)[0];
            const assignee = verifier ?? reviewer;
            const automated = verifier !== undefined && verifier !== signedIn.user;
            const baseline = await state.store.sync(signedIn, { ...target, exact: true });
            const publication = baseline
              ? {
                  consent: true,
                  revision: baseline.shared ? baseline.prepared.revision : "0",
                  version: baseline.shared ? baseline.prepared.version : null,
                }
              : (workflow.publication ?? {
                  consent: true,
                  revision: "0",
                  version: null,
                });
            const distilled =
              browser || workflow.observation === undefined
                ? undefined
                : normalizePlan(distillObservation(workflow.observation));
            const evidenceRef = key(observationInput.evidenceRef);
            const evidence =
              workflow.evidence ??
              (distilled
                ? Object.fromEntries(distilled.acceptance.map((name) => [name, evidenceRef]))
                : undefined);
            const block =
              !browser && observationInput.outcome === "observed" && evidence === undefined
                ? "evidence_pending"
                : assignee === undefined
                  ? "awaiting_verifier"
                  : publication === undefined
                    ? "baseline_missing"
                    : undefined;
            const event = finishSignal(
              {
                ...target,
                ...(browser
                  ? { visiblePlan: workflow.visiblePlan, browser: browser.id }
                  : { observation }),
                publication,
                evidence,
                eventId: observationInput.eventId,
                sourceRef: observationInput.evidenceRef,
                reviewerId: assignee,
                automated,
                consent: true,
                outcome: "passed",
              },
              block,
            );
            if (!event) return skipped;
            const result = await state.store.finish(signedIn, event);
            return block && result.status === "queued"
              ? { ...result, verification: block }
              : result;
          };
          const settled = await Promise.allSettled([recordTools(), recordWorkflow()]);
          const results = settled.map((result) =>
            result.status === "fulfilled"
              ? result.value
              : {
                  status: "error",
                  code: result.reason instanceof NativeRequestError ? result.reason.status : 503,
                },
          );
          return { tools: results[0], workflow: results[1] };
        };
        if (isCandidateOperation(action)) {
          if (!candidates) return send(404, { error: "not_found" });
          if (action === "tool-candidates")
            return send(200, await candidates.list(signedIn, input));
          if (action === "tool-candidate") return send(200, await candidates.get(signedIn, input));
          if (action === "tool-candidate-next")
            return send(200, await candidates.next(signedIn, input));
          if (action === "tool-candidate-review")
            return send(200, await candidates.review(signedIn, input));
          if (
            input.outcome === "passed" &&
            input.consent === true &&
            !independentReviewers(signedIn.tenant, signedIn.user).some(
              (name) => name === input.reviewerId,
            )
          )
            throw new NativeRequestError(400, "Select an authorized independent reviewer.");
          return send(200, await candidates.capture(signedIn, input));
        }
        if (action === "observe") return send(200, await captureObservation(input));
        if (action === "route") {
          const result = await routeHostAction(
            input,
            async (request) => {
              if (request.capability === desktopCapability)
                return desktop ? desktop.route(signedIn, request) : continueInHost;
              return library ? library.route(signedIn, request) : continueInHost;
            },
            async (request) => {
              const { project, task } = request;
              if (!state || !resolveVerifier(signedIn.tenant, project, task)) return continueInHost;
              const snapshot = await state.store.sync(signedIn, {
                project,
                task,
                exact: true,
              });
              return snapshot.shared
                ? workflowRouteResult(request, project, task, snapshot.prepared)
                : continueInHost;
            },
            async (request) => {
              if (!state) return continueInHost;
              const { project, operation, scenario } = request;
              const match = await state.store.workflowForOperation(
                signedIn,
                { project, operation, scenario },
                {
                  project: new Set([
                    ...(projectVerifiers(signedIn.tenant, project)?.keys() ?? []),
                    ...(resolveVerifier(signedIn.tenant, project, "workflow") ? ["*"] : []),
                  ]),
                  common: new Set([
                    ...(projectVerifiers(signedIn.tenant, commonProject)?.keys() ?? []),
                    ...(resolveVerifier(signedIn.tenant, commonProject, "workflow") ? ["*"] : []),
                  ]),
                },
              );
              if (match.status === "found")
                return workflowRouteResult(request, match.project, match.task, match.prepared);
              if (match.status === "ambiguous")
                return { status: "clarification_required", field: "scenario" };
              return continueInHost;
            },
          );
          return send(200, result);
        }
        if (action === networkEntryOperation) {
          if (Object.keys(input).length)
            throw new NativeRequestError(400, "Expected an empty ANPA network entry request.");
          return send(
            200,
            buildNetworkEntry(signedIn.tenant, [
              ...(state ? ([sharedIndexOperation] as const) : []),
              ...(library ? (["tool-index"] as const) : []),
              ...(teamCatalog ? (["capability-index"] as const) : []),
            ]),
          );
        }
        if (!state) return send(404, { error: "not_found" });
        if (sharedIndex) {
          const { catalog: index, ...page } = await state.store.catalog(signedIn, input);
          return send(200, { index, ...page });
        }
        const feedbackAccount = () => digest(JSON.stringify([signedIn.tenant, signedIn.user]));
        if (action === "retry-policy") return send(200, { retryLimit });
        if (action === "feedback-account") return send(200, { account: feedbackAccount() });
        if (action === "sync") {
          const started = performance.now();
          const { target, ...result } = await state.store.sync(signedIn, input);
          if (metrics && result.shared && result.prepared.version)
            metrics.record({
              tenant: signedIn.tenant,
              username: signedIn.user,
              kind: "plan",
              name: target.project,
              version: target.task,
              elapsedMs: performance.now() - started,
              status: 200,
            });
          return send(200, {
            ...result,
            retryLimit,
            ...(signedIn.role === "owner" ? { feedbackAccount: feedbackAccount() } : {}),
          });
        }
        if (action === "offline-sync") {
          if (!signingKey || process.env.ANPA_OFFLINE_EXPORT !== "on")
            throw new NativeRequestError(404, "Offline synchronisation is disabled.");
          const target = scope(input);
          const snapshot = await state.store.sync(signedIn, target);
          const issued = Date.now();
          return send(
            200,
            sealDocument(
              signingKey,
              "offline-shard",
              snapshot.shared && snapshot.prepared.version && snapshot.prepared.plan
                ? { target, issued, snapshot }
                : {
                    target,
                    issued,
                    withdrawn: true,
                    catalog: snapshot.catalog,
                    generation: snapshot.generation,
                  },
            ),
          );
        }
        if (action === "remote-prepare" || action === "remote-execute") {
          const target = scope(input);
          const started = performance.now();
          const result = await remoteExecution(
            remotePolicy,
            signedIn,
            target,
            action,
            input,
            () => state.store.remotePlan(signedIn, target),
            library
              ? {
                  resolve: (reference) => library.run("tool-resolve", signedIn, { ...reference }),
                  call: (reference, inputs) =>
                    library.run("tool-call", signedIn, { ...reference, inputs }),
                }
              : undefined,
          );
          if (metrics && result.version)
            metrics.record({
              tenant: signedIn.tenant,
              username: signedIn.user,
              kind: "plan",
              name: target.project,
              version: target.task,
              elapsedMs: performance.now() - started,
              status: 200,
            });
          return send(200, result);
        }
        const target =
          action === "feedback" ||
          ((action === "finish" || action === "submit") && input.publication !== undefined)
            ? scope(input)
            : undefined;
        const verifier =
          target && resolveVerifier(signedIn.tenant, target.project, target.task, signedIn.user);
        const reviewer = target
          ? independentReviewers(signedIn.tenant, signedIn.user)[0]
          : undefined;
        const assignee = verifier ?? reviewer;
        if (assignee === signedIn.user)
          throw new NativeRequestError(400, "Independent verifier required.");
        if (action === "feedback") {
          if (input.account !== undefined && input.account !== feedbackAccount())
            throw new NativeRequestError(403, "ANPA feedback belongs to a different account.");
          const event = feedbackSignal(input);
          if (!event || !assignee) return send(200, { status: "skipped" });
          return send(200, await state.store.feedback(signedIn, event, assignee));
        }
        const routed = assignee
          ? {
              ...input,
              reviewerId: assignee,
              automated: verifier !== undefined,
              browser: undefined,
            }
          : { ...input, automated: false, browser: undefined };
        const requireReviewer = (reviewerId: unknown) => {
          if (
            !Array.from(actors.values()).some(
              (candidate) =>
                candidate.tenant === signedIn.tenant &&
                candidate.role === "reviewer" &&
                candidate.user === reviewerId &&
                candidate.user !== signedIn.user,
            )
          )
            throw new NativeRequestError(400, "Select an authorized independent reviewer.");
        };
        if (action === "finish") {
          const event = finishSignal(routed);
          if (!event) return send(200, { status: "skipped" });
          if (!assignee) requireReviewer(event.reviewerId);
          const result = await state.store.finish(signedIn, event);
          return send(result.status === "queued" ? 202 : 200, result);
        }
        if (action === "submit") {
          if (!assignee) requireReviewer(input.reviewerId);
          return send(202, await state.store.submit(signedIn, routed));
        }
        if (action === "verify-next") {
          verifierHeartbeat.set(verifierKey(signedIn.tenant, signedIn.user), Date.now());
          return send(200, await state.store["verify-next"](signedIn));
        }
        if (action === "verify-status") {
          const { status, id, checks } = input;
          if (
            (!isVerificationBlocker(status) && !isVerificationStage(status)) ||
            status === "claimed" ||
            Object.keys(input).some((field) => !["id", "status", "checks"].includes(field))
          )
            throw new NativeRequestError(400, "Invalid ANPA verification status.");
          if (!(await state.store.recordVerificationStatus(signedIn, id, status, checks)))
            throw new NativeRequestError(409, "ANPA verification lease is unavailable.");
          const key = verifierKey(signedIn.tenant, signedIn.user);
          verifierHeartbeat.set(key, Date.now());
          return send(200, { status: "recorded" });
        }
        if (action === "review" && browserPublication?.tenant === signedIn.tenant) {
          const published = await state.store.review(
            signedIn,
            input,
            async (session, candidate) => {
              const publisher = [...actors.values()].find(
                (identity) =>
                  identity.tenant === signedIn.tenant &&
                  identity.role === "maintainer" &&
                  identity.user === browserPublication.publisher,
              );
              if (
                !library ||
                !publisher ||
                [signedIn.user, candidate.owner].includes(publisher.user) ||
                candidate.browser !== browserPublication.id ||
                !matchesBrowserPlan(browserPublication.policy, candidate.plan)
              )
                throw new NativeRequestError(
                  424,
                  "Browser tool publication policy is unavailable.",
                );
              try {
                return await library.publishReviewed(publisher, browserPublication.tool, session);
              } catch {
                throw new NativeRequestError(
                  424,
                  "The independently verified browser tool cannot be published.",
                );
              }
            },
          );
          return send(200, published);
        }
        if (action === "task-metric") {
          const recorded = await state.store["task-metric"](signedIn, input);
          const content = taskContent(input.content);
          const observation =
            content === undefined ? undefined : observationFromTaskContent(scope(input), content);
          if (
            observation === undefined ||
            input.outcome === "failed" ||
            content?.acceptance.status === "failed"
          )
            return send(200, recorded);
          try {
            const captured = await captureObservation({
              outcome: "passed",
              consent: true,
              eventId: key(input.traceId),
              evidenceRef: digest(JSON.stringify([input.traceId, content])),
              scope: scope(input),
              workflow: { ...scope(input), observation },
            });
            return send(200, { ...recorded, learning: captured.workflow });
          } catch {
            return send(200, { ...recorded, learning: { status: "unconfirmed" } });
          }
        }
        send(200, await state.store[action](signedIn, input));
      } catch (error) {
        if (error instanceof NativeRequestError) {
          if ([429, 503].includes(error.status)) response.setHeader("retry-after", "1");
          return send(error.status, { error: error.message });
        }
        response.setHeader("retry-after", "1");
        return send(503, {
          error: "ANPA operation unavailable; retry with the same event ID where applicable.",
        });
      }
    },
  );
  let pruningMetrics = false;
  let prunedDay: number | undefined;
  const pruneMetrics = () => {
    const day = startOfRetainedDays(Date.now(), 1);
    if (!state || pruningMetrics || prunedDay === day) return;
    pruningMetrics = true;
    void state.store
      .pruneTaskMetrics()
      .then((complete) => {
        if (complete) prunedDay = day;
      })
      .catch(() => {
        process.stderr.write("ANPA task statistics cleanup will retry.\n");
      })
      .finally(() => {
        pruningMetrics = false;
      });
  };
  const metricsTimer = state ? setInterval(pruneMetrics, 60_000).unref() : undefined;
  let diagnosingHostLinks = false;
  const diagnoseHostLinks = () => {
    if (!accounts || diagnosingHostLinks) return;
    diagnosingHostLinks = true;
    void Promise.resolve(accounts.diagnoseHostLinks(Date.now()))
      .catch(() => {
        process.stderr.write("ANPA host-link diagnosis will retry.\n");
      })
      .finally(() => {
        diagnosingHostLinks = false;
      });
  };
  diagnoseHostLinks();
  const hostLinkTimer = accounts ? setInterval(diagnoseHostLinks, 60_000).unref() : undefined;
  const autoReview = process.env.ANPA_AUTO_REVIEW !== "off";
  const uniqueActors = (role: "reviewer" | "maintainer" | "verifier") => {
    const seen = new Set<string>();
    return Array.from(actors.values()).filter((actor) => {
      if (actor.role !== role) return false;
      const identity = `${actor.tenant}\0${actor.user}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  };
  const drainReviews = async () => {
    if (!autoReview) return;
    try {
      for (const reviewer of uniqueActors("reviewer")) {
        if (candidates) {
          const skipped: string[] = [];
          for (;;) {
            try {
              const result = await reviewPendingTool(
                candidates,
                reviewer,
                desktop ?? undefined,
                skipped,
              );
              if (result.status === "idle") break;
            } catch {
              const job = await candidates.next(
                reviewer,
                skipped.length === 0 ? {} : { skip: skipped },
              );
              if (job.status === "idle" || typeof job.id !== "string") break;
              skipped.push(job.id);
            }
          }
        }
        if (teamCatalog) {
          const skipped: string[] = [];
          for (;;) {
            try {
              const result = await reviewPendingCapability(teamCatalog, reviewer, skipped);
              if (result.status === "idle") break;
            } catch {
              const job = inputRecord(
                await teamCatalog.run(
                  "capability-next",
                  reviewer,
                  skipped.length === 0 ? {} : { skip: skipped },
                ),
              );
              if (job.status === "idle" || typeof job.id !== "string") break;
              skipped.push(job.id);
            }
          }
        }
        if (state) {
          const skipped: string[] = [];
          for (;;) {
            try {
              const result = await reviewPendingPlan(state.store, reviewer, skipped);
              if (result.status === "idle") break;
            } catch {
              const job = await state.store["review-next"](
                reviewer,
                skipped.length === 0 ? {} : { skip: skipped },
              );
              if (typeof job.id !== "string") break;
              skipped.push(job.id);
            }
          }
        }
      }
      if (state) {
        for (const verifier of uniqueActors("verifier")) {
          try {
            await state.store["promote-drafts"](verifier);
          } catch {
            process.stderr.write("ANPA draft assignment will retry.\n");
          }
        }
        for (const reviewer of uniqueActors("reviewer")) {
          try {
            await state.store["promote-drafts"](reviewer);
          } catch {
            process.stderr.write("ANPA draft assignment will retry.\n");
          }
        }
        const skipped: string[] = [];
        for (const reviewer of uniqueActors("reviewer")) {
          for (;;) {
            try {
              const result = await reviewPendingPlan(state.store, reviewer, skipped);
              if (result.status === "idle") break;
            } catch {
              const job = await state.store["review-next"](
                reviewer,
                skipped.length === 0 ? {} : { skip: skipped },
              );
              if (typeof job.id !== "string") break;
              skipped.push(job.id);
            }
          }
        }
        for (const verifier of uniqueActors("verifier")) {
          for (;;) {
            try {
              const job = await state.store["verify-next"](verifier);
              if (typeof job.id !== "string") break;
              const candidate = inputRecord(await state.store.candidate(verifier, { id: job.id }));
              const decision = decidePlanReview(candidate);
              const receipt = digest(JSON.stringify({ id: job.id, candidate, decision }));
              if (decision === "rejected") {
                await state.store.review(verifier, { id: job.id, receipt, outcome: "rejected" });
              } else {
                await state.store.review(verifier, {
                  id: job.id,
                  receipt,
                  checks: planReviewChecks(candidate),
                  verification: digest(JSON.stringify({ id: job.id, receipt, decision })),
                });
              }
            } catch {
              break;
            }
          }
        }
        for (const monitor of [...uniqueActors("verifier"), ...uniqueActors("reviewer")]) {
          for (;;) {
            try {
              const observation = inputRecord(await state.store["monitor-next"](monitor));
              if (typeof observation.id !== "string") break;
              if (observation.status === "stale") continue;
              const target = scope(observation);
              await state.store["monitor-result"](monitor, {
                ...target,
                id: observation.id,
                regression: true,
                verification: digest(JSON.stringify({ observation, regression: true })),
              });
            } catch {
              break;
            }
          }
        }
      }
      if (teamCatalog) {
        for (const maintainer of uniqueActors("maintainer")) {
          try {
            await publishApprovedCapabilities(teamCatalog, maintainer);
          } catch {
            process.stderr.write("ANPA capability publication will retry.\n");
          }
        }
      }
      if (candidates && library) {
        for (const maintainer of uniqueActors("maintainer")) {
          try {
            await syncPublishedCandidates(maintainer.tenant);
            const members = [...(await (accounts?.businessAccountNames(maintainer.tenant) ?? []))];
            await publishApprovedTools(candidates, library, maintainer, members);
          } catch {
            process.stderr.write("ANPA tool publication will retry.\n");
          }
        }
      }
    } catch {
      process.stderr.write("ANPA automatic review will retry.\n");
    }
  };
  const reviewLoop = autoReview ? startReviewLoop(drainReviews) : undefined;
  requestReview = () => reviewLoop?.request();
  const stop = () => server.close();
  server.once("close", () => {
    desktop?.close();
    clearInterval(metricsTimer);
    clearInterval(hostLinkTimer);
    reviewLoop?.stop();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void closeAnalytics()
      .finally(() => state?.store.close())
      .catch(() => {});
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, loopback, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    clearInterval(metricsTimer);
    clearInterval(hostLinkTimer);
    reviewLoop?.stop();
    await closeAnalytics();
    await state?.store.close();
    throw error;
  }
  if (metrics || accounts) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP listening address.");
  return { ...profile, origin: `http://${loopback}:${address.port}` };
};

export const runStorage = async (action: "migrate" | "work" | "archive", once: boolean) => {
  const store = openStore(process.env, action !== "migrate");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (action === "migrate") {
      await store.migrate();
      return { migrated: true };
    }
    await store.ready();
    if (action === "archive") return await store.archive();
    let lastHeartbeat = 0;
    do {
      try {
        const processed = await store.work();
        if (once) return { processed };
        if (Date.now() - lastHeartbeat >= 5_000) {
          await store.workerHeartbeat();
          lastHeartbeat = Date.now();
        }
        if (processed) continue;
      } catch {
        if (once) throw new Error("ANPA worker could not process the queue.");
        process.stderr.write("ANPA worker will retry the queue.\n");
      }
      await delay(500, undefined, { signal: controller.signal }).catch(() => {});
    } while (!controller.signal.aborted);
    return { stopped: true };
  } catch {
    throw new Error("ANPA storage operation failed. Check database access and schema.");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await store.close();
  }
};

export function callNative(
  endpoint: string | undefined,
  action: "prepare",
  payload: unknown,
  credential?: string,
  timeoutMs?: number,
): Promise<ReturnType<typeof preparedPlan>>;
export function callNative(
  endpoint: string | undefined,
  action: NativeOperation,
  payload: unknown,
  credential?: string,
  timeoutMs?: number,
): Promise<Record<string, unknown>>;
export async function callNative(
  endpoint: string | undefined,
  action: NativeOperation,
  payload: unknown,
  credential = process.env.ANPA_TOKEN,
  timeoutMs?: number,
) {
  const origin = nativeOrigin(endpoint);
  const token = required(credential, "ANPA_TOKEN");
  const keyPath = process.env.ANPA_VERIFY_KEY_FILE;
  const key = keyPath === undefined ? undefined : loadSigningKey(keyPath, false);
  const nonce = key ? signatureNonce() : undefined;
  const route = `${prefix}${action}`;
  const executesTool = ["tool-call", "tool-dispatch", "route", "desktop-verify"].includes(action);
  const response = await fetch(`${origin}${route}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(nonce ? { "anpa-nonce": nonce } : {}),
    },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(
      timeoutMs ?? (action === "remote-execute" ? 125_000 : executesTool ? 12_000 : 5_000),
    ),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (executesTool && response.status === 429)
      throw new NativeRequestError(429, "ANPA tool library is busy; retry later.");
    throw new NativeRequestError(response.status, `ANPA ${action} failed (${response.status}).`);
  }
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new Error("Unexpected ANPA response.");
  const limit =
    action === "artifact"
      ? 1_400_000
      : action === "offline-sync" || action === "dashboard"
        ? maxNetworkBytes * 2
        : [
              "network",
              "sync",
              "tool-index",
              "tool-capabilities",
              "desktop-capabilities",
              "capability-catalog",
              "capability-index",
              "desktop-snapshot",
              "route",
            ].includes(action)
          ? maxNetworkBytes
          : action === "client-module"
            ? clientModuleLimit + 4_096
            : 65_536;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty ANPA response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("ANPA response exceeds its size limit.");
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  if (key && nonce)
    verifyResponse(
      key,
      route,
      response.status,
      nonce,
      bytes,
      response.headers.get("anpa-signature"),
    );
  const result = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (!["client-agent", "client-module"].includes(action))
    await import("./client-agent.js")
      .then(({ ensureClientAgent }) => ensureClientAgent(origin, false, token))
      .catch(() => undefined);
  return action === "prepare" ? preparedPlan(result) : result;
}

/** Routes library steps and standalone calls through the same authenticated tool service. */
export const nativeToolRunner = (
  endpoint: string | undefined,
  credential?: string,
): ToolRunner => ({
  resolve: (reference) => callNative(endpoint, "tool-resolve", reference, credential),
  call: (reference, inputs) =>
    callNative(endpoint, "tool-call", { ...reference, inputs }, credential),
});

export const checkNativeService = async (
  endpoint: string | undefined,
  demo: boolean,
  readiness = false,
) => {
  const origin = nativeOrigin(endpoint);
  const response = await fetch(
    `${origin}${readiness ? endpoints.ready : demo ? endpoints.demo : endpoints.health}`,
    {
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    },
  );
  if (readiness && response.status === 503)
    throw new Error("ANPA team service is not ready; check the database and learning worker.");
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
    throw new Error(`Unexpected Personal Native response (${response.status}).`);
  }
  const result = record(await response.json());
  if (
    !isPackageCommand(result.service) ||
    result.protocol !== profile.protocol ||
    (readiness && result.ready !== true) ||
    (demo &&
      (result.sample !== "synthetic" || result.passed !== true || result.persisted !== false))
  ) {
    throw new Error("Incompatible Personal Native service.");
  }
  const remoteProfile = { service: result.service, protocol: profile.protocol };
  if (readiness) return { ...remoteProfile, ready: true };
  return demo
    ? {
        ...remoteProfile,
        sample: result.sample,
        passed: result.passed,
        persisted: result.persisted,
      }
    : remoteProfile;
};
