import { stripVTControlCharacters } from "node:util";
import { accountRoles } from "./accounts.js";
import { dashboardCount, dashboardProgress, sectionSummary } from "./dashboard.js";
import { callAdmin, readAdminCredential } from "./permission.js";
import { key, NativeRequestError } from "./plan.js";
import { nativeOrigin } from "./service.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const previewLimit = 3;
type View = { all: boolean; command: string };

const stageLabels: Record<string, string> = {
  approved: "复核通过",
  rejected: "复核未通过",
  published: "已发布",
  retired: "已退役",
  pending_review: "自动审核中",
  awaiting_reviewer: "等待分派复核人",
  reviewed: "已复核",
};
const stage = (name: unknown) =>
  typeof name === "string" && Object.hasOwn(stageLabels, name) ? stageLabels[name] : name;
const stamp = (value: unknown) => {
  const timestamp =
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : typeof value === "string" && value && !/^\d{4}-\d{2}-\d{2}$/u.test(value.trim())
        ? Date.parse(
            /(?:Z|[+-]\d{2}:?\d{2})$/u.test(value.includes("T") ? value : value.replace(" ", "T"))
              ? value.includes("T")
                ? value
                : value.replace(" ", "T")
              : `${value.includes("T") ? value : value.replace(" ", "T")}Z`,
          )
        : Number.NaN;
  if (!Number.isFinite(timestamp))
    return typeof value === "string" && value ? value.replace("T", " ").slice(0, 19) : "–";
  const date = new Date(timestamp);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
};
const purposeText = (tool: Record<string, unknown>) => {
  const description = typeof tool.description === "string" ? tool.description.trim() : "";
  const identity = [tool.id, tool.capability].filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  const purpose = description && !identity.includes(description) ? description : "";
  const capability = typeof tool.capability === "string" ? tool.capability : "";
  const place =
    tool.execution === "host" ? "已授权宿主执行" : tool.execution === "server" ? "服务端执行" : "";
  const inputs = isRecord(tool.inputs)
    ? fieldList(tool.inputs)
    : typeof tool.inputs === "string" && tool.inputs !== "无" && tool.inputs !== "暂不可读"
      ? tool.inputs
      : "";
  const outputs = isRecord(tool.outputs)
    ? fieldList(tool.outputs)
    : typeof tool.outputs === "string" && tool.outputs !== "无" && tool.outputs !== "暂不可读"
      ? tool.outputs
      : "";
  const summary = purpose
    ? purpose
    : capability
      ? `共享能力 ${capability}${place ? `，${place}` : ""}`
      : place || "暂无独立说明";
  const detail = [
    purpose && capability ? `能力 ${capability}` : "",
    purpose && place ? place : "",
    inputs && inputs !== "无" ? `输入 ${inputs}` : "",
    outputs && outputs !== "无" ? `返回 ${outputs}` : "",
  ].filter(Boolean);
  return detail.length ? `${summary}。${detail.join("；")}` : summary;
};
const cell = (value: unknown) =>
  typeof value === "boolean"
    ? value
      ? "是"
      : "否"
    : typeof value === "string" || typeof value === "number"
      ? stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
      : "–";
const width = (text: string) =>
  Array.from(text).reduce(
    (total, character) =>
      total +
      (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Emoji_Presentation}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/u.test(
        character,
      )
        ? 2
        : 1),
    0,
  );

function wrap(text: string, limit: number) {
  if (width(text) <= limit) return [text];
  const lines: string[] = [];
  let line = "";
  let size = 0;
  for (const word of text.split(/(\s+)/u)) {
    const length = width(word);
    const whitespace = /^\s+$/u.test(word);
    if (size + length > limit && length <= limit && line && !whitespace) {
      lines.push(line.trimEnd());
      line = "";
      size = 0;
    }
    if (whitespace) {
      if (line && size + length <= limit) {
        line += word;
        size += length;
      }
      continue;
    }
    for (const character of word) {
      const characterWidth = width(character);
      if (size + characterWidth > limit) {
        lines.push(line.trimEnd());
        line = "";
        size = 0;
      }
      line += character;
      size += characterWidth;
    }
  }
  if (line) lines.push(line.trimEnd());
  return lines.length ? lines : [""];
}

