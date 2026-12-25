import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { packageCommand } from "../deployment.js";

const styles = `
:root {
  color-scheme: dark;
  background: #15181e;
  color: #edf3fb;
  font: 14px/1.5 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
  --canvas: #101722;
  --panel: #172231;
  --header: #1a2a40;
  --table-head: #223149;
  --text: #edf3fb;
  --muted: #b4c3d7;
  --line: #34445a;
  --accent: #a5cbff;
  --selected: #263d5b;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; }
.shell { width: min(100% - 2rem, 92rem); margin: .65rem auto; background: var(--canvas); border: 1px solid var(--line); border-radius: .85rem; }
.bar { min-height: 4rem; display: flex; gap: .35rem .9rem; align-items: center; flex-wrap: wrap; padding: .65rem 1rem; background: var(--header); border-radius: .8rem .8rem 0 0; }
h1, h2, h3, p { margin: 0; }
h1 { font-size: 1.42rem; line-height: 1.4; }
h2 { font-size: 1.15rem; margin-bottom: .5rem; }
h3 { font-size: 1rem; margin-bottom: .35rem; }
.actions { display: flex; gap: .4rem; margin-inline-start: auto; }
#dashboard > :not(nav) { margin: .65rem; }
.panel { min-width: 0; overflow: hidden; background: var(--panel); border: 1px solid var(--line); border-radius: .6rem; }
.panel-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: .2rem .75rem; padding: .55rem .7rem; }
.panel-head h2 { margin: 0; }
.panel > p { margin: .35rem .7rem .55rem; }
.login { width: min(100% - 1.3rem, 31rem); margin: 1rem auto; padding: .7rem; }
.metric-cards { display: flex; flex-wrap: wrap; gap: .35rem; margin: 0; padding: 0 .7rem .6rem; }
.metric-card { min-width: min(100%, 6.5rem); max-width: 100%; padding: .28rem .48rem; border: 1px solid var(--line); border-radius: .35rem; }
.metric-card dt { color: var(--muted); font-size: .81rem; font-weight: 500; }
.metric-card dd { margin: 0; font-size: 1rem; font-weight: 650; font-variant-numeric: tabular-nums; }
label { display: block; font-weight: 650; }
input { display: block; width: 100%; margin: .4rem 0 .8rem; border: 1px solid var(--line); border-radius: .4rem; padding: .65rem .8rem; background: var(--canvas); }
button, input { font: inherit; }
button { appearance: none; border: 1px solid var(--line); border-radius: .35rem; background: transparent; color: var(--accent); cursor: pointer; padding: .35rem .65rem; }
button:hover:not(:disabled) { background: var(--selected); }
button:disabled { cursor: default; opacity: .62; }
.actions button { color: var(--text); border-color: #657e9b; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.message { color: var(--muted); font-size: .875rem; }
.message[data-error] { color: #ffc2bd; }
.message:empty { display: none; }
.muted { color: var(--muted); }
.small { font-size: .875rem; }
nav { display: flex; gap: .35rem; flex-wrap: wrap; padding: .45rem .7rem; border-bottom: 1px solid var(--line); background: var(--panel); }
nav a { color: var(--accent); padding: .24rem .55rem; border: 1px solid var(--line); border-radius: .35rem; text-decoration: none; font-weight: 650; }
nav a:hover, nav a[aria-current] { background: var(--selected); }
nav a[aria-current] { border-color: var(--accent); }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; text-align: left; font-size: .95rem; }
th, td { padding: .38rem .6rem; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
thead th { background: var(--table-head); color: var(--text); white-space: nowrap; }
.record-table .col-fit { width: 1%; white-space: nowrap; overflow-wrap: normal; }
.record-table .col-name { min-width: 11rem; }
.record-table .col-text { min-width: 18rem; }
.record-table .row-actions { flex-wrap: nowrap; }
tbody th[scope="row"] { min-width: 6rem; }
tbody tr:last-child > * { border-bottom: 0; }
.state { display: inline-block; border-radius: .3rem; padding: .1rem .4rem; background: var(--table-head); color: var(--text); white-space: nowrap; }
.good { background: #163a33; color: #a2e3cb; }
.wait { background: #4b321c; color: #ffd69a; }
.bad { background: #492b2e; color: #ffc2bd; }
ol, ul { padding-inline-start: 1.45rem; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .35rem .85rem; margin-block: .75rem 0; }
dt { font-weight: 650; }
dd { margin: 0; overflow-wrap: anywhere; }
code { background: var(--table-head); border-radius: .2rem; padding: .08rem .25rem; font: .875em ui-monospace, SFMono-Regular, Consolas, monospace; overflow-wrap: anywhere; }
.more { margin-top: .85rem; }
.table-tools, .pager { display: flex; align-items: center; flex-wrap: wrap; gap: .35rem .55rem; }
.table-tools { padding: .45rem .7rem; }
.table-tools input { width: min(100%, 15rem); margin: 0; padding: .24rem .45rem; }
.pager select { color: inherit; background: var(--canvas); border: 1px solid var(--line); border-radius: .3rem; padding: .18rem .35rem; font: inherit; }
.pager { font-variant-numeric: tabular-nums; }
.pager button { padding: .2rem .45rem; }
.page-buttons { display: inline-flex; align-items: center; gap: .35rem; }
.page-notice:empty { display: none; }
.tool-views { margin-bottom: .6rem; }
.tool-views a { display: grid; align-content: start; gap: 2px; max-width: 100%; }
.tool-views small { color: var(--muted); font-weight: 400; overflow-wrap: anywhere; }
.catalog-view .panel { margin: 0 .6rem .6rem; }
.row-copy { display: block; max-width: 100%; }
.stage-reason { display: block; color: var(--muted); font-size: .85em; }
.page-items + .page-items { margin-top: .75rem; }
.identifier { display: block; overflow-wrap: anywhere; }
.version-select { width: auto; max-width: 100%; border: 1px solid var(--line); padding: .18rem .35rem; border-radius: .3rem; font: inherit; color: inherit; background: var(--canvas); }
.row-button { padding: .18rem .45rem; white-space: nowrap; }
.row-button[aria-expanded="true"] { background: var(--selected); }
.access-expand > td { padding: .55rem .7rem .7rem; background: var(--canvas); }
.access-expand .record-table { margin-top: .35rem; }
.detail-drawer { position: fixed; inset: 0 0 0 auto; width: min(100%, 58rem); max-width: none; height: 100%; max-height: none; margin: 0; padding: 0; overflow: auto; overscroll-behavior: contain; background: var(--panel); color: var(--text); border: 0; border-inline-start: 1px solid var(--line); }
.detail-drawer::backdrop { background: rgb(5 10 17 / .62); }
.drawer-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: .65rem; padding: 10px 16px; background: var(--header); border-bottom: 1px solid var(--line); }
.drawer-head h2 { flex: 1; min-width: 0; margin: 0; overflow-wrap: anywhere; }
.drawer-head button { flex: none; }
.drawer-frame { min-width: 0; padding: 16px; }
.drawer-frame .table-tools { padding: 0 0 8px; }
.version-picker { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 12px; }
.drawer-version { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.version-notice:empty { display: none; }
.workflow-conditions { margin: 0 0 12px; }
.workflow-map { list-style: none; display: flex; flex-wrap: wrap; gap: 8px; padding: 0; margin: 0 0 12px; }
.workflow-map li { display: flex; gap: 8px; align-items: center; }
.workflow-map li:not(:last-child)::after { content: "→"; color: var(--muted); }
.workflow-map button { display: grid; gap: 3px; justify-items: start; padding: 6px 8px; background: var(--canvas); color: var(--text); text-align: start; }
.workflow-map button:hover { background: var(--selected); }
.workflow-map button[aria-current="step"] { border-color: var(--accent); background: var(--selected); }
.workflow-map .state { font-size: .78rem; }
.workflow-table > tbody > tr { scroll-margin-top: 70px; }
.detail-table > tbody > tr > * { padding: 8px 10px; }
.drawer-notice { display: flex; align-items: center; gap: 8px; margin-block: 8px; }
.workflow-table > tbody > tr[data-located] > * { background: var(--selected); }
.workflow-table > thead th:first-child { width: 18%; }
.workflow-table > thead th:nth-child(2) { width: 40%; }
.workflow-table > thead th:nth-child(3) { width: 17%; }
.workflow-details { overflow-wrap: anywhere; }
.run-section + .run-section { margin-top: 12px; }
.run-detail > .small { margin-bottom: 8px; }
.run-section ol { margin-block: .25rem 0; }
.entry-key { display: block; font-size: .8rem; font-weight: 400; color: var(--muted); }
.record-table td:first-of-type { min-width: 5rem; }
.task-heading { margin: 0; padding: .5rem .7rem; border-top: 1px solid var(--line); }
.run-acceptance { margin-top: .25rem; }
.row-actions { display: flex; flex-wrap: wrap; gap: .35rem; }
@media (max-width: 40rem) {
  .shell { width: calc(100% - .8rem); margin-block: .4rem; }
  .bar { padding-inline: .6rem; }
  #dashboard > :not(nav) { margin: .45rem; }
  td, th { padding-inline: .5rem; }
  .record-table > thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .record-table, .record-table > tbody { display: block; }
  .record-table > tbody > tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); padding: .3rem; border-bottom: 1px solid var(--line); }
  .record-table > tbody > tr > * { display: block; min-width: 0; padding: .16rem .28rem; border: 0; }
  .record-table > tbody > tr > th[scope="row"] { grid-column: 1 / -1; }
  .record-table > tbody > tr > td[data-column]::before { content: attr(data-column); display: block; color: var(--muted); font-size: .78rem; }
  .table-tools input { flex: 1 1 8rem; max-width: 15rem; }
  .tool-views { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .workflow-map { flex-direction: column; gap: 4px; }
  .workflow-map li { flex-direction: column; gap: 4px; }
  .workflow-map li:not(:last-child)::after { content: "↓"; line-height: 1; }
  .workflow-map button { display: flex; justify-content: space-between; align-items: center; width: 100%; }
  .workflow-table > tbody > tr { margin-block: 4px; }
  .detail-table > tbody > tr > * { padding: 5px 7px; }
}
@media (pointer: coarse) {
  .row-button, .version-select { min-height: 44px; }
}
`;

