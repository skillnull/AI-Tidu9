import { capability as desktopCapability } from "./desktop/recipe.js";
import {
  commonProject,
  inputRecord,
  key,
  NativeRequestError,
  type preparedPlan,
  scope,
} from "./plan.js";
import { toolId, toolIdentity } from "./tool-reference.js";

export const continueInHost = { status: "continue_in_host" } as const;
export const clarifyTarget = { status: "clarification_required", field: "target" } as const;
export const useLocal = { status: "use_local" } as const;

export const routeTarget = (value: unknown) => {
  if (value === undefined || value === null) return;
  if (typeof value !== "string" || value.length > 512)
    throw new NativeRequestError(400, "Invalid ANPA action target.");
  if (Array.from(value).some((character) => character < " " || character === "\u007f"))
    throw new NativeRequestError(400, "Invalid ANPA action target.");
  return value.normalize("NFC").trim() || undefined;
};

export type HostResource = { ref: string; type: string; role: "target" | "reference" };

export const routeResources = (value: unknown): HostResource[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16)
    throw new NativeRequestError(400, "Expected up to 16 ANPA resource references.");
  const resources = new Map<string, HostResource>();
  for (const entry of value) {
    const resource = inputRecord(entry);
    const { role } = resource;
    const ref = routeTarget(resource.ref);
    if (!ref || (role !== "target" && role !== "reference"))
      throw new NativeRequestError(400, "Invalid ANPA resource reference.");
    const type = key(resource.type);
    resources.set(JSON.stringify([ref, type, role]), { ref, type, role });
  }
  return [...resources.values()];
};

type ActionContext = {
  inputs: Record<string, unknown>;
  resources: HostResource[];
  target?: string;
};
export type HostToolAction = {
  capability: string;
} & ActionContext;
type WorkflowAction = ReturnType<typeof scope> & ActionContext;
type ScenarioAction = { project: string; operation: string; scenario?: string } & ActionContext;
type RoutingResult = { status: string };

export const workflowRouteResult = (
  { target, inputs, resources }: ActionContext,
  project: string,
  task: string,
  prepared: ReturnType<typeof preparedPlan>,
) => {
  const { targetInput, resourcesInput } = prepared.plan ?? {};
  if (!prepared.version || targetInput === undefined) return continueInHost;
  if (typeof targetInput === "string" && target === undefined) return clarifyTarget;
  if (resourcesInput !== undefined && resources.length === 0)
    return { status: "clarification_required", field: "resources" };
  if (
    (typeof targetInput === "string" &&
      Object.hasOwn(inputs, targetInput) &&
      inputs[targetInput] !== target) ||
    (resourcesInput !== undefined && Object.hasOwn(inputs, resourcesInput))
  )
    throw new NativeRequestError(400, "ANPA workflow inputs conflict with the selected resources.");
  return {
    status: "workflow_ready" as const,
    project,
    task,
    ...prepared,
    executionInputs: {
      ...inputs,
      ...(typeof targetInput === "string" ? { [targetInput]: target } : {}),
      ...(resourcesInput === undefined ? {} : { [resourcesInput]: resources }),
    },
  };
};

export const routeLocally = (input: Record<string, unknown>) => {
  if (input.kind === undefined || input.kind === "conversation") return continueInHost;
  if (input.kind !== "tool" && input.kind !== "action" && input.kind !== "workflow")
    throw new NativeRequestError(400, "Invalid ANPA action kind.");
  if (input.local === "denied") return { status: "authorization_denied" };
  const workflow = input.kind === "workflow";
  const hasOperation = input.capability !== undefined;
  const tryWorkflow = input.kind === "action" && hasOperation;
  if (!workflow && !tryWorkflow && input.local === "available") return useLocal;
  if (
    (workflow && (input.project === undefined || input.task === undefined)) ||
    (!workflow && (!hasOperation || (input.local !== "missing" && input.local !== "available")))
  )
    return continueInHost;
};

const routeStatuses = new Set([
  "continue_in_host",
  "use_local",
  "authorization_denied",
  "clarification_required",
  "workflow_ready",
  "tool_executed",
]);
const notStartedCodes = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
const notStartedStatuses = new Set([400, 401, 403, 404, 409, 429]);

export const failedBeforeExecution = (error: unknown) => {
  if (error instanceof NativeRequestError) return notStartedStatuses.has(error.status);
  const cause = error instanceof Error ? error.cause : undefined;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string" &&
    notStartedCodes.has(cause.code)
  );
};

