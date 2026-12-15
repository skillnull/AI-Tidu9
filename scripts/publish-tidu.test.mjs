import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  canResumeRelease,
  ensureReleaseBranchQuality,
  formatPublishedPackageSyncFailure,
  formatPublishFailure,
  formatPublishSuccess,
  formatReleaseSummary,
  getDistributionTag,
  getDistributionTags,
  getNextPrereleaseVersion,
  getNextReleaseVersion,
  getUnexpectedChangedPaths,
  parseGitStatusPaths,
  prepareChangelog,
  publishReleasePackages,
  resolveTaggedReleaseNotes,
  selectQualityWorkflowRun,
  shouldRecoverTaggedRelease,
  toPythonVersion,
  updateJsonVersion,
  updatePythonVersion,
  validatePublishContext,
} from "./publish-tidu.mjs";
import { MAIN_PACKAGE, PERSONAL_AGENT_PACKAGE } from "./release-packages.mjs";
import { synchronizeStagedPackageVersions } from "./sync-package-versions.mjs";

const validContext = Object.freeze({
  branchName: "main",
  changelog: "## 1.2.3",
  changelogEnglish: "## 1.2.3",
  headCommit: "release-commit",
  packageName: "@skillnull/tidu",
  packageVersion: "1.2.3",
  repositoryVersion: "1.2.3",
  remoteTagCommit: "release-commit",
  status: "",
  tagCommit: "release-commit",
});

test("forwards npm release arguments to the publishing script", () => {
  const repositoryPackage = JSON.parse(
    readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
  );

  assert.equal(
    repositoryPackage.scripts["publish:tidu"],
    `sh -c '. ./scripts/use-project-node.sh && node scripts/publish-tidu.mjs "$@"' --`,
  );
});

test("maps semantic versions to safe npm distribution tags", () => {
  assert.equal(getDistributionTag("1.2.3"), "latest");
  assert.equal(getDistributionTag("1.2.3-alpha.1"), "alpha");
  assert.equal(getDistributionTag("1.2.3-beta.2"), "beta");
  assert.equal(getDistributionTag("1.2.3-rc.3"), "rc");
});

test("defaults prereleases to latest only before the first stable release", () => {
  assert.deepEqual(getDistributionTags("0.2.0-alpha.1", ["0.1.0-alpha.2"]), ["alpha", "latest"]);
  assert.deepEqual(getDistributionTags("1.1.0-beta.1", ["1.0.0"]), ["beta"]);
  assert.deepEqual(getDistributionTags("1.1.0", ["1.0.0"]), ["latest"]);
});

test("updates a shared prerelease latest with explicit approval and supports a partial retry", () => {
  const published = ["1.1.2", "2.0.0-rc.1"];
  assert.deepEqual(getDistributionTags("2.0.0-rc.2", published, ["2.0.0-rc.1", "2.0.0-rc.1"]), [
    "rc",
    "latest",
  ]);
  assert.deepEqual(getDistributionTags("2.0.0-rc.2", published, ["2.0.0-rc.2", "2.0.0-rc.1"]), [
    "rc",
    "latest",
  ]);
  for (const previousLatestVersions of [
    ["1.1.2", "2.0.0-rc.1"],
    ["2.0.0-beta.1", "2.0.0-rc.1"],
    ["2.0.0-rc.1"],
    ["2.0.0-rc.3", "2.0.0-rc.1"],
  ]) {
    assert.throws(
      () => getDistributionTags("2.0.0-rc.2", published, previousLatestVersions),
      /--latest requires/u,
    );
  }
});

test("increments prerelease versions without changing their channel", () => {
  assert.equal(getNextPrereleaseVersion("1.2.3-alpha.9"), "1.2.3-alpha.10");
  assert.equal(getNextPrereleaseVersion("1.2.3-beta.2"), "1.2.3-beta.3");
  assert.throws(() => getNextPrereleaseVersion("1.2.3"), /Cannot automatically increment/u);
});