function dashboardClient() {
  type Row = Record<string, unknown>;
  type Status = [string, string];
  type Cell = string | Status | HTMLElement;
  type Definition = [string, string | HTMLElement];
  type FlowDetails = [label: Cell, state: Cell, result: Cell];
  type FlowNode = { name: string; state: Status; details: FlowDetails[] };
  type VersionFlow = { nodes: FlowNode[]; current?: number; conditions?: Definition[] };
  type DashboardLogin = { username: string } | { ticket: string };
  type CollectionView = (content: HTMLElement, entries: Row[]) => void;
  type VersionView = {
    family: (entry: Row) => string;
    title?: (entry: Row) => string;
    subtitle?: (entry: Row) => string;
    version: (entry: Row) => string;
    versionLabel?: (entry: Row) => string;
    columns: [string, ...string[]];
    summary: (entry: Row) => Cell[];
    render: (entry: Row) => VersionFlow;
    history?: (entry: Row) => Row | Row[] | undefined;
  };

  const byId = <Node extends HTMLElement = HTMLElement>(id: string) =>
    document.getElementById(id) as Node;
  const login = byId("login");
  const accountField = byId<HTMLInputElement>("account");
  const enter = byId<HTMLButtonElement>("enter");
  const refresh = byId<HTMLButtonElement>("refresh");
  const logout = byId("logout");
  const dashboard = byId("dashboard");
  const message = byId("message");
  const command = document.body.dataset.command;
  const sessionKey = "anpa.dashboard.session";
  const accountName = /^[a-z0-9][a-z0-9._-]{0,79}$/u;
  let viewerAdmin = false;
  const isTicket = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9_-]{39,720}$/u.test(value);
  let sessionTicket: string | undefined;
  let pending: AbortController | undefined;
  let collectionRequests = new AbortController();
  let handleLocation = () => {};
  const collectionStarts = new WeakMap<HTMLElement, () => void>();

  function make<Tag extends keyof HTMLElementTagNameMap>(
    tag: Tag,
    content?: string,
    style?: string,
  ) {
    const el = document.createElement(tag);
    if (content !== undefined) el.textContent = content;
    if (style) el.className = style;
    return el;
  }
  const obj = (value: unknown): value is Row =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(obj) : []);
  const counts = (value: unknown) =>
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
    (typeof value === "string" && /^\d+$/u.test(value))
      ? String(value)
      : "未知";
  const text = (value: unknown) =>
    typeof value === "string" ? value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ") : "";
  const strings = (value: unknown) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);
  const summary = (section: unknown) =>
    obj(section) && section.status === "available" && obj(section.summary)
      ? section.summary
      : undefined;
  const availability = (section: unknown) =>
    obj(section) && section.status === "disabled" ? "未启用" : "阶段数据暂不可读";
  const reviewStates = new Map([
    ["pending_review", "自动审核中"],
    ["awaiting_reviewer", "待分派复核人"],
    ["approved", "复核通过"],
    ["rejected", "复核未通过"],
    ["published", "已发布"],
    ["retired", "已退役"],
  ]);
  const roles = new Map([
    ["admin", "管理员"],
    ["stats", "统计汇总"],
    ["member", "普通成员"],
  ]);
  const accountSources = new Map([
    ["registered", "自助注册"],
    ["configured", "服务配置"],
    ["bootstrap", "内置运维管理员"],
    ["stored", "历史账号"],
  ]);
  const supportedHosts = ["codex", "claude", "gemini", "cursor"];
  const hostLinkStates = new Map<string, readonly [string, string]>([
    ["connected", ["已接入", "good"]],
    ["failed", ["接入失败", "bad"]],
    ["exhausted", ["重试已用尽", "bad"]],
    ["disabled", ["已停用", "wait"]],
    ["conflict", ["配置冲突", "bad"]],
    ["unchecked", ["未检查", "wait"]],
    ["busy", ["忙碌", "wait"]],
    ["unreported", ["未回传", "wait"]],
  ]);
  const blockReasons = new Map([
    ["policy_missing", "缺少验收策略"],
    ["policy_mismatch", "验收策略未允许本次回放所需的工具或资源"],
    ["evidence_pending", "等待回放证据"],
    ["execution_failed", "验收执行失败"],
    ["comparison_failed", "与发布基线对照验收未通过"],
    ["acceptance_failed", "命名检查未通过或缺少结果"],
    ["baseline_changed", "发布基线已变化，需提交新候选"],
    ["publication_blocked", "独立回放通过，等待工具发布"],
    ["publication_rejected", "不符合共享版本发布条件"],
    ["awaiting_verifier", "缺少独立验收器"],
    ["baseline_missing", "缺少发布基线"],
  ]);

  const fitColumns = new Set([
    "版本",
    "时间",
    "独立验收",
    "使用次数",
    "操作",
    "角色",
    "执行位置",
    "当前阶段",
    "执行结果",
    "类型",
    "状态",
    "任务数",
    "通过",
    "失败",
    "调用",
    "成功",
    "限流",
    "宿主",
    "客户端",
  ]);
  const textColumns = new Set([
    "关键步骤",
    "说明",
    "说明 / 提交账号",
    "已发布动作",
    "步骤与验收标准",
    "结果与依据",
    "任务内容",
    "条目",
  ]);
  function columnClass(label: string) {
    if (fitColumns.has(label) || label.includes("北京时间")) return "col-fit";
    if (textColumns.has(label)) return "col-text";
    return "col-name";
  }

  function fillRow(row: HTMLTableRowElement, labels: string[], values: Cell[]) {
    if (row.cells.length !== values.length) row.replaceChildren();
    values.forEach((value, column) => {
      const cell = row.cells[column] ?? (column === 0 ? make("th") : make("td"));
      if (column === 0) cell.scope = "row";
      const caption = labels[column];
      if (caption) cell.classList.add(columnClass(caption));
      if (caption && column > 0 && caption !== "操作") cell.dataset.column = caption;
      if (Array.isArray(value)) cell.replaceChildren(make("span", value[0], `state ${value[1]}`));
      else if (typeof value === "string") cell.textContent = value;
      else if (cell.firstChild !== value) cell.replaceChildren(value);
      if (!cell.parentNode) row.append(cell);
    });
  }

  function recordTable(labels: string[], name: string) {
    const head = make("thead");
    const headings = make("tr");
    for (const label of labels) {
      const cell = make("th", label);
      cell.scope = "col";
      cell.classList.add(columnClass(label));
      headings.append(cell);
    }
    head.append(headings);
    const body = make("tbody");
    const grid = make("table", undefined, "record-table");
    grid.setAttribute("aria-label", name);
    grid.append(head, body);
    const wrap = make("div", undefined, "table-wrap");
    wrap.append(grid);
    return { wrap, body, grid };
  }

  const drawer = make("dialog", undefined, "detail-drawer");
  const drawerTitle = make("h2");
  drawer.id = "detail-drawer";
  drawerTitle.id = "drawer-title";
  drawer.setAttribute("aria-labelledby", drawerTitle.id);
  const drawerBack = make("button", "返回");
  const drawerClose = make("button", "关闭");
  drawerBack.type = drawerClose.type = "button";
  const drawerHeader = make("header", undefined, "drawer-head");
  drawerHeader.append(drawerBack, drawerTitle, drawerClose);
  drawer.append(drawerHeader);
  document.body.append(drawer);
  const drawerFrames: {
    title: string;
    content: HTMLElement;
    opener: HTMLButtonElement;
    scrollTop: number;
  }[] = [];
  let pressedBackdrop = false;

  function showDrawerFrame() {
    const frame = drawerFrames.at(-1);
    if (!frame) return;
    drawerTitle.textContent = frame.title;
    drawerBack.hidden = drawerFrames.length < 2;
    frame.content.hidden = false;
    drawer.scrollTop = frame.scrollTop;
  }

  function closeDrawer(restoreFocus = true) {
    pressedBackdrop = false;
    const opener = drawerFrames[0]?.opener;
    for (const frame of drawerFrames.splice(0)) {
      frame.opener.setAttribute("aria-expanded", "false");
      frame.content.remove();
    }
    if (drawer.open) drawer.close();
    if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
  }

  drawerClose.addEventListener("click", () => closeDrawer());
  function isBackdrop(event: MouseEvent) {
    if (event.target !== drawer) return false;
    const bounds = drawer.getBoundingClientRect();
    return (
      event.clientX < bounds.left ||
      event.clientX >= bounds.right ||
      event.clientY < bounds.top ||
      event.clientY >= bounds.bottom
    );
  }
  drawer.addEventListener("pointerdown", (event) => {
    pressedBackdrop = event.isPrimary && event.button === 0 && isBackdrop(event);
  });
  drawer.addEventListener("pointercancel", () => {
    pressedBackdrop = false;
  });
  drawer.addEventListener("click", (event) => {
    const close = event.detail > 0 && pressedBackdrop && isBackdrop(event);
    pressedBackdrop = false;
    if (close) closeDrawer();
  });
  drawer.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeDrawer();
  });
  drawer.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDrawer();
  });
  drawerBack.addEventListener("click", () => {
    if (drawerFrames.length < 2) return;
    const frame = drawerFrames.pop();
    if (!frame) return;
    frame.content.remove();
    frame.opener.setAttribute("aria-expanded", "false");
    showDrawerFrame();
    if (frame.opener.isConnected) frame.opener.focus({ preventScroll: true });
    else drawerClose.focus({ preventScroll: true });
  });

  function openDrawer(
    name: string,
    content: HTMLElement,
    opener: HTMLButtonElement,
    onOpen?: () => void,
  ) {
    if (opener.getAttribute("aria-expanded") === "true") return;
    const previous = drawerFrames.at(-1);
    if (previous?.content.contains(opener)) {
      previous.scrollTop = drawer.scrollTop;
      previous.content.hidden = true;
    } else if (drawer.open) closeDrawer(false);
    const frame = make("div", undefined, "drawer-frame");
    frame.append(content);
    drawerFrames.push({ title: name, content: frame, opener, scrollTop: 0 });
    opener.setAttribute("aria-expanded", "true");
    drawer.append(frame);
    if (!drawer.open) drawer.showModal();
    showDrawerFrame();
    drawerClose.focus({ preventScroll: true });
    onOpen?.();
  }

  function rowDetail(
    body: HTMLTableSectionElement,
    headings: string[],
    cells: Cell[],
    name: string,
    content: HTMLElement,
    onOpen?: () => void,
    closedLabel = "详情",
    extras: HTMLElement[] = [],
  ) {
    const row = body.insertRow();
    const button = make("button", closedLabel, "row-button");
    button.type = "button";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", drawer.id);
    button.setAttribute("aria-label", `${closedLabel} ${name}`);
    button.setAttribute("aria-expanded", "false");
    const actions = extras.length ? make("div", undefined, "row-actions") : button;
    if (extras.length) actions.append(...extras, button);
    const update = (values: Cell[]) => fillRow(row, headings, [...values, actions]);
    button.addEventListener("click", () => openDrawer(name, content, button, onOpen));
    update(cells);
    return { update, button, row };
  }

  function section(id: string, name: string) {
    const panel = make("section", undefined, "panel");
    panel.id = id;
    const header = make("header", undefined, "panel-head");
    header.append(make("h2", name));
    panel.append(header);
    return panel;
  }

  function metrics(values: [string, string][]) {
    const cards = make("dl", undefined, "metric-cards");
    for (const [name, value] of values) {
      const card = make("div", undefined, "metric-card");
      card.append(make("dt", name), make("dd", value));
      cards.append(card);
    }
    return cards;
  }
  const label = (value: unknown) => text(value) || "—";
  const review = (value: unknown) => reviewStates.get(text(value)) ?? "未知";

  function stage(label: string, tone = "", reason = "") {
    const body = make("div");
    body.append(make("span", label, `state ${tone}`));
    if (reason) body.append(make("span", reason, "stage-reason"));
    return body;
  }

  const browserRoles = new Map([
    ["alert", "警报"],
    ["button", "按钮"],
    ["combobox", "选项"],
    ["log", "日志"],
    ["status", "状态"],
    ["textbox", "文本框"],
  ]);
  function browserStep(entry: Row) {
    const kind = browserRoles.get(text(entry.role));
    const name = text(entry.name);
    const target = (kind ?? "控件") + (name ? `「${name}」` : "");
    if (entry.operation === "read") return `读取${target}`;
    if (entry.operation === "click") return `点击${target}`;
    if (entry.operation === "select" && text(entry.value))
      return `将${target}设为「${text(entry.value)}」`;
    return "";
  }
  function list(values: string[], ordered = false) {
    const group = make(ordered ? "ol" : "ul");
    for (const item of values) group.append(make("li", item));
    return group;
  }
  function definition(values: Definition[]) {
    const entries = make("dl");
    for (const [name, value] of values) {
      const item = make("dd");
      item.append(value);
      entries.append(make("dt", name), item);
    }
    return entries;
  }
  function more(panel: HTMLElement, title: string, invocation: string) {
    const line = make("p", `${title} `, "more muted small");
    line.append(make("code", invocation));
    panel.append(line);
  }
  function post(path: string, authorization: DashboardLogin, input: Row, signal: AbortSignal) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    headers["anpa-dashboard-session"] =
      "username" in authorization ? "create" : authorization.ticket;
    return fetch(path, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal,
    });
  }
  function endIfUnauthorized(response: Response, restoring = true) {
    if (response.status !== 401 && response.status !== 403) return false;
    reset();
    const reason = response.status === 401 ? "ANPA 账号不正确。" : "当前账号不能查看看板。";
    status(restoring ? "登录会话已失效，请重新输入 ANPA 账号。" : reason, true);
    accountField.focus();
    return true;
  }
  function listControls<Item>(
    target: HTMLElement,
    searchable: (item: Item) => string,
    receive: (entries: Item[], first: boolean) => void,
    retry?: () => void,
  ) {
    const toolbar = make("div", undefined, "table-tools");
    const search = make("input");
    search.type = "search";
    search.placeholder = "搜索";
    search.setAttribute("aria-label", "搜索表格");
    const size = make("select");
    size.setAttribute("aria-label", "每页条数");
    for (const limit of [10, 20, 50]) {
      const option = make("option", `每页 ${limit} 条`);
      option.value = String(limit);
      size.append(option);
    }
    const count = make("span", "", "table-count muted small");
    count.setAttribute("aria-live", "polite");
    const pagination = make("div", undefined, "pager");
    const previous = make("button", "上一页");
    const next = make("button", "下一页");
    previous.type = "button";
    next.type = "button";
    const pageLabel = make("span", "", "muted small");
    const notice = make("span", "", "page-notice muted small");
    notice.setAttribute("role", "status");
    const retryButton = make("button", "重试");
    retryButton.type = "button";
    retryButton.hidden = true;
    if (retry) retryButton.addEventListener("click", retry);
    const pageButtons = make("div", undefined, "page-buttons");
    pageButtons.append(previous, pageLabel, next);
    pagination.append(count, size, pageButtons);
    toolbar.append(search, pagination, notice, retryButton);
    target.prepend(toolbar);
    let items: Item[] = [];
    let finished = false;
    let problem = "";
    let page = 0;
    let shown: Item[] | undefined;
    const matching = (query: string) =>
      query ? items.filter((item) => searchable(item).toLowerCase().includes(query)) : items;
    function paint() {
      const query = search.value.trim().toLowerCase();
      const matches = matching(query);
      const limit = Number(size.value);
      const pages = Math.max(1, Math.ceil(matches.length / limit));
      page = Math.min(page, pages - 1);
      const slice = matches.slice(page * limit, (page + 1) * limit);
      if (shown?.length !== slice.length || slice.some((item, index) => shown?.[index] !== item)) {
        shown = slice;
        receive(slice, page === 0);
      }
      count.textContent = finished
        ? `共 ${matches.length} 条${query ? `（全部 ${items.length} 条）` : ""}`
        : `已读取 ${items.length} 条${query ? `（匹配 ${matches.length} 条）` : ""}`;
      pageLabel.textContent = `第 ${page + 1}${finished ? ` / ${pages}` : ""} 页`;
      previous.disabled = page === 0;
      next.disabled = page + 1 >= pages;
      notice.textContent =
        problem || (!finished ? "正在读取…" : !matches.length ? "暂无匹配记录" : "");
      retryButton.hidden = !retry || !problem;
    }
    const fromFirst = () => {
      page = 0;
      paint();
    };
    search.addEventListener("input", fromFirst);
    size.addEventListener("change", fromFirst);
    previous.addEventListener("click", () => {
      page--;
      paint();
    });
    next.addEventListener("click", () => {
      page++;
      paint();
    });
    paint();
    return {
      update(entries: Item[], complete: boolean, error = "") {
        items = entries;
        finished = complete;
        problem = error;
        paint();
      },
    };
  }

  function searchValue(value: unknown): string {
    if (typeof value === "string" || typeof value === "number") return String(value);
    if (Array.isArray(value)) return value.map(searchValue).join(" ");
    return obj(value) ? Object.values(value).map(searchValue).join(" ") : "";
  }

  function readCollection(
    path: string,
    input: Row | Row[],
    field: "entries" | "members" | "rows",
    update: (items: Row[], complete: boolean, error?: string) => void,
    unavailable?: string,
    family?: (entry: Row) => string,
  ) {
    const sources = Array.isArray(input) ? input : [input];
    const entries: Row[] = [];
    const byFamily = new Map<string, Row>();
    const seen = new Set<string>();
    let sourceIndex = 0;
    let cursor: unknown;
    let busy = false;
    const loaded = () => (family ? [...byFamily.values()] : entries);
    function collect(batch: Row[]) {
      if (!family) {
        entries.push(...batch);
        return;
      }
      for (const entry of batch) {
        const key = family(entry);
        const existing = byFamily.get(key);
        const versions = existing ? rows(existing.listVersions) : [];
        byFamily.set(key, { ...(existing ?? entry), listVersions: [...versions, entry] });
      }
    }
    async function readPages() {
      if (!sessionTicket || busy || sourceIndex >= sources.length) return;
      const ticket = sessionTicket;
      const view = collectionRequests.signal;
      busy = true;
      update(loaded(), false);
      try {
        for (let source = sources[sourceIndex]; source && !view.aborted; ) {
          const controller = new AbortController();
          const abort = () => controller.abort();
          view.addEventListener("abort", abort, { once: true });
          const timer = setTimeout(abort, 15000);
          try {
            const response = await post(
              path,
              { ticket },
              cursor === undefined ? source : { ...source, after: cursor },
              controller.signal,
            );
            if (view.aborted || endIfUnauthorized(response)) return;
            if (response.status === 404 && unavailable) {
              update(loaded(), false, unavailable);
              return;
            }
            if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))
              throw new Error("paging-failed");
            const result: unknown = await response.json();
            if (view.aborted) return;
            if (!obj(result)) throw new Error("invalid-page");
            const items = result[field];
            const next = result.next === undefined ? undefined : JSON.stringify(result.next);
            if (
              !Array.isArray(items) ||
              !items.every(obj) ||
              (next !== undefined && seen.has(next))
            )
              throw new Error("invalid-page");
            collect(items);
            cursor = result.next;
            if (next !== undefined) seen.add(next);
            else {
              sourceIndex++;
              source = sources[sourceIndex];
              seen.clear();
            }
            update(loaded(), source === undefined);
          } finally {
            window.clearTimeout(timer);
            view.removeEventListener("abort", abort);
          }
        }
      } catch {
        if (!view.aborted) update(loaded(), false, "读取中断，可继续重试");
      } finally {
        busy = false;
      }
    }
    return () => void readPages();
  }

  function pageControl(
    target: HTMLElement,
    path: string,
    input: Row | Row[],
    field: "entries" | "members" | "rows",
    receive: (entries: Row[], first: boolean) => void,
    unavailable?: string,
    family?: (entry: Row) => string,
  ) {
    const searchable = (entry: Row) =>
      [
        searchValue(entry),
        roles.get(text(entry.role)),
        accountSources.get(text(entry.source)),
        review(text(entry.status)),
        blockReasons.get(text(entry.blocker)),
        typeof entry.lastCallAt === "number" ? beijingTime(entry.lastCallAt, true) : "",
      ].join(" ");
    const controls = listControls(target, searchable, receive, () => load());
    const load = readCollection(path, input, field, controls.update, unavailable, family);
    return load;
  }

  function workflowDetail({ nodes, current, conditions }: VersionFlow) {
    const result = make("div", undefined, "workflow-details");
    if (conditions?.length) {
      const scope = definition(conditions);
      scope.classList.add("workflow-conditions");
      result.append(scope);
    }
    const diagram = make("ol", undefined, "workflow-map");
    diagram.setAttribute("aria-label", "审核流程图");
    result.append(diagram);
    const headings = ["流程节点", "步骤与验收标准", "状态", "结果与依据"];
    const { wrap, body, grid } = recordTable(headings, "版本步骤、验收和结果");
    grid.classList.add("detail-table", "workflow-table");
    result.append(wrap);
    let located: HTMLTableRowElement | undefined;
    for (const [index, node] of nodes.entries()) {
      const item = make("li");
      const button = make("button");
      button.type = "button";
      button.append(
        make("strong", node.name),
        make("span", node.state[0], `state ${node.state[1]}`),
      );
      if (current === index) button.setAttribute("aria-current", "step");
      const section = node.details.map(([action, status, outcome]) => {
        const row = make("tr");
        fillRow(row, headings, [node.name, action, status, outcome]);
        row.tabIndex = -1;
        return row;
      });
      const first = section[0];
      if (!first) continue;
      button.addEventListener("click", () => {
        located?.removeAttribute("data-located");
        located = first;
        first.setAttribute("data-located", "");
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: "nearest" });
      });
      item.append(button);
      diagram.append(item);
      body.append(...section);
    }
    return result;
  }

  const replaceEntries = (renderEntries: (entries: Row[]) => HTMLElement): CollectionView => {
    const rendered = new WeakMap<Row[], HTMLElement>();
    return (content, entries) => {
      const page = rendered.get(entries) ?? renderEntries(entries);
      rendered.set(entries, page);
      content.replaceChildren(page);
    };
  };

  function replaceRows(
    body: HTMLTableSectionElement,
    renderEntries: (entries: Row[], first: boolean) => void,
  ) {
    return (entries: Row[], first: boolean) => {
      body.replaceChildren();
      renderEntries(entries, first);
    };
  }

  function pager(
    panel: HTMLElement,
    type: "plans" | "capabilities" | "desktop-families" | "users" | Row[],
    update: CollectionView,
    family?: (entry: Row) => string,
  ) {
    const collection = make("div");
    const content = make("div");
    collection.append(content);
    panel.append(collection);
    const users = type === "users";
    collectionStarts.set(
      panel,
      pageControl(
        collection,
        users ? "/v1/anpa/users" : location.pathname,
        users
          ? {}
          : Array.isArray(type)
            ? type
            : type === "plans"
              ? viewerAdmin
                ? [{ section: "plans" }, { section: "plan-drafts" }]
                : { section: "plans" }
              : { section: type },
        users ? "members" : "entries",
        (entries) => update(content, entries),
        "列表暂不可用。",
        family,
      ),
    );
  }

  const versionOrder = new Intl.Collator("en", { numeric: true });
  function versionCollection(config: VersionView): CollectionView {
    const groups = new Map<string, ReturnType<typeof createGroup>>();
    const [nameColumn, ...columns] = config.columns;
    const headings = [nameColumn, "版本", ...columns, "操作"];
    const collection = recordTable(headings, nameColumn);
    function createGroup(family: string, entry: Row, body: HTMLTableSectionElement) {
      const versions = new Map<string, Row>();
      const detail = make("div");
      const selector = make("select", undefined, "version-select");
      const drawerSelector = make("select", undefined, "version-select");
      const title = config.title?.(entry) || family;
      const name = make("div", title);
      const subtitle = config.subtitle?.(entry);
      if (subtitle) name.append(make("span", subtitle, "entry-key"));
      selector.setAttribute("aria-label", `${title} 选择版本`);
      const versionField = make("label", "版本", "drawer-version");
      versionField.append(drawerSelector);
      const status = make("span", "", "version-notice muted small");
      status.setAttribute("role", "status");
      const retry = make("button", "重试读取版本", "row-button");
      retry.type = "button";
      retry.hidden = true;
      const picker = make("div", undefined, "version-picker");
      picker.append(versionField, status, retry);
      const selection = make("div");
      detail.append(picker, selection);
      const history = config.history?.(entry);
      let selected = "";
      let rendered: Row | undefined;
      let loading = false;
      const calls = make("button", "调用", "row-button");
      calls.type = "button";
      calls.hidden = true;
      calls.setAttribute("aria-haspopup", "dialog");
      calls.setAttribute("aria-controls", drawer.id);
      calls.setAttribute("aria-label", `调用 ${title}`);
      calls.setAttribute("aria-expanded", "false");
      calls.addEventListener("click", (event) => {
        event.stopPropagation();
        const selectedEntry = versions.get(selected);
        if (selectedEntry) openItemHits(selectedEntry, calls);
      });
      const group = rowDetail(
        body,
        headings,
        [name, "", ...columns.map(() => "")],
        title,
        detail,
        () => {
          selectEntry();
          loadHistory();
        },
        "详情",
        [calls],
      );
      function selectEntry() {
        const selectedEntry = versions.get(selected);
        if (!selectedEntry) return;
        const version =
          selector.options.length > 1 ? selector : config.versionLabel?.(selectedEntry) || selected;
        selector.value = drawerSelector.value = selected;
        calls.hidden = !hitQuery(selectedEntry);
        group.update([name, version, ...config.summary(selectedEntry)]);
        if (selectedEntry !== rendered && group.button.getAttribute("aria-expanded") === "true") {
          rendered = selectedEntry;
          selection.replaceChildren(workflowDetail(config.render(selectedEntry)));
        }
      }
      function append(entries: Row[]) {
        for (const entry of entries) versions.set(config.version(entry), entry);
        const ordered = [...versions].sort(([left, first], [right, second]) =>
          versionOrder.compare(
            config.versionLabel?.(second) || right,
            config.versionLabel?.(first) || left,
          ),
        );
        const active = ordered.find(([, item]) => item.active);
        const published = ordered.find(([, item]) => !isToolCandidate(item));
        if (!versions.has(selected))
          selected = active?.[0] ?? published?.[0] ?? ordered[0]?.[0] ?? "";
        for (const control of [selector, drawerSelector]) {
          control.replaceChildren(
            ...ordered.map(([version, entry]) => {
              const option = make("option", config.versionLabel?.(entry) || version);
              option.value = version;
              return option;
            }),
          );
        }
        drawerSelector.disabled = ordered.length < 2;
        selectEntry();
      }
      for (const control of [selector, drawerSelector]) {
        control.addEventListener("change", () => {
          selected = control.value;
          selectEntry();
          control.focus({ preventScroll: true });
        });
      }
      function loadHistory() {
        if (!history || loading) return;
        const load = readCollection(
          location.pathname,
          history,
          "entries",
          (entries, complete, error) => {
            loading = !complete && !error;
            status.textContent = error ?? (complete ? "" : "正在读取版本…");
            retry.hidden = !error;
            // Keep the list selection until its persisted versions have finished loading.
            if (complete && entries.length) versions.clear();
            if (entries.length) append(entries);
          },
          "版本记录暂不可用。",
        );
        load();
      }
      retry.addEventListener("click", loadHistory);
      return { append, row: group.row };
    }
    return (content, entries) => {
      if (!collection.wrap.parentNode) content.append(collection.wrap);
      const visible: HTMLTableRowElement[] = [];
      for (const entry of entries) {
        const family = config.family(entry);
        const group = groups.get(family) ?? createGroup(family, entry, collection.body);
        groups.set(family, group);
        group.append(Array.isArray(entry.listVersions) ? rows(entry.listVersions) : [entry]);
        visible.push(group.row);
      }
      collection.body.replaceChildren(...visible);
    };
  }

  function planStage(plan: Row) {
    const reason = blockReasons.get(text(plan.blocker));
    const verification = obj(plan.verification) ? plan.verification : {};
    if (plan.phase === "rejected") return stage("验收未通过", "bad", reason);
    if (reason && plan.phase !== "awaiting_reviewer") return stage("验收受阻", "bad", reason);
    if (plan.phase === "replaying") {
      if (verification.stage === "checking") return stage("验收检查中", "wait");
      if (verification.stage === "recording") return stage("正在回写结论", "wait");
      return stage(verification.stage === "claimed" ? "已领取作业" : "独立回放中", "wait");
    }
    if (plan.phase === "waiting")
      return stage(
        "待验收器领取",
        "wait",
        verification.online === false && verification.queued === true ? "验收器未轮询" : "",
      );
    if (plan.phase === "awaiting_reviewer") return stage("待分派验收", "wait", reason);
    return plan.active === true ? stage("在用", "good") : stage("历史版本");
  }

  const completed: Status = ["已完成", "good"];
  const pendingStep: Status = ["待处理", ""];
  const notRecorded: Status = ["未记录", ""];
  const checkLabels = new Map([
    ["browser-recovered", "浏览器同步恢复"],
    ["health-http-200", "HTTPS 健康接口返回 HTTP 200"],
    ["worker-ready", "就绪接口返回 HTTP 200 且 ready=true"],
  ]);

  function parseRecordTime(value: unknown) {
    if (typeof value === "number") return value;
    if (typeof value !== "string") return Number.NaN;
    const raw = value.trim();
    if (!raw || /^\d{4}-\d{2}-\d{2}$/u.test(raw)) return Number.NaN;
    const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
    return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/u.test(iso) ? iso : `${iso}Z`);
  }
  function beijingTime(value: unknown, milliseconds = false) {
    const timestamp = typeof value === "number" ? value : parseRecordTime(value);
    const date = new Date(timestamp);
    if (!Number.isFinite(timestamp) || !Number.isFinite(date.getTime())) return "—";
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
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
    const clock = `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
    return milliseconds ? `${clock}.${String(date.getUTCMilliseconds()).padStart(3, "0")}` : clock;
  }
  function workflowTime(value: unknown) {
    const shown = beijingTime(typeof value === "number" ? value : parseRecordTime(value));
    return shown === "—" ? "时间未记录" : shown;
  }
  function fieldBrief(value: unknown) {
    if (!obj(value)) return "";
    return Object.entries(value)
      .map(([name, kind]) => {
        const field = text(name);
        const type = text(kind);
        return field ? (type ? `${field}（${type}）` : field) : "";
      })
      .filter(Boolean)
      .join("、");
  }
  function catalogBrief(entry: Row) {
    const description = text(entry.description);
    const identity = [text(entry.id), text(entry.capability), text(entry.operation)].filter(
      Boolean,
    );
    const purpose = description && !identity.includes(description) ? description : "";
    const capability = text(entry.capability);
    const operation = text(entry.operation);
    const actions = strings(entry.actions);
    const inputs = fieldBrief(entry.inputs);
    const outputs = fieldBrief(entry.outputs);
    const place =
      entry.execution === "host"
        ? "在已授权的电脑上执行"
        : entry.execution === "server" || (entry.execution === undefined && (inputs || outputs))
          ? "在 ANPA 服务端执行"
          : "";
    const summary = purpose
      ? purpose
      : actions.length
        ? `在已授权的电脑上执行：${actions.join("、")}`
        : operation && capability
          ? `待发布候选。操作 ${operation}，共享能力 ${capability}。`
          : capability
            ? `共享能力 ${capability}${place ? `，${place}` : ""}。`
            : place
              ? `${place}。`
              : "暂无独立说明";
    const detail = [
      purpose && capability ? `能力 ${capability}` : "",
      purpose && place ? place : "",
      purpose && actions.length ? `动作 ${actions.join("、")}` : "",
      inputs ? `输入 ${inputs}` : "",
      outputs ? `返回 ${outputs}` : "",
    ].filter(Boolean);
    const block = make("div", summary, "row-copy");
    if (detail.length) block.append(make("span", detail.join(" · "), "entry-key"));
    return block;
  }

  function recordTime(value: unknown, day?: unknown): Cell {
    const shown = workflowTime(value);
    if (shown !== "时间未记录") return shown;
    if (!text(day)) return shown;
    const historical = make("div", text(day));
    historical.append(make("span", "仅留存日期", "entry-key"));
    return historical;
  }

  function planEntries(plan: Row): VersionFlow {
    const verification = obj(plan.verification) ? plan.verification : {};
    const published = Boolean(text(plan.revision));
    const verdict = verification.verdict;
    const phase = text(plan.phase);
    const assigned = verification.assigned === true;
    const queued = verification.queued === true;
    const blocker = text(plan.blocker);
    const reason = blockReasons.get(blocker);
    const activeStage =
      phase === "replaying" || published || verdict || reason ? text(verification.stage) : "";
    const conditions = [
      ["适用条件", text(plan.appliesWhen)],
      ["排除条件", text(plan.excludesWhen)],
      ["停止条件", text(plan.stopWhen)],
    ] satisfies Definition[];
    const hasClaim = verification.claimedAt !== undefined;
    const checks = new Map(rows(verification.checks).map((item) => [text(item.name), item.passed]));
    const failedAtCheck = blocker === "acceptance_failed" || blocker === "comparison_failed";
    const blockedAtPublication =
      blocker === "publication_blocked" ||
      blocker === "publication_rejected" ||
      (blocker === "baseline_changed" && activeStage === "recording");
    const acceptance = strings(plan.acceptance);
    const verifiedChecks =
      acceptance.length > 0 && acceptance.every((name) => checks.get(name) === true);
    const checkState: Status =
      verdict === "approved" || (blockedAtPublication && verifiedChecks)
        ? ["通过", "good"]
        : failedAtCheck
          ? ["未通过", "bad"]
          : published || verdict === "rejected"
            ? notRecorded
            : phase === "replaying" && activeStage === "checking"
              ? ["检查中", "wait"]
              : pendingStep;
    const replayState: Status =
      (published && hasClaim) || activeStage === "checking" || activeStage === "recording"
        ? completed
        : published || verdict
          ? hasClaim
            ? ["已领取", "wait"]
            : notRecorded
          : phase === "replaying"
            ? [activeStage === "claimed" ? "已领取" : "执行中", "wait"]
            : !assigned
              ? pendingStep
              : [hasClaim ? "待重试" : "待领取", "wait"];
    const receiptState: Status =
      verdict === "approved"
        ? ["已通过", "good"]
        : verdict === "rejected"
          ? ["未通过", "bad"]
          : published
            ? notRecorded
            : activeStage === "recording" && phase === "replaying"
              ? ["正在回写", "wait"]
              : pendingStep;
    const releaseState: Status = published ? ["已发布", "good"] : pendingStep;
    const actions = rows(plan.browserSteps);
    const steps: FlowDetails[] = strings(plan.steps).map((step, index) => {
      const action = actions[index];
      return [
        `${index + 1}. ${(action && browserStep(action)) || step}`,
        "执行步骤",
        action ? label(action.expected) : "—",
      ];
    });
    const checkRows: FlowDetails[] = acceptance.map((name) => {
      const value = checks.get(name);
      const state: Status =
        value === true
          ? ["通过", "good"]
          : value === false
            ? ["未通过", "bad"]
            : verdict || published
              ? notRecorded
              : pendingStep;
      return [
        checkLabels.get(name) ?? name,
        state,
        value === undefined
          ? verdict || published
            ? "该版本暂无逐项回执"
            : "等待本版本的检查回执"
          : `${name} · ${state[0]}`,
      ];
    });
    const assignment = assigned
      ? `${text(verification.verifier) || "独立复核身份"} · ${queued ? "已入队" : "已分派"}`
      : "等待匹配的验收器";
    const heartbeat =
      verification.lastPollAt === undefined
        ? "验收器未轮询"
        : `最近轮询 ${workflowTime(verification.lastPollAt)}`;
    const nodes: FlowNode[] = [
      {
        name: "候选入库",
        state: completed,
        details: [["写入本版本的步骤和验收标准", completed, make("code", label(plan.version))]],
      },
      {
        name: "验收分派",
        state: assigned ? completed : ["待分派", "wait"],
        details: [
          [
            "分派独立验收器",
            assigned ? completed : pendingStep,
            reason && !assigned ? `${assignment} · ${reason}` : assignment,
          ],
        ],
      },
      {
        name: "领取与回放",
        state: replayState,
        details: [
          [
            "领取作业并执行本版本的步骤",
            replayState,
            [
              hasClaim ? `领取 ${workflowTime(verification.claimedAt)}` : "",
              queued ? heartbeat : "",
            ]
              .filter(Boolean)
              .join(" · ") || (published || verdict ? "该版本暂无领取记录" : "等待领取回执"),
          ],
          ...steps,
        ],
      },
      {
        name: "独立验收",
        state: checkState,
        details: [
          ...strings(plan.checkpoints).map(
            (item): FlowDetails => [item, "通过条件", "逐项检查见下方回执"],
          ),
          ...(checkRows.length
            ? checkRows
            : ([["本版本的命名检查", notRecorded, "暂无可查看的检查项"]] satisfies FlowDetails[])),
        ],
      },
      {
        name: "回写结论",
        state: receiptState,
        details: [
          [
            "保存独立验收决定",
            receiptState,
            verification.decisionRecorded === true
              ? `验收回执已记录 · ${workflowTime(verification.reviewedAt)}`
              : published
                ? "该版本暂无验收回执"
                : "等待验收回执",
          ],
        ],
      },
      {
        name: "发布",
        state: releaseState,
        details: [
          [
            "将验收通过的版本发布到共享目录",
            releaseState,
            published
              ? `修订 ${label(plan.revision)} · ${workflowTime(verification.publishedAt)}`
              : "等待发布",
          ],
        ],
      },
    ];
    let current = 2;
    if (published || blockedAtPublication) current = 5;
    else if (phase === "awaiting_reviewer") current = 1;
    else if (failedAtCheck || activeStage === "checking") current = 3;
    else if (activeStage === "recording" || (verdict === "rejected" && !hasClaim)) current = 4;
    const blocked = nodes[current];
    if (blocked && reason && phase !== "awaiting_reviewer" && !published) {
      const state: Status = [verdict === "rejected" ? "未通过" : "受阻", "bad"];
      blocked.state = state;
      blocked.details.unshift(["当前卡点", state, reason]);
    }
    return {
      nodes,
      current,
      conditions: conditions.filter(([, value]) => value),
    };
  }
  function plans(sectionData: unknown) {
    const panel = section("plans", "CodePlan");
    const data = summary(sectionData);
    if (!data) {
      panel.append(make("p", availability(sectionData), "muted"));
      return panel;
    }
    panel.append(
      metrics([
        ["在用共享计划", counts(data.activeSharedPlans)],
        ["已存计划版本", counts(data.storedPlanVersions)],
        ["学习信号", counts(data.candidateSignals)],
        ["发布记录", counts(data.releaseHistoryRows)],
      ]),
    );
    const config: VersionView = {
      family: (entry) => `${label(entry.project)}/${label(entry.task)}`,
      title: (entry) => label(entry.task),
      subtitle: (entry) => label(entry.project),
      version: (entry) => label(entry.version),
      versionLabel: (entry) =>
        text(entry.revision)
          ? `修订 ${label(entry.revision)}${entry.active === true ? " · 在用" : ""}`
          : `候选 ${label(entry.version).slice(0, 8)}`,
      columns: ["计划", "时间", "关键步骤", "独立验收", "当前阶段与卡点", "使用次数"],
      summary: (entry) => {
        const actions = rows(entry.browserSteps).filter((step) => step.operation !== "read");
        const steps = strings(entry.steps);
        const keySteps = (actions.length ? actions.map(browserStep).filter(Boolean) : steps)
          .slice(0, 3)
          .join(" → ");
        const checks = strings(entry.acceptance).length;
        const verification = obj(entry.verification) ? entry.verification : {};
        const confirmed = rows(verification.checks).filter((check) => check.passed === true).length;
        const description = make("div", keySteps, "row-copy");
        description.append(
          make("span", steps.length ? `共 ${steps.length} 步` : "暂无可查看的步骤", "entry-key"),
        );
        return [
          recordTime(
            verification.publishedAt ??
              verification.reviewedAt ??
              verification.updatedAt ??
              entry.lastCallAt,
            entry.day,
          ),
          description,
          checks ? `${confirmed} / ${checks} 通过` : "—",
          planStage(entry),
          usageControl(entry),
        ];
      },
      render: planEntries,
      history: (entry) =>
        viewerAdmin
          ? [
              { section: "plan-versions", project: entry.project, task: entry.task },
              { section: "plan-drafts", project: entry.project, task: entry.task },
            ]
          : { section: "plan-versions", project: entry.project, task: entry.task },
    };
    const updateVersions = versionCollection(config);
    pager(panel, "plans", updateVersions, config.family);
    return panel;
  }

  const toolKey = (value: unknown): value is string =>
    typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,79}$/u.test(value);
  function toolEntries(tool: Row): VersionFlow {
    const host = tool.execution === "host";
    const inputFields = obj(tool.inputs) ? Object.entries(tool.inputs) : [];
    const outputFields = obj(tool.outputs) ? Object.entries(tool.outputs) : [];
    const parameters: FlowDetails[] = [
      ...inputFields.map(([name, kind]): FlowDetails => [`输入 ${name}`, "必填", label(kind)]),
      ...outputFields.map(([name, kind]): FlowDetails => [`返回 ${name}`, "输出", label(kind)]),
    ];
    const usage: FlowDetails[] = [["执行位置", "", host ? "已授权宿主" : "ANPA 服务端"]];
    if (toolKey(tool.capability)) usage.push(["共享能力", "", tool.capability]);
    if (toolKey(tool.targetInput)) usage.push(["目标参数", "", tool.targetInput]);
    if (toolKey(tool.resourcesInput)) usage.push(["资源参数", "", tool.resourcesInput]);
    if (host && toolKey(tool.capability)) {
      usage.push([
        "按能力路由并在已授权宿主执行",
        "调用方式",
        make("code", `${command} tools run ${tool.capability} inputs.json`),
      ]);
    } else if (
      tool.execution === "server" &&
      toolKey(tool.id) &&
      typeof tool.version === "string" &&
      /^\d+\.\d+\.\d+$/u.test(tool.version)
    ) {
      usage.push([
        "调用当前版本",
        "调用方式",
        make("code", `${command} tools call ${tool.id} ${tool.version} inputs.json`),
      ]);
    }
    const released: Status = ["已发布", "good"];
    return {
      current: 4,
      nodes: [
        {
          name: "工具定义",
          state: completed,
          details: [["说明", completed, catalogBrief(tool)]],
        },
        {
          name: "输入与返回",
          state: completed,
          details: parameters.length
            ? parameters
            : [
                [
                  "参数契约",
                  "",
                  obj(tool.inputs) && obj(tool.outputs) ? "无输入与返回字段" : "契约暂不可读",
                ],
              ],
        },
        { name: "调用方式", state: completed, details: usage },
        {
          name: "独立复核",
          state: notRecorded,
          details: [["复核结果", notRecorded, "工具发布记录暂无关联的独立复核回执"]],
        },
        {
          name: "发布",
          state: released,
          details: [["将该版本列入工具库", released, `${label(tool.id)} · ${label(tool.version)}`]],
        },
      ],
    };
  }
  const isToolCandidate = (entry: Row) =>
    typeof entry.operation === "string" && typeof entry.member === "string";
  function tools(sectionData: unknown, shared = false, candidatesData?: unknown) {
    const panel = shared ? section("shared-capabilities", "共享能力") : section("tools", "工具");
    const data = summary(sectionData);
    const candidates = shared ? undefined : summary(candidatesData);
    if (!data) {
      const status = availability(sectionData);
      panel.append(make("p", shared ? status : `已发布工具 · ${status}`, "muted"));
    }
    if (!shared && candidatesData !== undefined && !candidates) {
      panel.append(make("p", `工具候选 · ${availability(candidatesData)}`, "muted"));
    }
    if (!data && !candidates) return panel;
    if (!shared) {
      const totals: [string, string][] = [];
      if (data) totals.push(["已发布工具版本", counts(data.total)]);
      if (candidates) {
        totals.push(
          ["候选", counts(candidates.total)],
          ["自动审核中", counts(candidates.pendingReview)],
          ["待分派", counts(candidates.awaitingReviewer)],
          ["复核通过", counts(candidates.approved)],
          ["复核未通过", counts(candidates.rejected)],
        );
      }
      panel.append(metrics(totals));
    }
    const view: VersionView = {
      family: (entry) =>
        isToolCandidate(entry)
          ? label(entry.operation ?? entry.capability)
          : label(shared ? entry.capability : entry.id),
      title: (entry) => label(shared ? entry.capability : (entry.operation ?? entry.id)),
      subtitle: (entry) =>
        !shared && toolKey(entry.capability) && entry.capability !== entry.operation
          ? entry.capability
          : "",
      version: (entry) =>
        isToolCandidate(entry)
          ? label(entry.id)
          : shared
            ? `${label(entry.version)} · ${label(entry.id)}`
            : label(entry.version),
      versionLabel: (entry) =>
        isToolCandidate(entry) ? `候选 ${label(entry.id).slice(0, 8)}` : "",
      columns: shared
        ? ["能力", "时间", "说明", "提供工具", "执行位置", "当前阶段", "使用次数"]
        : ["工具 / 能力", "时间", "说明 / 提交账号", "输入 / 返回", "当前阶段与卡点", "使用次数"],
      summary: (entry) => {
        if (isToolCandidate(entry)) {
          const submitter = make("div");
          submitter.append(catalogBrief(entry));
          submitter.append(make("span", label(entry.member), "entry-key"));
          const gitUser = text(entry.gitUser);
          if (gitUser) submitter.append(make("span", gitUser, "entry-key"));
          return [
            recordTime(entry.lastSeenAt),
            submitter,
            "—",
            stage(...candidateReview(entry), candidateReviewReason(entry)),
            "—",
          ];
        }
        if (shared)
          return [
            recordTime(entry.publishedAt ?? entry.lastCallAt, entry.day),
            catalogBrief(entry),
            `${label(entry.id)} · ${label(entry.version)}`,
            entry.execution === "host" ? "已授权宿主" : "ANPA 服务端",
            ["已发布", "good"],
            usageControl(entry),
          ];
        return [
          recordTime(entry.publishedAt ?? entry.lastCallAt, entry.day),
          catalogBrief(entry),
          `输入 ${obj(entry.inputs) ? Object.keys(entry.inputs).length : "—"} 项 · 返回 ${obj(entry.outputs) ? Object.keys(entry.outputs).length : "—"} 项`,
          ["已发布", "good"],
          usageControl(entry),
        ];
      },
      render: (entry) => (isToolCandidate(entry) ? candidateEntries(entry) : toolEntries(entry)),
      history: (entry) =>
        isToolCandidate(entry)
          ? undefined
          : shared
            ? { section: "capability-versions", capability: entry.capability }
            : { section: "tool-versions", tool: entry.id },
    };
    const sources: Row[] = [];
    if (data) sources.push({ section: "tool-families" });
    if (candidates) sources.push({ section: "candidates" });
    const collection = versionCollection(view);
    pager(panel, shared ? "capabilities" : sources, (content, entries) => {
      const published = new Set(
        entries.flatMap((entry) =>
          isToolCandidate(entry)
            ? []
            : [text(entry.id), text(entry.capability)].filter((name) => name.length > 0),
        ),
      );
      collection(
        content,
        entries.filter(
          (entry) =>
            !isToolCandidate(entry) ||
            (!published.has(text(entry.operation)) && !published.has(text(entry.capability))),
        ),
      );
    });
    return panel;
  }

  const candidatePublished = (entry: Row) => entry.published === true;
  function candidateReview(entry: Row): Status {
    if (candidatePublished(entry)) return ["已发布", "good"];
    const state = entry.decision ?? entry.status;
    return [review(state), state === "approved" ? "good" : state === "rejected" ? "bad" : "wait"];
  }
  const candidateReviewReason = (entry: Row) =>
    entry.status === "awaiting_reviewer" ? "等待分派独立复核人" : "";

  function candidateEntries(entry: Row): VersionFlow {
    const reason = candidateReviewReason(entry);
    const released = candidatePublished(entry);
    const assignment: Status = reason ? ["待分派", "wait"] : completed;
    const result = reason ? pendingStep : candidateReview(entry);
    const release: Status = released ? completed : pendingStep;
    return {
      current: reason ? 1 : released ? 3 : 2,
      nodes: [
        {
          name: "候选入库",
          state: completed,
          details: [[label(entry.operation), completed, make("code", label(entry.id))]],
        },
        {
          name: "复核分派",
          state: assignment,
          details: [["分派独立复核人", assignment, reason || "已分派"]],
        },
        {
          name: "独立复核",
          state: released ? completed : result,
          details: [
            [
              "核查候选及独立证据",
              released ? completed : result,
              entry.decision ? (released ? "复核通过" : result[0]) : "等待自动审核决定",
            ],
          ],
        },
        {
          name: "发布",
          state: release,
          details: [["发布获准的工具版本", release, released ? "已发布到工具列表" : "等待发布"]],
        },
      ],
    };
  }

  function desktopEntries(entry: Row): VersionFlow {
    const published = entry.status === "published" || entry.status === "retired";
    const approved = published || entry.status === "approved";
    const rejected = entry.status === "rejected";
    const approval: Status = approved
      ? ["通过", "good"]
      : rejected
        ? ["未通过", "bad"]
        : ["自动审核中", "wait"];
    const release: Status = published
      ? [review(entry.status), entry.status === "published" ? "good" : ""]
      : pendingStep;
    const actions = strings(entry.actions).map(
      (action, index): FlowDetails => [
        `${index + 1}. ${action}`,
        "已发布动作",
        "由已授权桌面宿主执行",
      ],
    );
    return {
      current: approved ? 3 : 2,
      nodes: [
        {
          name: "能力入库",
          state: completed,
          details: [["保存能力提案", completed, make("code", label(entry.id))]],
        },
        {
          name: "执行动作",
          state: actions.length ? completed : pendingStep,
          details: actions.length
            ? actions
            : [["查看已授权执行的动作", "", "公开动作随发布版本提供"]],
        },
        {
          name: "独立复核",
          state: approval,
          details: [
            [
              "独立复核身份自动核查提案和验收证据",
              approval,
              approved || rejected ? "已记录复核决定" : "等待自动审核决定",
            ],
          ],
        },
        {
          name: "发布",
          state: release,
          details: [
            [
              "由维护者发布到桌面目录",
              release,
              `${label(entry.capability)} · ${label(entry.version)}`,
            ],
          ],
        },
      ],
    };
  }
  function desktop(sectionData: unknown) {
    const panel = section("desktop", "团队桌面能力");
    const data = summary(sectionData);
    if (data) {
      panel.append(
        metrics([
          ["总数", counts(data.total)],
          ["已发布", counts(data.published)],
          ["自动审核中", counts(data.pendingReview)],
          ["已通过", counts(data.approved)],
          ["未通过", counts(data.rejected)],
          ["已退役", counts(data.retired)],
        ]),
      );
      const config: VersionView = {
        family: (entry) => label(entry.capability),
        version: (entry) => label(entry.id),
        versionLabel: (entry) => `${label(entry.version)} · ${review(entry.status)}`,
        columns: ["桌面能力", "时间", "说明", "已发布动作", "当前阶段", "使用次数"],
        summary: (entry) => [
          recordTime(entry.submittedAt ?? entry.lastCallAt, entry.day),
          catalogBrief(entry),
          strings(entry.actions).join("、") || "暂无动作",
          [review(entry.status), entry.status === "published" ? "good" : ""],
          usageControl(entry),
        ],
        render: desktopEntries,
        history: (entry) => ({ section: "desktop-versions", capability: entry.capability }),
      };
      pager(panel, "desktop-families", versionCollection(config));
    } else panel.append(make("p", availability(sectionData), "muted"));
    more(panel, "桌面能力目录", `${command} caps --desktop`);
    return panel;
  }

  function startCollections(panel: HTMLElement) {
    for (const collection of [panel, ...panel.querySelectorAll<HTMLElement>("section")]) {
      const loadPage = collectionStarts.get(collection);
      if (!loadPage) continue;
      collectionStarts.delete(collection);
      loadPage();
    }
  }

  function toolCatalog(published: unknown, candidates: unknown, desktops: unknown) {
    const panel = section("tool-catalog", "工具与能力");
    panel.classList.add("catalog-view");
    const nav = make("nav", undefined, "tool-views");
    nav.setAttribute("aria-label", "工具与能力视图");
    const sections = [
      [
        tools(published, false, candidates),
        "按工具",
        viewerAdmin ? "同一工具只显示一行，右侧可查看调用者" : "同一工具只显示一行",
      ],
      [tools(published, true), "按共享能力", "按用途查找可用的已发布工具"],
      [desktop(desktops), "桌面能力", "查看可在电脑上执行的动作与审核状态"],
    ] as const;
    const views = sections.map(([view, name, description]) => {
      const link = make("a", name);
      link.href = `#${view.id}`;
      const caption = make("small", description);
      caption.id = `${view.id}-view-description`;
      link.setAttribute("aria-label", name);
      link.setAttribute("aria-describedby", caption.id);
      link.append(caption);
      nav.append(link);
      return { view, link };
    });
    panel.append(nav, ...views.map(({ view }) => view));
    return {
      panel,
      show(anchor: string) {
        const selected = anchor === "catalog" ? "shared-capabilities" : anchor;
        const active = views.find(({ view }) => view.id === selected) ?? views[0];
        for (const entry of views) {
          entry.view.hidden = entry !== active;
          if (entry === active) {
            entry.link.setAttribute("aria-current", "page");
            startCollections(entry.view);
          } else entry.link.removeAttribute("aria-current");
        }
      },
    };
  }

  function gitLabAccount(value: unknown, hint: unknown, showOrigin = false) {
    const source =
      obj(value) && text(value.username)
        ? value
        : obj(hint) && text(hint.username)
          ? hint
          : undefined;
    if (!source) return "未关联";
    const account = make("div", `@${text(source.username)}`);
    if (showOrigin && text(source.origin)) {
      account.append(make("span", text(source.origin), "entry-key"));
    }
    return account;
  }
  type OpenAccountTasks = (account: Row, opener: HTMLButtonElement) => void;
  type OpenAccountAccess = (
    account: Row,
    opener: HTMLButtonElement,
    row: HTMLTableRowElement,
  ) => void;
  function accountTable(
    entries: Row[],
    openTasks?: OpenAccountTasks,
    openHits?: OpenAccountTasks,
    openAccess?: OpenAccountAccess,
  ) {
    const headings = ["ANPA 账号", "角色", "GitLab 账号", "最近活动（北京时间）", "操作"];
    const { wrap, body } = recordTable(headings, "用户与角色");
    for (const entry of entries) {
      const user = text(entry.username);
      const name = make("div", label(user));
      const source = accountSources.get(text(entry.source));
      if (source) name.append(make("span", source, "entry-key"));
      const actions = make("div", undefined, "row-actions");
      const button = make("button", "查看任务", "row-button");
      button.type = "button";
      button.setAttribute("aria-label", `查看 ${user} 的任务`);
      button.disabled = !user || !openTasks;
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-controls", drawer.id);
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("click", () => openTasks?.(entry, button));
      const hits = make("button", "命中明细", "row-button");
      hits.type = "button";
      hits.setAttribute("aria-label", `查看 ${user} 的命中条目`);
      hits.disabled = !user || !openHits;
      hits.setAttribute("aria-haspopup", "dialog");
      hits.setAttribute("aria-controls", drawer.id);
      hits.setAttribute("aria-expanded", "false");
      hits.addEventListener("click", () => openHits?.(entry, hits));
      const access = make("button", "宿主接入", "row-button");
      access.type = "button";
      access.setAttribute("aria-label", `展开 ${user} 的宿主接入`);
      access.disabled = !user || !openAccess;
      access.setAttribute("aria-expanded", "false");
      const row = body.insertRow();
      access.addEventListener("click", () => openAccess?.(entry, access, row));
      actions.append(button, hits, access);
      fillRow(row, headings, [
        name,
        roles.get(text(entry.role)) ?? "未知",
        gitLabAccount(entry.gitLab, entry.gitLabHint, true),
        recordTime(entry.lastCallAt, entry.day),
        actions,
      ]);
    }
    return wrap;
  }
  function accounts(
    sectionData: unknown,
    openTasks?: OpenAccountTasks,
    openHits?: OpenAccountTasks,
    openAccess?: OpenAccountAccess,
  ) {
    const panel = section("accounts", "用户与角色");
    const data = summary(sectionData);
    if (!data) panel.append(make("p", availability(sectionData), "muted"));
    else {
      const byRole = obj(data.byRole) ? data.byRole : {};
      panel.append(
        metrics([
          ["用户总数", counts(data.total)],
          ["管理员", counts(byRole.admin)],
          ["普通成员", counts(byRole.member)],
          ["统计汇总", counts(byRole.stats)],
        ]),
      );
      pager(
        panel,
        "users",
        replaceEntries((entries) => accountTable(entries, openTasks, openHits, openAccess)),
      );
    }
    return panel;
  }
  const apiCallCounters = ["调用", "成功", "失败", "限流"];
  function apiCallTime(entry: Row): Cell {
    const timestamp = beijingTime(entry.lastCallAt, true);
    if (timestamp !== "—" || !text(entry.day)) return timestamp;
    const historical = make("div", text(entry.day));
    historical.append(make("span", "仅留存日期", "entry-key"));
    return historical;
  }
  const apiCallValues = (entry: Row) => [
    counts(entry.calls),
    counts(entry.succeeded),
    counts(entry.failed),
    counts(entry.throttled),
  ];
  function apiCallerDetail(name: string, day: string) {
    const headings = ["ANPA 调用者", "GitLab 账号", "最近调用（北京时间）", ...apiCallCounters];
    const { wrap, body, grid } = recordTable(headings, "调用者统计");
    grid.classList.add("detail-table");
    const detail = make("div");
    const notice = make("div", undefined, "drawer-notice");
    const status = make("span", "", "muted small");
    status.setAttribute("role", "status");
    const retry = make("button", "重试", "row-button");
    retry.type = "button";
    retry.hidden = true;
    notice.append(status, retry);
    detail.append(notice, wrap);
    const load = readCollection(
      location.pathname,
      { section: "api-call-users", name, day },
      "rows",
      (entries, complete, error) => {
        notice.hidden = complete && !error && entries.length > 0;
        status.textContent =
          error || (!complete ? "正在读取调用者…" : entries.length ? "" : "暂无调用者记录");
        retry.hidden = !error;
        body.replaceChildren();
        for (const entry of entries) {
          fillRow(body.insertRow(), headings, [
            label(entry.username),
            gitLabAccount(entry.gitLab, entry.gitLabHint),
            apiCallTime(entry),
            ...apiCallValues(entry),
          ]);
        }
      },
      "调用者统计暂不可用。",
    );
    retry.addEventListener("click", load);
    return { detail, load };
  }

  function apiStats(sectionData: unknown) {
    const panel = section("usage", "API 调用统计");
    const calls = summary(sectionData);
    let start: (() => void) | undefined;
    if (calls) {
      if (calls.from && calls.through)
        panel.firstElementChild?.append(
          make("p", `${label(calls.from)} 至 ${label(calls.through)}`, "muted small"),
        );
      const outcomes = [calls.succeeded, calls.failed, calls.throttled].map(counts);
      const total = outcomes.every((value) => value !== "未知")
        ? String(outcomes.reduce((sum, value) => sum + BigInt(value), 0n))
        : "未知";
      panel.append(
        metrics([
          ["调用", total],
          ["成功", counts(calls.succeeded)],
          ["失败", counts(calls.failed)],
          ["限流", counts(calls.throttled)],
          ["日统计序列", counts(calls.dailySeries)],
        ]),
      );
      const range = calls.kind === "operation" ? "操作" : calls.kind === "all" ? "全部" : "未知";
      const source = calls.persistedOnly === true ? "已持久化记录" : "未知";
      panel.append(make("p", `业务账号 · ${range} · ${source}`, "muted small"));
      const headings = ["API 操作", "最近调用（北京时间）", ...apiCallCounters, "操作"];
      const { wrap, body } = recordTable(headings, "最近 7 天 API 操作");
      const detail = make("div");
      detail.append(wrap);
      panel.append(make("h3", "最近 7 天 API 操作", "task-heading"), detail);
      start = pageControl(
        detail,
        location.pathname,
        { section: "api-calls" },
        "rows",
        replaceRows(body, (entries) => {
          for (const entry of entries) {
            const name = text(entry.name);
            const day = text(entry.day);
            const cells = [label(name), apiCallTime(entry), ...apiCallValues(entry)];
            if (!name || !day) {
              fillRow(body.insertRow(), headings, [...cells, "—"]);
              continue;
            }
            const callers = apiCallerDetail(name, day);
            rowDetail(body, headings, cells, `${name} · ${day}`, callers.detail, callers.load);
          }
        }),
        "操作明细暂不可用，可查看上方汇总。",
      );
    } else panel.append(make("p", availability(sectionData), "muted"));
    return {
      panel,
      show() {
        const request = start;
        start = undefined;
        request?.();
      },
    };
  }

  const taskOutcomes = new Map<string, Status>([
    ["passed", ["通过", "good"]],
    ["failed", ["失败", "bad"]],
    ["completed", ["已完成", ""]],
  ]);
  const acceptanceStates = new Map<string, Status>([
    ["verified", ["验收通过", "good"]],
    ["failed", ["验收未通过", "bad"]],
    ["not_run", ["未验收", ""]],
  ]);
  function taskTable(target: HTMLElement, userKey: string) {
    const headings = ["任务内容", "执行账号", "执行结果", "完成时间（北京时间）", "操作"];
    const { wrap, body } = recordTable(headings, "任务明细");
    target.append(wrap);
    const renderEntries = replaceRows(body, (entries) => {
      for (const entry of entries) {
        const content = obj(entry.content) ? entry.content : {};
        const goal = text(content.goal);
        const title = goal || "未回传任务内容";
        const description = make("div", title);
        const task = `${label(entry.project)} / ${label(entry.task)}`;
        description.append(make("span", task, "entry-key"));
        const cells: Cell[] = [
          description,
          label(entry.owner),
          taskOutcomes.get(text(entry.outcome)) ?? ["未知", ""],
          beijingTime(entry.finished),
        ];
        if (!goal) {
          fillRow(body.insertRow(), headings, [...cells, "—"]);
          continue;
        }
        const operations = strings(content.actions);
        const acceptance = obj(content.acceptance) ? content.acceptance : {};
        const [state, tone] = acceptanceStates.get(text(acceptance.status)) ?? ["未知", ""];
        const detail = make("div", undefined, "run-detail");
        detail.append(make("p", task, "muted small"));
        const execution = make("section", undefined, "run-section");
        execution.append(
          make("h3", "执行动作"),
          operations.length ? list(operations, true) : make("p", "未回传执行动作", "muted"),
        );
        const result = make("section", undefined, "run-section");
        result.append(make("h3", "实际结果"), make("p", text(content.result) || "未回传执行结果"));
        const verification = make("section", undefined, "run-section");
        verification.append(make("h3", "验收依据"), make("span", state, `state ${tone}`));
        if (text(acceptance.evidence)) {
          verification.append(make("p", text(acceptance.evidence), "run-acceptance"));
        }
        detail.append(execution, result, verification);
        rowDetail(body, headings, cells, title, detail, undefined, "执行详情");
      }
    });
    return pageControl(
      target,
      location.pathname,
      { section: "task-runs", userKey },
      "entries",
      renderEntries,
      "任务明细暂不可用。",
    );
  }

  function taskStats(sectionData: unknown) {
    const panel = section("tasks", "任务统计");
    const header = panel.firstElementChild;
    const tasks = summary(sectionData);
    if (!tasks) {
      header?.append(make("p", availability(sectionData), "muted small"));
      return { panel, show() {}, openUser: undefined };
    }
    const from = new Date(text(tasks.from));
    const through = new Date(text(tasks.through));
    if (Number.isFinite(from.getTime()) && Number.isFinite(through.getTime()) && from <= through) {
      const date = new Intl.DateTimeFormat("zh-CN", {
        month: "long",
        day: "numeric",
        timeZone: "Asia/Shanghai",
      });
      header?.append(make("p", `${date.formatRange(from, through)} · 北京时间`, "muted small"));
    }
    if (tasks.collectionEnabled === false)
      header?.append(make("p", "任务回传已关闭", "state wait"));
    const amount = counts(tasks.costMicrosUsd);
    const micros =
      amount === "未知" || tasks.costCoveredRuns === "0" ? "" : amount.padStart(7, "0");
    const part = micros.slice(-6).replace(/0+$/u, "");
    const cost = micros ? `${micros.slice(0, -6)}${part ? `.${part}` : ""} 美元` : "无记录";
    panel.append(
      metrics([
        ["任务执行", counts(tasks.runs)],
        ["通过", counts(tasks.passed)],
        ["失败", counts(tasks.failed)],
        ["有成本记录", `${counts(tasks.costCoveredRuns)} / ${counts(tasks.runs)}`],
        ["已知成本", cost],
      ]),
    );
    const userList = make("div", undefined, "task-users");
    panel.append(make("h3", "按用户查看任务", "task-heading"), userList);
    const headings = [
      "GitLab 账号",
      "ANPA 账号",
      "最近完成（北京时间）",
      "任务数",
      "通过",
      "失败",
      "操作",
    ];
    const { wrap, body } = recordTable(headings, "按用户查看任务");
    userList.append(wrap);
    const taskOwner = (entry: Row, fallback: string) => {
      const gitUser = obj(entry.gitLab) && text(entry.gitLab.username);
      return gitUser ? `@${gitUser} 的任务` : `${fallback} 的任务`;
    };
    const start = pageControl(
      userList,
      location.pathname,
      { section: "task-users" },
      "entries",
      replaceRows(body, (entries) => {
        for (const entry of entries) {
          const userKey = text(entry.userKey);
          const users = strings(entry.users).join("、");
          if (!userKey || !users) continue;
          const detail = make("div");
          const readRuns = taskTable(detail, userKey);
          let requested = false;
          rowDetail(
            body,
            headings,
            [
              gitLabAccount(entry.gitLab, entry.gitLabHint),
              users,
              recordTime(entry.lastFinished),
              counts(entry.runs),
              counts(entry.passed),
              counts(entry.failed),
            ],
            taskOwner(entry, users),
            detail,
            () => {
              if (requested) return;
              requested = true;
              readRuns();
            },
            "查看任务",
          );
        }
      }),
      "按用户的任务明细暂不可用。",
    );
    function openUser(account: Row, button: HTMLButtonElement) {
      const username = text(account.username);
      if (!username) return;
      const detail = make("div");
      const status = make("span", "", "muted small");
      const notice = make("div", undefined, "drawer-notice");
      status.setAttribute("role", "status");
      const retry = make("button", "重试", "row-button");
      retry.type = "button";
      retry.hidden = true;
      notice.append(status, retry);
      detail.append(notice);
      const load = readCollection(
        location.pathname,
        { section: "task-users", username },
        "entries",
        (entries, complete, error) => {
          if (!complete) {
            status.textContent = error || "正在读取任务…";
            retry.hidden = !error;
            return;
          }
          const entry = entries[0];
          const userKey = entry && text(entry.userKey);
          if (userKey) {
            notice.remove();
            taskTable(detail, userKey)();
          } else {
            status.textContent = "暂无该账号的任务记录";
            retry.hidden = true;
          }
        },
        "按用户的任务明细暂不可用。",
      );
      retry.addEventListener("click", load);
      openDrawer(taskOwner(account, username), detail, button, load);
    }
    let loaded = false;
    return {
      panel,
      openUser,
      show() {
        if (loaded) return;
        loaded = true;
        start();
      },
    };
  }

  function usageControl(entry: Row): Cell {
    const uses = counts(entry.uses);
    if (!viewerAdmin || uses === "未知") return uses === "未知" ? "—" : uses;
    const button = make("button", counts(entry.uses), "row-button");
    button.type = "button";
    button.setAttribute("aria-label", `查看使用 ${counts(entry.uses)} 次的明细`);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", drawer.id);
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      openItemHits(entry, button);
    });
    return button;
  }

  function hitQuery(entry: Row, username?: string): Row | undefined {
    const scope = obj(entry.usageScope) ? entry.usageScope : undefined;
    if (scope && text(scope.kind) === "capability" && text(scope.capability))
      return {
        section: "item-hits",
        kind: "capability",
        capability: scope.capability,
        ...(username ? { username } : {}),
      };
    if (scope && (scope.kind === "plan" || scope.kind === "tool") && text(scope.name))
      return {
        section: "item-hits",
        kind: scope.kind,
        name: scope.name,
        ...(text(scope.version) ? { version: scope.version } : {}),
        ...(username ? { username } : {}),
      };
    if (entry.kind === "plan" || entry.kind === "tool")
      return {
        section: "item-hits",
        kind: entry.kind,
        name: entry.name,
        version: entry.version,
        ...(username ? { username } : {}),
      };
    return;
  }

  function openItemHits(entry: Row, opener: HTMLButtonElement, username?: string) {
    const query = hitQuery(entry, username);
    if (!query) return;
    const detail = make("div");
    const status = make("span", "", "muted small");
    const notice = make("div", undefined, "drawer-notice");
    status.setAttribute("role", "status");
    const retry = make("button", "重试", "row-button");
    retry.type = "button";
    retry.hidden = true;
    notice.append(status, retry);
    detail.append(notice);
    const headings = ["使用时间（北京时间）", "ANPA 账号", "GitLab 账号", "版本", "使用次数"];
    const { wrap, body } = recordTable(headings, "使用明细");
    const load = readCollection(
      location.pathname,
      query,
      "entries",
      (entries, complete, error) => {
        if (!complete) {
          status.textContent = error || "正在读取使用明细…";
          retry.hidden = !error;
          return;
        }
        notice.remove();
        body.replaceChildren();
        if (!entries.length) {
          status.textContent = "暂无使用明细";
          retry.hidden = true;
          detail.append(status);
          return;
        }
        for (const hit of entries) {
          fillRow(body.insertRow(), headings, [
            apiCallTime(hit),
            label(hit.username),
            gitLabAccount(hit.gitLab, hit.gitLabHint),
            hit.kind === "plan" ? "—" : label(hit.version),
            counts(hit.uses),
          ]);
        }
        detail.append(wrap);
      },
      "使用明细暂不可用。",
    );
    retry.addEventListener("click", load);
    openDrawer("调用者", detail, opener, load);
  }

  function openUserHits(account: Row, opener: HTMLButtonElement) {
    const username = text(account.username);
    if (!username) return;
    const detail = make("div");
    const status = make("span", "", "muted small");
    const notice = make("div", undefined, "drawer-notice");
    status.setAttribute("role", "status");
    const retry = make("button", "重试", "row-button");
    retry.type = "button";
    retry.hidden = true;
    notice.append(status, retry);
    detail.append(notice);
    const headings = ["最近使用（北京时间）", "类型", "条目", "版本", "使用次数"];
    const { wrap, body } = recordTable(headings, "命中条目");
    const load = readCollection(
      location.pathname,
      { section: "user-hits", username },
      "entries",
      (entries, complete, error) => {
        if (!complete) {
          status.textContent = error || "正在读取命中条目…";
          retry.hidden = !error;
          return;
        }
        notice.remove();
        body.replaceChildren();
        if (!entries.length) {
          status.textContent = "暂无该账号的命中条目";
          retry.hidden = true;
          detail.append(status);
          return;
        }
        for (const entry of entries) {
          const plan = entry.kind === "plan";
          const uses = make("button", counts(entry.uses), "row-button");
          uses.type = "button";
          uses.setAttribute("aria-label", `查看 ${label(entry.name)} 的使用明细`);
          uses.setAttribute("aria-haspopup", "dialog");
          uses.setAttribute("aria-controls", drawer.id);
          uses.setAttribute("aria-expanded", "false");
          uses.addEventListener("click", (event) => {
            event.stopPropagation();
            openItemHits(entry, uses, username);
          });
          fillRow(body.insertRow(), headings, [
            apiCallTime(entry),
            plan ? "CodePlan" : "工具",
            plan ? `${label(entry.name)}/${label(entry.version)}` : label(entry.name),
            plan ? "—" : label(entry.version),
            uses,
          ]);
        }
        detail.append(wrap);
      },
      "命中条目明细暂不可用。",
    );
    retry.addEventListener("click", load);
    openDrawer(`${username} 的命中条目`, detail, opener, load);
  }

  let expandedAccess:
    | {
        detail: HTMLTableRowElement;
        opener: HTMLButtonElement;
      }
    | undefined;
  const closeAccessExpand = () => {
    if (!expandedAccess) return;
    expandedAccess.detail.remove();
    expandedAccess.opener.setAttribute("aria-expanded", "false");
    expandedAccess = undefined;
  };
  const hostLinkRows = (links: unknown) => {
    const reported = new Map<string, Row>();
    for (const entry of rows(links)) {
      const host = text(entry.host);
      if (host) reported.set(host, entry);
    }
    const names = [...supportedHosts];
    for (const host of reported.keys()) if (!names.includes(host)) names.push(host);
    return names.map((host) => {
      const entry = reported.get(host);
      return {
        host,
        status: text(entry?.status) || "unreported",
        reportedAt: entry?.reportedAt ?? null,
      };
    });
  };
  const hostLinkState = (status: string): Cell => {
    const mapped = hostLinkStates.get(status);
    return mapped ? [mapped[0], mapped[1]] : label(status);
  };
  function openUserAccess(account: Row, opener: HTMLButtonElement, row: HTMLTableRowElement) {
    const username = text(account.username);
    if (!username) return;
    if (opener.getAttribute("aria-expanded") === "true") {
      closeAccessExpand();
      return;
    }
    closeAccessExpand();
    const detail = make("tr", undefined, "access-expand");
    const cell = make("td");
    cell.colSpan = 5;
    detail.append(cell);
    row.after(detail);
    opener.setAttribute("aria-expanded", "true");
    expandedAccess = { detail, opener };
    const status = make("span", "", "muted small");
    const notice = make("div", undefined, "drawer-notice");
    status.setAttribute("role", "status");
    const retry = make("button", "重试", "row-button");
    retry.type = "button";
    retry.hidden = true;
    notice.append(status, retry);
    cell.append(notice);
    const linkHeadings = ["宿主", "状态", "最近回传（北京时间）"];
    const links = recordTable(linkHeadings, `${username} 的宿主状态`);
    const load = async () => {
      if (!sessionTicket) return;
      status.textContent = "正在读取宿主接入…";
      retry.hidden = true;
      const controller = new AbortController();
      const abort = () => controller.abort();
      collectionRequests.signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, 15000);
      try {
        const response = await post(
          location.pathname,
          { ticket: sessionTicket },
          { section: "user-access", username },
          controller.signal,
        );
        if (collectionRequests.signal.aborted) return;
        if (endIfUnauthorized(response)) return;
        if (response.status === 404) {
          status.textContent = "宿主接入明细暂不可用。";
          retry.hidden = false;
          return;
        }
        if (!response.ok) throw new Error("unavailable");
        const payload: unknown = await response.json();
        if (!obj(payload)) throw new Error("invalid-response");
        notice.remove();
        links.body.replaceChildren();
        const diagnosis = make("p", "接入诊断 ", "muted small");
        diagnosis.append(
          payload.diagnosis === "linked"
            ? "已接入"
            : payload.diagnosis === "missing_report"
              ? "注册后尚未回传宿主"
              : payload.diagnosis === "unlinked"
                ? "已回传但尚未接入"
                : payload.linkStatus === "repairing"
                  ? "服务正在安排修复"
                  : "等待宿主回传",
        );
        for (const entry of hostLinkRows(payload.links)) {
          fillRow(links.body.insertRow(), linkHeadings, [
            label(entry.host),
            hostLinkState(entry.status),
            recordTime(entry.reportedAt),
          ]);
        }
        cell.replaceChildren(diagnosis, links.wrap);
      } catch {
        status.textContent = "宿主接入明细暂不可用。";
        retry.hidden = false;
        if (!notice.parentNode) cell.prepend(notice);
      } finally {
        clearTimeout(timer);
      }
    };
    retry.addEventListener("click", () => {
      void load();
    });
    void load();
  }

  function render(data: unknown) {
    const role = obj(data) && obj(data.account) ? text(data.account.role) : "";
    const admin = role === "admin";
    const visible = admin
      ? ["plans", "toolCandidates", "publishedTools", "desktopCapabilities"]
      : ["plans", "publishedTools", "desktopCapabilities"];
    if (
      !obj(data) ||
      typeof data.tenant !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,79}$/u.test(data.tenant) ||
      !["admin", "member", "stats"].includes(role) ||
      !visible.every((key) => {
        const item = data[key];
        return obj(item) && ["available", "disabled", "unavailable"].includes(text(item.status));
      })
    )
      throw new Error("invalid-response");
    viewerAdmin = admin;
    closeDrawer(false);
    closeAccessExpand();
    collectionRequests.abort();
    collectionRequests = new AbortController();
    const tasks = admin ? taskStats(data.tasks) : undefined;
    const calls = admin ? apiStats(data.apiCalls) : undefined;
    const catalog = toolCatalog(
      data.publishedTools,
      admin ? data.toolCandidates : undefined,
      data.desktopCapabilities,
    );
    const users = admin
      ? accounts(data.account, tasks?.openUser, openUserHits, openUserAccess)
      : undefined;
    const sections: [HTMLElement, string, readonly string[]][] = [
      [plans(data.plans), "CodePlan", ["inventory", "progress"]],
      [
        catalog.panel,
        "工具与能力",
        ["tools", "shared-capabilities", "desktop", "catalog", "candidates"],
      ],
    ];
    if (admin && calls && users && tasks) {
      sections.push(
        [calls.panel, "API 调用", []],
        [users, "用户", []],
        [tasks.panel, "任务统计", []],
      );
    }
    const nav = make("nav");
    nav.setAttribute("aria-label", "看板导航");
    const tabs = sections.map(([panel, title, aliases]) => {
      const link = make("a", title);
      link.href = `#${panel.id}`;
      nav.append(link);
      return { aliases: new Set<string>(aliases), href: panel.id, link, panel };
    });
    function activate(anchor: string) {
      const active = tabs.find(({ href, aliases }) => href === anchor || aliases.has(anchor));
      const activeId = active?.href ?? tabs[0]?.href ?? "";
      for (const { href, link, panel } of tabs) {
        panel.hidden = href !== activeId;
        if (href === activeId) {
          link.setAttribute("aria-current", "page");
          if (panel === catalog.panel) catalog.show(anchor);
          else startCollections(panel);
        } else link.removeAttribute("aria-current");
      }
      if (tasks && activeId === tasks.panel.id) tasks.show();
      if (calls && activeId === calls.panel.id) calls.show();
    }
    dashboard.replaceChildren(nav, ...tabs.map(({ panel }) => panel));
    handleLocation = () => {
      const anchor = location.hash.slice(1);
      activate(anchor);
      const tab = tabs.find(({ aliases }) => aliases.has(anchor));
      if (tab && tab.panel !== catalog.panel) document.getElementById(anchor)?.scrollIntoView();
    };
  }

  function status(value: string, error = false) {
    message.toggleAttribute("data-error", error);
    message.textContent = value;
  }
  function saveSession(ticket?: string) {
    try {
      if (ticket) sessionStorage.setItem(sessionKey, ticket);
      else sessionStorage.removeItem(sessionKey);
    } catch {
      // Storage may be disabled. The current page can still use its in-memory ticket.
    }
  }

  function reset(forgetSession = true) {
    closeDrawer(false);
    closeAccessExpand();
    pending?.abort();
    pending = undefined;
    collectionRequests.abort();
    collectionRequests = new AbortController();
    sessionTicket = undefined;
    if (forgetSession) saveSession();
    accountField.value = "";
    accountField.disabled = !forgetSession;
    enter.disabled = false;
    refresh.disabled = false;
    login.hidden = !forgetSession;
    dashboard.hidden = true;
    dashboard.replaceChildren();
    byId("session").hidden = true;
    handleLocation = () => {};
    status("");
  }

  async function load(authorization: DashboardLogin) {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    enter.disabled = true;
    refresh.disabled = true;
    const creating = "username" in authorization;
    status(creating ? "正在验证 ANPA 账号…" : sessionTicket ? "正在刷新…" : "正在恢复登录…");
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await post(
        location.pathname,
        authorization,
        creating ? { username: authorization.username } : {},
        controller.signal,
      );
      if (pending !== controller || endIfUnauthorized(response, !creating)) return;
      if (!response.ok) {
        if (!creating) reset();
        status(`看板请求失败（HTTP ${response.status}），请重试。`, true);
        return;
      }
      if (!response.headers.get("content-type")?.includes("application/json"))
        throw new Error("invalid-response");
      const ticket = creating
        ? response.headers.get("anpa-dashboard-session")
        : authorization.ticket;
      if (!isTicket(ticket)) throw new Error("invalid-response");
      const data: unknown = await response.json();
      if (pending !== controller) return;
      render(data);
      sessionTicket = ticket;
      if (creating) saveSession(ticket);
      login.hidden = true;
      dashboard.hidden = false;
      byId("session").hidden = false;
      handleLocation();
      status("");
    } catch (error) {
      if (pending !== controller) return;
      if (!creating) reset();
      status(
        error instanceof Error &&
          (error.message === "invalid-response" || error instanceof SyntaxError)
          ? "服务返回了无法识别的看板数据。"
          : "暂时无法连接 ANPA，请重试。",
        true,
      );
    } finally {
      window.clearTimeout(timeout);
      if (pending === controller) {
        pending = undefined;
        enter.disabled = false;
        refresh.disabled = false;
      }
    }
  }

  function showLogin() {
    login.hidden = false;
    accountField.disabled = false;
    enter.disabled = false;
  }
  function resume() {
    try {
      const ticket = sessionStorage.getItem(sessionKey);
      if (isTicket(ticket)) {
        login.hidden = true;
        void load({ ticket });
        return;
      }
      if (ticket) saveSession();
    } catch {
      // A browser that disables storage can still sign in from the form.
    }
    showLogin();
  }

  const safeLocation =
    location.protocol === "https:" ||
    (location.protocol === "http:" &&
      (["localhost", "[::1]"].includes(location.hostname) ||
        /^127(?:\.\d{1,3}){3}$/u.test(location.hostname)));
  if (window.isSecureContext && safeLocation) {
    byId("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const username = accountField.value.trim();
      accountField.value = "";
      if (!accountName.test(username)) {
        status("请输入有效的 ANPA 账号。", true);
        accountField.focus();
        return;
      }
      void load({ username });
    });
    refresh.addEventListener("click", () => {
      if (sessionTicket) void load({ ticket: sessionTicket });
    });
    logout.addEventListener("click", () => {
      reset();
      accountField.focus();
    });
    window.addEventListener("pagehide", () => reset(false));
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) resume();
    });
    window.addEventListener("hashchange", () => handleLocation());
    resume();
  } else status("请通过 HTTPS 或本机回环地址打开看板。", true);
}

