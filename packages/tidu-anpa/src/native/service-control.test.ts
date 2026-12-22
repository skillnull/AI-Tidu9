import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digest } from "./plan.js";
import { requestServiceControl, serviceControlPath } from "./service-control.js";
import { createServiceController } from "./service-control-server.js";

test("service control requires the configured tenant administrator and works while the container is stopped", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "anpa-control-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const identityFile = join(folder, "identities.json");
  const entries = {
    [digest("fixture-admin")]: { tenant: "demo", user: "operator", role: "admin" },
    [digest("fixture-member")]: { tenant: "demo", user: "member", role: "owner" },
    [digest("fixture-other")]: { tenant: "other", user: "operator", role: "admin" },
  };
  await writeFile(identityFile, JSON.stringify(entries), { mode: 0o600 });
  const dockerExecutable = join(folder, "docker-fixture");
  const state = join(folder, "state");
  const actions = join(folder, "actions");
  await writeFile(state, "exited");
  await writeFile(
    dockerExecutable,
    `#!/bin/sh
set -eu
test "$1" = --host=unix:///var/run/docker.sock
test "$2" = container
dir=$(dirname "$0")
case "$3" in
  inspect)
    test "$4" = --format
    test "$6" = demo
    printf '{"Status":"%s","Health":{"Status":"healthy"}}\\n' "$(cat "$dir/state")"
    ;;
  start|stop|restart)
    test "$4" = demo
    printf '%s\\n' "$3" >> "$dir/actions"
    [ "$3" = stop ] && printf exited > "$dir/state" || printf running > "$dir/state"
    ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const server = createServiceController({
    identityFile,
    tenant: "demo",
    container: "demo",
    dockerExecutable,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  await assert.rejects(requestServiceControl(origin, "start", "fixture-invalid"), { status: 401 });
  await assert.rejects(requestServiceControl(origin, "start", "fixture-member"), { status: 403 });
  await assert.rejects(requestServiceControl(origin, "start", "fixture-other"), { status: 403 });
  const body = await fetch(`${origin}${serviceControlPath}start`, {
    method: "POST",
    headers: { authorization: "Bearer fixture-admin" },
    body: "{}",
  });
  assert.equal(body.status, 400);
  await body.body?.cancel();
  await assert.rejects(readFile(actions), { code: "ENOENT" });
  assert.equal((await requestServiceControl(origin, "status", "fixture-admin")).state, "exited");
  assert.equal((await requestServiceControl(origin, "start", "fixture-admin")).state, "running");
  assert.equal((await requestServiceControl(origin, "restart", "fixture-admin")).state, "running");
  assert.equal((await requestServiceControl(origin, "stop", "fixture-admin")).state, "exited");
  delete entries[digest("fixture-admin")];
  entries[digest("fixture-new-admin")] = { tenant: "demo", user: "operator", role: "admin" };
  await writeFile(identityFile, JSON.stringify(entries));
  await assert.rejects(requestServiceControl(origin, "start", "fixture-admin"), { status: 401 });
  assert.equal(
    (await requestServiceControl(origin, "start", "fixture-new-admin")).state,
    "running",
  );
  assert.equal(await readFile(actions, "utf8"), "start\nrestart\nstop\nstart\n");
});