test("increments a published stable version as a patch release", () => {
  assert.equal(getNextReleaseVersion("1.1.0"), "1.1.1");
  assert.equal(getNextReleaseVersion("1.2.3-rc.2"), "1.2.3-rc.3");
});

test("moves unreleased notes under an automatically generated release heading", () => {
  const changelog = "# Changelog\n\n## Unreleased\n\n- Added a release flow.\n";
  const prepared = prepareChangelog(changelog, "1.2.3-alpha.2", "2026-10-11");

  assert.match(prepared, /## Unreleased\n\n## 1\.2\.3-alpha\.2 - 2026-10-11/u);
  assert.equal(prepareChangelog(prepared, "1.2.3-alpha.2", "2026-10-11"), prepared);

  const chinese = "# 变更记录\n\n## 未发布\n\n- 增加发布流程。\n";
  assert.match(
    prepareChangelog(chinese, "1.2.3-alpha.2", "2026-10-11", "## 未发布"),
    /## 未发布\n\n## 1\.2\.3-alpha\.2 - 2026-10-11/u,
  );
});

test("prepares missing bilingual release notes from the published tag for the same version", () => {
  const version = "2.0.0-rc.3";
  const releaseDate = "2026-12-15";
  const taggedChangelogs = Object.freeze({
    changelog: "# 变更记录\n\n## 未发布\n\n- 修复恢复流程。\n\n## 2.0.0-rc.2\n",
    changelogEnglish:
      "# Changelog\n\n## Unreleased\n\n- Fixed the recovery flow.\n\n## 2.0.0-rc.2\n",
  });

  const releaseNotes = resolveTaggedReleaseNotes({
    branchChangelogs: taggedChangelogs,
    taggedChangelogs,
    version,
    releaseDate,
  });

  assert.deepEqual(releaseNotes, {
    changelog:
      "# 变更记录\n\n## 未发布\n\n## 2.0.0-rc.3 - 2026-12-15\n\n- 修复恢复流程。\n\n## 2.0.0-rc.2\n",
    changelogEnglish:
      "# Changelog\n\n## Unreleased\n\n## 2.0.0-rc.3 - 2026-12-15\n\n- Fixed the recovery flow.\n\n## 2.0.0-rc.2\n",
  });
  assert.doesNotMatch(taggedChangelogs.changelog, /2\.0\.0-rc\.3/u);
  assert.doesNotMatch(taggedChangelogs.changelogEnglish, /2\.0\.0-rc\.3/u);
});

test("retains reviewed notes and stops before attributing later unreleased entries to the tag", () => {
  const version = "2.0.0-rc.3";
  const releaseDate = "2026-12-15";
  const taggedChangelogs = {
    changelog: "## 未发布\n\n- 标签中的修改。\n",
    changelogEnglish: "## Unreleased\n\n- Change included in the tag.\n",
  };
  const branchChangelogs = {
    ...taggedChangelogs,
    changelog: "## 未发布\n\n- 后续修改。\n\n## 2.0.0-rc.3\n\n- 已人工核对。\n",
  };

  const releaseNotes = resolveTaggedReleaseNotes({
    branchChangelogs,
    taggedChangelogs,
    version,
    releaseDate,
  });

  assert.equal(releaseNotes.changelog, branchChangelogs.changelog);
  assert.match(releaseNotes.changelogEnglish, /## 2\.0\.0-rc\.3 - 2026-12-15/u);
  assert.throws(
    () =>
      resolveTaggedReleaseNotes({
        branchChangelogs: {
          ...branchChangelogs,
          changelogEnglish: `${taggedChangelogs.changelogEnglish}\n- Added after tagging.\n`,
        },
        taggedChangelogs,
        version,
        releaseDate,
      }),
    /docs\/CHANGELOG\.EN\.md changed after v2\.0\.0-rc\.3/u,
  );
});

test("updates release versions without reformatting JSON metadata", () => {
  const metadata =
    '{\n  "name": "example",\n  "version": "1.0.0",\n  "values": ["one", "two"]\n}\n';
  assert.equal(
    updateJsonVersion(metadata, "1.1.0-alpha.1"),
    '{\n  "name": "example",\n  "version": "1.1.0-alpha.1",\n  "values": ["one", "two"]\n}\n',
  );
  assert.throws(() => updateJsonVersion('{"name":"example"}', "1.1.0"), /version field/u);
});

test("maps SemVer prereleases to synchronized Python metadata", () => {
  assert.equal(toPythonVersion("0.8.0-alpha.2"), "0.8.0a2");
  assert.equal(toPythonVersion("0.8.0-beta.1"), "0.8.0b1");
  assert.equal(toPythonVersion("1.0.0-rc.3"), "1.0.0rc3");
  assert.equal(toPythonVersion("1.0.0"), "1.0.0");
  assert.equal(
    updatePythonVersion('version = "0.7.0rc1"\n', "0.8.0-beta.1"),
    'version = "0.8.0b1"\n',
  );
  assert.equal(
    updatePythonVersion('__version__ = "0.7.0rc1"\n', "0.8.0-beta.1"),
    '__version__ = "0.8.0b1"\n',
  );
});

test("synchronizes the staged main version into the Agent, both connectors and the Python SDK", () => {
  const repositoryRoot = mkdtempSync(join(tmpdir(), "tidu-version-sync-"));
  const packagePath = join(repositoryRoot, MAIN_PACKAGE.manifestPath);
  const manifestPaths = [
    join(repositoryRoot, PERSONAL_AGENT_PACKAGE.manifestPath),
    join(repositoryRoot, "packages/tidu/connectors/codex/ai-tidu9/plugin.json"),
    join(repositoryRoot, "packages/tidu/connectors/codex/ai-tidu9/.codex-plugin/plugin.json"),
  ];
  const pythonMetadataPaths = [
    join(repositoryRoot, "sdk/python/pyproject.toml"),
    join(repositoryRoot, "sdk/python/src/ai_tidu9/__init__.py"),
  ];
  try {
    for (const filePath of [packagePath, ...manifestPaths]) {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, '{\n  "version": "0.5.0-beta.1"\n}\n');
    }
    mkdirSync(dirname(pythonMetadataPaths[0]), { recursive: true });
    mkdirSync(dirname(pythonMetadataPaths[1]), { recursive: true });
    writeFileSync(pythonMetadataPaths[0], 'version = "0.5.0b1"\n');
    writeFileSync(pythonMetadataPaths[1], '__version__ = "0.5.0b1"\n');
    execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
    execFileSync("git", ["add", "."], { cwd: repositoryRoot });
    writeFileSync(packagePath, '{\n  "version": "0.6.0-beta.1"\n}\n');
    execFileSync("git", ["add", "packages/tidu/package.json"], { cwd: repositoryRoot });

    const result = synchronizeStagedPackageVersions(repositoryRoot);

    assert.equal(result.packageVersion, "0.6.0-beta.1");
    assert.equal(result.synchronizedPaths.length, 5);
    for (const manifestPath of manifestPaths) {
      assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).version, "0.6.0-beta.1");
      const relativePath = manifestPath.slice(repositoryRoot.length + 1);
      const stagedManifest = execFileSync("git", ["show", `:${relativePath}`], {
        cwd: repositoryRoot,
        encoding: "utf8",
      });
      assert.equal(JSON.parse(stagedManifest).version, "0.6.0-beta.1");
    }
    assert.equal(readFileSync(pythonMetadataPaths[0], "utf8"), 'version = "0.6.0b1"\n');
    assert.equal(readFileSync(pythonMetadataPaths[1], "utf8"), '__version__ = "0.6.0b1"\n');
  } finally {
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
});

