import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { PERSONAL_AGENT_PACKAGE } from "./release-packages.mjs";

const repositoryRoot = realpathSync(new URL("..", import.meta.url));
const usage =
  "Usage: npm run pack:anpa:internal -- --url <https-service-origin> --output <existing-directory-outside-checkout> " +
  "(--native --command <name> [--cache on|off] | --scope <@internal-scope> --registry <https-registry> (--native [--command <name>] [--cache on|off] | --project <legacy-team-project>))";

const readRegistry = (value) => {
  const registry = new URL(value);
  if (
    registry.protocol !== "https:" ||
    registry.username ||
    registry.password ||
    registry.href.includes("?") ||
    registry.href.includes("#") ||
    /(?:^|\.)npmjs\.(?:org|com)\.*$/iu.test(registry.hostname)
  ) {
    throw new Error("Use an internal HTTPS npm registry URL without credentials or query data.");
  }
  if (!registry.pathname.endsWith("/")) registry.pathname += "/";
  return registry.href;
};

const pack = (packageDirectory, destination, options) => {
  const output = execFileSync(
    "npm",
    [
      "pack",
      "--offline",
      "--json",
      "--foreground-scripts=false",
      "--pack-destination",
      destination,
      ...options,
    ],
    { cwd: packageDirectory, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const artifacts = JSON.parse(output);
  const filename = Array.isArray(artifacts) ? artifacts[0]?.filename : undefined;
  if (
    typeof filename !== "string" ||
    filename !== basename(filename) ||
    !filename.endsWith(".tgz")
  ) {
    throw new Error("npm did not return a package archive.");
  }
  return join(destination, filename);
};

const scrubInternalBrand = (directory, command) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      scrubInternalBrand(path, command);
      continue;
    }
    if (!entry.isFile() || lstatSync(path).isSymbolicLink()) continue;
    const raw = readFileSync(path);
    if (raw.includes(0)) continue;
    const content = raw.toString("utf8");
    const envPrefix = command.replaceAll("-", "_").toUpperCase();
    const next = content
      .replaceAll("tiduAnpaNative", "anpaNative")
      .replaceAll("tiduAnpaCache", "anpaCache")
      .replaceAll("tiduAnpaCommand", "anpaCommand")
      .replaceAll("tiduAnpa", "anpa")
      .replaceAll("Tidu ANPA", command)
      .replaceAll("tidu-anpa", command)
      .replaceAll("tidu-team-server", "team-server")
      .replaceAll("tidu-team-client", command)
      .replaceAll("AI-Tidu9", command)
      .replaceAll("Tidu9", command)
      .replaceAll("TIDU_ANPA", envPrefix)
      .replaceAll("TIDU_", `${envPrefix}_`)
      .replace(/tidu/giu, command);
    if (next !== content) writeFileSync(path, next);
  }
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      scope: { type: "string" },
      registry: { type: "string" },
      url: { type: "string" },
      project: { type: "string" },
      native: { type: "boolean" },
      command: { type: "string" },
      cache: { type: "string" },
      output: { type: "string" },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (!values.url || !values.output || Boolean(values.native) === Boolean(values.project)) {
    throw new Error(usage);
  }
  if (!values.native && (values.command !== undefined || values.cache !== undefined))
    throw new Error("Custom ANPA command and cache defaults require --native.");
  if (
    values.command !== undefined &&
    (values.command.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-anpa$/u.test(values.command))
  )
    throw new Error("Use a lowercase command ending in -anpa, up to 48 characters.");
  if (values.cache !== undefined && values.cache !== "on" && values.cache !== "off")
    throw new Error("Use ANPA cache mode on or off.");
  const [officialScope, packageBasename] = PERSONAL_AGENT_PACKAGE.name.split("/");
  const command = values.command ?? packageBasename;
  const fileOnly = values.scope === undefined && values.registry === undefined;
  if (fileOnly && (!values.native || command === packageBasename)) {
    throw new Error("File-only packaging requires --native and a custom --command.");
  }
  if (!fileOnly && (!values.scope || !values.registry)) {
    throw new Error("Use --scope and --registry together for private npm packaging.");
  }
  if (
    values.scope !== undefined &&
    (!/^@[a-z0-9][a-z0-9._-]{0,62}$/u.test(values.scope) || values.scope === officialScope)
  ) {
    throw new Error("Use a separate organization scope for the internal package.");
  }
  const registry = fileOnly ? undefined : readRegistry(values.registry);
  const destination = realpathSync(values.output);
  if (
    destination === repositoryRoot ||
    destination.startsWith(`${repositoryRoot}${sep}`) ||
    !statSync(destination).isDirectory()
  ) {
    throw new Error("Choose an existing output directory outside the source checkout.");
  }

  const staging = mkdtempSync(join(tmpdir(), "tidu-anpa-pack-"));
  try {
    const archive = pack(repositoryRoot, staging, ["--workspace", PERSONAL_AGENT_PACKAGE.name]);
    execFileSync("tar", ["-xzf", archive, "-C", staging], { stdio: "inherit" });
    const packageDirectory = join(staging, "package");
    const manifestPath = join(packageDirectory, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const asset of ["LICENSE", "NOTICE"]) {
      if (!statSync(join(packageDirectory, asset)).isFile()) {
        throw new Error("The workspace package is missing its release assets.");
      }
    }
    const { readDeploymentDefaults, readNativeDeploymentOrigin } = await import(
      pathToFileURL(join(packageDirectory, "dist", "client.js")).href
    );
    const publicName = manifest.name;
    manifest.name = fileOnly ? command : `${values.scope}/${command}`;
    if (values.native) {
      manifest.anpaNative = { url: readNativeDeploymentOrigin({ url: values.url }) };
      manifest.anpaCache = values.cache ?? "on";
      delete manifest.tiduAnpaNative;
      delete manifest.tiduAnpaCache;
      delete manifest.tiduAnpaCommand;
      if (command !== packageBasename) {
        const executable = manifest.bin?.[packageBasename];
        if (typeof executable !== "string")
          throw new Error("The workspace package is missing its CLI.");
        manifest.anpaCommand = command;
        manifest.bin = { [command]: executable };
        manifest.description = manifest.description?.replaceAll("Tidu ANPA", command);
        const brandDocument = (file) => {
          const content = readFileSync(file, "utf8")
            .replaceAll("Tidu ANPA", command)
            .replaceAll("[九门赛博提督](", "[上游项目](")
            .replaceAll("`tidu-team-server`", "团队流程服务")
            .replaceAll(`name: ${packageBasename}\n`, `name: ${command}\n`)
            .replaceAll(`\`${publicName}\``, `\`${manifest.name}\``)
            .replaceAll(`\`${packageBasename} `, `\`${command} `)
            .replaceAll(`\n${packageBasename} `, `\n${command} `);
          writeFileSync(file, content);
        };
        const skillDirectory = join(packageDirectory, "skills", packageBasename);
        brandDocument(join(skillDirectory, "SKILL.md"));
        renameSync(skillDirectory, join(packageDirectory, "skills", command));
        brandDocument(join(packageDirectory, "README.md"));
      }
      delete manifest.tiduAnpa;
      delete manifest.anpa;
    } else {
      manifest.anpa = readDeploymentDefaults({ url: values.url, project: values.project });
      delete manifest.tiduAnpa;
      delete manifest.tiduAnpaNative;
      delete manifest.anpaNative;
    }
    if (fileOnly) {
      manifest.private = true;
      delete manifest.publishConfig;
      copyFileSync(
        join(repositoryRoot, "scripts", "anpa-container-cli.sh"),
        join(packageDirectory, "dist", "container-cli"),
        constants.COPYFILE_EXCL,
      );
    } else {
      manifest.publishConfig = { registry, access: "restricted" };
    }
    delete manifest.scripts;
    delete manifest.devDependencies;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    if (command !== packageBasename) scrubInternalBrand(packageDirectory, command);
    const internalArchive = pack(packageDirectory, staging, ["--ignore-scripts"]);
    const target = join(destination, basename(internalArchive));
    copyFileSync(internalArchive, target, constants.COPYFILE_EXCL);
    process.stdout.write(`${target}\n`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
};

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : "Internal packaging failed."}\n`,
  );
  process.exitCode = 1;
});
