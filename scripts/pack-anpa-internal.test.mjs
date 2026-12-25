import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";

import { PERSONAL_AGENT_PACKAGE } from "./release-packages.mjs";

const repository = realpathSync(new URL("..", import.meta.url));
const packageManifest = join(repository, PERSONAL_AGENT_PACKAGE.manifestPath);
const registry = "https://npm.example.test/repository/team/";
const endpoint = "https://anpa.example.test";
const scope = "@example-team";

const shell = (command, args, options) =>
  execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });

const launch = (context, command, args, env = {}) => {
  const child = spawn(process.execPath, [command, ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Installed command exited before startup.")));
    const output = [];
    lines.on("line", (line) => {
      output.push(line);
      if (line === "}" || (output.length === 1 && line.endsWith("}"))) {
        resolve(JSON.parse(output.join("\n")));
      }
    });
  });
};

const packArgs = (output, options = {}) => [
  "--scope",
  options.scope ?? scope,
  "--registry",
  options.registry ?? registry,
  "--url",
  endpoint,
  "--project",
  "sample",
  "--output",
  output,
];

test("internal npm archive installs without changing the public package or shipping credentials", async (context) => {
  const output = mkdtempSync(join(tmpdir(), "tidu-anpa-pack-test-"));
  context.after(() => rmSync(output, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    npm_config_cache: join(output, "cache"),
    npm_config_userconfig: join(output, "user-npmrc"),
    npm_config_globalconfig: join(output, "global-npmrc"),
    AI_NATIVE_TOKEN: "synthetic-not-a-packaging-input",
    AI_NATIVE_URL: "https://not-used.example.test",
  };
  const npm = (args) => shell("npm", args, { cwd: repository, env });
  const before = readFileSync(packageManifest, "utf8");
  const workspace = JSON.parse(before);
  const internal = npm(["run", "--silent", "pack:anpa:internal", "--", ...packArgs(output)]).trim();
  assert.equal(basename(internal), `example-team-tidu-anpa-${workspace.version}.tgz`);
  assert.equal(readFileSync(packageManifest, "utf8"), before);
  const archive = (path) => JSON.parse(shell("tar", ["-xOzf", path, "package/package.json"]));
  const staged = archive(internal);
  assert.equal(staged.name, `${scope}/tidu-anpa`);
  assert.equal(staged.version, workspace.version);
  assert.deepEqual(staged.anpa, { url: endpoint, project: "sample" });
  assert.equal(staged.tiduAnpa, undefined);
  assert.deepEqual(staged.publishConfig, { registry, access: "restricted" });
  assert.equal(staged.scripts, undefined);
  assert.deepEqual(staged.dependencies, workspace.dependencies);
  assert.deepEqual(staged.bundleDependencies, workspace.bundleDependencies);
  assert.equal(staged.devDependencies, undefined);
  const contents = (path) => shell("tar", ["-tzf", path]).trim().split("\n").sort();
  const internalContents = contents(internal);
  for (const path of [
    "dist/entry.anpa",
    "dist/cli.js",
    "dist/mcp.js",
    "dist/native/service.js",
    "node_modules/mysql2/package.json",
    "skills/tidu-anpa/SKILL.md",
    "LICENSE",
    "NOTICE",
  ]) {
    assert.ok(internalContents.includes(`package/${path}`));
  }
  assert.doesNotMatch(internalContents.join("\n"), /\.test\.|team\.json|\.npmrc/u);
  assert.deepEqual(
    internalContents.filter((path) => path.endsWith(".anpa")),
    ["package/dist/entry.anpa"],
  );

  const [packed] = JSON.parse(
    npm([
      "pack",
      "--workspace",
      workspace.name,
      "--offline",
      "--json",
      "--pack-destination",
      output,
    ]),
  );
  const official = join(output, packed.filename);
  assert.deepEqual(internalContents, contents(official));
  const packedEntry = (path) => shell("tar", ["-xOzf", path, "package/dist/entry.anpa"]);
  const entryFile = packedEntry(official);
  const entry = JSON.parse(entryFile);
  assert.match(entry.sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(entry, {
    format: "anpa",
    schemaVersion: 2,
    kind: "entry",
    discovery: "shared-index",
    sha256: entry.sha256,
  });
  assert.equal(packedEntry(internal), entryFile);
  const publicManifest = archive(official);
  assert.equal(publicManifest.tiduAnpa, undefined);
  assert.equal(publicManifest.tiduAnpaCommand, undefined);
  assert.equal(publicManifest.tiduAnpaCache, undefined);
  assert.equal(publicManifest.anpa, undefined);
  assert.equal(publicManifest.anpaNative, undefined);
  assert.equal(publicManifest.anpaCommand, undefined);
  assert.equal(publicManifest.anpaCache, undefined);
  assert.deepEqual(publicManifest.bin, workspace.bin);
  assert.deepEqual(publicManifest.publishConfig, { access: "public" });

  const install = (path, directory, command = "tidu-anpa") => {
    const prefix = join(output, directory);
    npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--prefix", prefix, path]);
    return join(prefix, "node_modules", ".bin", command);
  };
  const internalCommand = install(internal, "internal");
  const publicCommand = install(official, "official");
  const installedEntry = (command) =>
    readFileSync(join(dirname(realpathSync(command)), "entry.anpa"), "utf8");
  for (const command of [internalCommand, publicCommand]) {
    assert.equal(installedEntry(command), entryFile);
  }
  assert.match(
    shell(process.execPath, [internalCommand, "--help"], { env: {} }),
    /^Usage: tidu-anpa/u,
  );
  assert.throws(() => shell(process.execPath, [internalCommand, "connect"], { env: {} }), {
    stderr: /Missing AI_NATIVE_TOKEN/u,
  });
  assert.throws(() => shell(process.execPath, [internalCommand, "mcp"], { env: {} }), {
    stderr: /Missing AI_NATIVE_TOKEN/u,
  });
  assert.throws(() => shell(process.execPath, [publicCommand, "connect"], { env: {} }), {
    stderr: /fetch failed|Missing AI_NATIVE_URL/u,
  });
  const nativeArgs = [
    "--native",
    "--command",
    "sample-anpa",
    "--cache",
    "off",
    "--url",
    endpoint,
    "--output",
    output,
  ];
  const nativePack = (...extra) =>
    npm(["run", "--silent", "pack:anpa:internal", "--", ...nativeArgs, ...extra]).trim();
  const scopedNative = nativePack("--scope", "@example-native", "--registry", registry);
  assert.equal(basename(scopedNative), `example-native-sample-anpa-${workspace.version}.tgz`);
  assert.equal(archive(scopedNative).name, "@example-native/sample-anpa");
  assert.deepEqual(archive(scopedNative).publishConfig, { registry, access: "restricted" });
  assert.equal(packedEntry(scopedNative), entryFile);

  const native = nativePack();
  assert.equal(packedEntry(native), entryFile);
  const nativeManifest = archive(native);
  assert.equal(basename(native), `sample-anpa-${workspace.version}.tgz`);
  assert.equal(nativeManifest.name, "sample-anpa");
  assert.equal(nativeManifest.private, true);
  assert.equal(nativeManifest.publishConfig, undefined);
  assert.match(nativeManifest.description, /^sample-anpa /u);
  assert.deepEqual(nativeManifest.anpaNative, { url: endpoint });
  assert.equal(nativeManifest.tiduAnpaNative, undefined);
  assert.equal(nativeManifest.tiduAnpa, undefined);
  assert.equal(nativeManifest.anpa, undefined);
  assert.deepEqual(nativeManifest.bin, { "sample-anpa": "dist/cli.js" });
  assert.equal(nativeManifest.anpaCache, "off");
  assert.equal(nativeManifest.tiduAnpaCache, undefined);
  assert.equal(nativeManifest.anpaCommand, "sample-anpa");
  const nativeListing = contents(native).join("\n");
  assert.doesNotMatch(nativeListing, /tidu/iu);
  const nativeExtract = mkdtempSync(join(output, "native-extract-"));
  shell("tar", ["-xzf", native, "-C", nativeExtract]);
  const scanBrand = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      assert.doesNotMatch(entry.name, /tidu/iu);
      if (entry.isDirectory()) {
        scanBrand(path);
        continue;
      }
      if (!entry.isFile() || lstatSync(path).isSymbolicLink()) continue;
      const raw = readFileSync(path);
      if (raw.includes(0)) continue;
      assert.doesNotMatch(raw.toString("utf8"), /tidu/iu);
    }
  };
  scanBrand(nativeExtract);
  assert.deepEqual(
    contents(native),
    contents(official)
      .concat("package/dist/container-cli")
      .map((path) => path.replace("skills/tidu-anpa/", "skills/sample-anpa/"))
      .sort(),
  );
  const skill = shell("tar", ["-xOzf", native, "package/skills/sample-anpa/SKILL.md"]);
  assert.match(skill, /^name: sample-anpa$/mu);
  assert.match(skill, /`sample-anpa native prepare/u);
  assert.doesNotMatch(skill, /tidu[- ]anpa/iu);
  const readme = shell("tar", ["-xOzf", native, "package/README.md"]);
  assert.match(readme, /^# sample-anpa$/mu);
  assert.match(readme, /安装独立包 `sample-anpa`/u);
  assert.doesNotMatch(readme, /Tidu ANPA|`tidu-(?:anpa|team-server)\b|\[九门赛博提督\]/u);
  const nativeNotice = shell("tar", ["-xOzf", native, "package/NOTICE"]);
  assert.doesNotMatch(nativeNotice, /tidu/iu);
  assert.match(nativeNotice, /Copyright \(c\) 2026 skillnull/u);
  assert.match(nativeNotice, /AGPL-3\.0-only/u);
  const nativeCommand = install(native, "native", "sample-anpa");
  assert.throws(() => shell(process.execPath, [nativeCommand, "permission"], { env: {} }), {
    stderr: /交互式终端/u,
  });
  assert.equal(installedEntry(nativeCommand), entryFile);
  assert.equal(existsSync(join(output, "native", "node_modules", ".bin", "tidu-anpa")), false);
  assert.match(
    shell(process.execPath, [nativeCommand, "--help"], { env: {} }),
    /^Usage: sample-anpa/u,
  );
  assert.throws(() => shell(process.execPath, [nativeCommand, "native", "unknown"], { env: {} }), {
    stderr: /Run sample-anpa --help\./u,
  });
  const freshHome = join(output, "fresh-home");
  const legacyHome = join(output, "legacy-home");
  const legacySettings = join(legacyHome, ".config", "tidu-anpa");
  mkdirSync(legacySettings, { recursive: true });
  for (const home of [freshHome, legacyHome]) {
    shell(process.execPath, [nativeCommand, "native", "cache", "on"], { env: { HOME: home } });
  }
  assert.ok(existsSync(join(freshHome, ".config", "sample-anpa", "cache.json")));
  assert.equal(existsSync(join(legacySettings, "cache.json")), false);
  assert.ok(existsSync(join(legacyHome, ".config", "sample-anpa", "cache.json")));
  const settingsEnv = { ANPA_CONFIG_DIR: join(output, "native-settings") };
  const nativeCli = (...args) =>
    JSON.parse(shell(process.execPath, [nativeCommand, "native", ...args], { env: settingsEnv }));
  assert.deepEqual(nativeCli("entry"), entry);
  const exportedEntry = join(output, "exported-entry.anpa");
  assert.deepEqual(nativeCli("entry", exportedEntry), { exported: true, sha256: entry.sha256 });
  assert.deepEqual(JSON.parse(readFileSync(exportedEntry, "utf8")), entry);
  assert.equal(nativeCli("cache").effective, "off");
  const capability = join(output, "host-capability.json");
  const registration = join(output, "host-registration.json");
  writeFileSync(capability, JSON.stringify({ protocol: 1, enabled: true, input: "mcp-stdio" }));
  nativeCli("setup", capability, registration, "--cache", "on");
  assert.equal(nativeCli("cache").effective, "on");
  assert.equal(JSON.parse(readFileSync(registration, "utf8")).command, "sample-anpa");
  assert.equal(shell(process.execPath, [nativeCommand, "mcp"], { env: {} }), "");
  const server = await launch(context, nativeCommand, ["serve", "--port", "0"]);
  const { origin } = server;
  assert.equal(server.service, "sample-anpa");
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const discovery = await fetch(`${origin}/v1/anpa/entry.anpa`);
  assert.equal(discovery.status, 200);
  assert.deepEqual(await discovery.json(), JSON.parse(installedEntry(nativeCommand)));
  for (const route of ["shared-index", "catalog"]) {
    const disabled = await fetch(`${origin}/v1/anpa/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(disabled.status, 404);
  }
  for (const [route, status, fields] of [
    ["health", 200, {}],
    ["ready", 503, { ready: false }],
    ["demo", 200, { sample: "synthetic", passed: true, persisted: false }],
  ]) {
    const response = await fetch(`${origin}/v1/anpa/${route}`);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { service: "sample-anpa", protocol: 1, ...fields });
  }
  const publicServer = await launch(context, publicCommand, ["serve", "--port", "0"]);
  assert.equal(publicServer.service, "tidu-anpa");
  for (const [client, target] of [
    [publicCommand, server],
    [nativeCommand, publicServer],
  ]) {
    const result = await promisify(execFile)(process.execPath, [client, "native", "demo"], {
      env: { ANPA_URL: target.origin },
    });
    const demo = JSON.parse(result.stdout);
    assert.equal(demo.service, target.service);
    assert.equal(demo.passed, true);
  }
  const initialize = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  });
  const stdio = shell(process.execPath, [nativeCommand, "native", "mcp"], {
    env: {},
    stdio: ["pipe", "pipe", "pipe"],
    input: `${initialize}\n`,
  });
  assert.deepEqual(JSON.parse(stdio).result.serverInfo, {
    name: "sample-anpa",
    version: workspace.version,
  });
  const bridgeToken = "synthetic-mcp-transport-token-for-tests";
  const bridge = await launch(context, nativeCommand, ["native", "mcp", "--http", "--port", "0"], {
    ANPA_TOKEN: "synthetic-membership-token",
    ANPA_MCP_TOKEN: bridgeToken,
  });
  const denied = await fetch(bridge.url);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("www-authenticate"), 'Bearer realm="sample-anpa"');
  const connected = await fetch(bridge.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridgeToken}`, "Content-Type": "application/json" },
    body: initialize,
  });
  assert.equal(connected.status, 200);
  assert.deepEqual((await connected.json()).result.serverInfo, {
    name: "sample-anpa",
    version: workspace.version,
  });

  const installedManifest = join(
    output,
    "native",
    "node_modules",
    nativeManifest.name,
    "package.json",
  );
  const installed = JSON.parse(readFileSync(installedManifest, "utf8"));
  const { anpaCommand: _customCommand, ...legacyManifest } = installed;
  writeFileSync(installedManifest, JSON.stringify(legacyManifest));
  assert.match(
    shell(process.execPath, [nativeCommand, "--help"], { env: {} }),
    /^Usage: sample-anpa/u,
  );
});