function table(headers: string[], rows: unknown[][], limits: number[] = []) {
  if (!rows.length) return ["无记录"];
  const values = [headers, ...rows].map((row) =>
    row.map((value) => cell(value).replaceAll("|", "｜")),
  );
  const widths = headers.map((header, column) => {
    const contentWidth = values.reduce(
      (longest, row) => Math.max(longest, width(row[column] ?? "")),
      0,
    );
    return Math.max(width(header), Math.min(contentWidth, limits[column] ?? contentWidth));
  });
  const format = (row: string[]) =>
    `| ${widths
      .map((size, column) => {
        const value = row[column] ?? "";
        return value + " ".repeat(size - width(value));
      })
      .join(" | ")} |`;
  const heading = values.shift();
  return [
    format(heading ?? []),
    `|-${widths.map((size) => "-".repeat(size)).join("-|-")}-|`,
    ...values.flatMap((row) => {
      const columns = widths.map((size, column) => wrap(row[column] ?? "", size));
      return Array.from(
        { length: Math.max(...columns.map((column) => column.length)) },
        (_, index) => format(columns.map((column) => column[index] ?? "")),
      );
    }),
  ];
}

function sectionStatus(result: unknown) {
  return isRecord(result) && result.status === "disabled" ? "未启用" : "暂不可读";
}

const browserRoles: Record<string, string> = {
  alert: "警报",
  button: "按钮",
  combobox: "选项",
  log: "日志",
  status: "状态",
  textbox: "文本框",
};

function browserStepText({ operation, role, name, expected, value }: Record<string, unknown>) {
  const control =
    typeof role === "string" && Object.hasOwn(browserRoles, role) ? browserRoles[role] : "控件";
  const target = typeof name === "string" ? `${control}「${cell(name)}」` : control;
  if (operation === "click") return `点击${target}`;
  if (operation === "select" && typeof value === "string")
    return `将${target}设为「${cell(value)}」`;
  if (operation === "read")
    return typeof expected === "string"
      ? `读取${target}，匹配「${cell(expected)}」`
      : `读取${target}，核对独立验收策略`;
  return undefined;
}

function brief(items: string[]) {
  if (items.length <= 1) return items[0];
  return `${items[0]}（共 ${items.length} 项）`;
}

