import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { endpointUrl, record, required } from "../client.js";
import { isPackageCommand, packageCommand } from "../deployment.js";
import { accountInfo, openAccounts, openSqlAccounts, staticAccountDashboard } from "./accounts.js";
import { dashboardApiCalls, dashboardSection, dashboardTasks } from "./dashboard.js";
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
import { continueInHost, routeHostAction, workflowRouteResult } from "./host-route.js";
import {
  buildNetworkEntry,
  buildSharedEntry,
  maxNetworkBytes,
  networkEntryOperation,
  sharedIndexOperation,
} from "./network.js";
import {
  commonProject,
  digest,
  feedbackSignal,
  finishSignal,
  inputRecord,
  NativeRequestError,
  preparedPlan,
  scope,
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
import { loadActors, openStore } from "./storage.js";
import { startOfRetainedDays } from "./task-metrics.js";
import { createToolCandidateStore } from "./tool-candidates.js";
import { createToolLibrary, toolLibraryRoles } from "./tool-library.js";
import { openSqlToolMetrics, openToolMetrics } from "./tool-metrics.js";
import type { ToolRunner } from "./tool-reference.js";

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
  "verify-next": "verifier",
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
  "tool-candidate-review": "reviewer",
} as const;
type CandidateOperation = keyof typeof candidateOperations;
type Operation =
  | keyof typeof operations
  | DesktopOperation
  | CatalogOperation
  | ToolLibraryOperation
  | CandidateOperation
  | "analytics"
  | "dashboard"
  | "whoami"
  | "permissions"
  | "register";
type NativeOperation = Operation | typeof sharedIndexOperation;
const isToolLibraryOperation = (value: string): value is ToolLibraryOperation =>
  Object.hasOwn(toolLibraryRoles, value);
const isCandidateOperation = (value: string): value is CandidateOperation =>
  Object.hasOwn(candidateOperations, value);
const prefix = "/v1/anpa/";
const demoResult = () => ({
  sample: "synthetic",
  passed: [2, 3].reduce((sum, value) => sum + value) === 5,
  persisted: false,
});