test("preserves paths from git porcelain status", () => {
  assert.deepEqual(
    parseGitStatusPaths(
      " M docs/CHANGELOG.md\nM  package.json\n?? packages/tidu/generated-file.json",
    ),
    ["docs/CHANGELOG.md", "package.json", "packages/tidu/generated-file.json"],
  );
});

test("allows partial release metadata while rejecting unrelated working changes", () => {
  const allowedPaths = [
    "docs/CHANGELOG.md",
    "docs/CHANGELOG.EN.md",
    "packages/tidu/package.json",
    "packages/tidu/connectors/codex/ai-tidu9/plugin.json",
  ];

  assert.deepEqual(
    getUnexpectedChangedPaths(
      "M  packages/tidu/package.json\n M packages/tidu/connectors/codex/ai-tidu9/plugin.json",
      allowedPaths,
    ),
    [],
  );
  assert.deepEqual(
    getUnexpectedChangedPaths(
      "M  packages/tidu/package.json\n M packages/tidu/src/index.ts",
      allowedPaths,
    ),
    ["packages/tidu/src/index.ts"],
  );
});

test("prints unambiguous publish outcomes", () => {
  assert.match(formatPublishFailure("Missing release tag."), /^✖ PUBLISH BLOCKED/u);
  assert.equal(formatPublishFailure("Missing release tag.", true).startsWith("\u001b[1;31m"), true);
  assert.match(
    formatPublishSuccess({
      distributionTag: "alpha",
      dryRun: true,
      version: "1.2.3-alpha.1",
    }),
    /validated but not published/u,
  );
  assert.match(
    formatPublishSuccess({
      distributionTag: "latest",
      dryRun: false,
      version: "1.2.3",
    }),
    /^✔ PUBLISHED/u,
  );
  assert.match(
    formatPublishedPackageSyncFailure("Push rejected."),
    /^✖ RELEASE SYNC FAILED.*not fully synchronized/u,
  );
  assert.match(
    formatPublishSuccess({
      distributionTag: "alpha",
      distributionTags: ["alpha", "latest"],
      dryRun: false,
      version: "0.2.0-alpha.1",
    }),
    /npm tags alpha, latest/u,
  );
});

