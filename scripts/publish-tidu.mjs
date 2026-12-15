import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  getChangelogVersionPattern,
  getReleaseChangelogProblems,
  validateVersion,
} from "./project-policy.mjs";
import { getReleasePackageProblems, MAIN_PACKAGE, RELEASE_PACKAGES } from "./release-packages.mjs";

const RELEASE = Object.freeze({
  githubRepository: "skillnull/AI-Tidu9",
  supportedArguments: new Set(["--dry-run", "--latest"]),
});
const QUALITY_WORKFLOW_POLL_INTERVAL_MILLISECONDS = 15_000;
const QUALITY_WORKFLOW_TIMEOUT_MILLISECONDS = 15 * 60_000;
const TERMINAL_COLOR = Object.freeze({
  blue: "\u001b[1;34m",
  cyan: "\u001b[1;36m",
  green: "\u001b[1;32m",
  magenta: "\u001b[1;35m",
  red: "\u001b[1;31m",
  reset: "\u001b[0m",
  yellow: "\u001b[1;33m",
});

class PublishedPackageSyncError extends Error {}

const readJson = (filePath) => JSON.parse(readFileSync(filePath, "utf8"));

export const updateJsonVersion = (content, version) => {
  if (!validateVersion(version)) {
    throw new Error(`Invalid release version ${version}.`);
  }
  const metadata = JSON.parse(content);
  if (typeof metadata.version !== "string") {
    throw new Error("Release metadata must contain a string version field.");
  }
  return content.replace(
    /("version"\s*:\s*")[^"]+("\s*[,}])/u,
    (_matchedVersion, versionPrefix, versionSuffix) => `${versionPrefix}${version}${versionSuffix}`,
  );
};

export const toPythonVersion = (version) => {
  if (!validateVersion(version)) {
    throw new Error(`Invalid release version ${version}.`);
  }
  return version
    .replace(/-alpha\.(\d+)$/u, "a$1")
    .replace(/-beta\.(\d+)$/u, "b$1")
    .replace(/-rc\.(\d+)$/u, "rc$1");
};

export const updatePythonVersion = (content, version) => {
  const pythonVersion = toPythonVersion(version);
  if (!/^(?:version\s*=|__version__\s*=)\s*["'][^"']+["']/mu.test(content)) {
    throw new Error("Python release metadata must contain a version field.");
  }
  return content.replace(
    /^((?:version|__version__)\s*=\s*["'])[^"']+(["'])/mu,
    `$1${pythonVersion}$2`,
  );
};

export const getNextPrereleaseVersion = (version) => {
  const prereleaseMatch = version.match(/^(\d+)\.(\d+)\.(\d+)-(alpha|beta|rc)\.(\d+)$/u);
  if (prereleaseMatch === null) {
    throw new Error(`Cannot automatically increment non-prerelease version ${version}.`);
  }
  const [, major, minor, patch, channel, sequence] = prereleaseMatch;
  return `${major}.${minor}.${patch}-${channel}.${Number(sequence) + 1}`;
};

export const getNextReleaseVersion = (version) => {
  const stableMatch = version.match(/^(\d+)\.(\d+)\.(\d+)$/u);
  if (stableMatch !== null) {
    const [, major, minor, patch] = stableMatch;
    return `${major}.${minor}.${Number(patch) + 1}`;
  }
  return getNextPrereleaseVersion(version);
};

export const prepareChangelog = (changelog, version, releaseDate, marker = "## Unreleased") => {
  if (getChangelogVersionPattern(version).test(changelog)) {
    return changelog;
  }
  if (!changelog.includes(marker)) {
    throw new Error(`Changelog must contain ${marker}.`);
  }
  return changelog.replace(marker, `${marker}\n\n## ${version} - ${releaseDate}`);
};

export const getDistributionTag = (version) => {
  const prereleaseMatch = version.match(/-(alpha|beta|rc)\.[1-9]\d*$/u);
  return prereleaseMatch?.[1] ?? "latest";
};

const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export const getDistributionTags = (version, publishedVersions = [], previousLatestVersions) => {
  const primaryTag = getDistributionTag(version);
  if (primaryTag === "latest") return [primaryTag];
  if (previousLatestVersions !== undefined) {
    if (
      previousLatestVersions.length !== RELEASE_PACKAGES.length ||
      !previousLatestVersions.every(
        (previous) =>
          previous === version ||
          (typeof previous === "string" &&
            getDistributionTag(previous) !== "latest" &&
            getNextPrereleaseVersion(previous) === version),
      )
    ) {
      throw new Error(
        "--latest requires both packages to already use this prerelease or its immediate predecessor as latest.",
      );
    }
    return [primaryTag, "latest"];
  }
  const hasStableRelease = publishedVersions.some((publishedVersion) =>
    STABLE_VERSION_PATTERN.test(publishedVersion),
  );
  return hasStableRelease ? [primaryTag] : [primaryTag, "latest"];
};

const applyTerminalColor = (message, color, enabled) =>
  enabled ? `${TERMINAL_COLOR[color]}${message}${TERMINAL_COLOR.reset}` : message;

const isTerminalColorEnabled = (stream) =>
  process.env.NO_COLOR === undefined &&
  (process.env.FORCE_COLOR === "0"
    ? false
    : process.env.FORCE_COLOR !== undefined || stream.isTTY === true);

export const formatReleaseSummary = (
  {
    currentVersion,
    publishedVersions = [],
    releaseDate,
    version,
    distributionTags = getDistributionTags(version, publishedVersions),
    taggedSource,
  },
  colorEnabled = false,
) =>
  [
    "",
    applyTerminalColor("Release summary", "cyan", colorEnabled),
    `  ${applyTerminalColor("Packages:", "blue", colorEnabled)}  ${RELEASE_PACKAGES.map(({ name }) => name).join(", ")}`,
    `  ${applyTerminalColor("Version:", "blue", colorEnabled)}   ${currentVersion} → ${version}`,
    `  ${applyTerminalColor("npm tags:", "yellow", colorEnabled)}  ${distributionTags.join(", ")}`,
    `  ${applyTerminalColor("Changelogs:", "yellow", colorEnabled)} ${version} (${releaseDate})`,
    taggedSource
      ? `  ${applyTerminalColor("Source:", "magenta", colorEnabled)}     ${taggedSource}`
      : `  ${applyTerminalColor("Files:", "magenta", colorEnabled)}      npm, Python, connector metadata, Chinese and English changelogs`,
    taggedSource
      ? `  ${applyTerminalColor("Next:", "magenta", colorEnabled)}      tagged source CI → changelog commit → branch CI → npm publish from the tag`
      : `  ${applyTerminalColor("Next:", "magenta", colorEnabled)}      release commit → branch CI → immutable tag CI → npm publish`,
    "",
  ].join("\n");

export const formatPublishFailure = (message, colorEnabled = false) =>
  applyTerminalColor(
    `✖ PUBLISH BLOCKED — The release did not complete.\n${message}`,
    "red",
    colorEnabled,
  );

export const formatPublishedPackageSyncFailure = (message, colorEnabled = false) =>
  applyTerminalColor(
    `✖ RELEASE SYNC FAILED — The npm release is not fully synchronized.\n${message}`,
    "red",
    colorEnabled,
  );

export const formatPublishSuccess = (
  { distributionTag, distributionTags, dryRun, version },
  colorEnabled = false,
) => {
  const synchronizedTags = distributionTags ?? [distributionTag];
  const packageVersions = RELEASE_PACKAGES.map(({ name }) => `${name}@${version}`).join(", ");
  const message = dryRun
    ? `✔ DRY RUN PASSED — Both packages were validated but not published: ${packageVersions}.`
    : `✔ PUBLISHED — ${packageVersions} with npm tags ${synchronizedTags.join(", ")}.`;
  return applyTerminalColor(message, "green", colorEnabled);
};

export const validatePublishContext = (
  {
    branchName,
    changelog,
    changelogEnglish,
    headCommit,
    packageName,
    packageVersion,
    repositoryVersion,
    remoteTagCommit,
    status,
    tagCommit,
    workspaceProblems = [],
  },
  { requireReleaseTag = true, requireLocalTag = requireReleaseTag } = {},
) => {
  const problems = [...workspaceProblems];
  const expectedTag = `v${repositoryVersion}`;
  const supportBranchMatch = branchName.match(/^support\/(0|[1-9]\d*)\.x$/u);
  const isReleaseLine = branchName === "main" || supportBranchMatch !== null;
  const releaseMajor = repositoryVersion.split(".", 1)[0];

  if (packageName !== MAIN_PACKAGE.name) {
    problems.push(`Expected package ${MAIN_PACKAGE.name}; received ${packageName}.`);
  }
  if (packageVersion !== repositoryVersion) {
    problems.push(`Package version ${packageVersion} does not match ${repositoryVersion}.`);
  }
  if (!isReleaseLine) {
    problems.push("Publish only from main or support/<major>.x.");
  }
  if (supportBranchMatch !== null && supportBranchMatch[1] !== releaseMajor) {
    problems.push(`The ${branchName} branch may publish only major ${supportBranchMatch[1]}.`);
  }
  if (status.trim() !== "") {
    problems.push("The working tree must be clean before publishing.");
  }
  if (tagCommit === "" && requireLocalTag) {
    problems.push(`Create the immutable ${expectedTag} tag before publishing.`);
  } else if (tagCommit !== "" && tagCommit !== headCommit) {
    problems.push(`${expectedTag} must point to the current commit.`);
  }
  if (remoteTagCommit === "" && requireReleaseTag) {
    problems.push(`Push ${expectedTag} to origin before publishing.`);
  } else if (remoteTagCommit !== "" && remoteTagCommit !== headCommit) {
    problems.push(`The origin ${expectedTag} tag must point to the current commit.`);
  }
  problems.push(...getReleaseChangelogProblems(repositoryVersion, changelog, changelogEnglish));

  return problems;
};

const runCommand = (command, argumentsList, options = {}) =>
  execFileSync(command, argumentsList, {
    encoding: "utf8",
    stdio: "inherit",
    ...options,
  });

const readCommandOutput = (command, argumentsList, options = {}) =>
  execFileSync(command, argumentsList, { encoding: "utf8", ...options });

const readCommand = (command, argumentsList, options = {}) =>
  readCommandOutput(command, argumentsList, options).trim();

const readGitStatus = (repositoryRoot) =>
  readCommandOutput("git", ["status", "--porcelain"], {
    cwd: repositoryRoot,
  }).replace(/\r?\n$/u, "");

export const selectQualityWorkflowRun = (workflowRuns, headCommit, headBranch) =>
  workflowRuns
    .filter(
      (workflowRun) =>
        workflowRun?.name === "Quality" &&
        workflowRun.head_sha === headCommit &&
        workflowRun.head_branch === headBranch &&
        workflowRun.event === "push",
    )
    .sort((left, right) => Number(right.id) - Number(left.id))[0];

const waitForQualityWorkflow = async (headCommit, headBranch) => {
  const deadline = Date.now() + QUALITY_WORKFLOW_TIMEOUT_MILLISECONDS;
  const endpoint = new URL(
    `https://api.github.com/repos/${RELEASE.githubRepository}/actions/workflows/quality.yml/runs`,
  );
  endpoint.searchParams.set("event", "push");
  endpoint.searchParams.set("branch", headBranch);
  endpoint.searchParams.set("head_sha", headCommit);
  endpoint.searchParams.set("per_page", "10");

  while (Date.now() < deadline) {
    const response = await fetch(endpoint, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "AI-Tidu9 release gate",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(`Unable to read GitHub Quality status (HTTP ${response.status}).`);
    }
    const body = await response.json();
    const workflowRuns = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
    const workflowRun = selectQualityWorkflowRun(workflowRuns, headCommit, headBranch);
    if (workflowRun?.status === "completed") {
      if (workflowRun.conclusion === "success") return;
      throw new Error(
        `GitHub Quality failed for ${headBranch}. Fix or rerun ${workflowRun.html_url ?? "the workflow"} before publishing.`,
      );
    }
    await new Promise((resolveWait) =>
      setTimeout(resolveWait, QUALITY_WORKFLOW_POLL_INTERVAL_MILLISECONDS),
    );
  }
  throw new Error(`Timed out waiting for GitHub Quality on ${headBranch}.`);
};

export const ensureReleaseBranchQuality = async (
  { repositoryRoot, branchName, releaseCommit, colorEnabled = false },
  {
    read = readCommand,
    run = runCommand,
    waitForQuality = waitForQualityWorkflow,
    output = (message) => process.stdout.write(message),
  } = {},
) => {
  const branchRef = `refs/heads/${branchName}`;
  const commandOptions = { cwd: repositoryRoot };
  const remoteRefs = read(
    "git",
    ["ls-remote", "--exit-code", "--refs", "origin", branchRef],
    commandOptions,
  );
  if (remoteRefs.split(/\r?\n/u).includes(`${releaseCommit}\t${branchRef}`)) {
    output(`Origin ${branchName} already matches the release commit; skipping branch push.\n`);
  } else {
    run("git", ["push", "origin", branchName], commandOptions);
  }
  output(
    `${applyTerminalColor("Waiting for branch Quality checks...", "magenta", colorEnabled)}\n`,
  );
  await waitForQuality(releaseCommit, branchName);
};

export const parseGitStatusPaths = (status) =>
  status
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((statusLine) => statusLine.slice(3));

const readTagCommit = (repositoryRoot, tagName) => {
  const result = spawnSync(
    "git",
    [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      "--end-of-options",
      `refs/tags/${tagName}^{commit}`,
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  return result.status === 0 ? result.stdout.trim() : "";
};

const readRemoteTagCommit = (repositoryRoot, tagName) => {
  const output = readCommand(
    "git",
    ["ls-remote", "--tags", "origin", `refs/tags/${tagName}`, `refs/tags/${tagName}^{}`],
    { cwd: repositoryRoot },
  );
  const references = output.split(/\r?\n/u).filter(Boolean);
  const peeledReference = references.find((reference) =>
    reference.endsWith(`refs/tags/${tagName}^{}`),
  );
  const selectedReference = peeledReference ?? references[0] ?? "";
  return selectedReference.split(/\s+/u, 1)[0] ?? "";
};

const readRemoteBranchCommit = (repositoryRoot, branchName) =>
  readCommand("git", ["ls-remote", "--exit-code", "--refs", "origin", `refs/heads/${branchName}`], {
    cwd: repositoryRoot,
  }).split(/\s+/u, 1)[0] ?? "";

const isCommitAncestor = (repositoryRoot, ancestorCommit, descendantCommit) =>
  spawnSync(
    "git",
    ["--no-replace-objects", "merge-base", "--is-ancestor", ancestorCommit, descendantCommit],
    {
      cwd: repositoryRoot,
    },
  ).status === 0;

const readRegistryFields = (repositoryRoot, packageSpec, fields) => {
  const result = spawnSync("npm", ["view", packageSpec, ...fields, "--json", "--prefer-online"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (result.status === 0) return JSON.parse(result.stdout);
  if (typeof result.stdout === "string" && result.stdout.trim() !== "") {
    const error = JSON.parse(result.stdout);
    if (error?.error?.code === "E404") return null;
  }
  throw new Error(`Unable to read npm registry metadata for ${packageSpec}.`, {
    cause: result.error,
  });
};

const readPublishedVersions = (repositoryRoot) =>
  RELEASE_PACKAGES.flatMap(
    ({ name }) => readRegistryFields(repositoryRoot, name, ["versions"]) ?? [],
  );

const readLatestVersions = (repositoryRoot) =>
  RELEASE_PACKAGES.map(
    ({ name }) => readRegistryFields(repositoryRoot, name, ["dist-tags"])?.latest,
  );

const readPublishedRelease = (repositoryRoot, packageName, version) => {
  const release = readRegistryFields(repositoryRoot, `${packageName}@${version}`, [
    "version",
    "gitHead",
    "dist-tags",
  ]);
  if (release !== null && release.version !== version) {
    throw new Error(`Unexpected registry version for ${packageName}@${version}.`);
  }
  return release;
};

const readReleasedPackages = (repositoryRoot, version, read = readPublishedRelease) =>
  RELEASE_PACKAGES.map(({ name }) => ({ name, receipt: read(repositoryRoot, name, version) }));

const assertPackageVersionsAvailable = (packages, version, releaseCommit) => {
  for (const { name, receipt } of packages) {
    if (receipt !== null && (!releaseCommit || receipt.gitHead !== releaseCommit)) {
      throw new Error(`${name}@${version} is already published and cannot be overwritten.`);
    }
  }
};

export const canResumeRelease = (context, packages, distributionTags) => {
  const {
    headCommit,
    tagCommit,
    remoteTagCommit,
    repositoryVersion,
    remoteBranchCommit = headCommit,
  } = context;
  const tagCommits = [tagCommit, remoteTagCommit].filter(Boolean);
  if (tagCommits.length === 0 || tagCommits.some((commit) => commit !== headCommit)) {
    return false;
  }
  const published = packages.filter(({ receipt }) => receipt !== null);
  return (
    published.length > 0 &&
    published.every(({ receipt }) => receipt.gitHead === headCommit) &&
    (remoteBranchCommit !== headCommit ||
      remoteTagCommit === "" ||
      published.length < packages.length ||
      published.some(({ receipt }) =>
        distributionTags.some((tag) => receipt["dist-tags"]?.[tag] !== repositoryVersion),
      ))
  );
};

export const shouldRecoverTaggedRelease = (context, packages, promoteLatest) => {
  const { changelog, changelogEnglish, headCommit, remoteTagCommit, repositoryVersion } = context;
  if (remoteTagCommit === "") return false;
  const missingNotes =
    getReleaseChangelogProblems(repositoryVersion, changelog, changelogEnglish).length > 0;
  if (missingNotes) return true;
  if (remoteTagCommit === headCommit) return false;

  const primaryTag = getDistributionTag(repositoryVersion);
  return packages.some(
    ({ receipt }) =>
      receipt === null ||
      receipt["dist-tags"]?.[primaryTag] !== repositoryVersion ||
      (promoteLatest && receipt["dist-tags"]?.latest !== repositoryVersion),
  );
};

export const publishReleasePackages = (
  repositoryRoot,
  { version, distributionTags, releaseCommit, dryRun = false },
  { run = runCommand, read = readPublishedRelease, verifyLatest } = {},
) => {
  const [distributionTag] = distributionTags;
  if (!dryRun && !releaseCommit)
    throw new Error("A verified release commit is required to publish.");
  const packages = readReleasedPackages(repositoryRoot, version, read);
  assertPackageVersionsAvailable(packages, version, dryRun ? undefined : releaseCommit);
  const completed = new Set(
    packages.filter(({ receipt }) => receipt !== null).map(({ name }) => name),
  );

  try {
    for (const { name, receipt } of packages) {
      if (receipt !== null) continue;
      run(
        "npm",
        [
          "publish",
          "--workspace",
          name,
          "--access",
          "public",
          "--tag",
          distributionTag,
          ...(dryRun ? ["--dry-run"] : []),
        ],
        { cwd: repositoryRoot },
      );
      if (!dryRun) completed.add(name);
    }
    if (!dryRun) {
      for (const { name, receipt } of packages) {
        for (const tag of distributionTags) {
          if (
            (receipt === null && tag === distributionTag) ||
            receipt?.["dist-tags"]?.[tag] === version
          )
            continue;
          if (tag === "latest" && distributionTag !== "latest") verifyLatest?.();
          run("npm", ["dist-tag", "add", `${name}@${version}`, tag], { cwd: repositoryRoot });
        }
      }
    }
  } catch (error) {
    if (completed.size === 0) throw error;
    const message = error instanceof Error ? error.message : "npm did not finish the release.";
    throw new PublishedPackageSyncError(
      `Confirmed npm packages: ${[...completed].map((name) => `${name}@${version}`).join(", ")}.\n${message}\nRetry from the same release commit and tag.`,
      { cause: error },
    );
  }

  return { distributionTag, distributionTags, dryRun, version };
};

const CHANGELOGS = Object.freeze({
  changelog: { path: "docs/CHANGELOG.md", marker: "## 未发布" },
  changelogEnglish: { path: "docs/CHANGELOG.EN.md", marker: "## Unreleased" },
});

const getReleaseFiles = (repositoryRoot) => ({
  ...Object.fromEntries(
    Object.entries(CHANGELOGS).map(([key, { path }]) => [key, resolve(repositoryRoot, path)]),
  ),
  codexManifest: resolve(
    repositoryRoot,
    MAIN_PACKAGE.directory,
    "connectors/codex/ai-tidu9/.codex-plugin/plugin.json",
  ),
  ...Object.fromEntries(
    RELEASE_PACKAGES.map(({ name, manifestPath }) => [name, resolve(repositoryRoot, manifestPath)]),
  ),
  pythonInit: resolve(repositoryRoot, "sdk/python/src/ai_tidu9/__init__.py"),
  pythonProject: resolve(repositoryRoot, "sdk/python/pyproject.toml"),
  pluginManifest: resolve(
    repositoryRoot,
    MAIN_PACKAGE.directory,
    "connectors/codex/ai-tidu9/plugin.json",
  ),
});

const captureReleaseFiles = (releaseFiles) =>
  new Map(
    Object.values(releaseFiles).map((filePath) => [filePath, readFileSync(filePath, "utf8")]),
  );

const restoreReleaseFiles = (snapshots) => {
  for (const [filePath, content] of snapshots) {
    writeFileSync(filePath, content);
  }
};

const writeReleaseFileIfChanged = (filePath, content) => {
  if (readFileSync(filePath, "utf8") === content) {
    return false;
  }
  writeFileSync(filePath, content);
  return true;
};

export const resolveTaggedReleaseNotes = ({
  branchChangelogs,
  taggedChangelogs,
  version,
  releaseDate,
}) =>
  Object.fromEntries(
    Object.entries(CHANGELOGS).map(([key, { path, marker }]) => {
      const contents = branchChangelogs[key];
      if (getChangelogVersionPattern(version).test(contents)) return [key, contents];
      if (contents !== taggedChangelogs[key]) {
        throw new Error(
          `${path} changed after v${version}. Add the ${version} entry from the tag to this changelog and retry.`,
        );
      }
      return [key, prepareChangelog(contents, version, releaseDate, marker)];
    }),
  );

const synchronizeReleaseFiles = (releaseFiles, snapshots, version, releaseDate) => {
  if (!validateVersion(version)) {
    throw new Error(`Invalid release version ${version}.`);
  }

  const changedFiles = [];
  const jsonManifests = [
    ...RELEASE_PACKAGES.map(({ name }) => releaseFiles[name]),
    releaseFiles.codexManifest,
    releaseFiles.pluginManifest,
  ];
  for (const manifest of jsonManifests) {
    if (writeReleaseFileIfChanged(manifest, updateJsonVersion(snapshots.get(manifest), version))) {
      changedFiles.push(manifest);
    }
  }

  for (const pythonMetadata of [releaseFiles.pythonProject, releaseFiles.pythonInit]) {
    if (
      writeReleaseFileIfChanged(
        pythonMetadata,
        updatePythonVersion(snapshots.get(pythonMetadata), version),
      )
    ) {
      changedFiles.push(pythonMetadata);
    }
  }
  for (const [key, { marker }] of Object.entries(CHANGELOGS)) {
    const filePath = releaseFiles[key];
    if (
      writeReleaseFileIfChanged(
        filePath,
        prepareChangelog(snapshots.get(filePath), version, releaseDate, marker),
      )
    ) {
      changedFiles.push(filePath);
    }
  }
  return changedFiles;
};

const readPublishContext = (repositoryRoot, tagOrigin = repositoryRoot) => {
  const publishedPackage = readJson(resolve(repositoryRoot, MAIN_PACKAGE.manifestPath));
  const releaseTag = `v${publishedPackage.version}`;
  return {
    branchName: readCommand("git", ["branch", "--show-current"], {
      cwd: repositoryRoot,
    }),
    changelog: readFileSync(resolve(repositoryRoot, "docs/CHANGELOG.md"), "utf8"),
    changelogEnglish: readFileSync(resolve(repositoryRoot, "docs/CHANGELOG.EN.md"), "utf8"),
    headCommit: readCommand("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
    }),
    packageName: publishedPackage.name,
    packageVersion: publishedPackage.version,
    releaseTag,
    remoteTagCommit: readRemoteTagCommit(tagOrigin, releaseTag),
    repositoryVersion: publishedPackage.version,
    status: readGitStatus(repositoryRoot),
    tagCommit: readTagCommit(repositoryRoot, releaseTag),
    workspaceProblems: getReleasePackageProblems(repositoryRoot, publishedPackage.version),
  };
};

const validatePreparedRelease = (repositoryRoot, options) => {
  const context = readPublishContext(repositoryRoot);
  const problems = validatePublishContext(context, options);
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }
  return context;
};

const dryRunPreparedRelease = async (repositoryRoot, promoteLatest) => {
  const initialContext = readPublishContext(repositoryRoot);
  const { branchName, repositoryVersion } = initialContext;
  const packages = readReleasedPackages(repositoryRoot, repositoryVersion);
  if (shouldRecoverTaggedRelease(initialContext, packages, promoteLatest)) {
    return recoverTaggedRelease(repositoryRoot, {
      initialContext,
      packages,
      promoteLatest,
      remoteBranchCommit: readRemoteBranchCommit(repositoryRoot, branchName),
      dryRun: true,
    });
  }
  const problems = validatePublishContext(initialContext, {
    requireReleaseTag: false,
  });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  assertPackageVersionsAvailable(packages, repositoryVersion);
  runCommand("npm", ["run", "check"], { cwd: repositoryRoot });

  return publishReleasePackages(repositoryRoot, {
    distributionTags: getDistributionTags(
      repositoryVersion,
      readPublishedVersions(repositoryRoot),
      promoteLatest ? readLatestVersions(repositoryRoot) : undefined,
    ),
    dryRun: true,
    version: repositoryVersion,
  });
};

export const getUnexpectedChangedPaths = (status, allowedPaths) => {
  const allowedPathSet = new Set(allowedPaths);
  return parseGitStatusPaths(status).filter((filePath) => !allowedPathSet.has(filePath));
};

const ensureReleaseFilesAreIsolated = (repositoryRoot, releaseFiles) => {
  const allowedPaths = Object.values(releaseFiles).map((filePath) =>
    filePath.slice(repositoryRoot.length + 1),
  );
  const unexpectedPaths = getUnexpectedChangedPaths(readGitStatus(repositoryRoot), allowedPaths);
  if (unexpectedPaths.length > 0) {
    throw new Error(
      `Unexpected files changed during release preparation:\n${unexpectedPaths.join("\n")}`,
    );
  }
};

const publishVerifiedRelease = (repositoryRoot, { version, releaseCommit, promoteLatest }) => {
  const readCurrentDistributionTags = () =>
    getDistributionTags(
      version,
      promoteLatest ? [] : readPublishedVersions(repositoryRoot),
      promoteLatest ? readLatestVersions(repositoryRoot) : undefined,
    );
  return publishReleasePackages(
    repositoryRoot,
    { distributionTags: readCurrentDistributionTags(), releaseCommit, version },
    {
      verifyLatest: () => {
        if (!readCurrentDistributionTags().includes("latest")) {
          throw new Error("The registry no longer allows this prerelease to update latest.");
        }
      },
    },
  );
};

const withReleaseCheckout = async (repositoryRoot, releaseCommit, inspect) => {
  const checkout = mkdtempSync(join(tmpdir(), "tidu-release-"));
  try {
    // npm derives gitHead from .git/HEAD, which is absent in a linked worktree.
    runCommand("git", ["clone", "--shared", "--no-checkout", "--", repositoryRoot, checkout], {
      cwd: repositoryRoot,
    });
    runCommand("git", ["--no-replace-objects", "checkout", "--detach", releaseCommit], {
      cwd: checkout,
    });
    return await inspect(checkout);
  } finally {
    try {
      rmSync(checkout, { recursive: true, force: true });
    } catch {
      process.stderr.write(`Could not remove the release checkout at ${checkout}.\n`);
    }
  }
};

const recoverTaggedRelease = async (
  repositoryRoot,
  { initialContext, packages, promoteLatest, remoteBranchCommit, dryRun = false },
) => {
  const {
    branchName,
    headCommit,
    remoteTagCommit,
    repositoryVersion: version,
    tagCommit,
  } = initialContext;
  const tagName = `v${version}`;
  const releaseDate = new Date().toISOString().slice(0, 10);
  const colorEnabled = isTerminalColorEnabled(process.stdout);
  const commandOptions = { cwd: repositoryRoot };
  if (initialContext.status !== "") {
    throw new Error(`Start the ${tagName} recovery with a clean release branch.`);
  }
  if (
    (tagCommit !== "" && tagCommit !== remoteTagCommit) ||
    !isCommitAncestor(repositoryRoot, remoteTagCommit, remoteBranchCommit)
  ) {
    throw new Error(
      `The immutable ${tagName} tag must agree with origin and belong to ${branchName}.`,
    );
  }

  const notesPaths = Object.values(CHANGELOGS).map(({ path }) => path);
  const branchAheadWithNotes =
    headCommit !== remoteBranchCommit &&
    isCommitAncestor(repositoryRoot, remoteBranchCommit, headCommit) &&
    readCommand("git", ["diff", "--name-only", remoteBranchCommit, headCommit], commandOptions)
      .split(/\r?\n/u)
      .every((path) => notesPaths.includes(path));
  if (headCommit !== remoteBranchCommit && !branchAheadWithNotes) {
    throw new Error(`Local ${branchName} must match origin before recovering ${tagName}.`);
  }
  assertPackageVersionsAvailable(packages, version, remoteTagCommit);
  const distributionTags = getDistributionTags(
    version,
    readPublishedVersions(repositoryRoot),
    promoteLatest ? readLatestVersions(repositoryRoot) : undefined,
  );
  const taggedChangelogs = Object.fromEntries(
    Object.entries(CHANGELOGS).map(([key, { path }]) => [
      key,
      readCommandOutput(
        "git",
        ["--no-replace-objects", "show", `${remoteTagCommit}:${path}`],
        commandOptions,
      ),
    ]),
  );
  const notes = resolveTaggedReleaseNotes({
    branchChangelogs: initialContext,
    taggedChangelogs,
    version,
    releaseDate,
  });
  if (!dryRun) {
    process.stdout.write(
      formatReleaseSummary(
        {
          currentVersion: version,
          distributionTags,
          releaseDate,
          version,
          taggedSource: `${tagName} (${remoteTagCommit})`,
        },
        colorEnabled,
      ),
    );
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const response = (
        await prompt.question(`Type "${version}" to recover this release, or "cancel": `)
      ).trim();
      if (response !== version) throw new Error(`Release ${version} was not confirmed.`);
    } finally {
      prompt.close();
    }
  }

  return withReleaseCheckout(repositoryRoot, remoteTagCommit, async (checkout) => {
    const taggedContext = readPublishContext(checkout, repositoryRoot);
    const problems = validatePublishContext(
      { ...taggedContext, ...notes, branchName },
      { requireLocalTag: false },
    );
    if (
      taggedContext.repositoryVersion !== version ||
      taggedContext.headCommit !== remoteTagCommit
    ) {
      problems.push(`The checked-out source must be the verified ${tagName} commit.`);
    }
    if (problems.length > 0) throw new Error(problems.join("\n"));

    const checkoutOptions = { cwd: checkout };
    if (dryRun || packages.some(({ receipt }) => receipt === null)) {
      runCommand("npm", ["install", "--no-package-lock"], checkoutOptions);
    }
    if (dryRun) {
      runCommand("npm", ["run", "check"], checkoutOptions);
      runCommand(
        "npm",
        ["pack", ...RELEASE_PACKAGES.flatMap(({ name }) => ["--workspace", name]), "--dry-run"],
        checkoutOptions,
      );
      return { distributionTags, dryRun, version };
    }

    await waitForQualityWorkflow(remoteTagCommit, branchName);
    await waitForQualityWorkflow(remoteTagCommit, tagName);
    if (
      readGitStatus(repositoryRoot) !== "" ||
      readCommand("git", ["rev-parse", "HEAD"], commandOptions) !== headCommit ||
      readRemoteBranchCommit(repositoryRoot, branchName) !== remoteBranchCommit
    ) {
      throw new Error(`${branchName} changed while preparing ${tagName}. Review and retry.`);
    }
    const changedChangelogs = Object.entries(CHANGELOGS).filter(
      ([key]) => notes[key] !== initialContext[key],
    );
    if (changedChangelogs.length > 0) {
      try {
        for (const [key, { path }] of changedChangelogs) {
          writeReleaseFileIfChanged(resolve(repositoryRoot, path), notes[key]);
        }
        runCommand(
          "git",
          [
            "commit",
            "--only",
            "-m",
            `docs: record release ${tagName}`,
            "--",
            ...changedChangelogs.map(([, { path }]) => path),
          ],
          commandOptions,
        );
      } catch (error) {
        if (readCommand("git", ["rev-parse", "HEAD"], commandOptions) === headCommit) {
          for (const [key, { path }] of changedChangelogs) {
            const filePath = resolve(repositoryRoot, path);
            if (readFileSync(filePath, "utf8") === notes[key]) {
              writeReleaseFileIfChanged(filePath, initialContext[key]);
            }
          }
        }
        throw error;
      }
    }
    const notesCommit = readCommand("git", ["rev-parse", "HEAD"], commandOptions);
    await ensureReleaseBranchQuality({
      repositoryRoot,
      branchName,
      releaseCommit: notesCommit,
      colorEnabled,
    });
    if (
      readRemoteBranchCommit(repositoryRoot, branchName) !== notesCommit ||
      readRemoteTagCommit(repositoryRoot, tagName) !== remoteTagCommit ||
      readCommand("git", ["rev-parse", "HEAD"], checkoutOptions) !== remoteTagCommit ||
      readGitStatus(checkout) !== ""
    ) {
      throw new Error(`The verified branch or ${tagName} source changed before npm publication.`);
    }
    return publishVerifiedRelease(checkout, {
      version,
      releaseCommit: remoteTagCommit,
      promoteLatest,
    });
  });
};

const prepareAndPublishInteractively = async (repositoryRoot, promoteLatest) => {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new Error("Interactive publishing requires a terminal.");
  }

  const releaseFiles = getReleaseFiles(repositoryRoot);
  const initialContext = readPublishContext(repositoryRoot);
  ensureReleaseFilesAreIsolated(repositoryRoot, releaseFiles);
  if (
    initialContext.branchName !== "main" &&
    !/^support\/(0|[1-9]\d*)\.x$/u.test(initialContext.branchName)
  ) {
    throw new Error("Prepare releases only from main or support/<major>.x.");
  }

  runCommand(
    "git",
    [
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${initialContext.branchName}:refs/remotes/origin/${initialContext.branchName}`,
    ],
    { cwd: repositoryRoot },
  );
  const remoteBranchCommit = readCommand(
    "git",
    ["rev-parse", `origin/${initialContext.branchName}`],
    { cwd: repositoryRoot },
  );
  const currentPackages = readReleasedPackages(repositoryRoot, initialContext.repositoryVersion);
  if (shouldRecoverTaggedRelease(initialContext, currentPackages, promoteLatest)) {
    return recoverTaggedRelease(repositoryRoot, {
      initialContext,
      packages: currentPackages,
      promoteLatest,
      remoteBranchCommit,
    });
  }
  const currentChangelogPrepared = getChangelogVersionPattern(initialContext.repositoryVersion);
  const currentChangelogsPrepared =
    currentChangelogPrepared.test(initialContext.changelog) &&
    currentChangelogPrepared.test(initialContext.changelogEnglish);
  const releasePreparedAtHead =
    currentChangelogsPrepared &&
    [initialContext.tagCommit, initialContext.remoteTagCommit].includes(initialContext.headCommit);
  const localReleaseAhead =
    remoteBranchCommit !== initialContext.headCommit &&
    isCommitAncestor(repositoryRoot, remoteBranchCommit, initialContext.headCommit);
  if (
    remoteBranchCommit !== initialContext.headCommit &&
    !(releasePreparedAtHead && localReleaseAhead)
  ) {
    throw new Error(`Local ${initialContext.branchName} must match origin before publishing.`);
  }

  const snapshots = captureReleaseFiles(releaseFiles);
  const releaseDate = new Date().toISOString().slice(0, 10);
  const publishedVersions = readPublishedVersions(repositoryRoot);
  const latestVersions = promoteLatest ? readLatestVersions(repositoryRoot) : undefined;
  const versionAlreadyTagged =
    initialContext.tagCommit !== "" || initialContext.remoteTagCommit !== "";
  const versionAlreadyPublished = currentPackages.some(({ receipt }) => receipt !== null);
  if (versionAlreadyTagged && !versionAlreadyPublished && !releasePreparedAtHead) {
    throw new Error(
      `The local ${initialContext.releaseTag} tag was created before release preparation. Review that tag before publishing ${initialContext.repositoryVersion}.`,
    );
  }
  const resumeCurrentRelease =
    releasePreparedAtHead &&
    canResumeRelease(
      { ...initialContext, remoteBranchCommit },
      currentPackages,
      getDistributionTags(initialContext.repositoryVersion, publishedVersions, latestVersions),
    );
  let candidateVersion =
    !resumeCurrentRelease &&
    (versionAlreadyPublished || (versionAlreadyTagged && !releasePreparedAtHead))
      ? getNextReleaseVersion(initialContext.repositoryVersion)
      : initialContext.repositoryVersion;
  let releaseConfirmed = false;
  let releaseCommitPrepared = false;
  const colorEnabled = isTerminalColorEnabled(process.stdout);
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const synchronizedFiles = synchronizeReleaseFiles(
      releaseFiles,
      snapshots,
      candidateVersion,
      releaseDate,
    );
    const synchronizedPaths = synchronizedFiles.map((filePath) =>
      filePath.slice(repositoryRoot.length + 1),
    );
    process.stdout.write(
      synchronizedPaths.length > 0
        ? `${applyTerminalColor("✔ Release metadata synchronized:", "green", colorEnabled)}\n${synchronizedPaths.map((filePath) => `  ${filePath}`).join("\n")}\n`
        : `${applyTerminalColor("✔ Release metadata already matches the package version.", "green", colorEnabled)}\n`,
    );
    while (!releaseConfirmed) {
      process.stdout.write(
        formatReleaseSummary(
          {
            currentVersion: initialContext.repositoryVersion,
            distributionTags: getDistributionTags(
              candidateVersion,
              publishedVersions,
              latestVersions,
            ),
            releaseDate,
            version: candidateVersion,
          },
          colorEnabled,
        ),
      );
      const candidateHeading = getChangelogVersionPattern(candidateVersion);
      if (
        !candidateHeading.test(readFileSync(releaseFiles.changelog, "utf8")) ||
        !candidateHeading.test(readFileSync(releaseFiles.changelogEnglish, "utf8"))
      ) {
        throw new Error(`Both changelog files must contain a heading for ${candidateVersion}.`);
      }
      ensureReleaseFilesAreIsolated(repositoryRoot, releaseFiles);
      const workspaceProblems = getReleasePackageProblems(repositoryRoot, candidateVersion);
      if (workspaceProblems.length > 0) throw new Error(workspaceProblems.join("\n"));
      const candidateTag = `v${candidateVersion}`;
      const candidateTagCommits = [
        readTagCommit(repositoryRoot, candidateTag),
        readRemoteTagCommit(repositoryRoot, candidateTag),
      ].filter(Boolean);
      if (
        candidateTagCommits.length > 0 &&
        (candidateTagCommits.some((commit) => commit !== initialContext.headCommit) ||
          readGitStatus(repositoryRoot) !== "")
      ) {
        throw new Error(
          `${candidateTag} already exists. Retry only from its unchanged release commit.`,
        );
      }
      assertPackageVersionsAvailable(
        readReleasedPackages(repositoryRoot, candidateVersion),
        candidateVersion,
        resumeCurrentRelease && candidateVersion === initialContext.repositoryVersion
          ? initialContext.headCommit
          : undefined,
      );
      runCommand(
        process.execPath,
        [resolve(repositoryRoot, "scripts/check-project.mjs"), "--release-candidate"],
        { cwd: repositoryRoot },
      );
      runCommand(
        "npm",
        ["pack", ...RELEASE_PACKAGES.flatMap(({ name }) => ["--workspace", name]), "--dry-run"],
        { cwd: repositoryRoot },
      );
      process.stdout.write(
        `${applyTerminalColor("✔ Candidate checks passed.", "green", colorEnabled)}\n`,
      );

      const response = (
        await prompt.question(
          applyTerminalColor(
            `\nType "${candidateVersion}" to publish, "edit" to modify the changelogs, "version" to change the version, or "cancel": `,
            "yellow",
            colorEnabled,
          ),
        )
      ).trim();
      if (response === "cancel") {
        throw new Error("Release cancelled. No npm publish was attempted in this run.");
      }
      if (response === "edit") {
        await prompt.question(
          applyTerminalColor(
            `Edit ${releaseFiles.changelog} and ${releaseFiles.changelogEnglish}, then press Enter to review again.`,
            "cyan",
            colorEnabled,
          ),
        );
        continue;
      }
      if (response === "version") {
        const requestedVersion = (
          await prompt.question(
            applyTerminalColor(
              `Enter release version [${candidateVersion}]: `,
              "cyan",
              colorEnabled,
            ),
          )
        ).trim();
        if (requestedVersion !== "") {
          candidateVersion = requestedVersion;
        }
        synchronizeReleaseFiles(releaseFiles, snapshots, candidateVersion, releaseDate);
        continue;
      }
      releaseConfirmed = response === candidateVersion;
    }

    process.stdout.write(
      `${applyTerminalColor("Preparing local release commit...", "magenta", colorEnabled)}\n`,
    );

    const releaseChanges = readGitStatus(repositoryRoot);
    if (releaseChanges !== "") {
      runCommand("git", ["add", ...Object.values(releaseFiles)], {
        cwd: repositoryRoot,
      });
      runCommand("git", ["commit", "-m", `chore(release): v${candidateVersion}`], {
        cwd: repositoryRoot,
      });
    }

    const releaseCommit = readCommand("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
    });
    releaseCommitPrepared = true;
    await ensureReleaseBranchQuality({
      repositoryRoot,
      branchName: initialContext.branchName,
      releaseCommit,
      colorEnabled,
    });

    const releaseTag = `v${candidateVersion}`;
    runCommand("npm", ["run", "policy", "--", "tag", releaseTag], {
      cwd: repositoryRoot,
    });
    const existingTagCommit = readTagCommit(repositoryRoot, releaseTag);
    if (existingTagCommit === "") {
      runCommand("git", ["tag", "-a", releaseTag, "-m", releaseTag], {
        cwd: repositoryRoot,
      });
    } else if (existingTagCommit !== releaseCommit) {
      throw new Error(`${releaseTag} already points to another commit.`);
    }
    const existingRemoteTagCommit = readRemoteTagCommit(repositoryRoot, releaseTag);
    if (existingRemoteTagCommit === "") {
      runCommand("git", ["push", "origin", releaseTag], {
        cwd: repositoryRoot,
      });
    } else if (existingRemoteTagCommit !== releaseCommit) {
      throw new Error(`The origin ${releaseTag} tag points to another commit.`);
    }
    process.stdout.write(
      `${applyTerminalColor("Waiting for tag Quality checks...", "magenta", colorEnabled)}\n`,
    );
    await waitForQualityWorkflow(releaseCommit, releaseTag);

    const preparedRelease = validatePreparedRelease(repositoryRoot);
    if (
      preparedRelease.headCommit !== releaseCommit ||
      preparedRelease.repositoryVersion !== candidateVersion
    ) {
      throw new Error("The release commit or version changed after Quality checks.");
    }
    process.stdout.write(
      `${applyTerminalColor("Publishing release packages to npm...", "magenta", colorEnabled)}\n`,
    );
    return publishVerifiedRelease(repositoryRoot, {
      version: candidateVersion,
      releaseCommit,
      promoteLatest,
    });
  } catch (error) {
    if (!releaseCommitPrepared) {
      restoreReleaseFiles(snapshots);
    }
    if (releaseCommitPrepared && !(error instanceof PublishedPackageSyncError)) {
      const message = error instanceof Error ? error.message : "The release failed.";
      throw new Error(
        `${message}\nThe release commit and any created tag were retained. Check npm if the result was uncertain before retrying.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    prompt.close();
  }
};

const publish = async (argumentsList) => {
  const unknownArguments = argumentsList.filter(
    (argument) => !RELEASE.supportedArguments.has(argument),
  );
  if (unknownArguments.length > 0) {
    throw new Error(`Unsupported publish arguments: ${unknownArguments.join(", ")}`);
  }

  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const promoteLatest = argumentsList.includes("--latest");
  return argumentsList.includes("--dry-run")
    ? dryRunPreparedRelease(repositoryRoot, promoteLatest)
    : prepareAndPublishInteractively(repositoryRoot, promoteLatest);
};

const entryPath = process.argv[1];
const isDirectExecution =
  entryPath !== undefined && import.meta.url === pathToFileURL(realpathSync(entryPath)).href;

if (isDirectExecution) {
  try {
    const result = await publish(process.argv.slice(2));
    const colorEnabled = isTerminalColorEnabled(process.stdout);
    process.stdout.write(`${formatPublishSuccess(result, colorEnabled)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Package publication failed.";
    const colorEnabled = isTerminalColorEnabled(process.stderr);
    const output =
      error instanceof PublishedPackageSyncError
        ? formatPublishedPackageSyncFailure(message, colorEnabled)
        : formatPublishFailure(message, colorEnabled);
    process.stderr.write(`${output}\n`);
    process.exitCode = 1;
  }
}