export const serveNative = async (args: string[]) => {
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
                imported.source, tools.retired, desktop_catalog.payload
         FROM anpa_accounts account
         LEFT JOIN anpa_account_tokens token ON token.tenant=account.tenant AND token.username=account.username
         LEFT JOIN anpa_call_metrics metric ON metric.tenant=account.tenant AND metric.username=account.username
         LEFT JOIN anpa_call_metric_writers writer ON 1=0
         LEFT JOIN anpa_storage_imports imported ON 1=0
         LEFT JOIN anpa_tool_library tools ON 1=0
         LEFT JOIN anpa_desktop_catalog desktop_catalog ON 1=0 LIMIT 0`,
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
  const projectVerifiers = (tenant: string, project: string) =>
    verifiers.get(JSON.stringify([tenant, project]));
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
      };
      const noBody =
        !request.headers["transfer-encoding"] &&
        [undefined, "0"].includes(request.headers["content-length"]);
      const valid = request.method === "GET" && noBody;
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
            ? { ...profile, ...(request.url === endpoints.demo ? demoResult() : {}) }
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
            : operation === "permissions"
              ? accounts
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
      if (!enabled && operation !== "dashboard") return send(404, { error: "not_found" });
      const action = operation as Operation;
      const auth = request.headers.authorization;
      const token = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
      const hash = token && token.length <= 512 ? digest(token) : undefined;
      let actor = hash ? actors.get(hash) : undefined;
      if (!actor && hash && accounts) {
        try {
          actor = await accounts.find(hash);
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
      if (!actor && action !== "register") return send(401, { error: "unauthorized" });
      if (action === "dashboard" && actor) {
        try {
          if (((await accounts?.info(actor)) ?? accountInfo(actor)).role !== "admin")
            return send(403, { error: "forbidden" });
        } catch {
          return send(503, { error: "accounts_unavailable" });
        }
      }
      if (metrics && actor && action !== "analytics" && action !== "dashboard")
        measured = { tenant: actor.tenant, username: actor.user, name: requested };
      if (action === "task-metric" && !taskMetricsEnabled) return send(404, { error: "not_found" });
      if (
        actor &&
        action !== "analytics" &&
        action !== "dashboard" &&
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
          !(actor.role === "reviewer" && ["tool-candidate", "desktop-inspect"].includes(action)) &&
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
          if (!accounts || !token || Object.keys(input).length)
            return send(400, { error: "invalid_request" });
          const registered = await accounts.register(token);
          measured = { tenant: registered.tenant, username: registered.user, name: requested };
          return send(200, await accounts.info(registered));
        }
        if (!actor) return send(401, { error: "unauthorized" });
        if (action === "dashboard") {
          if (Object.keys(input).length) return send(400, { error: "invalid_request" });
          const { tenant } = actor;
          const admin = actor;
          const callMetrics = metrics;
          const [
            account,
            plans,
            toolCandidates,
            publishedTools,
            desktopCapabilities,
            apiCalls,
            tasks,
          ] = await Promise.all([
            dashboardSection(
              tenant,
              accounts?.dashboard ??
                ((selectedTenant) => staticAccountDashboard(selectedTenant, actors)),
            ),
            dashboardSection(
              tenant,
              state &&
                (async () => {
                  const [counts, queue] = await Promise.all([
                    state.store.analyticsStorage(admin),
                    state.store["queue-status"](admin),
                  ]);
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
                  };
                }),
            ),
            dashboardSection(tenant, candidates?.dashboard),
            dashboardSection(tenant, library?.dashboard),
            dashboardSection(tenant, teamCatalog?.dashboard),
            dashboardSection(
              tenant,
              callMetrics &&
                (async (selectedTenant) => ({
                  ...(state
                    ? await dashboardApiCalls(state.store.data, selectedTenant)
                    : {
                        dailySeries: String(
                          (await callMetrics.storage(selectedTenant)).dailySeries,
                        ),
                        kind: "all",
                      }),
                  persistedOnly: true,
                })),
            ),
            dashboardSection(
              tenant,
              state &&
                (async () => ({
                  ...dashboardTasks((await state.store["task-report"](admin)).days),
                  collectionEnabled: taskMetricsEnabled,
                })),
            ),
          ]);
          return send(200, {
            tenant,
            account: { role: "admin", ...account },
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
          return send(200, (await accounts?.info(actor)) ?? accountInfo(actor));
        }
        if (action === "permissions") {
          if (!accounts) return send(404, { error: "not_found" });
          return send(200, await accounts.grant(actor, input));
        }
        if (action === "task-trace") {
          const role = ((await accounts?.info(actor)) ?? accountInfo(actor)).role;
          if (!["maintainer", "admin"].includes(role)) return send(403, { error: "forbidden" });
          if (!state) return send(404, { error: "not_found" });
          return send(200, await state.store["task-trace"](actor, input, role === "admin"));
        }
        if (action === "analytics") {
          const { view, ...query } = input;
          const role = ((await accounts?.info(actor)) ?? accountInfo(actor)).role;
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
            return send(200, { view, ...(await metrics.report(actor.tenant, query)) });
          }
          if (view === "storage") {
            if (Object.keys(query).some((field) => field !== "after"))
              throw new NativeRequestError(400, "Invalid ANPA storage analytics query.");
            const [plans, tools, callMetrics] = await Promise.all([
              state?.store.analyticsStorage(actor),
              library?.storage(actor.tenant, query),
              metrics?.storage(actor.tenant),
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
              return send(200, { view, ...(await state.store.analyticsUsers(actor, query)) });
            if (view === "tasks") {
              return send(200, { view, ...(await state.store.analyticsTasks(actor, query)) });
            }
            return send(200, { view, ...(await state.store.analyticsCompare(actor, query)) });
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
              actor,
              input,
              independentReviewers(actor.tenant, actor.user),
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
              actor,
              input,
              independentReviewers(actor.tenant, actor.user),
              desktopTasks && port && local ? (task) => desktopTasks.issue(task, port) : undefined,
            ),
          );
        }
        if (isToolLibraryOperation(action)) {
          if (!library) return send(404, { error: "not_found" });
          return send(200, await library.run(action, actor, input));
        }
        if (isCandidateOperation(action)) {
          if (!candidates) return send(404, { error: "not_found" });
          if (action === "tool-candidates") return send(200, await candidates.list(actor, input));
          if (action === "tool-candidate") return send(200, await candidates.get(actor, input));
          if (action === "tool-candidate-review")
            return send(200, await candidates.review(actor, input));
          if (
            input.outcome === "passed" &&
            input.consent === true &&
            !independentReviewers(actor.tenant, actor.user).some(
              (name) => name === input.reviewerId,
            )
          )
            throw new NativeRequestError(400, "Select an authorized independent reviewer.");
          return send(200, await candidates.capture(actor, input));
        }
        if (action === "observe") {
          const skipped = { status: "skipped" } as const;
          if (input.outcome !== "passed" || input.consent !== true)
            return send(200, { tools: skipped, workflow: skipped });
          const recordTools = async () => {
            if (input.tools === undefined || !candidates) return skipped;
            const reviewers = independentReviewers(actor.tenant, actor.user);
            const reviewer = input.reviewerId === undefined ? reviewers[0] : input.reviewerId;
            if (!reviewers.some((name) => name === reviewer))
              return { status: "reviewer_required" };
            return candidates.capture(actor, {
              eventId: input.eventId,
              evidenceRef: input.evidenceRef,
              reviewerId: reviewer,
              consent: true,
              outcome: "passed",
              observation: input.tools,
            });
          };
          const recordWorkflow = async () => {
            if (input.workflow === undefined || !state) return skipped;
            const workflow = inputRecord(input.workflow);
            const observation = inputRecord(workflow.observation);
            if (
              observation.operation === undefined ||
              observation.scenario === undefined ||
              observation.targetInput === undefined
            )
              return skipped;
            const target = scope({
              project: workflow.project ?? commonProject,
              task: workflow.task ?? observation.scenario,
            });
            const verifier = projectVerifiers(actor.tenant, target.project)?.get(target.task);
            if (!verifier || verifier === actor.user || workflow.publication === undefined)
              return skipped;
            const event = finishSignal({
              ...target,
              observation,
              publication: workflow.publication,
              evidence: workflow.evidence,
              eventId: input.eventId,
              sourceRef: input.evidenceRef,
              reviewerId: verifier,
              automated: true,
              consent: true,
              outcome: "passed",
            });
            return event ? state.store.finish(actor, event) : skipped;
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
          return send(200, { tools: results[0], workflow: results[1] });
        }
        if (action === "route") {
          const result = await routeHostAction(
            input,
            async (request) => {
              if (request.capability === desktopCapability)
                return desktop ? desktop.route(actor, request) : continueInHost;
              return library ? library.route(actor, request) : continueInHost;
            },
            async (request) => {
              const { project, task } = request;
              if (!state || !projectVerifiers(actor.tenant, project)?.has(task))
                return continueInHost;
              const snapshot = await state.store.sync(actor, { project, task, exact: true });
              return snapshot.shared
                ? workflowRouteResult(request, project, task, snapshot.prepared)
                : continueInHost;
            },
            async (request) => {
              if (!state) return continueInHost;
              const { project, operation, scenario } = request;
              const match = await state.store.workflowForOperation(
                actor,
                { project, operation, scenario },
                {
                  project: new Set(projectVerifiers(actor.tenant, project)?.keys()),
                  common: new Set(projectVerifiers(actor.tenant, commonProject)?.keys()),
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
            buildNetworkEntry(actor.tenant, [
              ...(state ? ([sharedIndexOperation] as const) : []),
              ...(library ? (["tool-index"] as const) : []),
              ...(teamCatalog ? (["capability-index"] as const) : []),
            ]),
          );
        }
        if (!state) return send(404, { error: "not_found" });
        if (sharedIndex) {
          const { catalog: index, ...page } = await state.store.catalog(actor, input);
          return send(200, { index, ...page });
        }
        const feedbackAccount = () => digest(JSON.stringify([actor.tenant, actor.user]));
        if (action === "retry-policy") return send(200, { retryLimit });
        if (action === "feedback-account") return send(200, { account: feedbackAccount() });
        if (action === "sync") {
          const result = await state.store.sync(actor, input);
          return send(200, {
            ...result,
            retryLimit,
            ...(actor.role === "owner" ? { feedbackAccount: feedbackAccount() } : {}),
          });
        }
        if (action === "offline-sync") {
          if (!signingKey || process.env.ANPA_OFFLINE_EXPORT !== "on")
            throw new NativeRequestError(404, "Offline synchronisation is disabled.");
          const target = scope(input);
          const snapshot = await state.store.sync(actor, target);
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
          const result = await remoteExecution(
            remotePolicy,
            actor,
            target,
            action,
            input,
            () => state.store.remotePlan(actor, target),
            library
              ? {
                  resolve: (reference) => library.run("tool-resolve", actor, { ...reference }),
                  call: (reference, inputs) =>
                    library.run("tool-call", actor, { ...reference, inputs }),
                }
              : undefined,
          );
          return send(200, result);
        }
        const target =
          action === "feedback" ||
          ((action === "finish" || action === "submit") && input.publication !== undefined)
            ? scope(input)
            : undefined;
        const verifier = target && projectVerifiers(actor.tenant, target.project)?.get(target.task);
        if (verifier === actor.user)
          throw new NativeRequestError(400, "Independent verifier required.");
        if (action === "feedback") {
          if (input.account !== undefined && input.account !== feedbackAccount())
            throw new NativeRequestError(403, "ANPA feedback belongs to a different account.");
          const event = feedbackSignal(input);
          if (!event || !verifier) return send(200, { status: "skipped" });
          return send(200, await state.store.feedback(actor, event, verifier));
        }
        const routed = verifier
          ? { ...input, reviewerId: verifier, automated: true }
          : { ...input, automated: false };
        const requireReviewer = (reviewerId: unknown) => {
          if (
            !Array.from(actors.values()).some(
              (candidate) =>
                candidate.tenant === actor.tenant &&
                candidate.role === "reviewer" &&
                candidate.user === reviewerId &&
                candidate.user !== actor.user,
            )
          )
            throw new NativeRequestError(400, "Select an authorized independent reviewer.");
        };
        if (action === "finish") {
          const event = finishSignal(routed);
          if (!event) return send(200, { status: "skipped" });
          if (!verifier) requireReviewer(event.reviewerId);
          const result = await state.store.finish(actor, event);
          return send(result.status === "queued" ? 202 : 200, result);
        }
        if (action === "submit") {
          if (!verifier) requireReviewer(input.reviewerId);
          return send(202, await state.store.submit(actor, routed));
        }
        send(200, await state.store[action](actor, input));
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
  const stop = () => server.close();
  server.once("close", () => {
    desktop?.close();
    clearInterval(metricsTimer);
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
      : action === "offline-sync"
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