test("prints a concise color-aware release summary", () => {
  const summary = formatReleaseSummary({
    currentVersion: "1.2.3-alpha.1",
    releaseDate: "2026-10-11",
    version: "1.2.3-alpha.2",
  });
  const coloredSummary = formatReleaseSummary(
    {
      currentVersion: "1.2.3-alpha.1",
      releaseDate: "2026-10-11",
      version: "1.2.3-alpha.2",
    },
    true,
  );

  assert.match(summary, /1\.2\.3-alpha\.1 → 1\.2\.3-alpha\.2/u);
  assert.ok(summary.includes(PERSONAL_AGENT_PACKAGE.name) && summary.includes(MAIN_PACKAGE.name));
  assert.match(summary, /npm tags:\s+alpha, latest/u);
  assert.match(summary, /release commit → branch CI → immutable tag CI → npm publish/u);
  assert.doesNotMatch(summary, /diff --git/u);
  assert.equal(coloredSummary.includes("\u001b[1;36mRelease summary"), true);
});

test("dry-runs both workspaces without modifying dist-tags", () => {
  const commands = [];
  const result = publishReleasePackages(
    "repository",
    { version: "1.2.3-beta.1", distributionTags: ["beta"], dryRun: true },
    {
      read: () => null,
      run: (command, args) => commands.push([command, ...args]),
    },
  );

  assert.deepEqual(
    commands,
    [PERSONAL_AGENT_PACKAGE, MAIN_PACKAGE].map(({ name }) => [
      "npm",
      "publish",
      "--workspace",
      name,
      "--access",
      "public",
      "--tag",
      "beta",
      "--dry-run",
    ]),
  );
  assert.equal(result.dryRun, true);
});

