import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  assert.deepEqual(staged.tiduAnpa, { url: endpoint, project: "sample" });
  assert.deepEqual(staged.publishConfig, { registry, access: "restricted" });
  assert.equal(staged.scripts, undefined);
  assert.deepEqual(staged.dependencies, workspace.dependencies);
  assert.deepEqual(staged.bundleDependencies, workspace.bundleDependencies);
  assert.equal(staged.devDependencies, undefined);
  const contents = (path) => shell("tar", ["-tzf", path]).trim().split("\n").sort();
  const internalContents = contents(internal);
  for (const path of [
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
  const publicManifest = archive(official);
  assert.equal(publicManifest.tiduAnpa, undefined);
  assert.equal(publicManifest.tiduAnpaCommand, undefined);
  assert.equal(publicManifest.tiduAnpaCache, undefined);
  assert.deepEqual(publicManifest.bin, workspace.bin);
  assert.deepEqual(publicManifest.publishConfig, { access: "public" });

  const install = (path, directory, command = "tidu-anpa") => {
    const prefix = join(output, directory);
    npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--prefix", prefix, path]);
    return join(prefix, "node_modules", ".bin", command);
  };
  const internalCommand = install(internal, "internal");
  const publicCommand = install(official, "official");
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
    stderr: /Missing AI_NATIVE_URL/u,
  });
  const nativeArgs = packArgs(output, { scope: "@example-native" });
  nativeArgs.splice(
    nativeArgs.indexOf("--project"),
    2,
    "--native",
    "--command",
    "sample-anpa",
    "--cache",
    "off",
  );
  const native = npm(["run", "--silent", "pack:anpa:internal", "--", ...nativeArgs]).trim();
  const nativeManifest = archive(native);
  assert.deepEqual(nativeManifest.tiduAnpaNative, { url: endpoint });
  assert.equal(nativeManifest.tiduAnpa, undefined);
  assert.deepEqual(nativeManifest.bin, { "sample-anpa": "dist/cli.js" });
  assert.equal(nativeManifest.tiduAnpaCache, "off");
  assert.deepEqual(contents(native), contents(official));
  assert.match(
    shell("tar", ["-xOzf", native, "package/skills/tidu-anpa/SKILL.md"]),
    /`sample-anpa native prepare/u,
  );
  const nativeCommand = install(native, "native", "sample-anpa");
  assert.equal(existsSync(join(output, "native", "node_modules", ".bin", "tidu-anpa")), false);
  assert.match(
    shell(process.execPath, [nativeCommand, "--help"], { env: {} }),
    /^Usage: sample-anpa/u,
  );
  const settingsEnv = { ANPA_CONFIG_DIR: join(output, "native-settings") };
  const nativeCli = (...args) =>
    JSON.parse(shell(process.execPath, [nativeCommand, "native", ...args], { env: settingsEnv }));
  assert.equal(nativeCli("cache").effective, "off");
  const capability = join(output, "host-capability.json");
  const registration = join(output, "host-registration.json");
  writeFileSync(capability, JSON.stringify({ protocol: 1, enabled: true, input: "mcp-stdio" }));
  nativeCli("setup", capability, registration, "--cache", "on");
  assert.equal(nativeCli("cache").effective, "on");
  assert.equal(JSON.parse(readFileSync(registration, "utf8")).command, "sample-anpa");
  assert.throws(() => shell(process.execPath, [nativeCommand, "mcp"], { env: {} }), {
    stderr: /Missing AI_NATIVE_URL/u,
  });
  const service = spawn(process.execPath, [nativeCommand, "serve", "--port", "0"], {
    env: {},
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.after(() => service.kill());
  const lines = createInterface({ input: service.stdout });
  const origin = await new Promise((resolve, reject) => {
    service.once("error", reject);
    service.once("exit", () => reject(new Error("Installed service exited before startup.")));
    const header = [];
    lines.on("line", (line) => {
      header.push(line);
      if (line === "}") resolve(JSON.parse(header.join("\n")).origin);
    });
  });
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const result = await promisify(execFile)(process.execPath, [publicCommand, "native", "demo"], {
    env: { ANPA_URL: origin },
  });
  assert.equal(JSON.parse(result.stdout).passed, true);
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
