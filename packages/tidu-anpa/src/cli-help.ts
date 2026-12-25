import { networkEntryOperation, sharedIndexOperation } from "./native/network.js";

type HelpEntry = {
  command: string;
  args?: string;
  alias?: string;
  description: string;
  shortcut?: { action: string; prefix?: string; cursorLength?: number };
  nativeOnly?: true;
};
type HelpTopic = { name: string; label: string; entries: readonly HelpEntry[] };

const management: readonly HelpEntry[] = [
  {
    command: "token",
    alias: "tok",
    description: "查看令牌来源和配置路径。服务端身份文件记录令牌摘要。",
  },
  {
    command: "permission",
    alias: "perm",
    description: "隐藏输入管理员令牌，再输入用户名和角色（member、stats、admin）。",
  },
  {
    command: "dashboard",
    alias: "dash",
    args: "[--all]",
    description:
      "查看 CodePlan、工具、能力、账号、API 调用和任务统计。加 --all 查看完整步骤、验收、工具调用与用户名单。网页入口为服务域名下的 /v1/anpa/dashboard。仅管理员可用。",
  },
  {
    command: "users",
    args: "[--ops]",
    description: "以表格查看业务用户和角色。加 --ops 单独查看服务器运维账号。仅管理员可用。",
  },
];

const helpEntry: HelpEntry = {
  command: "help",
  alias: "h",
  args: "[命令或分类]",
  description: "查看单条命令或分类的用法。使用 all 查看完整清单。",
};

const accountTopic: HelpTopic = {
  name: "account",
  label: "账号与管理",
  entries: [
    ...management,
    {
      command: "native register",
      description: "用 ANPA_TOKEN 中的注册凭据创建或查询账号，并开始宿主接入。",
    },
    {
      command: "native host-link",
      args: "[--watch]",
      description: "向服务回传本机宿主接入状态。服务要求修复时由本机继续接入。",
    },
    {
      command: "native agent",
      args: "[status|--ensure]",
      description: "运行用户端常驻服务。安装和接口调用会按节流检查并拉起该服务。",
    },
    { command: "native whoami", description: "查询当前账号和角色。" },
    {
      command: "native permissions",
      args: "<username> <member|stats|admin>",
      description: "用 ANPA_TOKEN 中的管理员令牌设置成员角色，适合脚本调用。",
    },
  ],
};

