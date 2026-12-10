export const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return Object.fromEntries(Object.entries(value));
};

export const required = (value: unknown, description: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing ${description}.`);
  return value.trim();
};

export const endpointUrl = (value: string, allowLoopbackHttp = true) => {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(
        allowLoopbackHttp &&
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  ) {
    throw new Error(
      allowLoopbackHttp
        ? "Use an HTTPS service origin or loopback HTTP for development."
        : "Use an HTTPS service origin for the packaged deployment.",
    );
  }
  return url.origin;
};

export const readDeploymentDefaults = (input: unknown) => {
  if (input === undefined) return undefined;
  const defaults = record(input);
  if (Object.keys(defaults).some((key) => !["url", "project"].includes(key))) {
    throw new Error("Packaged deployment defaults may only contain a service URL and project.");
  }
  const project = required(defaults.project, "packaged project");
  if (project.length > 80) throw new Error("Packaged project must not exceed 80 characters.");
  return { url: endpointUrl(required(defaults.url, "packaged service URL"), false), project };
};

export const readNativeDeploymentOrigin = (input: unknown) => {
  if (input === undefined) return undefined;
  const defaults = record(input);
  if (Object.keys(defaults).some((key) => key !== "url")) {
    throw new Error("Packaged Personal Native defaults may only contain a service URL.");
  }
  return endpointUrl(required(defaults.url, "packaged Personal Native service URL"), false);
};

export const createClient = (endpoint: string, token: string) => {
  const origin = endpointUrl(endpoint);
  return async (path: string, input?: Record<string, unknown>) => {
    const response = await fetch(`${origin}/v1/team${path}`, {
      method: input === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
      redirect: "error",
      signal: AbortSignal.timeout(40_000),
    });
    if (!response.headers.get("content-type")?.includes("application/json")) {
      throw new Error(`Unexpected service response (${response.status}).`);
    }
    const content = record(await response.json());
    if (!response.ok) {
      const code = content.error;
      throw new Error(
        typeof code === "string" && /^[a-z_]{1,40}$/u.test(code)
          ? `${code} (${response.status})`
          : `Service request failed (${response.status}).`,
      );
    }
    return content;
  };
};

export const taskPath = (value: unknown) => {
  const taskId = required(value, "task ID");
  if (!/^[a-f0-9-]{36}$/u.test(taskId)) throw new Error("Invalid task ID.");
  return `/tasks/${taskId}`;
};

export const connect = async (
  client: ReturnType<typeof createClient>,
  expectedProject?: string,
) => {
  const profile = await client("");
  if (profile.protocol !== 1) throw new Error("Incompatible team API version.");
  const project = required(profile.project, "server project");
  if (expectedProject !== undefined && expectedProject.trim() !== project) {
    throw new Error("The service project differs from the expected project.");
  }
  if (profile.role !== "member" && profile.role !== "verifier") {
    throw new Error("Unknown team role.");
  }
  return { protocol: profile.protocol, project, role: profile.role };
};
