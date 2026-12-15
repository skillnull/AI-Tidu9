import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { MAIN_PACKAGE, PERSONAL_AGENT_PACKAGE, RELEASE_PACKAGES } from "./release-packages.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageRoot = process.cwd();
const workspace = RELEASE_PACKAGES.find(
  ({ directory }) => resolve(repositoryRoot, directory) === packageRoot,
);
if (workspace === undefined)
  throw new Error("Run package asset preparation from a release workspace.");
const packageAssets = (
  workspace === MAIN_PACKAGE ? ["README.md", "LICENSE"] : ["LICENSE", "NOTICE"]
).map((fileName) => ({
  source: resolve(repositoryRoot, fileName),
  target: resolve(packageRoot, fileName),
}));

const command = process.argv[2];
const moduleRoot = join(packageRoot, "node_modules");
const receipt = join(moduleRoot, ".tidu-bundles.json");
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const bundles = manifest.bundleDependencies ?? [];
const safeName = (name) => /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name);

const stageBundles = () => {
  if (!bundles.length) return;
  mkdirSync(moduleRoot, { recursive: true });
  writeFileSync(receipt, "[]", { flag: "wx" });
  const created = [];
  const visited = new Set();
  const stage = (name) => {
    if (!safeName(name)) throw new Error("Invalid bundled dependency name.");
    if (visited.has(name)) return;
    visited.add(name);
    const target = join(moduleRoot, name);
    const source = existsSync(target) ? target : join(repositoryRoot, "node_modules", name);
    const dependency = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    if (source !== target) {
      if (lstatSync(source).isSymbolicLink()) throw new Error("Cannot bundle a linked dependency.");
      created.push(name);
      writeFileSync(receipt, JSON.stringify(created));
      cpSync(source, target, { recursive: true, errorOnExist: true, force: false });
    }
    for (const transitive of Object.keys(dependency.dependencies ?? {})) {
      if (!existsSync(join(source, "node_modules", transitive))) stage(transitive);
    }
  };
  for (const name of bundles) stage(name);
};

const cleanBundles = () => {
  if (!bundles.length || !existsSync(receipt)) return;
  for (const name of JSON.parse(readFileSync(receipt, "utf8"))) {
    if (!safeName(name)) throw new Error("Invalid bundled dependency receipt.");
    rmSync(join(moduleRoot, name), { recursive: true, force: true });
  }
  rmSync(receipt);
};

if (command === "prepare") {
  if (workspace === PERSONAL_AGENT_PACKAGE) {
    const dist = join(packageRoot, "dist");
    const { buildSharedEntry } = await import(
      pathToFileURL(join(dist, "native", "network.js")).href
    );
    writeFileSync(join(dist, "entry.anpa"), JSON.stringify(buildSharedEntry()));
  }
  stageBundles();
  for (const packageAsset of packageAssets) {
    copyFileSync(packageAsset.source, packageAsset.target);
  }
} else if (command === "clean") {
  cleanBundles();
  for (const packageAsset of packageAssets) {
    if (existsSync(packageAsset.target)) {
      rmSync(packageAsset.target);
    }
  }
} else {
  throw new Error("Expected package asset command: prepare or clean.");
}
