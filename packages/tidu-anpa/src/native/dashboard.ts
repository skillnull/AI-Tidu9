import { isAbsolute } from "node:path";
import { record } from "../client.js";
import { readObject } from "./files.js";
import { type GitLabHint, gitLabOrigin, isGitLabUsername } from "./gitlab-account.js";
import { digest, key, NativeRequestError } from "./plan.js";
import type { DashboardTaskOwner } from "./storage.js";

export type BusinessAccounts = {
  usernames: ReadonlySet<string>;
  directoryEnabled: boolean;
};

export const isBusinessAccount = (accounts: BusinessAccounts, username: string) =>
  accounts.usernames.has(username) ||
  (accounts.directoryEnabled && /^dir-[0-9a-f]{64}$/u.test(username));

export const dashboardSection = async <Result>(
  tenant: string,
  read?: (tenant: string) => Result | Promise<Result>,
) => {
  if (!read) return { status: "disabled" as const };
  try {
    return { status: "available" as const, summary: await read(tenant) };
  } catch {
    return { status: "unavailable" as const };
  }
};

type GitLabAccount = {
  /** Canonical origin of the account's GitLab instance. */
  origin: string;
  /** Stable, instance-specific GitLab user identifier. */
  id: string;
  /** Current display handle from the trusted server-side binding. */
  username: string;
};
type GitLabGroup = { gitLab: GitLabAccount; userKey: string; users: string[] };

export const dashboardGitLabBindings = async (path: string | undefined) => {
  const tenants = new Map<
    string,
    { byUser: Map<string, GitLabGroup>; byKey: Map<string, GitLabGroup> }
  >();
  if (path === undefined) return tenants;
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA_GITLAB_BINDINGS_FILE path.");
  const input = await readObject(path, 1_048_576);
  for (const [tenant, entries] of Object.entries(input)) {
    const byUser = new Map<string, GitLabGroup>();
    const byKey = new Map<string, GitLabGroup>();
    for (const [user, value] of Object.entries(record(entries))) {
      const { origin, id, username, ...otherFields } = record(value);
      const stableId = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : id;
      if (
        Object.keys(otherFields).length ||
        typeof origin !== "string" ||
        typeof stableId !== "string" ||
        !/^[1-9]\d{0,19}$/u.test(stableId) ||
        !isGitLabUsername(username)
      ) {
        throw new Error("Invalid ANPA GitLab binding.");
      }
      const instance = gitLabOrigin(origin);
      const userKey = `gitlab-${digest(JSON.stringify([instance, stableId]))}`;
      const group = byKey.get(userKey) ?? {
        gitLab: { origin: instance, id: stableId, username },
        userKey,
        users: [],
      };
      if (group.gitLab.username !== username || group.users.length >= 128)
        throw new Error("Conflicting or oversized ANPA GitLab binding.");
      group.users.push(key(user));
      byKey.set(userKey, group);
      byUser.set(user, group);
    }
    tenants.set(key(tenant), { byUser, byKey });
  }
  return tenants;
};

type GitLabBindings = Awaited<ReturnType<typeof dashboardGitLabBindings>>;
const dashboardUserPageSize = 16;
const unlinkedUserKey = (username: string) => `anpa-${username}`;
const compareGroupKeys = (left: string, right: string) =>
  Number(left.startsWith("anpa-")) - Number(right.startsWith("anpa-")) ||
  (left === right ? 0 : left < right ? -1 : 1);
const groupKey = (value: unknown) => {
  if (typeof value === "string") {
    if (/^gitlab-[0-9a-f]{64}$/u.test(value)) return value;
    if (value.startsWith("anpa-")) return unlinkedUserKey(key(value.slice(5)));
  }
  throw new NativeRequestError(400, "Invalid ANPA task user group.");
};

const activeBinding = (binding: GitLabGroup | undefined, hint: GitLabHint | undefined) => {
  if (
    binding &&
    hint &&
    (binding.gitLab.origin !== hint.origin ||
      binding.gitLab.username.toLowerCase() !== hint.username.toLowerCase())
  ) {
    return undefined;
  }
  return binding;
};

const hintAccount = (hint: GitLabHint): GitLabAccount => {
  const stableId = BigInt(
    `0x${digest(JSON.stringify([hint.origin, hint.username.toLowerCase()])).slice(0, 15)}`,
  ).toString();
  return {
    origin: hint.origin,
    id: stableId === "0" ? "1" : stableId,
    username: hint.username,
  };
};