test("internal packaging refuses public npm targets, the official scope, and in-tree output", () => {
  const script = join(repository, "scripts", "pack-anpa-internal.mjs");
  const attempt = (directory, options) =>
    shell(process.execPath, [script, ...packArgs(directory, options)]);
  for (const url of [
    "https://registry.npmjs.org",
    "https://registry.npmjs.org.",
    "http://npm.example.test",
  ]) {
    assert.throws(() => attempt(tmpdir(), { registry: url }), {
      stderr: /internal HTTPS npm registry/u,
    });
  }
  assert.throws(() => attempt(tmpdir(), { scope: "@skillnull" }), {
    stderr: /separate organization scope/u,
  });
  assert.throws(() => attempt(repository), { stderr: /outside the source checkout/u });
});

test("file-only packaging requires custom native naming and paired private registry options", () => {
  const script = join(repository, "scripts", "pack-anpa-internal.mjs");
  const attempt = (...args) =>
    shell(process.execPath, [script, "--url", endpoint, "--output", tmpdir(), ...args]);
  for (const args of [
    ["--native"],
    ["--native", "--command", "tidu-anpa"],
    ["--project", "sample"],
  ]) {
    assert.throws(() => attempt(...args), { stderr: /requires --native and a custom --command/u });
  }
  for (const option of [
    ["--scope", scope],
    ["--registry", registry],
  ]) {
    assert.throws(() => attempt("--native", "--command", "sample-anpa", ...option), {
      stderr: /Use --scope and --registry together/u,
    });
  }
});