function planTables(summary: Record<string, unknown>, { all, command }: View) {
  const { details: result } = summary;
  const readable = isRecord(result) && result.status === "available";
  const plans = readable ? records(result.entries) : [];
  const rows = (all ? plans : plans.slice(0, previewLimit)).map((plan) => {
    const browser = records(plan.browserSteps);
    const finalCheck = browser.at(-1);
    const steps = strings(plan.steps).map((step, index) => {
      const detail = browser[index];
      return `${index + 1}. ${(detail && browserStepText(detail)) || cell(step)}`;
    });
    const checks = [
      ...(finalCheck?.operation === "read" && typeof finalCheck.expected === "string"
        ? [`独立回放完成全部步骤，${browserStepText(finalCheck)}`]
        : []),
      ...strings(plan.checkpoints),
      ...strings(plan.acceptance).map((check) => `检查项 ${check}`),
    ];
    const target = `${cell(plan.project)}/${cell(plan.task)}`;
    return { plan, target, steps, checks };
  });
  const lines = rows.length
    ? table(
        ["项目 / 任务", "时间", "修订", "阶段", "使用次数", "关键步骤", "验收标准"],
        rows.map(({ plan, target, steps, checks }) => [
          target,
          stamp(
            isRecord(plan.verification)
              ? (plan.verification.publishedAt ??
                  plan.verification.reviewedAt ??
                  plan.verification.updatedAt ??
                  plan.lastCallAt)
              : plan.lastCallAt,
          ),
          plan.revision,
          "在用",
          plan.uses,
          !all ? brief(steps) : steps.length,
          !all ? brief(checks) : checks.length,
        ]),
        [18, 19, 7, 6, 8, 28, 27],
      )
    : [
        readable || dashboardCount(summary.activeSharedPlans) === 0n
          ? "暂无已发布共享计划"
          : "计划明细暂不可读",
      ];
  if (all) {
    for (const { plan, target, steps, checks } of rows) {
      const restrictions = [
        ["适用条件", plan.appliesWhen],
        ["排除条件", plan.excludesWhen],
        ["停止条件", plan.stopWhen],
      ].filter(([, value]) => typeof value === "string");
      const entries = [
        ...steps.map((step) => ["执行步骤", step]),
        ...checks.map((check) => ["验收标准", check]),
        ...restrictions,
      ];
      if (entries.length)
        lines.push(
          "",
          `  ${target} · 修订 ${cell(plan.revision)}`,
          ...table(["类别", "内容"], entries, [12, 76]).map((line) => `  ${line}`),
        );
    }
  }
  if (
    (readable && (result.truncated === true || (!all && plans.length > previewLimit))) ||
    (!readable && dashboardCount(summary.activeSharedPlans) !== 0n)
  )
    lines.push(`更多计划  ${command} plans`);
  const [, queue, browser] = dashboardProgress({ plans: { status: "available", summary } });
  const activeQueue =
    isRecord(summary.queue) &&
    [summary.queue.learning, summary.queue.verification, summary.queue.monitoring].some(
      (value) => (dashboardCount(value) ?? 0n) > 0n,
    );
  const hasLearning =
    (dashboardCount(summary.candidateSignals) ?? 0n) > 0n ||
    (dashboardCount(summary.storedPlanVersions) ?? 0n) > 0n;
  const diagnostics = [
    ...(queue && (activeQueue || queue.status === "候选待分派验收" || (!rows.length && hasLearning))
      ? [["计划处理队列", queue.status, queue.evidence]]
      : []),
    ...(browser && isRecord(summary.browser) && browser.status !== "已发布"
      ? [["浏览器排障队列", browser.status, browser.evidence]]
      : []),
  ];
  if (diagnostics.length) {
    lines.push("", ...table(["处理队列", "阶段", "队列状态与卡点"], diagnostics, [16, 24, 62]));
  }
  return lines;
}

function fieldList(fields: Record<string, unknown>) {
  const entries = Object.entries(fields).map(([name, type]) => `${cell(name)} (${cell(type)})`);
  return entries.length ? entries.join("、") : "无";
}

