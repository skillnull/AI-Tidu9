import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const workspace = (name, directory) =>
  Object.freeze({ name, directory, manifestPath: `${directory}/package.json` });

export const MAIN_PACKAGE = workspace("@skillnull/tidu", "packages/tidu");
export const PERSONAL_AGENT_PACKAGE = workspace("@skillnull/tidu-anpa", "packages/tidu-anpa");
export const RELEASE_PACKAGES = Object.freeze([PERSONAL_AGENT_PACKAGE, MAIN_PACKAGE]);

export const getReleasePackageProblems = (repositoryRoot, version) =>
  RELEASE_PACKAGES.flatMap(({ name, manifestPath }) => {
    const path = resolve(repositoryRoot, manifestPath);
    if (!existsSync(path)) return [`Missing release manifest: ${manifestPath}.`];
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const problems = [];
    if (manifest.name !== name) problems.push(`${manifestPath} must declare ${name}.`);
    if (manifest.private === true || manifest.publishConfig?.access !== "public") {
      problems.push(`${name} must be configured for public npm publication.`);
    }
    if (manifest.version !== version) {
      problems.push(`${manifestPath} version must match ${MAIN_PACKAGE.name}@${version}.`);
    }
    return problems;
  });