/** A handoff resumes the host conversation without granting or retrying an action. */
export const hostFallback = (error: unknown, executionUnknown = false) => {
  const status = error instanceof NativeRequestError ? error.status : undefined;
  const reason =
    status === 401 || status === 403
      ? "authorization_denied"
      : status === 429
        ? "anpa_limited"
        : status !== undefined && status >= 400 && status < 500 && status !== 404
          ? "anpa_rejected"
          : "anpa_unavailable";
  return {
    ...continueInHost,
    reason,
    retry: false,
    ...(executionUnknown ? { execution: "unknown" } : {}),
  } as const;
};

export const authorizationFallback = (status: "authorization_denied" | "authorization_required") =>
  ({ ...continueInHost, reason: status, retry: false }) as const;

/** A malformed receipt can follow a successful write. Never classify it as an input rejection. */
export const checkToolReceipt = (result: Record<string, unknown>) => {
  try {
    toolIdentity(result);
    inputRecord(result.outputs);
  } catch {
    throw new Error("Invalid ANPA tool receipt.");
  }
};

export const routeWithHostFallback = async (
  input: Record<string, unknown>,
  remote: (timeoutMs: number) => Promise<Record<string, unknown> | undefined>,
) => {
  const fallback = input.local === "available" ? useLocal : continueInHost;
  const unavailable = { ...fallback, reason: "anpa_unavailable" };
  const mayExecuteTool = input.kind !== "workflow" && input.local === "missing";
  try {
    const local = routeLocally(input);
    if (local?.status === "authorization_denied")
      return authorizationFallback("authorization_denied");
    if (local) return local;
    const result = await remote(mayExecuteTool ? 12_000 : 2_500);
    if (!result) return unavailable;
    if (typeof result.status !== "string" || !routeStatuses.has(result.status))
      throw new Error("Invalid ANPA host routing result.");
    if (result.status === "authorization_denied")
      return authorizationFallback("authorization_denied");
    if (result.status === "use_local" && input.local !== "available")
      throw new Error("ANPA cannot grant a missing local capability.");
    if (result.status === "tool_executed") {
      if (!mayExecuteTool) return hostFallback(undefined, true);
      const { outputs } = result;
      if (
        (input.capability === desktopCapability || result.id === desktopCapability) &&
        (result.id !== desktopCapability ||
          !outputs ||
          typeof outputs !== "object" ||
          !("verified" in outputs) ||
          outputs.verified !== true ||
          !("actions" in outputs) ||
          outputs.actions !== 1)
      )
        return {
          ...continueInHost,
          reason: "unverified_result",
          execution: "unknown",
          retry: false,
          receipt: result,
        };
      checkToolReceipt(result);
    }
    return result;
  } catch (error) {
    const handoff = hostFallback(error, mayExecuteTool && !failedBeforeExecution(error));
    if (handoff.reason === "anpa_unavailable" && !handoff.execution) return unavailable;
    return handoff;
  }
};

export const routeHostAction = async (
  input: Record<string, unknown>,
  dispatch: (action: HostToolAction) => Promise<unknown>,
  prepare: (action: WorkflowAction) => Promise<unknown>,
  matchWorkflow: (action: ScenarioAction) => Promise<RoutingResult>,
) => {
  const local = routeLocally(input);
  if (local) return local;
  const explicitTarget = routeTarget(input.target);
  const resources = routeResources(input.resources);
  const targets = new Set(resources.flatMap(({ role, ref }) => (role === "target" ? [ref] : [])));
  if (explicitTarget !== undefined) targets.add(explicitTarget);
  if (targets.size > 1) return clarifyTarget;
  const context = {
    inputs: input.inputs === undefined ? {} : inputRecord(input.inputs),
    resources,
    target: targets.values().next().value,
  };
  if (input.kind === "workflow") {
    return context.target === undefined ? clarifyTarget : prepare({ ...scope(input), ...context });
  }
  const capability = toolId(input.capability);
  if (input.kind === "action") {
    const result = await matchWorkflow({
      project:
        input.project === undefined || input.project === commonProject
          ? commonProject
          : key(input.project),
      operation: capability,
      scenario: input.scenario === undefined ? undefined : key(input.scenario),
      ...context,
    });
    if (result.status !== continueInHost.status) return result;
  }
  if (input.local === "available") return useLocal;
  return dispatch({ capability, ...context });
};