function toolTables(summary: Record<string, unknown>, { all, command }: View) {
  const tools = records(summary.tools);
  if (!tools.length)
    return [dashboardCount(summary.total) === 0n ? "暂无已发布工具" : "工具明细暂不可读"];
  const rows = (all ? tools : tools.slice(0, previewLimit)).map((tool) => {
    const { description, inputs, outputs, execution, capability, targetInput, resourcesInput } =
      tool;
    const id = cell(tool.id);
    const version = cell(tool.version);
    const location =
      execution === "host" ? "授权宿主" : execution === "server" ? "服务端" : undefined;
    const invocation =
      execution === "host" && typeof capability === "string"
        ? `${command} tools run ${cell(capability)} inputs.json`
        : execution === "server"
          ? `${command} tools call ${id} ${version} inputs.json`
          : `${command} tools show ${id} ${version}`;
    return {
      id,
      version,
      capability,
      description,
      inputs: isRecord(inputs) ? fieldList(inputs) : "暂不可读",
      outputs: isRecord(outputs) ? fieldList(outputs) : "暂不可读",
      location,
      invocation,
      execution,
      targetInput,
      resourcesInput,
      uses: tool.uses,
      publishedAt: tool.publishedAt,
      lastCallAt: tool.lastCallAt,
    };
  });
  const lines = table(
    ["工具", "时间", "版本", "阶段", "使用次数", "说明", "必填参数", "返回"],
    rows.map((tool) => [
      tool.id,
      stamp(tool.publishedAt ?? tool.lastCallAt),
      tool.version,
      "已发布",
      tool.uses,
      purposeText(tool),
      tool.inputs,
      tool.outputs,
    ]),
    [16, 19, 8, 6, 8, 16, 14, 12],
  );
  if (all) {
    lines.push(
      "",
      ...table(
        ["工具 / 版本", "能力", "执行位置", "调用"],
        rows.map(({ id, version, capability, location, invocation }) => [
          `${id}@${version}`,
          capability,
          location,
          invocation,
        ]),
        [22, 18, 8, 55],
      ),
    );
    const parameters = rows
      .filter(
        ({ targetInput, resourcesInput }) =>
          targetInput !== undefined || resourcesInput !== undefined,
      )
      .map(({ id, version, targetInput, resourcesInput }) => [
        `${id}@${version}`,
        targetInput,
        resourcesInput,
      ]);
    if (parameters.length)
      lines.push(
        "",
        ...table(["工具 / 版本", "目标参数", "授权资源参数"], parameters, [32, 24, 24]),
      );
    if (rows.some(({ execution }) => execution === "host"))
      lines.push("收到 continue_in_host 后，在授权宿主完成操作。");
  }
  if (summary.truncated === true || (!all && tools.length > previewLimit))
    lines.push(`更多工具  ${command} tools`);
  return lines;
}

function candidateTables(summary: Record<string, unknown>, { all }: View) {
  const candidates = records(summary.candidates).filter((entry) => entry.published !== true);
  const shown = all ? candidates : candidates.slice(0, previewLimit);
  const partial =
    summary.truncated === true || (dashboardCount(summary.total) ?? 0n) > shown.length;
  const lines = candidates.length
    ? table(
        [
          ...(all ? ["候选 ID"] : []),
          "时间",
          "提交账号",
          "Git 用户名",
          "操作",
          ...(all ? ["能力"] : []),
          "阶段",
        ],
        shown.map(
          ({
            id,
            member,
            gitUser,
            operation,
            capability,
            status,
            decision,
            lastSeenAt,
            published,
          }) => [
            ...(all ? [id] : []),
            stamp(lastSeenAt),
            member,
            gitUser,
            operation,
            ...(all ? [capability] : []),
            stage(published === true ? "published" : (decision ?? status)),
          ],
        ),
        all ? [25, 19, 14, 13, 12, 12, 10] : [19, 22, 16, 18, 12],
      )
    : ["无候选明细"];
  if (partial || all || !candidates.length) {
    lines.push(
      "",
      ...metricsTable([
        ["候选总数", summary.total],
        ["自动审核中", summary.pendingReview],
        ["未分派复核人", summary.awaitingReviewer],
        ["复核通过", summary.approved],
        ["复核未通过", summary.rejected],
      ]),
    );
  }
  if (summary.truncated === true || (dashboardCount(summary.total) ?? 0n) > candidates.length)
    lines.push("全部候选见网页看板。");
  return lines;
}

function metricsTable(metrics: [heading: string, value: unknown][]) {
  const available = metrics.filter(([, value]) => value !== undefined);
  return available.length
    ? table(
        available.map(([heading]) => heading),
        [available.map(([, value]) => value)],
      )
    : ["暂不可读"];
}