const topics: readonly HelpTopic[] = [
  accountTopic,
  {
    name: "host",
    label: "宿主接入与运行",
    entries: [
      {
        command: "native hosts",
        args: "[connect|observe|status] [host] [--save-token] [--observe-tools]",
        description: "查看或接入宿主。observe 安装用户级观察钩子，可单独执行。",
      },
      { command: "native detect", args: "[host]", description: "检测可接入的宿主。" },
      {
        command: "native enable",
        args: "<host> --confirm <code> [--presets <file>] [--verify <file>]",
        description: "按确认码启用宿主接入。",
      },
      {
        command: "native install",
        args: "<project> <task> [--host <host>] [--user] [--workspace <dir>] [--verify <file>] [--save-token] [--metrics] [--preview | --confirm <code>]",
        description: "预览或安装项目所需的宿主接入。",
      },
      {
        command: "native setup",
        args: "<capability-file> [registration-file] [--learn <reviewer>] [--cache on|off]",
        description: "配置本机能力和注册文件。",
      },
      { command: "native discover", args: "[--watch]", description: "发现可用的本机能力。" },
      { command: "native profiles", description: "列出命名宿主配置。" },
      {
        command: "native --profile",
        args: "<name> <action> [args]",
        description: "使用指定的宿主配置。",
      },
      {
        command: "native hooks",
        args: "<codex|claude|gemini|cursor> <workspace> <project> <task> [--output <file> [--confirm <code>]]",
        description: "预览或写入宿主钩子配置。",
      },
      {
        command: "native hook-status",
        args: "<host> <project> <task>",
        description: "查看当前工作区最近一次钩子回执。",
      },
      {
        command: "native hook-retry",
        args: "<host> <project> <task>",
        description: "重试最近一次中断的钩子。",
      },
      {
        command: "native hook-retry",
        args: "cursor <project> <task> --watch",
        description: "持续检查并恢复 Cursor 钩子。",
      },
      {
        command: "native observe-hook",
        args: "<host>",
        nativeOnly: true,
        description: "供宿主以标准输入传递已授权的观察事件。",
      },
      {
        command: "native host-hook",
        args: "<host> <workspace> <project> <task> <policy>",
        nativeOnly: true,
        description: "供宿主执行任务钩子。",
      },
      {
        command: "native codex-hook",
        args: "<workspace> <project> <task> <policy>",
        nativeOnly: true,
        description: "Codex 任务钩子的兼容入口。",
      },
      {
        command: "native codex-hooks",
        args: "<workspace> <project> <task> [--output <file> [--confirm <code>]]",
        nativeOnly: true,
        description: "Codex 钩子配置的兼容入口。",
      },
      {
        command: "native feedback-retry",
        args: "[--watch]",
        description: "重试待回传的验收反馈。",
      },
      {
        command: "native run",
        args: "[--index <file.anpa>] <project> <task> <goal> [-- <executable> [args]]",
        description: "运行任务，可指定本地执行程序。",
      },
      {
        command: "native preflight",
        args: "<project> <task> [--inputs <file>]",
        description: "检查任务的执行条件。",
      },
      {
        command: "native execute",
        args: "<project> <task> <policy-file> <input-file>",
        description: "按本地策略执行计划。两个文件路径均为绝对路径。",
      },
      {
        command: "native mcp",
        args: "[--managed] [--tools] [--desktop]",
        description: "启动 stdio MCP 服务。",
      },
      {
        command: "native mcp",
        args: "--http [--port <port>] [--managed] [--tools] [--desktop]",
        description: "启动 HTTP MCP 服务。",
      },
    ],
  },
  {
    name: "plan",
    label: "共享计划与验收",
    entries: [
      { command: "native entry", args: "[file.anpa]", description: "查看或导出共享入口。" },
      {
        command: `native ${networkEntryOperation}`,
        args: "[file.anpa]",
        description: "查看或导出租户能力入口。",
      },
      {
        command: `native ${sharedIndexOperation}`,
        alias: "plans",
        args: "[<project> <task>]",
        description: "查看当前账号可见的已发布共享计划。可传入下一页的项目和任务游标。",
      },
      {
        command: "native catalog",
        args: "[<project> <task>]",
        nativeOnly: true,
        description: "读取共享计划索引的兼容入口。",
      },
      {
        command: "plans show",
        args: "<project> <task>",
        shortcut: { action: "prepare", prefix: "--shared", cursorLength: 2 },
        description: "按项目和任务查看已发布 CodePlan，包括具体步骤和验收标准。",
      },
      { command: "native index", args: "[file.anpa]", description: "查看或导出本机计划索引。" },
      {
        command: "native resolve",
        args: "<file.anpa> <project> <task> [asset-id]",
        description: "按项目和任务从索引定位计划。",
      },
      {
        command: "native prepare",
        args: "[--shared] <project> <task>",
        description: "准备任务所需的计划和上下文。",
      },
      {
        command: "native history",
        args: "[<project> <task>] [--before <cursor>]",
        description: "维护者查看计划历史。",
      },
      {
        command: "native route",
        args: "<json-file>",
        description: "检查请求应走原宿主还是 ANPA。",
      },
      { command: "native observe", args: "<json-file>", description: "提交已授权的结构化观察。" },
      { command: "native candidate", args: "<id>", description: "查看计划候选。" },
      {
        command: "native replay",
        args: "<candidate-id> <project> <task> <goal> -- <executable> [args]",
        description: "用独立的本地执行程序复验候选计划。",
      },
      {
        command: "native browser-replay",
        args: "<policy> [--accept]",
        nativeOnly: true,
        description: "用已授权的本机浏览器复验排障候选。加 --accept 核对回放结果。",
      },
      { command: "native submit", args: "<json-file>", description: "提交任务结果。" },
      { command: "native finish", args: "<json-file>", description: "结束任务并提交验收结果。" },
      { command: "native review", args: "<json-file>", description: "提交计划审核结果。" },
      { command: "native release", args: "<json-file>", description: "提交计划发布请求。" },
      { command: "native feedback", args: "<json-file>", description: "提交验收反馈。" },
      {
        command: "native verify-policy",
        args: "<absolute-policy-file>",
        description: "检查自动验收策略。",
      },
      {
        command: "native verify-queue",
        args: "<absolute-policy-file> [--once]",
        description: "处理自动验收队列。",
      },
      {
        command: "native review-queue",
        args: "[--once]",
        description:
          "自动处理工具、能力和计划队列，按契约、证据、内容安全和现行计划记录决定。单条失败后继续后续项。",
      },
      {
        command: "native seal-evidence",
        args: "<absolute-input.json> <absolute-output.json>",
        description: "签署 CI 验收证据。",
      },
      {
        command: "native offline-sync",
        args: "<file.anpa> <tenant> <project> <task>",
        description: "同步离线计划快照。",
      },
      {
        command: "native offline-read",
        args: "<file.anpa> <tenant> <project> <task>",
        description: "读取离线计划快照。",
      },
      {
        command: "native remote-prepare",
        args: "<project> <task>",
        description: "按授权范围准备远程计划。",
      },
      {
        command: "native remote-execute",
        args: "<project> <task> <revision> <version> <absolute-input-file>",
        description: "按授权范围执行固定版本的计划。",
      },
    ],
  },
  {
    name: "tools",
    label: "共享工具与能力",
    entries: [
      {
        command: "native tool-list",
        alias: "tools",
        args: "[after]",
        description: "列出已发布且当前账号可见的工具。",
      },
      {
        command: "tools show",
        args: "<id> <version>",
        shortcut: { action: "tool-resolve", cursorLength: 1 },
        description: "查看指定版本的用途、输入和输出字段。",
      },
      {
        command: "tools call",
        args: "<id> <version> <inputs.json>",
        shortcut: { action: "tool-call", cursorLength: 1 },
        description: "调用指定版本的服务端工具。文件内容为输入字段组成的 JSON 对象。",
      },
      {
        command: "native tool-capabilities",
        alias: "caps",
        args: "[after]",
        description:
          '列出已发布的共享能力及契约。execution:"host" 由已授权的浏览器或桌面工具执行。',
      },
      {
        command: "caps --desktop",
        args: "[file.anpa]",
        description: "查看或导出团队桌面能力目录。",
        shortcut: { action: "capability-index" },
      },
      {
        command: "tools run",
        args: "<capability> <inputs.json>",
        shortcut: { action: "tool-dispatch", cursorLength: 1 },
        description:
          "按能力调用服务端工具。若返回 continue_in_host，在已授权的宿主继续。文件为输入字段组成的 JSON 对象。",
      },
      { command: "native tool-candidates", args: "[after]", description: "列出本人的工具候选。" },
      {
        command: "native tool-candidate",
        args: "<id> [member]",
        description: "查看单个工具候选。",
      },
      {
        command: "native tool-candidate-capture",
        args: "<json-file>",
        description: "提交已授权的工具候选。",
      },
      {
        command: "native tool-candidate-next",
        description: "以独立复核身份领取下一条待复核工具候选。服务默认自动领取。",
      },
      {
        command: "native tool-candidate-review",
        args: "<json-file>",
        description: "提交工具候选的审核结果。",
      },
      {
        command: "native tool-dispatch",
        args: "<json-file>",
        description: "使用包含 capability、inputs 的请求文件调用服务端能力。",
      },
      {
        command: "native tool-index",
        args: "[file.anpa] [--after <cursor>]",
        description: "查看或导出共享工具索引。",
      },
      {
        command: "native tool-resolve",
        args: "<id> <version> [file.anpa]",
        description: "定位指定版本的工具。",
      },
      {
        command: "native tool-call",
        args: "<json-file>",
        description: "使用包含 id、version、inputs 的请求文件调用指定版本。",
      },
      {
        command: "native tool-publish",
        args: "<id> <version>",
        description: "维护者发布指定版本的工具。",
      },
      {
        command: "native tool-retire",
        args: "<id> <version>",
        description: "维护者下架指定版本的工具。",
      },
      {
        command: "native capability-index",
        args: "[file.anpa]",
        description: "查看或导出团队桌面能力索引。",
      },
      { command: "native capability-import", description: "维护者导入已配置的桌面能力。" },
    ],
  },
  {
    name: "service",
    label: "服务、统计与维护",
    entries: [
      {
        command: "service",
        args: "<status|start|stop|restart>",
        description: "查询或控制已启用远程管理的服务。需要服务管理员令牌。",
      },
      { command: "serve", args: "[--port <port>]", description: "启动 ANPA 服务。" },
      { command: "native connect", description: "连接配置的 ANPA 服务。" },
      { command: "native ready", description: "查看 ANPA 服务是否就绪。" },
      { command: "native demo", description: "运行服务的演示检查。" },
      { command: "native queue-status", description: "维护者查看处理队列。" },
      { command: "native retry-policy", description: "查看服务的重试限制。" },
      {
        command: "native analytics",
        args: "<calls|tasks|users|storage|compare> [query.json]",
        description: "查看调用、任务、用户或存储统计。按用户查询需要管理员。",
      },
      { command: "native task-report", description: "维护者查看任务日报。" },
      {
        command: "native task-trace",
        args: "<trace-id>",
        description: "管理员查看完整任务明细，维护者查看脱敏明细。",
      },
      { command: "native cache", args: "[on|off]", description: "查看或调整本机缓存。" },
      {
        command: "native prune-cache",
        args: "[--days <days>] [--apply]",
        description: "预览或清理超过保留期的缓存。",
      },
      { command: "native migrate", description: "迁移服务数据结构。" },
      { command: "native work", args: "[--once]", description: "运行服务工作进程。" },
      { command: "native archive", description: "归档符合条件的历史数据。" },
    ],
  },
  {
    name: "compat",
    label: "团队任务兼容命令",
    entries: [
      { command: "connect", description: "连接使用 AI_NATIVE_URL 的兼容服务。" },
      { command: "run", args: "<goal> [request-id]", description: "请求执行团队任务。" },
      { command: "status", args: "<task-id>", description: "查看团队任务状态。" },
      { command: "resume", args: "<task-id>", description: "继续团队任务。" },
      {
        command: "plan",
        args: "<task-id> <planning-id> <summary> <instruction>",
        description: "提交后续执行计划。",
      },
      {
        command: "block",
        args: "<task-id> <planning-id> <summary>",
        description: "报告任务阻塞。",
      },
      {
        command: "report",
        args: "<task-id> <step-id> <pass|fail> <summary> [revision]",
        description: "提交团队任务步骤结果。",
      },
      {
        command: "verify",
        args: "<task-id> <revision> <pass|fail> <summary> [revision]",
        description: "提交团队任务验收结果。",
      },
      { command: "mcp", description: "启动兼容团队任务的 MCP 服务。" },
    ],
  },
];