test("publishes the Agent first and resumes the missing main package without overwriting the Agent", () => {
  const version = "0.6.0-alpha.1";
  const releaseCommit = validContext.headCommit;
  const distributionTags = ["alpha", "latest"];
  const options = { version, releaseCommit, distributionTags };
  const receipts = new Map();
  const writes = [];
  let failMainPublish = true;
  const npm = {
    read: (_repositoryRoot, name) => receipts.get(name) ?? null,
    run: (_command, [operation, subcommand, target, tag]) => {
      if (operation === "publish") {
        assert.equal(subcommand, "--workspace");
        if (target === MAIN_PACKAGE.name && failMainPublish)
          throw new Error("Main publish rejected.");
        assert.equal(receipts.has(target), false);
        receipts.set(target, { gitHead: releaseCommit, "dist-tags": { alpha: version } });
        writes.push([operation, target]);
      } else {
        assert.equal(subcommand, "add");
        assert.equal(receipts.size, 2);
        writes.push([operation, target, tag]);
      }
    },
  };
  assert.throws(
    () => publishReleasePackages("repository", options, npm),
    /Confirmed npm packages: @skillnull\/tidu-anpa@0\.6\.0-alpha\.1.*\nMain publish rejected/u,
  );
  assert.deepEqual(writes, [["publish", PERSONAL_AGENT_PACKAGE.name]]);

  failMainPublish = false;
  publishReleasePackages("repository", options, npm);
  assert.deepEqual(writes, [
    ["publish", PERSONAL_AGENT_PACKAGE.name],
    ["publish", MAIN_PACKAGE.name],
    ["dist-tag", `${PERSONAL_AGENT_PACKAGE.name}@${version}`, "latest"],
    ["dist-tag", `${MAIN_PACKAGE.name}@${version}`, "latest"],
  ]);
});

test("checks both exact versions for collisions before writing to npm", () => {
  const version = validContext.repositoryVersion;
  assert.throws(
    () =>
      publishReleasePackages(
        "repository",
        { version, distributionTags: ["latest"], releaseCommit: validContext.headCommit },
        {
          read: (_repositoryRoot, name) =>
            name === MAIN_PACKAGE.name ? { gitHead: "other-commit" } : null,
          run: () =>
            assert.fail("A conflicting version must stop the whole release before any write."),
        },
      ),
    /@skillnull\/tidu@1\.2\.3 is already published/u,
  );
});

test("stops the remaining latest promotion if a stable default appears between tag writes", () => {
  const version = "2.0.0-rc.2";
  const currentLatestVersions = ["2.0.0-rc.1", "2.0.0-rc.1"];
  const publishedVersions = ["1.1.2", "2.0.0-rc.1"];
  const writes = [];
  assert.throws(
    () =>
      publishReleasePackages(
        "repository",
        { version, distributionTags: ["rc", "latest"], releaseCommit: validContext.headCommit },
        {
          read: () => null,
          run: (_command, [operation, , spec]) => {
            writes.push([operation, spec]);
            if (operation === "dist-tag") currentLatestVersions[1] = "2.0.0";
          },
          verifyLatest: () =>
            getDistributionTags(version, publishedVersions, currentLatestVersions),
        },
      ),
    /--latest requires/u,
  );
  assert.deepEqual(writes, [
    ["publish", PERSONAL_AGENT_PACKAGE.name],
    ["publish", MAIN_PACKAGE.name],
    ["dist-tag", `${PERSONAL_AGENT_PACKAGE.name}@${version}`],
  ]);
});