function desktopTables(summary: Record<string, unknown>, { all, command }: View) {
  const entries = records(summary.capabilities);
  const shown = all ? entries : entries.slice(0, previewLimit);
  const partial = (dashboardCount(summary.total) ?? 0n) > shown.length;
  const lines = table(
    ["能力", "时间", "版本", "阶段"],
    shown.map(({ capability, version, status, submittedAt }) => [
      capability,
      stamp(submittedAt),
      version,
      stage(status),
    ]),
    [28, 19, 12, 12],
  );
  if (all || partial || !shown.length) {
    lines.push(
      "",
      ...metricsTable([
        ["总数", summary.total],
        ["自动审核中", summary.pendingReview],
        ["复核通过", summary.approved],
        ["复核未通过", summary.rejected],
        ["已发布", summary.published],
        ["已退役", summary.retired],
      ]),
    );
  }
  if (partial) lines.push(`已发布能力目录  ${command} caps --desktop`);
  return lines;
}

function accountTables(summary: Record<string, unknown>, { all, command }: View) {
  const { byRole } = summary;
  const lines = metricsTable([
    ["用户总数", summary.total],
    ["普通成员", isRecord(byRole) ? byRole.member : undefined],
    ["统计员", isRecord(byRole) ? byRole.stats : undefined],
    ["管理员", isRecord(byRole) ? byRole.admin : undefined],
  ]);
  if (all && Array.isArray(summary.members)) {
    lines.push(
      "",
      ...table(
        ["用户名", "角色", "最近活动"],
        records(summary.members).map(({ username, role, lastCallAt }) => [
          username,
          role,
          stamp(lastCallAt),
        ]),
        [32, 12, 19],
      ),
    );
  }
  if (!all || summary.truncated === true) lines.push(`完整用户名单  ${command} users`);
  return lines;
}

function dateWindow(summary: Record<string, unknown>) {
  return typeof summary.from === "string" && typeof summary.through === "string"
    ? `${cell(summary.from)} 至 ${cell(summary.through)}`
    : undefined;
}

function apiCallTable(summary: Record<string, unknown>) {
  const succeeded = dashboardCount(summary.succeeded);
  const failed = dashboardCount(summary.failed);
  const throttled = dashboardCount(summary.throttled);
  const total =
    succeeded !== undefined && failed !== undefined && throttled !== undefined
      ? String(succeeded + failed + throttled)
      : undefined;
  return metricsTable([
    ["统计日期", dateWindow(summary)],
    ["调用总量", total],
    ["成功", summary.succeeded],
    ["失败", summary.failed],
    ["限流", summary.throttled],
    ["日聚合项数", total === undefined ? summary.dailySeries : undefined],
  ]);
}

function taskTable(summary: Record<string, unknown>) {
  return metricsTable([
    ["统计日期", dateWindow(summary)],
    [
      "任务回传",
      summary.collectionEnabled === true
        ? "已开启"
        : summary.collectionEnabled === false
          ? "已关闭"
          : undefined,
    ],
    ["执行次数", summary.runs],
    ["通过", summary.passed],
    ["失败", summary.failed],
    ["有成本记录", summary.costCoveredRuns],
    ["已知成本（µUSD）", summary.costMicrosUsd === null ? "无记录" : summary.costMicrosUsd],
  ]);
}

function validatedDashboard(dashboard: Record<string, unknown>) {
  if (
    typeof dashboard.tenant !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,79}$/u.test(dashboard.tenant) ||
    !isRecord(dashboard.account) ||
    typeof dashboard.account.role !== "string"
  ) {
    throw new Error("ANPA 管理员看板返回无效响应。");
  }
  if (dashboard.account.role !== "admin") throw new Error("仅 ANPA 管理员可查看团队看板。");

  return { tenant: dashboard.tenant, account: dashboard.account };
}