const helpTargets = [helpEntry, ...topics.flatMap(({ entries }) => entries)];
const directCommand = (name: string) => name.replace(/^native /u, "");
const nativeCommands = new Set(
  helpTargets.flatMap(({ command, nativeOnly }) =>
    command.startsWith("native ") && !nativeOnly ? [directCommand(command)] : [],
  ),
);
const compatibilityCommands = new Set(
  topics.find(({ name }) => name === "compat")?.entries.map(({ command }) => command),
);

export const canonicalCliCommand = (command: string | undefined) => {
  const entry = command && helpTargets.find(({ alias }) => alias === command);
  return entry ? directCommand(entry.command) : command;
};
export const isNativeCliCommand = (command: string) => nativeCommands.has(command);
export const isCompatibilityCliCommand = (command: string) => compatibilityCommands.has(command);
export const cliShortcut = (command: string | undefined, args: string[]) => {
  const target = `${command} ${args[0]}`;
  return helpTargets.find((entry) => entry.command === target)?.shortcut;
};

export function renderCliHelp(program: string, target = "", columns = 80) {
  const wrapCommand = (command: string) => {
    const lines = [];
    let line = "  ";
    for (const word of command.split(" ")) {
      if (line.trim() && line.length + word.length + 1 > Math.max(40, columns)) {
        lines.push(line);
        line = "    ";
      }
      line += `${line.trim() ? " " : ""}${word}`;
    }
    return [...lines, line];
  };
  const format = ({ command, args, alias, description, nativeOnly }: HelpEntry) =>
    [
      ...wrapCommand(
        [program, nativeOnly ? command : directCommand(command), args].filter(Boolean).join(" "),
      ),
      ...(alias ? [`    短写  ${[program, alias, args].filter(Boolean).join(" ")}`] : []),
      `    ${description}`,
    ].join("\n");
  const formatTopic = ({ label, entries }: (typeof topics)[number]) =>
    `${label}\n\n${entries.map(format).join("\n\n")}`;
  const topic = topics.find(({ name }) => name === (target === "plans" ? "plan" : target));
  const entry = helpTargets.filter(({ command }) =>
    target.startsWith("native ")
      ? command === target
      : directCommand(command) === canonicalCliCommand(target) || command.startsWith(`${target} `),
  );
  const sections = [`Usage: ${program} <命令> [参数]`];
  if (topic) sections.push(formatTopic(topic));
  else if (target === "all" || target === "native") sections.push(...topics.map(formatTopic));
  else if (entry.length) sections.push(...entry.map(format));
  else if (target) throw new Error(`未找到该命令或分类。运行 ${program} help 查看可用项。`);
  else {
    const common = helpTargets.filter(({ command }) =>
      [
        "native ready",
        "service",
        "native hosts",
        "native entry",
        "native tool-list",
        `native ${sharedIndexOperation}`,
        "plans show",
        "tools show",
        "tools call",
        "tools run",
        "native tool-capabilities",
      ].includes(command),
    );
    sections.push(formatTopic(accountTopic));
    sections.push(`常用命令\n\n${common.map(format).join("\n\n")}`);
    sections.push(
      `更多帮助\n\n  ${program} help all\n    完整命令清单\n\n${format(helpEntry)}\n\n${topics.map(({ name, label }) => `  ${program} h ${name}\n    ${label}`).join("\n")}`,
    );
  }
  return `${sections.join("\n\n")}\n`;
}