const script = `(${dashboardClient.toString()})();`;
const assetRevision = createHash("sha256").update(styles).update(script).digest("hex").slice(0, 12);

const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ANPA 看板</title>
  <link rel="stylesheet" href="/v1/anpa/dashboard.css?v=${assetRevision}">
</head>
<body data-command="${packageCommand}">
  <div class="shell">
    <header class="bar">
      <h1>ANPA 看板</h1>
      <p id="message" class="message" role="status" aria-live="polite"></p>
      <div id="session" class="actions" hidden>
        <button id="refresh" type="button">刷新</button>
        <button id="logout" type="button">退出</button>
      </div>
    </header>
    <main>
    <div id="login" class="panel login" hidden>
      <h2>账号登录</h2>
      <form id="form" autocomplete="off">
        <label for="account">ANPA 账号</label>
        <input id="account" type="text" maxlength="80" autocomplete="username" autocapitalize="off" spellcheck="false" required disabled>
        <button id="enter" type="submit" disabled>打开看板</button>
      </form>
      <noscript><p>此看板需要启用 JavaScript。</p></noscript>
    </div>
    <div id="dashboard" hidden></div>
    </main>
  </div>
  <script src="/v1/anpa/dashboard.js?v=${assetRevision}" defer></script>
</body>
</html>`;

const sendAsset = (
  response: ServerResponse,
  type: string,
  body: string,
  extra: Record<string, string> = {},
) => {
  response.writeHead(200, {
    "content-type": type,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  response.end(body);
};

export function sendDashboardPage(response: ServerResponse) {
  sendAsset(response, "text/html; charset=utf-8", html, {
    "content-security-policy": policy,
  });
}

export function sendDashboardStyles(response: ServerResponse) {
  sendAsset(response, "text/css; charset=utf-8", styles);
}

export function sendDashboardScript(response: ServerResponse) {
  sendAsset(response, "text/javascript; charset=utf-8", script);
}
