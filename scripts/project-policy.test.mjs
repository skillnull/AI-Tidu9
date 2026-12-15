import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  getReleaseTagProblems,
  validateBranchName,
  validateCommitMessage,
  validateMainUpdateActor,
  validatePullRequestPolicy,
  validateReleaseLines,
  validateReleaseTag,
  validateRepositoryVersions,
  validateVersion,
} from "./project-policy.mjs";
import { MAIN_PACKAGE, PERSONAL_AGENT_PACKAGE } from "./release-packages.mjs";

test("accepts protected, work, support, and automation branches", () => {
  for (const branchName of [
    "main",
    "feat/123-model-routing",
    "security/runtime-secret-gate",
    "support/1.x",
    "dependabot/npm_and_yarn/typescript-7.0.3",
  ]) {
    assert.equal(validateBranchName(branchName).valid, true, branchName);
  }
});

test("rejects ambiguous branch names", () => {
  for (const branchName of [
    "feature/new-ui",
    "fix_secret",
    "release/v1.2.0",
    "support/v1",
    "Feat/new-ui",
  ]) {
    assert.equal(validateBranchName(branchName).valid, false, branchName);
  }
});

test("accepts conventional commit headers", () => {
  for (const commitMessage of [
    "fix!: isolate runtime credentials",
    "docs: 更新贡献规范",
    "test(release): verify package publication",
  ]) {
    assert.equal(validateCommitMessage(commitMessage).valid, true, commitMessage);
  }
});

test("rejects nonconforming commit headers", () => {
  for (const commitMessage of ["update readme", "feature: add router", "fix: trailing period."]) {
    assert.equal(validateCommitMessage(commitMessage).valid, false, commitMessage);
  }
});

test("accepts only supported semantic versions", () => {
  assert.equal(validateVersion("1.0.0"), true);
  assert.equal(validateVersion("0.4.0-beta.1"), true);
  assert.equal(validateVersion("1.0"), false);
  assert.equal(validateVersion("1.0.0-preview.1"), false);
});

test("allows only the repository owner to update protected release lines", () => {
  assert.equal(validateMainUpdateActor("skillnull", "main").valid, true);
  assert.equal(validateMainUpdateActor("contributor", "main").valid, false);
  assert.equal(validateMainUpdateActor("contributor", "support/1.x").valid, false);
  assert.equal(validateMainUpdateActor("contributor", "feat/model-routing").valid, true);
});

test("requires focused pull requests and maintenance-safe changes", () => {
  assert.equal(
    validatePullRequestPolicy("feat/model-routing", "main", "feat: add routing").valid,
    true,
  );
  assert.equal(
    validatePullRequestPolicy("fix/runtime-gate", "support/1.x", "fix: close runtime leak").valid,
    true,
  );
  assert.equal(
    validatePullRequestPolicy("feat/new-router", "support/1.x", "feat: add router").valid,
    false,
  );
  assert.equal(
    validatePullRequestPolicy("support/1.x", "main", "fix: merge support line").valid,
    false,
  );
});

test("enforces one active owner for each major version", () => {
  assert.deepEqual(validateReleaseLines("main", "3.0.0", ["support/1.x", "support/2.x"]), []);
  assert.equal(validateReleaseLines("main", "3.0.0", ["support/3.x"]).length, 1);
  assert.equal(validateReleaseLines("support/2.x", "3.0.0", ["support/2.x"]).length, 1);
  assert.equal(
    validateReleaseLines("main", "4.0.0", ["support/1.x", "support/2.x", "support/3.x"]).length,
    1,
  );
});

test("requires release tags to match the repository version", () => {
  assert.equal(validateReleaseTag("v1.2.3", "1.2.3").valid, true);
  assert.equal(validateReleaseTag("v1.2.4", "1.2.3").valid, false);
});