const hintGroup = (hint: GitLabHint, username: string): GitLabGroup => {
  const gitLab = hintAccount(hint);
  return {
    gitLab,
    userKey: `gitlab-${digest(JSON.stringify([gitLab.origin, gitLab.username.toLowerCase()]))}`,
    users: [username],
  };
};

export const dashboardGitLabAccount = (
  bindings: GitLabBindings,
  tenant: string,
  username: string,
  hint: GitLabHint | undefined,
) => {
  const bound = activeBinding(bindings.get(tenant)?.byUser.get(username), hint)?.gitLab;
  if (bound) return bound;
  return hint ? hintAccount(hint) : undefined;
};

export const dashboardTaskMembers = (
  bindings: GitLabBindings,
  tenant: string,
  hints: ReadonlyMap<string, GitLabHint>,
  value: unknown,
) => {
  const userKey = groupKey(value);
  const groups = bindings.get(tenant);
  if (userKey.startsWith("gitlab-")) {
    const group = groups?.byKey.get(userKey);
    const bound = group?.users.filter((user) => activeBinding(group, hints.get(user))) ?? [];
    if (bound.length) return bound;
    return [...hints.entries()]
      .filter(([, hint]) => hintGroup(hint, "member").userKey === userKey)
      .map(([user]) => user);
  }
  const username = userKey.slice(5);
  return dashboardGitLabAccount(bindings, tenant, username, hints.get(username)) ? [] : [username];
};

export const dashboardTaskUsers = (
  bindings: GitLabBindings,
  tenant: string,
  accounts: BusinessAccounts,
  owners: readonly DashboardTaskOwner[],
  hints: ReadonlyMap<string, GitLabHint>,
  options: { cursor?: unknown; username?: unknown },
) => {
  const cursor = options.cursor === undefined ? undefined : groupKey(options.cursor);
  const username = options.username === undefined ? undefined : key(options.username);
  if (username && !isBusinessAccount(accounts, username)) return { entries: [] };
  const binding = bindings.get(tenant)?.byUser;
  const wantedHint = username ? hints.get(username) : undefined;
  const wantedLinked = username
    ? (activeBinding(binding?.get(username), wantedHint) ??
      (wantedHint ? hintGroup(wantedHint, username) : undefined))
    : undefined;
  const wantedUser = username ? (wantedLinked?.userKey ?? unlinkedUserKey(username)) : undefined;
  const measurements = new Map(owners.map((entry) => [entry.owner, entry]));
  const groups = new Map<
    string,
    {
      userKey: string;
      gitLab: GitLabAccount | null;
      users: string[];
      runs: bigint;
      passed: bigint;
      failed: bigint;
      elapsedMs: bigint;
      lastFinished: bigint;
    }
  >();
  for (const user of new Set([...accounts.usernames, ...measurements.keys()])) {
    if (!isBusinessAccount(accounts, user)) continue;
    const hinted = hints.get(user);
    const linked =
      activeBinding(binding?.get(user), hinted) ?? (hinted ? hintGroup(hinted, user) : undefined);
    const userKey = linked?.userKey ?? unlinkedUserKey(user);
    if (
      (wantedUser && userKey !== wantedUser) ||
      (cursor !== undefined && compareGroupKeys(userKey, cursor) <= 0)
    )
      continue;
    const group = groups.get(userKey) ?? {
      userKey,
      gitLab: linked?.gitLab ?? null,
      users: [],
      runs: 0n,
      passed: 0n,
      failed: 0n,
      elapsedMs: 0n,
      lastFinished: 0n,
    };
    const measurement = measurements.get(user);
    group.users.push(user);
    group.runs += measurement?.runs ?? 0n;
    group.passed += measurement?.passed ?? 0n;
    group.failed += measurement?.failed ?? 0n;
    group.elapsedMs += measurement?.elapsedMs ?? 0n;
    if ((measurement?.lastFinished ?? 0n) > group.lastFinished)
      group.lastFinished = measurement?.lastFinished ?? 0n;
    groups.set(userKey, group);
  }
  const sorted = [...groups.keys()].sort(compareGroupKeys);
  const entries = sorted.slice(0, dashboardUserPageSize).flatMap((userKey) => {
    const group = groups.get(userKey);
    if (!group) return [];
    return [
      {
        /** Cursor and lookup key for the verified GitLab account or the unlinked ANPA account. */
        userKey,
        /** Verified association provided by the service administrator, or null. */
        gitLab: group.gitLab,
        /** Unverified, non-secret local account hint for an unlinked ANPA account. */
        gitLabHint: null,
        /** ANPA usernames contributing to this group. */
        users: group.users.sort(),
        /** Counts for visible task traces in retention, serialized as decimal strings. */
        runs: String(group.runs),
        passed: String(group.passed),
        failed: String(group.failed),
        elapsedMs: String(group.elapsedMs),
        /** Latest completion time in Unix milliseconds, or null when the group has no retained run. */
        lastFinished: group.lastFinished === 0n ? null : Number(group.lastFinished),
      },
    ];
  });
  return {
    entries,
    ...(sorted.length > dashboardUserPageSize ? { next: entries.at(-1)?.userKey } : {}),
  };
};

