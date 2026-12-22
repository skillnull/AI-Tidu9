import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { record, required } from "../client.js";
import { type Actor, loadActors } from "./identities.js";
import { digest, key } from "./plan.js";
import { isServiceAction, serviceControlPath } from "./service-control.js";

const run = promisify(execFile);

type ControlSettings = {
  identityFile: string;
  tenant: string;
  container: string;
  dockerExecutable: string;
};

export function createServiceController(settings: ControlSettings) {
  const { identityFile, tenant, container, dockerExecutable } = settings;
  if (!isAbsolute(identityFile) || !isAbsolute(dockerExecutable))
    throw new Error("Use absolute paths for the identity file and Docker executable.");
  key(tenant);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(container))
    throw new Error("Invalid Docker container name.");
  if (
    ![...loadActors(identityFile).values()].some(
      (actor) => actor.tenant === tenant && actor.bootstrapAdmin,
    )
  )
    throw new Error("The control tenant requires an administrator in its identity file.");

  const docker = (args: string[]) =>
    run(dockerExecutable, ["--host=unix:///var/run/docker.sock", "container", ...args], {
      env: { PATH: "/usr/bin:/bin" },
      maxBuffer: 8192,
      timeout: 50_000,
    });
  let changing = false;

  return createServer(
    { requestTimeout: 5_000, headersTimeout: 5_000, maxHeaderSize: 4096 },
    async (request, response) => {
      const send = (status: number, data: Record<string, unknown>) => {
        response.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(data));
      };
      const path = request.url;
      const action = path?.startsWith(serviceControlPath)
        ? path.slice(serviceControlPath.length)
        : undefined;
      if (!isServiceAction(action)) return send(404, { error: "not_found" });
      if (request.method !== "POST") return send(405, { error: "method_not_allowed" });
      if (
        request.headers["transfer-encoding"] !== undefined ||
        ![undefined, "0"].includes(request.headers["content-length"])
      ) {
        response.setHeader("connection", "close");
        return send(400, { error: "unexpected_request_body" });
      }
      const token = /^Bearer ([^\s]{1,512})$/u.exec(request.headers.authorization ?? "")?.[1];
      if (!token) return send(401, { error: "unauthorized" });
      let actor: Actor | undefined;
      try {
        // Re-read the private file so revocations take effect even when the application is stopped.
        actor = loadActors(identityFile).get(digest(token));
      } catch {
        return send(503, { error: "identity_unavailable" });
      }
      if (!actor) return send(401, { error: "unauthorized" });
      if (!actor.bootstrapAdmin || actor.tenant !== tenant)
        return send(403, { error: "forbidden" });

      const mutation = action !== "status";
      if (changing && mutation) return send(409, { error: "busy" });
      if (mutation) changing = true;
      try {
        if (mutation) await docker([action, container]);
        const { stdout } = await docker(["inspect", "--format", "{{json .State}}", container]);
        const { Status, Health } = record(JSON.parse(stdout));
        if (typeof Status !== "string") throw new Error("Missing Docker state.");
        const health = Health === undefined ? undefined : record(Health).Status;
        if ((action === "start" || action === "restart") && Status !== "running")
          throw new Error("Container did not reach the running state.");
        if (action === "stop" && !["created", "exited", "dead"].includes(Status))
          throw new Error("Container did not reach the exited state.");
        if (mutation)
          process.stdout.write(
            `ANPA service ${action} by ${actor.tenant}/${actor.user}: ${Status}\n`,
          );
        send(200, { state: Status, ...(typeof health === "string" && { health }) });
      } catch {
        if (mutation)
          process.stderr.write(`ANPA service ${action} by ${actor.tenant}/${actor.user}: failed\n`);
        send(503, { error: "service_control_failed" });
      } finally {
        if (mutation) changing = false;
      }
    },
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      container: { type: "string" },
      tenant: { type: "string" },
      port: { type: "string", default: "9653" },
      docker: { type: "string", default: "/usr/bin/docker" },
    },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  const controller = createServiceController({
    identityFile: required(process.env.ANPA_IDENTITIES_FILE, "ANPA_IDENTITIES_FILE"),
    tenant: required(values.tenant, "--tenant"),
    container: required(values.container, "--container"),
    dockerExecutable: values.docker,
  });
  controller.listen(port, "127.0.0.1");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : "ANPA service control failed."}\n`,
    );
    process.exitCode = 1;
  });
}
