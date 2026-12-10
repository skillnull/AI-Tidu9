import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  "Usage: npm run pack:anpa:internal -- --scope <@internal-scope> --registry <https-registry> --url <https-service-origin> (--native [--command <name>] [--cache on|off] | --project <legacy-team-project>) --output <existing-directory-outside-checkout>";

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
  if (
    !values.scope ||
    !values.registry ||
    !values.url ||
    !values.output ||
    Boolean(values.native) === Boolean(values.project)
  ) {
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
  if (!/^@[a-z0-9][a-z0-9._-]{0,62}$/u.test(values.scope) || values.scope === officialScope) {
    throw new Error("Use a separate organization scope for the internal package.");
  }
  const registry = readRegistry(values.registry);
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
    manifest.name = `${values.scope}/${packageBasename}`;
    if (values.native) {
      manifest.tiduAnpaNative = { url: readNativeDeploymentOrigin({ url: values.url }) };
      manifest.tiduAnpaCache = values.cache ?? "on";
      if (values.command !== undefined && values.command !== "tidu-anpa") {
        manifest.tiduAnpaCommand = values.command;
        manifest.bin = { [values.command]: manifest.bin["tidu-anpa"] };
        const skillPath = join(packageDirectory, "skills", "tidu-anpa", "SKILL.md");
        const skill = readFileSync(skillPath, "utf8");
        writeFileSync(skillPath, skill.replace(/`tidu-anpa /gu, `\`${values.command} `));
      }
      delete manifest.tiduAnpa;
    } else {
      manifest.tiduAnpa = readDeploymentDefaults({ url: values.url, project: values.project });
      delete manifest.tiduAnpaNative;
    }
    manifest.publishConfig = { registry, access: "restricted" };
    delete manifest.scripts;
    delete manifest.devDependencies;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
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