test("resumes a partial release only at its immutable source commit", () => {
  const receipt = {
    gitHead: validContext.headCommit,
    "dist-tags": { latest: validContext.repositoryVersion },
  };
  const missing = { name: MAIN_PACKAGE.name, receipt: null };
  const partial = [{ name: PERSONAL_AGENT_PACKAGE.name, receipt }, missing];
  const complete = [partial[0], { ...missing, receipt }];

  assert.equal(canResumeRelease(validContext, partial, ["latest"]), true);
  assert.equal(canResumeRelease({ ...validContext, tagCommit: "" }, partial, ["latest"]), true);
  assert.equal(
    canResumeRelease({ ...validContext, remoteTagCommit: "other-commit" }, partial, ["latest"]),
    false,
  );
  assert.equal(
    canResumeRelease({ ...validContext, tagCommit: "", remoteTagCommit: "" }, partial, ["latest"]),
    false,
  );
  assert.equal(canResumeRelease(validContext, complete, ["latest"]), false);
  assert.equal(canResumeRelease(validContext, complete, ["latest", "beta"]), true);
  assert.equal(
    canResumeRelease(validContext, [{ ...partial[0], receipt: {} }, missing], ["latest"]),
    false,
  );
});

test("recovers an unpublished remote tag without requiring the next RC as latest", () => {
  const version = "2.0.0-rc.3";
  const context = {
    ...validContext,
    changelog: "## 未发布\n\n## 2.0.0-rc.2",
    changelogEnglish: "## Unreleased\n\n## 2.0.0-rc.2",
    repositoryVersion: version,
    packageVersion: version,
  };
  const unpublished = [PERSONAL_AGENT_PACKAGE, MAIN_PACKAGE].map(({ name }) => ({
    name,
    receipt: null,
  }));
  const latestVersions = ["2.0.0-rc.2", "2.0.0-rc.2"];

  assert.equal(shouldRecoverTaggedRelease(context, unpublished, true), true);
  assert.deepEqual(getDistributionTags(context.repositoryVersion, ["1.1.2"], latestVersions), [
    "rc",
    "latest",
  ]);
  assert.throws(
    () => getDistributionTags(getNextReleaseVersion(version), ["1.1.2"], latestVersions),
    /--latest requires/u,
  );
  assert.equal(
    shouldRecoverTaggedRelease({ ...context, remoteTagCommit: "" }, unpublished, true),
    false,
  );
});

test("recovers a partially published tag after a notes commit and avoids reopening a completed release", () => {
  const version = "2.0.0-rc.3";
  const context = {
    ...validContext,
    headCommit: "notes-commit",
    changelog: "## 2.0.0-rc.3",
    changelogEnglish: "## 2.0.0-rc.3",
    repositoryVersion: version,
    packageVersion: version,
  };
  const receipt = {
    gitHead: context.remoteTagCommit,
    "dist-tags": { rc: version, latest: version },
  };
  const completed = [PERSONAL_AGENT_PACKAGE, MAIN_PACKAGE].map(({ name }) => ({ name, receipt }));

  assert.equal(
    shouldRecoverTaggedRelease(context, [completed[0], { ...completed[1], receipt: null }], true),
    true,
  );
  assert.equal(shouldRecoverTaggedRelease(context, completed, true), false);
  assert.equal(
    shouldRecoverTaggedRelease(
      { ...context, headCommit: context.remoteTagCommit },
      [completed[0], { ...completed[1], receipt: null }],
      true,
    ),
    false,
  );
});

test("selects only the newest Quality run for the exact release ref and commit", () => {
  const selected = selectQualityWorkflowRun(
    [
      {
        id: 10,
        name: "Quality",
        event: "push",
        head_branch: "main",
        head_sha: "release-commit",
        status: "completed",
        conclusion: "failure",
      },
      {
        id: 12,
        name: "Quality",
        event: "push",
        head_branch: "main",
        head_sha: "release-commit",
        status: "completed",
        conclusion: "success",
      },
      {
        id: 14,
        name: "Quality",
        event: "push",
        head_branch: "v1.2.3",
        head_sha: "release-commit",
        status: "completed",
        conclusion: "success",
      },
    ],
    "release-commit",
    "main",
  );

  assert.equal(selected?.id, 12);
  assert.equal(selectQualityWorkflowRun([], "release-commit", "main"), undefined);
});