test("checks the exact tagged commit for both release versions and Changelogs", (context) => {
  const root = mkdtempSync(join(tmpdir(), "tidu-release-tag-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const version = "2.0.0-rc.3";
  const tagName = `v${version}`;
  const changelog = join(root, "docs", "CHANGELOG.md");
  const changelogEnglish = join(root, "docs", "CHANGELOG.EN.md");
  git("init");
  mkdirSync(join(root, "docs"));
  for (const workspace of [MAIN_PACKAGE, PERSONAL_AGENT_PACKAGE]) {
    mkdirSync(join(root, workspace.directory), { recursive: true });
    writeFileSync(join(root, workspace.manifestPath), JSON.stringify({ version }));
  }
  writeFileSync(changelog, "## 未发布\n\n- 一项变更\n");
  writeFileSync(changelogEnglish, "## Unreleased\n\n- One change\n");
  git("add", ".");
  git("commit", "-m", "test: prepare version");
  git("tag", "-a", tagName, "-m", tagName);
  const earlyTagObject = git("rev-parse", `refs/tags/${tagName}`);
  const missingHeadings = [
    `docs/CHANGELOG.md must contain a heading for version ${version}.`,
    `docs/CHANGELOG.EN.md must contain a heading for version ${version}.`,
  ];

  writeFileSync(changelog, `## 未发布\n\n## ${version} - 2026-12-15\n`);
  writeFileSync(changelogEnglish, `## Unreleased\n\n## [${version}] - 2026-12-15\n`);
  assert.deepEqual(getReleaseTagProblems(root, tagName), missingHeadings);
  git("add", "docs");
  git("commit", "-m", "test: record changelogs");
  assert.deepEqual(getReleaseTagProblems(root, tagName), []);
  assert.deepEqual(getReleaseTagProblems(root, tagName, earlyTagObject), missingHeadings);

  writeFileSync(
    join(root, PERSONAL_AGENT_PACKAGE.manifestPath),
    JSON.stringify({ version: "2.0.0-rc.2" }),
  );
  git("add", "packages");
  git("commit", "-m", "test: mismatch agent version");
  assert.deepEqual(getReleaseTagProblems(root, tagName), [
    `${PERSONAL_AGENT_PACKAGE.manifestPath}: Release tag ${tagName} must match package version v2.0.0-rc.2.`,
  ]);
});

test("validates published workspace versions without a repository lockfile", () => {
  assert.deepEqual(validateRepositoryVersions(fileURLToPath(new URL("../", import.meta.url))), []);
});

test("requires both public release packages at one version while ignoring leftover build directories", (context) => {
  const root = mkdtempSync(join(tmpdir(), "tidu-release-policy-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ private: true }));
  mkdirSync(join(root, "packages/team-client/dist"), { recursive: true });
  for (const workspace of [MAIN_PACKAGE, PERSONAL_AGENT_PACKAGE]) {
    mkdirSync(join(root, workspace.directory), { recursive: true });
  }
  const publicMain = {
    name: MAIN_PACKAGE.name,
    version: "1.2.3",
    publishConfig: { access: "public" },
  };
  const agentPath = join(root, PERSONAL_AGENT_PACKAGE.manifestPath);
  writeFileSync(join(root, MAIN_PACKAGE.manifestPath), JSON.stringify(publicMain));
  assert.match(validateRepositoryVersions(root).join("\n"), /Missing release manifest/u);
  writeFileSync(
    agentPath,
    JSON.stringify({ name: PERSONAL_AGENT_PACKAGE.name, version: "1.2.2", private: true }),
  );
  const problems = validateRepositoryVersions(root);
  assert.match(problems.join("\n"), /configured for public npm publication/u);
  assert.match(problems.join("\n"), /version must match @skillnull\/tidu@1\.2\.3/u);
  writeFileSync(agentPath, JSON.stringify({ ...publicMain, name: PERSONAL_AGENT_PACKAGE.name }));
  assert.deepEqual(validateRepositoryVersions(root), []);
});
