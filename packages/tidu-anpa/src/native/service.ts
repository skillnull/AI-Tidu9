import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { endpointUrl, record, required } from "../client.js";
import { isPackageCommand, packageCommand } from "../deployment.js";
import { accountInfo, openAccounts } from "./accounts.js";
import { directoryIdentity } from "./directory.js";
import { buildSharedEntry, maxNetworkBytes, sharedIndexOperation } from "./network.js";
import {
  digest,
  feedbackSignal,
  finishSignal,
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
import { createToolLibrary, toolLibraryRoles } from "./tool-library.js";
import { openToolMetrics } from "./tool-metrics.js";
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
type Operation =
  | keyof typeof operations
  | ToolLibraryOperation
  | "analytics"
  | "whoami"
  | "permissions"
  | "register";
type NativeOperation = Operation | typeof sharedIndexOperation;
const isToolLibraryOperation = (value: string): value is ToolLibraryOperation =>
  Object.hasOwn(toolLibraryRoles, value);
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
  const metricsPath = process.env.ANPA_ANALYTICS_FILE;
  const accountsPath = process.env.ANPA_ACCOUNTS_FILE;
  const registrationTenant = process.env.ANPA_REGISTRATION_TENANT;
  if (registrationTenant !== undefined && !accountsPath)
    throw new Error("ANPA_REGISTRATION_TENANT requires ANPA_ACCOUNTS_FILE.");
  const databaseConfigured =
    process.env.ANPA_MYSQL_URL !== undefined || process.env.ANPA_SQLSERVER_URL !== undefined;
  const actors =
    databaseConfigured ||
    toolDirectory !== undefined ||
    metricsPath !== undefined ||
    accountsPath !== undefined
      ? loadActors(required(process.env.ANPA_IDENTITIES_FILE, "ANPA_IDENTITIES_FILE"))
      : new Map<string, never>();
  const state = databaseConfigured ? { store: openStore(process.env) } : undefined;
  try {
    await state?.store.ready();
  } catch {
    await state?.store.close();
    throw new Error("ANPA database unavailable or not migrated.");
  }
  const verifiers = new Map<string, string>();
  for (const actor of actors.values()) {
    if (directory && actor.user.startsWith("dir-")) {
      await state?.store.close();
      throw new Error("Static ANPA identities cannot use the reserved directory identity prefix.");
    }
    for (const { project, task } of actor.scopes ?? []) {
      const route = JSON.stringify([actor.tenant, project, task]);
      const existing = verifiers.get(route);
      if (existing && existing !== actor.user) {
        await state?.store.close();
        throw new Error("ANPA requires one verifier identity per automatic scope.");
      }
      verifiers.set(route, actor.user);
    }
  }
  let metrics: Awaited<ReturnType<typeof openToolMetrics>> | undefined;
  let accounts: Awaited<ReturnType<typeof openAccounts>> | undefined;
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
    if (accountsPath !== undefined)
      accounts = await openAccounts(accountsPath, registrationTenant, actors);
    metrics = metricsPath === undefined ? undefined : await openToolMetrics(metricsPath);
    if (toolDirectory !== undefined)
      library = createToolLibrary(
        toolDirectory,
        undefined,
        metrics === undefined ? undefined : (call) => metrics?.record(call),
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
      const enabled =
        operation === "register"
          ? accounts && registrationTenant
          : operation === "permissions"
            ? accounts
            : operation === "whoami"
              ? actors.size > 0
              : operation === "analytics"
                ? state || library || metrics
                : toolOperation
                  ? library
                  : state && Object.hasOwn(operations, operation);
      if (!enabled) return send(404, { error: "not_found" });
      const action = operation as Operation;
      const auth = request.headers.authorization;
      const token = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
      const hash = token && token.length <= 512 ? digest(token) : undefined;
      let actor = hash ? actors.get(hash) : undefined;
      if (!actor && hash && accounts) {
        try {
          actor = accounts.find(hash);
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
      if (metrics && actor && action !== "analytics")
        measured = { tenant: actor.tenant, username: actor.user, name: requested };
      if (action === "task-metric" && process.env.ANPA_TASK_METRICS !== "on")
        return send(404, { error: "not_found" });
      if (
        actor &&
        action !== "analytics" &&
        action !== "task-trace" &&
        action !== "permissions" &&
        action !== "whoami" &&
        action !== "register"
      ) {
        const role = isToolLibraryOperation(action) ? toolLibraryRoles[action] : operations[action];
        if (
          actor.role !== (role === "member" ? "owner" : role) &&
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
          const registered = accounts.register(token);
          measured = { tenant: registered.tenant, username: registered.user, name: requested };
          return send(200, accounts.info(registered));
        }
        if (!actor) return send(401, { error: "unauthorized" });
        if (action === "whoami") {
          if (Object.keys(input).length) return send(400, { error: "invalid_request" });
          return send(200, accounts?.info(actor) ?? accountInfo(actor));
        }
        if (action === "permissions") {
          if (!accounts) return send(404, { error: "not_found" });
          return send(200, accounts.grant(actor, input));
        }
        if (action === "task-trace") {
          const role = (accounts?.info(actor) ?? accountInfo(actor)).role;
          if (!["maintainer", "admin"].includes(role)) return send(403, { error: "forbidden" });
          if (!state) return send(404, { error: "not_found" });
          return send(200, await state.store["task-trace"](actor, input, role === "admin"));
        }
        if (action === "analytics") {
          const { view, ...query } = input;
          const role = (accounts?.info(actor) ?? accountInfo(actor)).role;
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
            const [plans, tools] = await Promise.all([
              state?.store.analyticsStorage(actor),
              library?.storage(actor.tenant, query),
            ]);
            return send(200, {
              view,
              plans: plans ?? null,
              tools: tools ?? null,
              callMetrics: metrics?.storage(actor.tenant) ?? null,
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
        if (isToolLibraryOperation(action)) {
          if (!library) return send(404, { error: "not_found" });
          return send(200, await library.run(action, actor, input));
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
        const verifier =
          target && verifiers.get(JSON.stringify([actor.tenant, target.project, target.task]));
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
    clearInterval(metricsTimer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void closeAnalytics();
    void state?.store.close().catch(() => {});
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
): Promise<ReturnType<typeof preparedPlan>>;
export function callNative(
  endpoint: string | undefined,
  action: NativeOperation,
  payload: unknown,
  credential?: string,
): Promise<Record<string, unknown>>;
export async function callNative(
  endpoint: string | undefined,
  action: NativeOperation,
  payload: unknown,
  credential = process.env.ANPA_TOKEN,
) {
  const origin = nativeOrigin(endpoint);
  const token = required(credential, "ANPA_TOKEN");
  const keyPath = process.env.ANPA_VERIFY_KEY_FILE;
  const key = keyPath === undefined ? undefined : loadSigningKey(keyPath, false);
  const nonce = key ? signatureNonce() : undefined;
  const route = `${prefix}${action}`;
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
      action === "remote-execute" ? 125_000 : action === "tool-call" ? 12_000 : 5_000,
    ),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (action === "tool-call" && response.status === 429)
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
        : ["network", "sync", "tool-index"].includes(action)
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