test("resumes a release already pushed to origin but still requires branch Quality", async () => {
  const progress = [];
  const qualityFailure = new Error("Branch Quality failed.");
  await assert.rejects(
    ensureReleaseBranchQuality(
      { repositoryRoot: "repository", branchName: "main", releaseCommit: "release-commit" },
      {
        read: (...call) => {
          assert.deepEqual(call, [
            "git",
            ["ls-remote", "--exit-code", "--refs", "origin", "refs/heads/main"],
            { cwd: "repository" },
          ]);
          return "release-commit\trefs/heads/main";
        },
        run: () => assert.fail("An already-pushed release must not invoke git push."),
        waitForQuality: async (...call) => {
          assert.deepEqual(call, ["release-commit", "main"]);
          throw qualityFailure;
        },
        output: (message) => progress.push(message),
      },
    ),
    qualityFailure,
  );
  assert.match(progress[0], /skipping branch push/u);
  assert.match(progress[1], /Waiting for branch Quality/u);
});

test("pushes a release with a different origin branch tip before waiting for Quality", async () => {
  const calls = [];
  await ensureReleaseBranchQuality(
    { repositoryRoot: "repository", branchName: "support/1.x", releaseCommit: "release-commit" },
    {
      read: () => "previous-commit\trefs/heads/support/1.x\nrelease-commit\trefs/heads/main",
      run: (...call) => calls.push(call),
      waitForQuality: async (...call) => calls.push(call),
      output: () => {},
    },
  );
  assert.deepEqual(calls, [
    ["git", ["push", "origin", "support/1.x"], { cwd: "repository" }],
    ["release-commit", "support/1.x"],
  ]);
});

test("stops the release if querying the origin branch fails", async () => {
  const remoteFailure = new Error("Cannot read origin.");
  await assert.rejects(
    ensureReleaseBranchQuality(
      { repositoryRoot: "repository", branchName: "main", releaseCommit: "release-commit" },
      {
        read: () => {
          throw remoteFailure;
        },
        run: () => assert.fail("Remote lookup failure must not trigger a push."),
        waitForQuality: async () => assert.fail("Remote lookup failure must stop the release."),
      },
    ),
    remoteFailure,
  );
});

test("accepts a clean tagged release context", () => {
  assert.deepEqual(validatePublishContext(validContext), []);
  assert.deepEqual(validatePublishContext({ ...validContext, branchName: "support/1.x" }), []);
});

test("allows a dry-run before release tags are created", () => {
  const context = { ...validContext, remoteTagCommit: "", tagCommit: "" };

  assert.deepEqual(validatePublishContext(context, { requireReleaseTag: false }), []);
});

test("rejects releases from a support branch for another major", () => {
  const problems = validatePublishContext({
    ...validContext,
    branchName: "support/2.x",
  });

  assert.deepEqual(problems, ["The support/2.x branch may publish only major 2."]);
});

test("requires a real changelog version heading", () => {
  const problems = validatePublishContext({
    ...validContext,
    changelog: "## Unreleased\n\nPreparing version 1.2.3.",
  });

  assert.deepEqual(problems, ["docs/CHANGELOG.md must contain a heading for version 1.2.3."]);
});

test("requires synchronized English changelog headings", () => {
  const problems = validatePublishContext({
    ...validContext,
    changelogEnglish: "## Unreleased\n\nPreparing version 1.2.3.",
  });

  assert.deepEqual(problems, ["docs/CHANGELOG.EN.md must contain a heading for version 1.2.3."]);
});

test("rejects dirty, untagged, mismatched, or unrecorded releases", () => {
  const problems = validatePublishContext({
    ...validContext,
    branchName: "feat/release",
    changelog: "## Unreleased",
    packageName: "tidu",
    packageVersion: "1.2.4",
    remoteTagCommit: "",
    status: "M package.json",
    tagCommit: "",
  });

  assert.equal(problems.length, 7);
});
