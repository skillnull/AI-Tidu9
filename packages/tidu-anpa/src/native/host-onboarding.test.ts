import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildCatalog, buildNetwork, capabilityRoute } from "./network.js";
import { digest, normalizePlan } from "./plan.js";

const exec = promisify(execFile);
const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
const command = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  exec(process.execPath, [entry, "native", ...args], { env });

test("named profiles isolate custom presets and bind the full reviewed verifier", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-profiles-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config");
  const env = { ANPA_CONFIG_DIR: config, PATH: [root, "."].join(delimiter) };
  const preset = join(root, "presets.json");
  const verifier = join(root, "verify.json");
  const tool = process.platform === "win32" ? "test-anpa.exe" : "test-anpa";
  await copyFile(process.execPath, join(root, tool));
  const sample = { id: "sample", command: "test-anpa", delivery: "argv", args: ["{prompt}"] };
  await writeFile(preset, JSON.stringify({ presets: [sample] }));
  await writeFile(
    verifier,
    JSON.stringify({
      executable: process.execPath,
      project: "demo",
      task: "check",
      report: "none",
    }),
  );
  const flags = ["--presets", preset, "--verify", verifier];
  const profile = (name: string, ...args: string[]) => command(env, "--profile", name, ...args);
  const readPreview = async (name: string) =>
    JSON.parse((await profile(name, "detect", "sample", ...flags)).stdout).candidates[0];
  const enable = (name: string, confirmation: string) =>
    profile(name, "enable", "sample", ...flags, "--confirm", confirmation);
  const first = await readPreview("first");
  await assert.rejects(readdir(config), { code: "ENOENT" });
  await assert.rejects(enable("second", first.confirmation), /no longer matches/u);
  await writeFile(
    verifier,
    JSON.stringify({
      executable: process.execPath,
      project: "demo",
      task: "check",
      report: "shared",
      retry: true,
    }),
  );
  await assert.rejects(enable("first", first.confirmation), /no longer matches/u);
  for (const name of ["first", "second"]) {
    const preview = await readPreview(name);
    await enable(name, preview.confirmation);
    assert.equal(JSON.parse((await profile(name, "discover")).stdout).verification, true);
  }
  assert.deepEqual(JSON.parse((await command(env, "profiles")).stdout).profiles, [
    "first",
    "second",
  ]);
  await assert.rejects(readFile(join(config, "host.json")), { code: "ENOENT" });
  await assert.rejects(profile("../outside", "detect"), /lowercase identifier/u);
  await writeFile(preset, JSON.stringify({ presets: [sample, { ...sample, id: "codex" }] }));
  await assert.rejects(profile("first", "detect", "sample", ...flags), /Duplicate/u);
});

const hookCases = [
  { host: "codex", file: "hooks.json", start: "UserPromptSubmit", finish: "Stop" },
  { host: "claude", file: "settings.local.json", start: "UserPromptSubmit", finish: "Stop" },
  { host: "gemini", file: "settings.json", start: "BeforeAgent", finish: "AfterAgent" },
  { host: "cursor", file: "hooks.json", start: "sessionStart", finish: "sessionEnd" },
] as const;

test("native install confirms all detected hosts together and preserves existing configuration", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "anpa-install-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const config = join(root, "config");
  const bin = join(root, "bin");
  const outside = join(root, "outside");
  const env = { ANPA_CONFIG_DIR: config, ANPA_TOKEN: "fixture-credential-only", PATH: bin };
  await Promise.all([mkdir(workspace), mkdir(bin), mkdir(outside)]);
  for (const launcher of ["codex", "claude", "gemini", "cursor-agent"])
    await symlink(process.execPath, join(bin, launcher));
  const install = async (...args: string[]) =>
    JSON.parse(
      (
        await command(
          env,
          "install",
          "demo",
          "check",
          "--workspace",
          workspace,
          "--save-token",
          ...args,
        )
      ).stdout,
    );
  const original = await install("--preview");
  assert.deepEqual(
    original.hosts.map(({ host }: { host: string }) => host),
    ["codex", "claude", "gemini", "cursor"],
  );
  assert.deepEqual(original.missing, []);
  assert.equal(original.hosts.at(-1).authorizationDisplay, "not_supported");
  await assert.rejects(stat(config), { code: "ENOENT" });
  await mkdir(join(workspace, ".claude"));
  const existing = join(workspace, ".claude", "settings.local.json");
  await writeFile(existing, '{"keep":true}\n');
  await symlink(outside, join(workspace, ".gemini"));
  await assert.rejects(install("--confirm", original.confirmation), /preview changed/u);
  const fresh = await install();
  const result = await install("--confirm", fresh.confirmation);
  assert.equal(result.status, "partial");
  assert.equal(await readFile(existing, "utf8"), '{"keep":true}\n');
  assert.deepEqual(await readdir(outside), []);
  assert.equal(JSON.stringify(result).includes(env.ANPA_TOKEN), false);
  for (const { host, status, profile, destination } of result.hosts) {
    if (host === "claude" || host === "gemini") {
      assert.equal(status, "existing_configuration");
      await assert.rejects(stat(profile), { code: "ENOENT" });
      continue;
    }
    assert.equal(status, "written");
    assert.equal((await stat(profile)).mode & 0o777, 0o600);
    assert.equal(
      JSON.parse(await readFile(profile, "utf8")).nativeCredential.token,
      env.ANPA_TOKEN,
    );
    assert.equal((await readFile(destination, "utf8")).includes(env.ANPA_TOKEN), false);
  }
  await assert.rejects(install("--confirm", fresh.confirmation), /preview changed/u);
});