export const dashboardTasks = (
  {
    from,
    through,
    owners,
  }: { from: string; through: string; owners: readonly DashboardTaskOwner[] },
  accounts: BusinessAccounts,
) => {
  const totals = {
    runs: 0n,
    passed: 0n,
    failed: 0n,
    elapsedMs: 0n,
    costCoveredRuns: 0n,
    costMicrosUsd: 0n,
  };
  for (const owner of owners) {
    if (!isBusinessAccount(accounts, owner.owner)) continue;
    totals.runs += owner.runs;
    totals.passed += owner.passed;
    totals.failed += owner.failed;
    totals.elapsedMs += owner.elapsedMs;
    totals.costCoveredRuns += owner.costCoveredRuns;
    totals.costMicrosUsd += owner.costMicrosUsd;
  }
  return {
    from,
    through,
    runs: String(totals.runs),
    passed: String(totals.passed),
    failed: String(totals.failed),
    elapsedMs: String(totals.elapsedMs),
    costCoveredRuns: String(totals.costCoveredRuns),
    costMicrosUsd: totals.costCoveredRuns === 0n ? null : String(totals.costMicrosUsd),
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function sectionSummary(result: unknown) {
  return isRecord(result) && result.status === "available" && isRecord(result.summary)
    ? result.summary
    : undefined;
}

type Progress = [stage: string, basis: string];
type Count = [name: string, value: bigint | undefined];
export const dashboardCount = (value: unknown) =>
  typeof value === "string" && /^\d+$/u.test(value)
    ? BigInt(value)
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? BigInt(value)
      : undefined;
const positive = (value: bigint | undefined) => value !== undefined && value > 0n;
const details = (counts: Count[]) =>
  counts.map(([name, value]) => `${name} ${value?.toString() ?? "未知"}`).join("，");

const verifierBlockerLabels = new Map([
  ["policy_missing", "缺少验收策略"],
  ["evidence_pending", "等待回放证据"],
  ["execution_failed", "回放执行失败"],
  ["publication_blocked", "通过回放，发布工具受阻"],
  ["awaiting_verifier", "缺少独立验收器"],
  ["baseline_missing", "缺少发布基线"],
]);

const progress: {
  label: string;
  section: "tasks" | "plans" | "toolCandidates" | "publishedTools" | "desktopCapabilities";
  read: (summary: Record<string, unknown>) => Progress;
}[] = [
  {
    label: "任务回传",
    section: "tasks",
    read: (summary) => {
      const runs = dashboardCount(summary.runs);
      const basis = details([["统计窗口内的任务", runs]]);
      if (summary.collectionEnabled === false) return ["已关闭回传", basis];
      if (positive(runs)) return ["已收到回传", basis];
      return [
        summary.collectionEnabled === true && runs === 0n ? "等待任务回传" : "阶段未知",
        basis,
      ];
    },
  },
  {
    label: "CodePlan",
    section: "plans",
    read: (summary) => {
      const queue = isRecord(summary.queue) ? summary.queue : {};
      const pending: Count[] = [
        ["学习队列", dashboardCount(queue.learning)],
        ["验收队列", dashboardCount(queue.verification)],
        ["监控队列", dashboardCount(queue.monitoring)],
      ];
      const active = pending.filter(([, value]) => positive(value));
      const published = dashboardCount(summary.activeSharedPlans);
      const versions = dashboardCount(summary.storedPlanVersions);
      const signals = dashboardCount(summary.candidateSignals);
      const basis = details([...active, ["在用共享计划", published]]);
      if (isRecord(summary.verifier)) {
        const { online, unassigned, blockers, drafts } = summary.verifier;
        if (positive(dashboardCount(queue.verification))) {
          const reasons = Array.isArray(blockers)
            ? blockers.flatMap((reason: unknown) => {
                const label =
                  typeof reason === "string" ? verifierBlockerLabels.get(reason) : undefined;
                return label ? [label] : [];
              })
            : [];
          if (dashboardCount(online) === 0n) reasons.unshift("验收器未轮询");
          if (reasons.length)
            return [
              dashboardCount(online) === 0n ? "等待验收器领取" : "验收阻塞",
              `${basis}，${reasons.join("，")}`,
            ];
        }
        if (positive(dashboardCount(unassigned))) {
          const reasons = isRecord(drafts)
            ? Array.from(
                verifierBlockerLabels,
                ([code, label]) => [label, dashboardCount(drafts[code])] as Count,
              ).filter(([, total]) => positive(total))
            : [];
          return [
            "候选待分派验收",
            `${basis}，${details([["未分派", dashboardCount(unassigned)], ...reasons])}`,
          ];
        }
      }
      if (active.length) return [active.map(([name]) => name).join(" / "), basis];
      if (pending.some(([, value]) => value === undefined)) return ["阶段未知", basis];
      if (positive(published)) return ["已有计划发布", basis];
      if (positive(versions))
        return [
          "已存计划版本",
          details([
            ["计划版本", versions],
            ["在用共享计划", published],
          ]),
        ];
      if (positive(signals))
        return [
          "已收到学习信号",
          details([
            ["学习信号", signals],
            ["计划版本", versions],
          ]),
        ];
      return [
        published === 0n && versions === 0n && signals === 0n ? "等待学习信号" : "阶段未知",
        basis,
      ];
    },
  },
  {
    label: "浏览器排障",
    section: "plans",
    read: (summary) => {
      if (!isRecord(summary.browser)) return ["未启用", "未配置浏览器验收策略"];
      const { phase, blocker, online } = summary.browser;
      if (typeof blocker === "string" && verifierBlockerLabels.has(blocker))
        return ["处理受阻", verifierBlockerLabels.get(blocker) ?? ""];
      if (phase === "published")
        return ["已发布", "浏览器证据已入库，独立回放通过，计划与工具已发布"];
      if (phase === "rejected") return ["验收未通过", "这次回放未满足发布检查"];
      if (phase === "replaying") return ["独立回放中", "验收器已领取候选"];
      if (phase === "learning") return ["已入库", "待学习 Worker 写入计划和验收作业"];
      if (phase === "waiting")
        return ["等待验收", online ? "验收器已上线，等待领取" : "验收器未轮询"];
      return ["等待采集", "尚未收到完整的浏览器排障证据"];
    },
  },
  {
    label: "工具候选",
    section: "toolCandidates",
    read: (summary) => {
      const pending = dashboardCount(summary.pendingReview);
      const unassigned = dashboardCount(summary.awaitingReviewer);
      const approved = dashboardCount(summary.approved);
      const rejected = dashboardCount(summary.rejected);
      const basis = details([
        ["自动审核中", pending],
        ["未分派", unassigned],
        ["通过", approved],
        ["未通过", rejected],
      ]);
      if (positive(pending)) return ["候选自动审核中", basis];
      if (positive(unassigned)) return ["候选待分派复核", basis];
      if (positive(approved)) return ["已有候选通过复核", basis];
      if (positive(rejected)) return ["已有复核未通过记录", basis];
      return [
        pending === 0n && approved === 0n && rejected === 0n ? "等待候选" : "阶段未知",
        basis,
      ];
    },
  },
  {
    label: "工具发布",
    section: "publishedTools",
    read: (summary) => {
      const total = dashboardCount(summary.total);
      return [
        total === undefined ? "阶段未知" : total === 0n ? "暂无已发布工具" : "已有工具发布",
        details([["已发布工具", total]]),
      ];
    },
  },
  {
    label: "桌面能力",
    section: "desktopCapabilities",
    read: (summary) => {
      const pending = dashboardCount(summary.pendingReview);
      const approved = dashboardCount(summary.approved);
      const published = dashboardCount(summary.published);
      const total = dashboardCount(summary.total);
      const basis = details([
        ["自动审核中", pending],
        ["通过", approved],
        ["已发布", published],
      ]);
      if (positive(pending)) return ["候选自动审核中", basis];
      if (positive(approved)) return ["已有候选通过复核", basis];
      if (positive(published)) return ["已有能力发布", basis];
      if (total === 0n) return ["等待候选", basis];
      return [published === 0n ? "无在用发布" : "阶段未知", basis];
    },
  },
];

export function dashboardProgress(dashboard: Record<string, unknown>) {
  return progress.map(({ section, label: stage, read }) => {
    const result = dashboard[section];
    const summary = sectionSummary(result);
    if (summary) {
      const [status, evidence] = read(summary);
      return { stage, status, evidence };
    }
    return isRecord(result) && result.status === "disabled"
      ? { stage, status: "未启用", evidence: "服务端未启用该环节" }
      : { stage, status: "阶段未知", evidence: "阶段数据暂不可读" };
  });
}