export async function readAdminDashboard(
  endpoint: string | undefined,
  { all = false, command = "tidu-anpa" }: Partial<View> = {},
) {
  const origin = nativeOrigin(endpoint);
  const token = await readAdminCredential(origin, "ANPA 管理看板");
  const dashboard = await callAdmin(origin, "dashboard", {}, token);
  validatedDashboard(dashboard);
  const view = { all, command };
  const sections = [
    ["CodePlan", dashboard.plans, planTables],
    ["已发布工具", dashboard.publishedTools, toolTables],
    ["工具候选与复核", dashboard.toolCandidates, candidateTables],
    ["团队桌面能力", dashboard.desktopCapabilities, desktopTables],
    ["账号与权限", dashboard.account, accountTables],
    ["API 调用统计", dashboard.apiCalls, apiCallTable],
    ["任务统计", dashboard.tasks, taskTable],
  ] as const;
  const lines = ["ANPA 管理看板"];
  for (const [title, result, render] of sections) {
    const summary = sectionSummary(result);
    lines.push("", title, ...(summary ? render(summary, view) : [sectionStatus(result)]));
  }
  lines.push("", `命令  ${command} help all  ·  共享工具能力  ${command} caps`);
  if (!all) lines.push(`完整看板  ${command} dash --all`);
  lines.push(`网页看板  ${new URL("/v1/anpa/dashboard", origin).href}`);
  return `${lines.join("\n")}\n`;
}

function userRows(value: unknown) {
  if (!Array.isArray(value)) throw new Error("ANPA 用户列表返回无效响应。");
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.role !== "string" || !accountRoles.includes(entry.role))
      throw new Error("ANPA 用户列表返回无效角色。");
    return {
      username: key(entry.username),
      role: entry.role,
      source: entry.source,
      lastCallAt: entry.lastCallAt,
    };
  });
}

export async function readAdminUsers(endpoint: string | undefined, operations = false) {
  const origin = nativeOrigin(endpoint);
  const title = operations ? "ANPA 运维账号" : "ANPA 用户列表";
  const token = await readAdminCredential(origin, title);
  const query = operations ? { kind: "operations" } : {};
  let page = await callAdmin(origin, "users", query, token).catch((error: unknown) => {
    if (!operations && error instanceof NativeRequestError && error.status === 404)
      return undefined;
    throw error;
  });
  if (!page) {
    const { tenant, account } = validatedDashboard(await callAdmin(origin, "dashboard", {}, token));
    const { summary } = account;
    if (account.status !== "available" || !isRecord(summary) || summary.truncated !== false)
      throw new Error("当前服务的看板无法提供完整名单。请升级服务端后重试。");
    const members = userRows(summary.members);
    if (members.length !== summary.total) throw new Error("ANPA 用户列表记录数不一致。");
    return formatUsers(tenant, members);
  }
  const tenant = key(page.tenant);
  const members: ReturnType<typeof userRows> = [];
  for (;;) {
    if (page.tenant !== tenant) throw new Error("ANPA 用户列表的租户发生变化。");
    for (const member of userRows(page.members)) {
      if (member.username <= (members.at(-1)?.username ?? ""))
        throw new Error("ANPA 用户列表返回无效分页记录。");
      members.push(member);
    }
    if (page.next === undefined) return formatUsers(tenant, members, operations);
    const next = key(page.next);
    if (next !== members.at(-1)?.username || !Array.isArray(page.members) || !page.members.length)
      throw new Error("ANPA 用户列表返回无效游标。");
    page = await callAdmin(origin, "users", { ...query, after: next }, token);
  }
}

function formatUsers(tenant: string, members: ReturnType<typeof userRows>, operations = false) {
  const visible = operations ? members : members.filter((member) => member.source !== "bootstrap");
  const heading = operations ? "ANPA 运维账号" : "ANPA 用户列表";
  return [
    `${heading} · ${tenant} · ${visible.length} ${operations ? "个" : "人"}`,
    ...table(
      ["用户名", "角色", "最近活动"],
      visible.map(({ username, role, lastCallAt }) => [username, role, stamp(lastCallAt)]),
    ),
    "",
  ].join("\n");
}