for (const { host, file, start: startEvent, finish: finishEvent } of hookCases)
  test(`${host} native hook preview, scoped verification and credential-bound retry`, {
    skip: process.platform === "win32",
  }, async (context) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "anpa-hooks-")));
    context.after(() => rm(root, { recursive: true, force: true }));
    const config = join(root, "anpa config");
    const workspace = join(root, "test's workspace");
    await mkdir(workspace);
    await mkdir(config);
    const target = { project: "demo", task: "check" };
    const verifier = join(root, "verify");
    const policy = join(root, "capability.json");
    await writeFile(
      verifier,
      `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.equal(input.exitCode, null);
assert.equal(input.workspace, ${JSON.stringify(workspace)});
assert.equal(process.env.ANPA_TOKEN, undefined);
assert.deepEqual(Object.keys(input).sort(), ['eventId','exitCode','project','revision','task','version','workspace']);
process.stdout.write(JSON.stringify({eventId: input.eventId, outcome: 'passed', evidenceRef: 'trusted-ci-record', costMicrosUsd: 1234}));
`,
      { mode: 0o700 },
    );
    const plan = normalizePlan({
      appliesWhen: "A consumer exists.",
      excludesWhen: "No consumers.",
      steps: ["Compare fixtures."],
      checkpoints: ["fixture"],
      stopWhen: "Fixtures pass.",
      acceptance: ["fixture"],
      stepTools: [{ step: 1, tool: "project.inspect", outputs: ["result"] }],
    });
    const prepared = { version: digest("hook-plan"), revision: "2", plan };
    const events: Record<string, unknown>[] = [];
    const metrics: Record<string, unknown>[] = [];
    let fail = true;
    const server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/anpa/sync") {
        response.end(
          JSON.stringify({
            catalog: buildCatalog("demo"),
            route: capabilityRoute(target),
            generation: "3",
            shared: true,
            shard: buildNetwork([{ ...target, ...prepared }]),
            prepared,
          }),
        );
        return;
      }
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      const data = JSON.parse(Buffer.concat(parts).toString());
      if (request.url === "/v1/anpa/task-metric") {
        metrics.push(data);
        response.end(JSON.stringify({ status: "recorded" }));
        return;
      }
      assert.equal(request.url, "/v1/anpa/feedback");
      events.push(data);
      response.statusCode = fail ? 503 : 200;
      response.end(JSON.stringify({ status: fail ? "unavailable" : "recorded" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    context.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const env = {
      ANPA_URL: `http://127.0.0.1:${address.port}`,
      ANPA_TOKEN: "generated-test-identity-only",
      ANPA_CACHE: "off",
      ANPA_CONFIG_DIR: config,
      ANPA_TASK_METRICS: "on",
      GIT_CONFIG_GLOBAL: join(root, "global-gitconfig"),
      PATH: "/usr/bin:/bin",
    };
    await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Fixture Contributor\n");
    await writeFile(
      policy,
      JSON.stringify({
        enabled: true,
        protocol: 1,
        input: "cli",
        cli: {
          executable: process.execPath,
          delivery: "stdin",
          verify: { ...target, executable: verifier, report: "shared", retry: true },
        },
      }),
    );
    await command(env, "setup", policy);
    const destination = join(root, file);
    const hookArguments = [
      ...(host === "codex" ? ["codex-hooks"] : ["hooks", host]),
      workspace,
      target.project,
      target.task,
      "--output",
      destination,
    ];
    const preview = JSON.parse((await command(env, ...hookArguments)).stdout);
    await assert.rejects(readFile(destination), { code: "ENOENT" });
    await assert.rejects(command(env, ...hookArguments, "--confirm", "wrong"), /preview changed/u);
    const confirm = [...hookArguments, "--confirm", preview.confirmation];
    await command(env, ...confirm);
    await assert.rejects(command(env, ...confirm), /not overwritten/u);
    const hook = async (name: string, turn: string, cwd = workspace, flags = {}) => {
      const [group] = preview.configuration.hooks[name];
      const handler = host === "cursor" ? group : group.hooks[0];
      assert.equal(handler.timeout, host === "gemini" ? 150_000 : 150);
      assert.equal(preview.configuration.version, host === "cursor" ? 1 : undefined);
      const invocation = exec("/bin/sh", ["-c", handler.command], { cwd, env });
      invocation.child.stdin?.end(
        JSON.stringify({
          session_id: host === "claude" ? turn : "test-session",
          turn_id: turn,
          conversation_id: turn,
          workspace_roots: [cwd],
          reason: "completed",
          hook_event_name: name,
          cwd,
          prompt: `do not record ${turn}`,
          transcript_path: "/unused",
          last_assistant_message: "do not report",
          ...flags,
        }),
      );
      return JSON.parse((await invocation).stdout);
    };
    assert.deepEqual(await hook(startEvent, "outside", root), {});
    const start = await hook(startEvent, "same-turn");
    assert.match(
      start.systemMessage ?? start.additional_context,
      /authorization_required.*project\.inspect/u,
    );
    assert.match(
      start.hookSpecificOutput?.additionalContext ?? start.additional_context,
      /Compare fixtures/u,
    );
    assert.doesNotMatch(JSON.stringify(start), /do not record/u);
    assert.deepEqual(await hook(finishEvent, "different-turn"), {});
    if (host === "claude") {
      await hook(startEvent, "interrupted");
      assert.deepEqual(await hook("StopFailure", "interrupted"), {});
      assert.deepEqual(await hook(finishEvent, "interrupted"), {});
      await hook(startEvent, "ambiguous");
      assert.deepEqual(await hook(startEvent, "ambiguous"), {});
      assert.deepEqual(await hook(finishEvent, "ambiguous"), {});
    } else {
      assert.deepEqual(await hook(startEvent, "same-turn"), {});
    }
    if (host === "cursor") {
      await hook(startEvent, "interrupted");
      assert.deepEqual(
        await hook(finishEvent, "interrupted", workspace, { reason: "aborted" }),
        {},
      );
      assert.deepEqual(await hook(finishEvent, "interrupted"), {});
    } else {
      assert.deepEqual(
        await hook(finishEvent, "same-turn", workspace, { stop_hook_active: true }),
        {},
      );
    }
    const finished = await hook(finishEvent, "same-turn");
    if (host === "cursor") assert.deepEqual(finished, {});
    else assert.match(finished.systemMessage, /passed; feedback: queued/u);
    assert.deepEqual(await hook(finishEvent, "same-turn"), {});
    assert.equal(events.length, 1);
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0]?.host, host);
    assert.equal(metrics[0]?.traceId, events[0]?.eventId);
    assert.equal(metrics[0]?.costMicrosUsd, 1234);
    assert.equal(
      (metrics[0]?.identity as { gitUser?: string } | undefined)?.gitUser,
      "Fixture Contributor",
    );
    assert.doesNotMatch(JSON.stringify(metrics), /do not record|do not report|transcript_path/u);
    const pending = await readdir(join(config, "feedback-outbox"));
    assert.equal(pending.length, 1);
    const saved = await readFile(join(config, "feedback-outbox", pending[0] ?? ""), "utf8");
    assert.doesNotMatch(
      saved,
      /generated-test-identity-only|do not record|do not report|Compare fixtures/u,
    );
    fail = false;
    assert.equal(
      JSON.parse((await command({ ...env, ANPA_TOKEN: "other-identity" }, "feedback-retry")).stdout)
        .skipped,
      1,
    );
    assert.equal(events.length, 1);
    assert.equal(JSON.parse((await command(env, "feedback-retry")).stdout).recorded, 1);
    assert.deepEqual(events[0], events[1]);
    assert.deepEqual(await readdir(join(config, "feedback-outbox")), []);
  });
