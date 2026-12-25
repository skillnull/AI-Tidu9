# ANPA 架构与使用

[English](./ANPA-EVOLUTION.EN.md) · [九门赛博提督](../README.md#tidu-anpa)

## 自我学习与进化

ANPA 从获授权的执行与验收证据中学习，形成可以独立复核和复用的业务能力。宿主继续选择模型，并在原权限范围内执行。

| 学到什么 | 如何形成和复用 |
| --- | --- |
| **CodePlan** | 把业务动作、适用场景、步骤、工具约束与验收条件写入候选。独立验收通过后可发布，后续任务固定命中的版本。低成本模型可按同一标准复用，确定性场景也可直接执行。 |
| **工具与能力** | 从已验收操作或授权示范提炼复用契约。普通只读工具复核通过后自动发布为本机执行工具，候选阶段进入已发布。例如，macOS 示范可以形成桌面动作候选，独立验证后在本机复用，也可经同意提交团队发布。 |

能力通过独立验收和授权反馈持续进化。命中已发布能力时按适用范围复用，确认回归时回滚或退役。候选进入队列后，由服务按契约、证据、内容安全和现行计划自动判断。公司流程平台沿用独立的兼容命令、API 和数据库。详见[自动审核](#自动审核)、[能力思维导图](./assets/anpa-capability-map.svg)、[HTTP API 参考](./ANPA-API.md)与[服务端部署](./ANPA-INSTALL.md)。

## 安装与试用

请根据环境选择<a href="./ANPA-INSTALL.md#a-直接从-npm-安装">直接从 npm 安装</a>或<a href="./ANPA-INSTALL.md#b-本地打包远程部署">本地打包、远程部署</a>。两套流程均独立于九门主包，分别说明安装、连接和验证。当前未配置公共远端测试站。

## 宿主接入

```bash
tidu-anpa native setup "$HOST_CAPABILITY_FILE" "$ANPA_REGISTRATION_FILE"
tidu-anpa native discover --watch
```

两个路径均须是绝对路径；第二个可省略。宿主或它的适配层在第一个路径发布能力文件，启用例子：`{"protocol":1,"enabled":true,"input":"mcp-stdio"}`。文件不存在或关闭时显示 `waiting`；之后打开自动发现，不重装。对接注册文件的宿主读取 ANPA 生成的描述，注册命令不带凭据。不会覆盖已有的其他配置；入口关闭后，受管 MCP 拒绝新请求。`registered` 表示描述已落盘，不代表宿主已经加载或运行它。

| 现有入口 | 用法 |
|---|---|
| 支持 MCP stdio | 手工注册 `tidu-anpa native mcp`，或由支持上述描述的宿主加载受管入口。实际调用 `anpa_prepare` 才能取到计划；按宿主要求重载。 |
| 接收文本的非交互 CLI | 声明 `input: "cli"`；用 `native run <项目> <任务类型> <目标>` 按配置注入任务。 |
| CLI 接收 JSON 标准输入 | 能力声明写 `stdin-json`；运行 `tidu-anpa native run <项目> <任务类型> <目标> -- <CLI绝对路径> [原参数]`。收到 `{goal, revision, version, plan}`；不传 ANPA 凭据，不改原模型参数。 |
| 自研应用 | 在任务开始时调用 `native prepare <项目> <任务类型>` 或 `POST /v1/anpa/sync`，在任务内固定返回的 `prepared`。`version: null` 代表未应用。旧 `/prepare` 只读个人计划。 |
| 支持 MCP 的桌面宿主 | 在宿主中注册一次启用 `--desktop` 的 ANPA 提供者。在新对话中核对[三个桌面工具](./ANPA-API.md#mcp-桌面工具)是否可用。 |
| 允许加载 Cordis 插件的 DSH 宿主 | [注册桌面插件](./ANPA-INSTALL.md#注册-dsh-桌面插件)连接同机 MCP HTTP 服务。由同一主会话读取快照并操作目标应用。 |
| 无入口或只有日志 | 手工取任务卡或提交已授权的结构化证据；不截取请求、扫描凭据或自动接管。 |

### 失败后如何交还宿主

ANPA 无法完成请求、授权不足或用户拒绝时，已接入的宿主接回控制权，可继续对话和其他获准工作。停止被拒动作，不能换工具绕过授权。若一次动作可能已经执行，先核对真实状态，禁止自动重放。新请求重新检查权限和可用性。未接入的宿主不会因部署了 ANPA 而自动获得这项行为。

| 入口 | 失败时的行为 |
| --- | --- |
| `native route` 或 `routeWithHostFallback` | 接入层读取[宿主路由决策](./ANPA-API.md#宿主自动路由)。拒绝、限流或输入冲突时交还宿主，不重试。服务不可用时，只有已知本地工具可用才建议 `use_local`。 |
| 普通 `native run` | 取上下文、绑定适配器或预先解析工具失败时，用原目标启动已获准的宿主，不传 ANPA 上下文和凭据，不扩大授权，也不回传本次结果。 |
| 显式执行或强制验收 | 指定 `--inputs`、`--index`、`--language`、回放、离线验签或强制验收时保留原检查及退出状态。指定 `--inputs` 却未执行计划时，不启动原任务。`native run` 在标准错误输出提供 `hostFallback`，供上层宿主继续对话。 |
| MCP 与原生钩子 | MCP 工具错误保留 `isError:true`，需授权或拒绝时保留 `execution.status`。宿主读取 `hostFallback` 继续处理，不能把失败计为成功。钩子出错不应阻断正常宿主交互。 |
| 直连 HTTP、显式工具和管理命令 | 保留状态码或调用错误。直接接入的客户端负责超时、交还控制权和防止重复执行。 |

### 通用 CLI：配置一次，统一运行

**已支持的 CLI 无需手写配置。** ANPA 在 `PATH` 的绝对目录中识别 `codex`、`claude`、`gemini` 和 `cursor-agent`，只检查可执行文件，不启动宿主、不读取凭据，也不写入配置。可用 `native detect codex` 只扫描指定预设。

```bash
tidu-anpa native detect
tidu-anpa native enable codex --confirm '<从 codex 预览复制 confirmation>'
tidu-anpa native run sample compatibility '验证兼容性'
```

先核对预览中的启动路径、参数、输入方式和写入位置。确认码与本次预览绑定；可执行文件或配置位置变化后需要重新预览。启用只创建 ANPA 的 `host.json`，不覆盖已有配置，也不改宿主设置、不添加工具授权、验收器或回传配置。已有配置或要接入多个宿主时，为每个宿主选择不同的 `ANPA_CONFIG_DIR`，扫描、启用和运行时使用同一目录。

**其他宿主仍可手工接入。** 未知 CLI、Shell 别名和未出现在 `PATH` 中的程序不会自动识别。

**多个宿主与自定义预设。** 用 `native --profile <名称> detect …`、`enable …`、`run …` 选择命名配置；`native profiles` 列出命名配置，原默认配置不变。扫描和启用都可传 `--presets /absolute/presets.json`，格式如 `{"presets":[{"id":"my-cli","command":"my-cli","delivery":"argv","args":["-p","{prompt}"]}]}`。只读取明确指定的可信本地文件，不从仓库寻找预设，不覆盖内置名称。Windows 只扫描 `.exe`，不执行 `.cmd`。也可对单个宿主加 `--verify /absolute/verify.json`，使用下方 `cli.verify` 结构；扫描和启用都传同一文件，核对作用域和回传设置后再确认。

在本机可信目录准备能力文件，不使用目标项目或模型生成的配置。以下是文件输入示例：

```json
{
  "protocol": 1,
  "enabled": true,
  "input": "cli",
  "tools": ["project.inspect"],
  "cli": {
    "executable": "/absolute/host-cli",
    "args": ["run", "--prompt-file", "{promptFile}"],
    "delivery": "file",
    "verify": {
      "project": "sample",
      "task": "compatibility",
      "executable": "/absolute/verify-task",
      "report": "none"
    }
  }
}
```

```bash
tidu-anpa native setup /absolute/host-capability.json
tidu-anpa native run sample compatibility '验证兼容性'
```

- `cli.args` 取决于宿主公开的非交互命令，不需要为每个宿主写 TypeScript。`argv` 用独立参数 `{prompt}`（最多 24 KiB，可能出现在进程列表）；`stdin` 不写占位符；`file` 用独立参数 `{promptFile}`，任务结束后清理临时文件。不要把占位符用作 shell 脚本。不同宿主可使用不同 `ANPA_CONFIG_DIR`。原 `stdin-json` 入口仍用 `-- <绝对可执行路径> [参数]`。
- ANPA 自动同步并固定本次计划。没有匹配计划时保持原宿主流程。普通任务准备失败时按[宿主回退规则](#失败后如何交还宿主)继续。要让 ANPA 执行结构化步骤，给 `native run` 加 `--inputs <JSON绝对路径>`。显式执行时，权限不足或未确认会停止该动作。CLI 和 MCP 共用 `execution` 授权配置，宿主仍管理自己的工具权限。
- `cli.verify` 可省略。验证器只在匹配的项目、任务中运行，须使用独立的可信可执行入口。它从 stdin 读 `{project,task,eventId,version,revision,exitCode,workspace}`，向 stdout 返回 JSON `{eventId,outcome,evidenceRef}`。`workspace` 是本机工作目录，不会上传；`outcome` 为 `passed` 或 `failed`，`evidenceRef` 指向可核验记录。验证器可查询已授权的 CI 证据。仅凭宿主退出码或日志不算通过。验收与回传状态另写到 stderr，不改变宿主退出码。
- `report` 默认 `none`，只本地验收。可信配置选 `shared` 后才回传当前作用域的成功或失败证据；回退到 `@common` 时不跨作用域自动共享。要提议新计划，验证器还须返回 `sourceRef`、逐项 `evidence` 以及 `observation` 或 `visiblePlan`。提案按契约、证据和现行计划自动判断；正文或效果与现行计划相同且没有优化时不重复提案，有优化时进入版本更新。选 `personal` 并在 `setup` 加 `--learn <reviewer>` 可提交个人提案。不要回传原始日志、源码或内部推理。
- 同一次 `setup` 可附第二个绝对路径生成 MCP 描述文件，`discover` 会显示 `mcp` 注册状态；不会写入第三方应用配置。要保留宿主原生入口，可从启动钩子调用 `anpa_prepare`、`anpa_preflight`，结束钩子调用 `anpa_finish`。非 MCP 钩子可用 `native prepare`、`native preflight`、`native finish`。没有可调用 CLI、MCP 或生命周期钩子的宿主不能自动接入。
- 预检返回 `version`、`revision` 和 `execution`。`authorization_required` 附原因及项目、任务、版本、工具清单；`authorized` 只表示当前本地授权范围匹配。预检不执行、不授权。MCP 可传已固定的 `version`、`revision` 来检查变化；远端执行范围仍由 `anpa_prepare` 和 `remote-prepare` 判断。

### CLI 原生钩子

在 POSIX 工作区运行 `tidu-anpa native install sample compatibility`。安装器从 `PATH` 检测所有内置支持的 CLI，显示目标文件、缺失宿主和激活要求，一次确认后写入。`--workspace <目录>` 可指定其他工作区；已有目标文件或重定向目录会跳过，不覆盖。非交互环境默认只预览，可用相同参数加 `--confirm <confirmation>` 应用。

`--verify <文件>` 绑定同范围的独立验证器；仅 `report: "shared"` 允许回传。默认从宿主继承 `ANPA_TOKEN`。安装时加 `--save-token` 可将凭据保存在本机私有配置中，绑定到预览中的服务地址，不写入工作区或安装输出。

按宿主要求完成首次信任（如 Codex 的 `/hooks`），以后从该工作区直接启动原 CLI，不必运行 `native run`。`native detect`、`native hooks <host>` 和 `codex-hooks` 保留为高级入口。

| `host` | 工作区配置文件 | 取计划 / 验收触发 |
| --- | --- | --- |
| `codex` | `.codex/hooks.json` | `UserPromptSubmit` / `Stop`，按轮次 ID 对应 |
| `claude` | `.claude/settings.local.json` 或 `.claude/settings.json` | `UserPromptSubmit` / `Stop`，同一会话只关联一个未完成的请求；重叠或结果不明确时不回传 |
| `gemini` | `.gemini/settings.json` | `BeforeAgent` / `AfterAgent`，用会话和带密钥的提示摘要对应；不保存提示原文 |
| `cursor` | `.cursor/hooks.json` | 桌面端用 `beforeSubmitPrompt` / `stop` 按生成 ID 对应；`sessionStart` 提供初始上下文，兼容只发送会话事件的旧入口 |

钩子只在指定工作目录生效。受信宿主接入层应在业务轮次启动事件提供 `anpaTask: {project, task, target?, resources?}`，其中范围须匹配安装时授权的项目、任务，并提供本轮已确认的对象或资源引用。无激活的普通轮次直接返回，不取计划、不验收或学习。缺少唯一轮次 ID 的宿主需要在完成事件重复同一激活。单独安装钩子不会自动形成激活；没有结构化钩子接入的宿主可用显式的 `native run` 执行业务任务。

**Cursor 静默验收。** 正常结束后自动验收，通过时不发聊天消息。要在断线或进程中断后自动补验，在原工作区用与钩子相同的服务地址、配置和凭据启动下面的命令，交给本地服务管理器常驻运行。安装钩子不会自动启动这个进程。

```bash
tidu-anpa native --profile <名称> hook-retry cursor <项目> <任务> --watch
```

后台每分钟检查已完成的任务。默认最多补验 **5 次**，不含首次验收。管理员可在 ANPA 服务上设置 `ANPA_RETRY_LIMIT`（0–20，0 表示不自动补验）并重启 API。客户端在补验前查询 `POST /v1/anpa/retry-policy`，无需重装或修改 Cursor 配置；服务暂时不可达时沿用该回执最近收到的配置，无配置才用 5 次。可用 `tidu-anpa native retry-policy` 查询服务当前值。

次数用尽后回执标记为 `failed`，不再自动执行。macOS 图形会话下，后台进程会弹出一次带「重试」按钮的提示。点击只补验一次，不会重新开启自动循环；没有图形会话时可手动补验。补验窗口从任务开始算起，为 24 小时。超期的本地任务状态会释放容量，即使令牌或策略已变更。已保存验收结果时，只补报或补交提案，不重新验收、不重跑原任务。业务验收明确不通过不会自动重试。

**Cursor 聊天内查看和补验。** 单独发送 `ANPA 状态` 查看最新回执，单独发送 `ANPA 补验` 手动补验。结果显示在输入框旁的本地钩子提示中，不发给模型。Cursor 的 `stop` 不支持自动插入状态消息。

更新已有 Cursor 配置时，用 `native hooks cursor` 的 `--output` 指向另一个目录下的 `hooks.json`，预览并确认生成配置和本地启动脚本，再把 ANPA 条目合并到原配置。文件不会被自动覆盖。

**宿主自动学习（默认开启）。** 验证器配置使用 `"report":"shared"` 时默认学习，显式 `"learn":false` 可关闭。管理员为该项目和任务配置下文的独立发布验证器。任务通过后，本地验证器须返回 `consent: true`、`sourceRef`、逐项 `evidence`，以及 `observation` 或 `visiblePlan`。MCP 和 HTTP 任务回传在完成且摘要含实际步骤时，由服务自动提炼候选。未跑验收的完成摘要也会提炼。ANPA 不读取或上传聊天、原始日志或源码。相同计划不重复提案；回退到 `@common` 时不跨范围提交。`queued` 表示候选进入学习队列，不表示已发布。没有独立验收策略时，服务按契约、证据和现行计划自动判断并发布。

原生钩子给独立验证器传 `exitCode: null`，不把停止当作成功。其他宿主可走 `native run` 或 `anpa_finish` 提交学习证据，`native run` 不重复触发 ANPA 钩子。

**查看和补验。** 在原工作区运行 `tidu-anpa native --profile <名称> hook-status <宿主> <项目> <任务>` 查看最新回执。状态为 `retry_pending`，或 Cursor 显示 `failed` 且原因为 `retry_exhausted` 时，可用相同参数执行 `hook-retry`。未使用命名配置时省略 `--profile`。

**断线重试。** 共享验证器可显式配置 `"retry":true`。队列按本地配置、服务、账户和验收策略隔离，入队前清理超过 7 天的记录；不存令牌、对话或原始日志。恢复连接后运行 `tidu-anpa native --profile <名称> feedback-retry`，或加 `--watch` 每分钟检查。显式传入的 `ANPA_TOKEN` 优先。未传入时，命令从所选配置读取 `--save-token` 为当前服务地址保存的令牌。认证失败或服务不可用时，本轮停止发送并保留待发送项。`--watch` 会继续检查。同一账户换令牌后可继续重试；升级前的记录缺少账户标识，只能用原令牌安全重试，无法匹配时计为 `legacyUnmatched`。服务按事件去重，不重跑任务或重提学习提案。

## `.anpa`：统一能力网络

安装包提供通用接入、MCP 与 DSH 插件、本机执行驱动和兼容入口，不包含具体业务适配器或租户发布记录。部署方在服务器上发布已验证的版本。成员用 `tidu-anpa native network-entry [file.anpa]` 请求当前租户的网络入口，可将结果保存为 `.anpa` 文件。入口只列以下三类目录中已启用的操作。各目录按身份独立授权。[网络入口字段](./ANPA-API.md#能力网络入口)

| 目录 | 读取命令 | 内容 |
| --- | --- | --- |
| 共享计划 | `native shared-index` | 项目、任务类型和已发布的 CodePlan 分片。 |
| 共享工具 | `native tool-index [file.anpa]` | 当前成员可见的版本和输入输出契约，沿用 v1 分页格式。 |
| 团队桌面能力 | `native capability-index [file.anpa]` | 已发布且未退役的动作和版本，供成员核对。 |

工具和桌面能力索引只提供带摘要的元数据，不包含可执行内容、部署路径、本机权限或私有证据。导出文件不能授予调用权限。每次使用时仍须核对当前授权。

**兼容已有计划入口。** 打包时生成的 `dist/entry.anpa` 只描述如何发现共享计划。可用 `native entry` 离线查看、用 `native entry ./entry.anpa` 导出，或通过 `GET /v1/anpa/entry.anpa` 下载。客户端凭当前成员身份在线读取计划分片。

```text
entry.anpa（公共共享入口，kind: entry）
└─ 共享计划索引（鉴权后获取，含租户、分片规则、分页发现入口和摘要）
   └─ 能力 task → 项目 project（两个 SHA-256 路由键）
      └─ 在线快照 → 已发布版本与分片关系图
         ├─ mysql：不可变 CodePlan 版本    ├─ host：已授权的工具
         └─ file / blob：留在原处的本地文件或服务端文件
```

`native shared-index` 对应 `POST /v1/anpa/shared-index`，按租户分页列出已发布的共享计划。首次发布前会返回空的 `entries`。下一页传上次返回的 `next.project` 和 `next.task`。个人候选、原始证据、凭据及旧个人计划不会进入共享索引。发布历史用 `native history` 查询，任务明细用 `native task-trace <trace-id>` 查询。

兼容入口文件固定大小。每个分片对应一个项目和能力，沿用 v1 的 `roots`、`nodes` 和 `sha256`。摘要校验文件完整性，服务端负责鉴权和访问控制。

```bash
tidu-anpa native entry ./entry.anpa
tidu-anpa native shared-index
tidu-anpa native prepare sample compatibility
tidu-anpa native run sample compatibility '验证兼容性' -- "$HOST_CLI"
```

**发布或回滚后**，CLI 和 MCP 下一次调用在线读取并校验远端快照，沿用同一个 `entry.anpa`。运行中的任务继续使用已固定版本。同步失败时停止读取。在线同步默认把共享计划索引、分片和计划留在内存中。需要保存租户索引根时，可以运行 `tidu-anpa native shared-index | jq '.index' > shared-index.anpa`。为兼容已安装的客户端，旧命令 `native catalog` 和旧路径 `POST /v1/anpa/catalog` 仍返回原来的 `catalog` 字段。

`native resolve <索引文件> <项目> <能力> [附件 ID]` 接受兼容的 `entry.anpa` 或已导出的共享计划索引。`network-entry` 用于发现目录，不能直接代替计划索引。命令从在线服务解析目标计划，只有提供附件 ID 才读取附件，执行由宿主管理。`file` 相对索引文件目录，`blob` 位于服务端 `ANPA_BLOB_DIR/<租户>/<计划所有者>/<SHA-256>`。文件上限为 1 MiB，禁止路径穿越、符号链接和摘要不符。发布前确认计划及附件可供同租户读取，按租户权限保管导出的索引。

**默认开启，自动轮转**：CLI 和 MCP 公用 `<ANPA_CONFIG_DIR>/diagnostics/current.anpa`。成功同步后原子覆盖，只保留最后一次完成写入的元数据（最多 1 KiB：路由、代次、版本序号和摘要）。并发任务仍用各自固定的版本。旧数字槽位、超过一天的遗留临时文件自动清理；检测到旧 `network/` 布局时，随同步按日清理可识别的历史记录。缓存不存计划正文或分片，不能离线执行。手动导出和远端历史不受影响。

首次安装后可用 `tidu-anpa native setup "$HOST_CAPABILITY_FILE" --cache off`，也可不绑定宿主，独立运行 `tidu-anpa native cache off`。以后用 `tidu-anpa native cache on` 恢复，不需要重装；省略参数可查询。优先级：环境变量 `ANPA_CACHE=on|off` > 本机配置 > 内部包默认值 > 开启。旧值 `ANPA_CACHE=diagnostic` 仍等同于 `on`。持久关闭会移除当前诊断记录；仅用环境变量关闭不会主动删除已有文件。

**敏感范围**：在服务端设 `ANPA_SERVER_ONLY_FILE` 为受管 JSON 文件的绝对路径，例如 `{"demo":[{"project":"sample","task":"compatibility"}]}`。这些范围不会出现在对应租户的目录或个人导出中，普通客户端也不能通过同步、旧查询或附件接口下载；独立验证器仍按范围授权访问。部署时用原子替换更新文件。该规则不会追回此前已下发的副本。

**在线响应签名**：服务端可用 `ANPA_SIGNING_KEY_FILE` 加载 Ed25519 PEM 私钥，CLI、MCP 和验证进程用 `ANPA_VERIFY_KEY_FILE` 指向可信渠道下发的 PEM 公钥。两者都使用绝对路径。配置公钥后，业务接口的成功响应必须通过验签才会解析；签名绑定路径、状态码、单次随机数和原始正文。签名不替代 HTTPS、授权或独立业务验收，也不是导出文件签名。

本地磁盘写入失败时，当前调用仍使用已通过校验的远端快照，并在标准错误输出提示；远端读取或校验失败时停止该计划，原宿主按[接入规则](#失败后如何交还宿主)继续处理。

## 不调用模型，直接执行已发布计划

### 敏感计划只在服务端执行

同时设置 `ANPA_REMOTE_EXECUTION_FILE` 为服务端受管 JSON 的绝对路径。未配置、非指定成员、未标为敏感或没有已发布共享版本时，一律拒绝。配置示例：

```json
{"demo":[{"project":"sample","task":"compatibility","readOnly":true,"members":["member"],"executable":"/absolute/read-only-adapter","tools":["project.inspect"],"inputs":["fixture"],"outputs":["result"]}]}
```

CLI 用 `native remote-prepare <项目> <任务>` 获取版本和修订号，再用 `native remote-execute <项目> <任务> <修订号> <版本> <输入JSON绝对路径>`。MCP 的 `anpa_prepare` 返回 `executionLocation: remote` 时，宿主将它和 `version`、`revision`、`executionInputs` 一起传给 `anpa_execute`。两条路径都不接收计划正文；发布指针变更时拒绝旧请求，已经启动的调用仍执行固定版本。只返回配置允许的输出字段；部署方必须审核字段值、用只读凭据和隔离运行环境约束适配器。`readOnly` 是启用声明，不是操作系统沙箱。

### 普通计划由本地适配器执行

```text
日常任务 → 宿主同步共享 .anpa 并固定版本
         ├─ 已授权且匹配 → ANPA 自动执行，宿主接收结果
         ├─ 需授权 → 宿主提示，获准前不执行
         └─ 未匹配或只能提供指导 → 保留原模型工作流
```

在现有宿主能力文件加入 `"execution":[{"project":"sample","task":"compatibility","policy":"/absolute/policy.json","approval":"allow"}]`。该文件由本机可信宿主管理，不接收模型或远端提供的权限。宿主在正常 CLI 入口自动加 `--inputs /absolute/input.json`，执行回执随上下文传给宿主；宿主不要重复执行已完成的步骤。改用 `"approval":"prompt"` 时，有终端的 CLI 会展示项目、任务、版本和工具，请求本次授权。显式执行时，缺少授权或工具超范围会返回 `authorization_required`，用户拒绝则返回 `authorization_denied`。两者退出码均为 3。CLI 停止此次执行，并在标准错误输出写入 `hostFallback`。上层宿主可继续对话，不能重试已拒绝的动作。MCP 在 `anpa_prepare` 之后由宿主自动调用 `anpa_execute`，传回 `version` 和 `executionInputs`；未授权时返回 `execution.status: authorization_required` 和请求范围，宿主负责展示并通过本地可信设置授权。单独注册 MCP 不等于宿主支持弹窗或自动调度。共享更新在下一次准备任务时读取，不需要手动导出。

运行 `tidu-anpa native execute <项目> <任务> <本地策略绝对路径> <输入JSON绝对路径>`。策略示例：`{"project":"sample","task":"compatibility","executable":"/absolute/tool-adapter","tools":["project.inspect"]}`。适配器从 stdin 读取 `{runId,version,step,tool,inputs}`，stdout 只返回计划声明的输出字段。ANPA 固定版本，执行前核对整个步骤的工具白名单和字段依赖，只接受每步都有工具和输出的直线计划；有自由文本决策或附件时拒绝，不静默跳过。每步超时 10 秒，输入输出和累计状态有 32 KiB 限额；失败停止且不自动重试，已发生的外部效果不自动撤销。适配器须自行执行权限检查、限流和业务幂等；子进程不是沙箱。`executed` 表示步骤完成，不代表通过独立业务验收，也不自动发布或学习。

## 自动审核

服务默认自动领取待审的工具候选、团队能力和未走验收器的 CodePlan，并按固定标准记录通过或拒绝。审核只判断内容、契约、证据和现行计划，不按提交人或复核人身份放行。身份文件中的 `reviewer`、`maintainer` 和 `verifier` 仍用于领取队列、发布和独立回放，决定本身由服务写入。

### 原理

- 提交人不能审核自己的候选。
- 缺少证据、契约不完整或状态不对时拒绝。
- 含密钥、令牌、密码、证书、个人路径或个人身份信息时拒绝。
- 含未授权访问、凭据窃取、数据破坏、绕过门禁或恶意软件内容时拒绝。
- 步骤只是复述适用条件、没有可执行内容的计划拒绝。
- 全部检查通过记为 `approved`。任一失败记为 `rejected` 并保留原因。缺少证据时不把候选标成已完成。
- 单条处理失败只跳过该项，后续候选继续。

### 流程

1. 获准观察或示范生成候选，进入对应队列。
2. `serve` 启动后立即处理一轮。候选入队或审核决定写入后马上再处理。队列清空后每 15 秒兜底巡检一次。设置 `ANPA_AUTO_REVIEW=off` 可关闭服务内循环。
3. 服务用同租户独立 `reviewer` 身份依次处理工具候选、团队能力和非验收器计划。
4. 同租户 `verifier` 覆盖全部项目和任务，包括 `@common`。服务内循环自动领取验收作业，按契约和证据写入结论并发布。
5. 团队能力和普通只读工具审核通过后，由独立 `maintainer` 身份自动发布。
6. 服务外可用 `tidu-anpa native review-queue` 继续同一套判断。`--once` 只处理一轮。

### 工具候选

- 状态须为待审。
- 操作名和能力名合法。
- 字段类型须为可核验、可执行的声明：基础类型、联合，或带 `type`、`items`、`properties`、`required`、`additionalProperties`、`enum`、`nullable` 的声明，嵌套不超过 4 层。
- 至少有一个输出字段。
- `targetInput` 须能接受字符串。`resourcesInput` 须能接受数组。
- 须有 `eventId` 和 `evidenceRef`。
- 桌面候选的检查结果须包含非空的应用和动作，且落在当前策略内。可写候选须能对应到已观察动作。

### 团队能力

- 只接受 `desktop.control`。
- 版本合法，动作 1 至 12 个，且为 `AX*` 名称。
- `proof` 为 64 位十六进制摘要。
- 审核证据引用不得等于 `proof`。
- 每项动作须有验证证据。
- 同一租户、版本和动作不得重复绑定。

### CodePlan

配置了验收器时：基线过期拒绝；缺少策略阻断；策略不匹配拒绝；回放、对照和命名检查须全部通过；不能删除现行验收项。

未配置验收器时：结构合法；步骤具体；若提供证据，须覆盖全部验收项；工具不超过 12 个；不含密钥、个人路径或不允许内容。

同一项目任务已有现行计划时：规范化正文完全相同，或效果相同且没有优化，不新增，保留现行版本。保留现行验收，并缩短步骤、减少工具、加强验收、收紧适用条件或写清约束时，进入版本更新。没有现行计划时，合法新计划可以进入。新计划不能变成第二条现行记录。

接口字段和队列入口见 [HTTP API 参考](./ANPA-API.md#自动审核)。

## 工具与能力的自我学习

从获准操作或示范提炼能力候选，记录契约及验证证据，再由服务自动审核和验收。不同能力在复用时遵守各自的部署和授权条件。

### 从已验收流程沉淀工具

1. **提取契约。** 从经授权且已验收的操作中提取能独立执行的能力，记录输入输出字段和预期结果。读取指定报表的行数时，契约应包含要读取的 `report-id`，并按需要包含 `period`，输出 `row-count`。
2. **实现和验收。** 部署可执行适配器，使用独立授权的 API、浏览器会话或其他受管执行环境。适配器也可以运行已批准的模型子任务。用同一契约和验收用例验证每个实现。CodePlan 沉淀步骤和验收方法，部署方单独验收并发布工具实现。
3. **发布和授权。** 按工具 ID 和版本登记，确认 `members` 范围。用 `dispatch.capability` 关联同一能力的实现，各实现使用相同的输入输出字段和类型。部署方在适配器或上游服务核验业务数据权限，成员获准调用工具版本后仍须满足数据源的访问条件。

### 从桌面示范学习

桌面操作能力由授权示范和独立验证习得。本机验证完成即可在审核范围内复用。团队共享需要成员另行同意，并经过自动审核与发布。

在一个 macOS 应用中示范一次可验证的选择操作，通过审核和独立验证后，接入原生路由或 MCP 桌面工具的宿主可在另一款获准应用中使用 `desktop.control`。ANPA 每次从当前界面发现可操作的控件，无需预写流程，也无需给每款应用编写适配器。

每次访问桌面前，驱动重新检查 macOS 辅助功能权限。缺少权限时异步请求系统授权并立即结束本次操作，接入层将控制权交还宿主。拒绝、暂未授权或稍后授权均不会触发旧动作重放。

1. **从示范中获取证据。** 用户同意后，ANPA 可在后台观察目标应用的辅助功能控件。默认只绑定唯一运行的目标进程和原主窗口，切换焦点不会让它转去观察其他应用。一次明确的选中状态变化可以生成私有候选。示例保留应用、控件定位信息、目标状态和动作。状态变化本身无法证明是谁按下了鼠标。
2. **审核完整范围。** 候选对应通用桌面驱动和原生动作。服务自动检查全部允许的应用和动作。扩大或更改授权范围需要重新审核。
3. **脱离示范宿主验证。** 将示例控件恢复至相反状态，再授权 ANPA 在前台独立执行 `AXPress`。实际操作后读回示范的目标状态才算通过。此验证只覆盖示例，其他应用和动作仍需分别验收。
4. **跨应用复用。** 宿主默认只读已运行应用的控件快照。能唯一确定稳定窗口时，读取后台应用不会切换焦点。宿主选择一次性引用和获准动作。执行时若省略 `activate`，ANPA 校验授权和引用后会自动将已运行的应用置前，不会启动已关闭的应用。传 `activate:false` 要求应用已在前台。只有明确获准时才可传 `activate:true`，允许打开应用并置前。ANPA 在前台重新核对窗口、控件状态和授权，用带白边的小号灰色鼠标指针标出目标，执行一次并回读界面。宿主根据新状态判断任务是否完成。

桌面能力独立于只读共享工具库。获准应用中新出现的控件和动作，只要辅助功能可识别、驱动可执行且已在审核范围内，就能动态发现。示范无法赋予系统权限、生成未知操作的底层实现或替代宿主判断。[配置、审核和调用](./ANPA-API.md#桌面示范与复用)

**新对话怎样调用桌面能力。** 支持 MCP 的宿主可一次性注册 `tidu-anpa native mcp --desktop`，同机 HTTP 接入时再加 `--http`。后端必须是目标 Mac 上的 HTTP 回环服务。用户只需说出目标。宿主缺少合适的本地工具时，可用 `anpa_desktop_capabilities` 发现授权应用，再用 `anpa_desktop_snapshot` 读取所选应用的控件，最后用 `anpa_desktop_act` 操作一个控件。实际复用要看新对话中宿主发起的调用和应用回执，仅列出工具无法证明宿主会自动调用。

**怎样判断操作有效。** 默认检查 `AXPress` 后同一控件的选中状态是否翻转。对于没有选中状态的按钮，可在原生 `route` 的 `inputs` 或 `anpa_desktop_act` 的参数中指定 `expectedText`。本机只核对明确获准的非敏感静态文本，要求操作前没有匹配，操作后恰好有一处完全匹配。只有 `outputs.actions === 1` 且 `outputs.verified === true` 才算已验证。瞬时点击没有可核对的结果时，将控制权交还宿主，先检查应用状态，禁止自动重试。

#### 其他成员怎样复用

成员可以在验证时选择 `share:true`，让代理验证成功后自动提交，也可在验证后用 `desktop-share` 单独提交或补交。提交失败不影响本机验证。团队共享的是已验证动作的契约和证明摘要，使用者在本机选择获准应用，无需绑定示范应用。应用、控件、示例、验证文本和现场信息留在本机。服务自动验收证据，并由独立维护身份发布版本。只通过 `AXPress` 验证时，其他获准但未验收的动作不会随之发布。

其他成员的代理优先使用匹配且已独立验证的私有能力。没有匹配时，代理在线查询本租户的目录，按动作选取最高兼容版本，再按本机策略和实时控件筛选。使用者需要兼容驱动、辅助功能权限和本地应用授权，无需重复示范。服务器停服或版本退役时，代理不使用失效或缓存的远端授权。[团队能力目录](./ANPA-API.md#团队能力目录)

## 共享工具库

共享工具库按租户、工具 ID 和版本管理适配器契约、执行配置和成员授权。部署方单独安装可执行适配器。工具和能力可以从业务、个人任务或通用操作中独立沉淀、验收和发布，无需已有 CodePlan。CodePlan 用于有明确业务目标、适用范围和验收证据的流程。需要复现固定流程时，CodePlan 可锁定 `report-summary` 的 `1.2.3` 版。

本节给出共享工具库的部署与调用。候选提炼、复核与本机复用见[工具与能力的自我学习](#工具与能力的自我学习)。

### 启动服务与登记工具

在部署服务上配置 MySQL 或 SQL Server，先运行 `tidu-anpa native migrate`。工具版本和团队桌面契约由服务写入数据库。`ANPA_TOOL_LIBRARY_DIR` 只暂存待发布的受信工具记录。`ANPA_IDENTITIES_FILE` 中的成员身份须与工具记录的租户和 `members` 一致。只使用工具库时无需学习 Worker。[配置数据库和身份](./ANPA-INSTALL.md)

未配置关系数据库时，服务兼容原有文件工具库，直接读取目录中受信的版本记录。以下环境变量适用于两种模式。

```sh
export ANPA_TOOL_LIBRARY_DIR=/srv/anpa/tools
export ANPA_IDENTITIES_FILE=/srv/anpa/identities.json
export ANPA_TOOL_CALL_CONCURRENCY=16
tidu-anpa serve --port 9651
```

`ANPA_TOOL_CALL_CONCURRENCY` 是单个服务进程可同时运行的适配器数，默认 8，可设为 1–64。修改后重启服务。服务默认监听回环，远端客户端使用代理提供的 HTTPS 地址。将受信记录放在 `<目录>/<租户>/<工具 ID 的 SHA-256 十六进制摘要前两位>/<工具 ID>/<版本>.json`。将下例保存到 `/srv/anpa/tools/demo/ad/report-summary/1.2.3.json`，记录中指定租户 `demo` 的成员 `member`。

```json
{"schemaVersion":1,"id":"report-summary","version":"1.2.3","description":"读取指定报表的行数","inputs":{"report-id":"string","period":"string"},"outputs":{"row-count":"integer"},"executable":"/absolute/report-summary","readOnly":true,"members":["member"],"dispatch":{"capability":"report.read","targetInput":"report-id"}}
```

**发布工具版本。** 维护者运行 `tidu-anpa native tool-publish report-summary 1.2.3`，或向 `POST /v1/anpa/tool-publish` 只提交 `{"id":"report-summary","version":"1.2.3"}`。服务从本租户的暂存区读取对应记录并写入数据库。不得在请求中传入可执行文件、路径或授权名单。用成员身份检查 `native tool-list` 和 `native tool-index`，再用同一组验收输入核对实际调用。

**退役。** 维护者运行 `tidu-anpa native tool-retire report-summary 1.2.3`，或向 `POST /v1/anpa/tool-retire` 提交相同的 ID 和版本。服务保留版本记录，停止授权。同版本再次发布会返回 `409`。已锁定版本的计划也须通过当前授权检查。数据库模式不从暂存文件恢复已撤销的授权。

工具记录支持 `schemaVersion: 1`，未标版本的既有记录也按 v1 读取。文件模式遇到未知格式版本时，精确解析或调用返回 `409`，列表、索引和存储统计跳过该记录，继续处理可读版本。先把完整记录写到目标目录内的临时文件，再以不覆盖的方式原子创建版本路径。多个录入方写入同一版本时，保留最先成功的记录。契约或实现变更时登记新工具版本，为仍有授权的固定版本引用保留旧记录与对应适配器。

适配器从标准输入读取 `{id,version,inputs}`，向标准输出写入声明的输出字段。部署方提供浏览器或桌面适配器，并使用独立授权的会话、只读身份和受控运行环境。`readOnly` 是启用条件，操作系统权限由部署环境约束。输入输出字段必须与契约匹配。类型可以是 `string`、`number`、`integer`、`boolean`、`object`、`array`、`null`，也可以是这些名称的联合，或带 `type`、`items`、`properties`、`required`、`additionalProperties`、`enum`、`nullable` 的可执行声明。

### 发现能力、选择实现和回退

1. **宿主先确定用户要操作的对象。** 普通对话由宿主自然回复。受信接入层以本轮已确认的动作、对象和本地工具状态调用原生路由。ANPA 按结构化输入决定由宿主继续、用本地工具、先澄清或自动查库。拒绝授权时停止当前动作并[交还宿主](#失败后如何交还宿主)。目录可用 `anpa_tool_capabilities` 分页查看，即使遇到空页也按 `next` 续查。明确的调用可用 `anpa_tool_dispatch`，自动接入用下方的原生路由。
2. **ANPA 检查成员与契约。** 服务先完成当前成员的候选查找，再开始执行。每个候选都须有匹配的 `dispatch.capability` 和成员授权。目录跳过无效的调度声明。请求某项能力时，如果该能力的获授权记录含无效的调度声明，或候选契约不一致，服务返回 `409`。输入不符合契约时返回 `400`。
3. **ANPA 按稳定顺序执行。** `dispatch.priority` 是可选的非负安全整数。已设优先级的版本优先，数字越小越先执行。同档或都未设置时，按工具 ID 的 ASCII 顺序升序选择，同一工具 ID 按版本数字降序选择。例如 `report-summary@1.2.3` 和 `report-summary-replica@1.0.0` 都合格且均未配置优先级时，先执行 `report-summary@1.2.3`。新增实现通过登记加入候选，选择顺序由登记数据决定。
4. **在确认未启动时换实现。** 候选记录在执行前失效、当前成员已无法调用该候选，或适配器明确未能启动时，服务在同一次请求里继续检查下一候选。共享并发上限触发 `429`，超时、运行失败或输出校验失败返回错误并结束本次调用。成功响应包含实际执行的 `id`、`version` 和 `outputs`。没有符合条件的候选时返回 `404`。达到候选扫描上限，或尝试到的适配器均未能启动时返回 `503`。

接入验收应使用有实际业务契约的两个获授权实现。先在未设置优先级时核对首选 ID 和结果，再在隔离环境让首选无法启动，确认一次请求能够返回备用版本及符合契约的结果。可以另外用精确版本调用核对已锁定的流程。宿主决定何时查找，ANPA 选择实现并处理回退，调用只需提交能力和输入。

另用相同的「帮我读报表」验证不同上下文。分别选中两份报表时应读取各自的报表。没有足够上下文时应先确认目标，且不执行工具。询问如何读报表时应直接回答，且不提交 CodePlan 学习信号。

受信宿主可运行 `tidu-anpa native route <json-file>` 或接入原生路由接口。例如传入 `{"kind":"tool","local":"missing","capability":"report.read","target":"sales-summary","inputs":{"period":"2026-12"}}`。ANPA 按发布契约把 `target` 写入 `report-id`，并拒绝冲突值。对无需操作对象的通用能力，部署方可显式声明 `targetInput: null`。未声明的版本仍可被显式调用。自动复用 CodePlan 时，范围须由服务配置为独立发布验证范围，发布计划须声明自己的 `targetInput`。 [宿主路由与返回状态](./ANPA-API.md#宿主自动路由)

自动使用时，宿主从需求及其截图、需求链接、UI 链接或接口链接识别结构化动作，交由 ANPA 匹配已验收的场景。匹配到的 CodePlan 提供流程和验收标准，用户无需指定。没有可用计划时，优先让宿主用已有工具；缺少本地能力时再查库。比较两条执行路径时先用相同数据和验收标准核对结果，再比较首个可见进度、总耗时、成本、重试和人工补充次数。

验收完成后，受信宿主可提交一次 `native observe`。ANPA 按有验收证据的场景提取流程候选，并从获授权的操作独立提取工具和能力候选。场景计划记录适用条件、步骤、接口契约和验收方式。具体项目、附件、链接及数据在每次执行时传入。经跨项目独立验收的通用计划可在其他项目复用。 [执行后自动沉淀](./ANPA-API.md#执行后自动沉淀)

### CLI 调用与独立索引

在客户端设置 `ANPA_URL`，通过本机机密配置注入成员的 `ANPA_TOKEN`，然后执行以下命令。

```sh
export ANPA_URL=http://127.0.0.1:9651
tidu-anpa native tool-capabilities
cat > dispatch.json <<'JSON'
{"capability":"report.read","inputs":{"report-id":"sales-summary","period":"2026-12"}}
JSON
tidu-anpa native tool-dispatch dispatch.json
tidu-anpa native tool-list
tidu-anpa native tool-resolve report-summary 1.2.3
cat > call.json <<'JSON'
{"id":"report-summary","version":"1.2.3","inputs":{"report-id":"sales-summary","period":"2026-12"}}
JSON
tidu-anpa native tool-call call.json
tidu-anpa native tool-index tools.anpa
tidu-anpa native tool-resolve report-summary 1.2.3 tools.anpa
```

`tool-list` 用于检查在线工具库和当前成员可见的版本。`native ready` 检查 CodePlan 数据库与学习 Worker。只要结果包含 `next`，即使当前页为空，也可运行 `native tool-list '<next>'` 继续查询，或用 `native tool-index tools-next.anpa --after '<next>'` 导出下一页。索引保存该页授权工具的公开契约与完整性摘要，供离线查阅。调用依赖在线鉴权。分页期间若工具目录有变动，完整盘点应在变动结束后从第一页重扫。

### 接入 MCP 或直接调用 HTTP

stdio 客户端的启动命令为 `tidu-anpa native mcp --tools`。同机 Streamable HTTP 客户端先给桥接进程配置独立的 `ANPA_MCP_TOKEN`，再启动 `tidu-anpa native mcp --http --tools --port 37831`，连接 `http://127.0.0.1:37831/mcp`，并以该令牌发送 `Authorization: Bearer …`。两种桥接进程均通过自己的 `ANPA_URL` 和 `ANPA_TOKEN` 连接 ANPA 服务。[HTTP MCP 接入](#接入-http-mcp)

直连服务时，向以下 `/v1/anpa/…` 路径发送 `POST` JSON 请求，使用成员令牌 `Authorization: Bearer $ANPA_TOKEN`。MCP 宿主把同样的 JSON 对象作为对应工具的参数。

| 操作 | HTTP 路径 | MCP 工具 | 请求 JSON |
| --- | --- | --- | --- |
| 发现业务能力 | `/v1/anpa/tool-capabilities` | `anpa_tool_capabilities` | `{}` 或 `{"after":"<next>"}` |
| 按能力执行 | `/v1/anpa/tool-dispatch` | `anpa_tool_dispatch` | `{"capability":"report.read","inputs":{"report-id":"sales-summary","period":"2026-12"}}` |
| 列出版本 | `/v1/anpa/tool-list` | `anpa_tool_list` | `{}` 或 `{"after":"<next>"}` |
| 导出索引 | `/v1/anpa/tool-index` | `anpa_tool_index` | `{}` 或 `{"after":"<next>"}` |
| 查看固定版本 | `/v1/anpa/tool-resolve` | `anpa_tool_resolve` | `{"id":"report-summary","version":"1.2.3"}` |
| 执行固定版本 | `/v1/anpa/tool-call` | `anpa_tool_call` | `{"id":"report-summary","version":"1.2.3","inputs":{"report-id":"sales-summary","period":"2026-12"}}` |

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/tool-call" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @call.json
```

成功响应包含 `id`、`version` 和 `outputs`。遇到 `401` 时检查成员令牌，`404` 时核对工具库配置、租户、发布状态与成员授权，`429` 时按 `Retry-After` 退避并减少并发。如果返回 `422`，检查适配器运行结果是否满足输出契约。

宿主回复应简明说明业务结果及影响结果的问题。接口地址、工具版本和运行编号留在诊断记录中。维护者可按工具 ID 和版本查看调用、限流及存储情况。[ANPA 运行统计](#anpa-运行统计)

### 在工作流中固定版本

在 CodePlan 的 `stepTools` 写入以下步骤绑定，并把 `library.report-summary.v1.2.3` 加入本地执行策略的 `tools` 白名单。各流程独立声明引用。添加新版本后，原有流程可以继续使用工具库里保留且仍获授权的旧版本。[本地执行策略](#普通计划由本地适配器执行)

```json
{"operation":"report.read","scenario":"report-row-verification","targetInput":"report-id","stepTools":[{"step":1,"tool":"library.report-summary.v1.2.3","inputs":["report-id","period"],"outputs":["row-count"]}]}
```

## 内网部署与 CodePlan 进化

1. 准备独立 MySQL 8.4/InnoDB 库，库名以 `anpa_` 开头。用 secret manager 给 API、Worker、迁移命令注入 `ANPA_MYSQL_URL`。TCP 使用经验证的 TLS；私有 CA 用 `ANPA_MYSQL_CA`，同机 Unix socket 可用 `ANPA_MYSQL_SOCKET`。迁移账号与运行账号分开。
2. 用 `tidu-anpa native migrate` 建表；API 用 `tidu-anpa serve`，Worker 用 `tidu-anpa native work`；`--once` 可处理一次并退出。API 只监听回环地址；在同机 HTTPS 代理后运行，并限制请求和并发。API 用 `ANPA_IDENTITIES_FILE` 读取项目外、仅服务账号可读的 JSON，格式为 `{"<高熵令牌的SHA-256>":{"tenant":"demo","user":"owner","role":"owner"}}`；独立复核人使用 `reviewer` 角色，配置变化后重启。
3. 客户端设 `ANPA_URL`（可用制品预置值）和 `ANPA_TOKEN`；所有业务命令使用独立凭据。有信号时，只保存获准的可见做法和证据 ID，不提交聊天、源码、密钥、原始日志或隐藏推理。ANPA 不训练、选择或额外调用模型。

**运行检查。** `native connect` 检查 API 存活，`native ready` 同时检查数据库与持续运行的学习 Worker（心跳 30 秒过期）。维护者可用 `native queue-status` 查看本租户的学习、发布验收和回归监控积压。升级前暂停独立的验证进程并保全存储，再以同版本的 API、Worker 和验证器恢复运行，使验证器可以结清基线已清理的旧候选。[升级与旧数据验收](./ANPA-INSTALL.md#升级与旧数据验收)

**自动提炼。** 运行 `tidu-anpa native setup "$HOST_CAPABILITY_FILE" --learn reviewer`，宿主在能力文件启用 `{"protocol":1,"enabled":true,"input":"stdin-json","completion":"file-v1","tools":["browser.inspect"]}`。入口或 `completion` 晚些开放也无需重装。经授权的适配层在独立验收通过后，将下例结果写入 `ANPA_RESULT_FILE`，`eventId` 使用环境中的 `ANPA_EVENT_ID`；`native run` 补齐范围和复核人。自研宿主也可在结束钩子执行 `native finish completion.json` 或 `POST /v1/anpa/finish`（自行提供 `project`、`task`、`reviewerId`）。没有任何接入点的宿主不会被采集。

以下是 CLI 适配层提交的合成记录；如果宿主已经输出可见 CodePlan，可用 `visiblePlan`（含 `steps`、可选 `requires`）代替 `observation`：

```json
{
  "eventId": "call-001", "outcome": "passed", "consent": true,
  "sourceRef": "approved-run-001", "evidence": {"old-fixture": "check-001"},
  "observation": {
    "appliesWhen": "已有消费端需要保持兼容", "excludesWhen": "不存在兼容契约",
    "actions": [{"step": "对照浏览器中的报告与旧样例", "tool": "browser.inspect"}],
    "decisions": [{"when": "报告列缺失", "action": "停止并记录差异"}],
    "checkpoints": ["报告字段齐全"], "stopWhen": "无法验证兼容契约",
    "acceptance": ["old-fixture"],
    "assets": [{"id": "fixture", "store": "file", "path": "fixtures/report.txt", "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"}]
  }
}
```

ANPA 从 `actions` 提取步骤、`stepTools`（从 1 开始的步骤与工具绑定）及去重后的 `requires`。浏览器、电脑操作、文档或代码能力都用这套结构。已生效的计划不变、运行失败、没有结构化信号或没有授权均跳过。回传失败不改任务退出状态；`unconfirmed` 不代表已入库，启用重试的共享证据显示 `queued` 才表示已本地排队。学习提案不进入此队列。缺少必要的获授权工具时停止计划，普通 `native run` 可将原目标交还宿主。MCP 和 API 调用方仍须校验工具与权限。CodePlan 可以迁移已验证的做法，但不会复制模型、授予工具权限或让没有工具的宿主获得该工具。

| 阶段 | 操作 |
|---|---|
| 提炼 | `finish` 成功返回 `queued` 和 `id`，Worker 生成不可变候选；原 `submit` 手工提报路径保留。重试沿用相同 `eventId` 和内容。 |
| 贡献 | 任何有贡献权限的成员都能向同一分片提案。CLI 完成记录加 `share: true`，使用运行时固定的共享基线。MCP 调 `anpa_finish`，从 `anpa_prepare.sharedBaseline` 取提案 `project`、`task`，并将 `revision`、`version` 和 `consent: true` 放进 `publication`；首次显式发布或改通用范围时用 `native prepare --shared <范围> <任务>` 查准确基线。旧个人记录不会自动共享。 |
| 验收 | 配置了验收器的范围由 `native verify-queue` 自动回放并记录结论。未配置验收器时，服务按契约、证据、内容安全和现行计划自动记录决定。同一项目任务下，正文或效果与现行计划相同且没有优化时不新增；保留现行验收并缩短步骤、减少工具、加强验收或收紧条件时进入版本更新。提交人不能自审。单条失败后继续后续项。 |
| 生效 | 服务在同一事务写审核回执、更新共享分片和目录代次，不需要原发布者。基线过期返回 `409`，须按新版本重提重验；不能删除现行验收项。CLI/MCP 下次自动同步，在跑任务不换版本。 |
| 回滚 | `maintainer` 用 `native release` 提交 `visibility: "shared"`、当前 `revision` 和曾发布的版本，或用 `version: null` 停用。同样产生新修订。 |

## Personal Agent 自动验收

管理员为允许自动发布的 `project/task` 配置一次 `verifier` 服务身份。身份条目示例：`{"tenant":"demo","user":"replay-agent","role":"verifier","scopes":[{"project":"sample","task":"compatibility"}]}`。贡献者提交共享提案时无需填写 `reviewerId`；服务按范围分派，不能由贡献者选验证身份。未配置验收器的范围不走独立回放，由服务按契约、证据、内容安全和现行计划自动判断。

1. 先运行 `native migrate`；启动 API 和 `native work`。在独立、隔离的验证执行环境中，用验证身份的令牌启动 `tidu-anpa native verify-queue /absolute/policy.json`。`--once` 仅处理一项。
2. 策略文件由管理员控制：`{"suites":[{"project":"sample","task":"compatibility","cases":[{"project":"sample","language":"typescript","environment":"node","tools":["project.smoke"],"replay":{"executable":"/absolute/agent-adapter"},"accept":{"executable":"/absolute/check-fixture"}}]}]}`。回放程序从 stdin 收 `{id,plan,profile}` 并返回 JSON；验收程序只收 `{profile,result}`，输出如 `{"checks":{"old-fixture":true}}`。验收项及期望值必须写在独立测试里，不能取自候选或模型自评。
3. 只有全部验收通过才更新共享指针。验证失败、过期或超出工具范围不发布；进程异常或缺少本地策略不会放行。验证器租约防止并发重复领取；单个命令可设 `timeoutMs`，每套总预算不超过 140 秒。候选不能指定命令或读取验证令牌。自动路径暂不接受附件；应使用无生产写权限的隔离运行器，不把本地进程当作沙箱。

**谁能贡献？** 租户的普通成员可以提交候选，无需逐项目申请贡献资格。权限来自静态 `owner` 身份、项目注册的个人账号或已配置的目录映射。`verifier` 负责独立验收，`maintainer` 管理回滚。

### 复用验收模板

- **默认复用**：把现有 `cases` 放到 `templates.<模板名>.cases`，用 `{"projects":["sample","sample-next"],"task":"compatibility","template":"node-standard"}` 绑定同类项目。普通项目模板的用例可省略 `project`，ANPA 自动填入当前范围的项目；同一格式也可给其他语言和环境定义模板。
- **特殊项目**：用 `{"project":"sample-next","task":"compatibility","template":"node-strict"}` 覆盖批量绑定，也可写内联 `cases`。精确配置优先，失败不回退。`@common` 必须单独绑定，并显式提供不同语言、不同项目的回放用例。
- **权限和预检**：在 `ANPA_IDENTITIES_FILE` 的验证身份 `scopes` 可用 `{"projects":["sample","sample-next"],"task":"compatibility"}` 批量授权；模板不会自动授予权限，不支持通配符。用 `tidu-anpa native verify-policy /absolute/policy.json` 离线检查配置及生效范围；它不执行回放，也不检查服务身份授权。更新后重启读取对应文件的服务或验证进程。
- **如何进化**：在已授权范围内，Personal Agent 逐条自动回放并发布通过的候选，不需要为每个候选另写配置。候选必须通过原有必验项，也可通过验收器新增的独立检查；任一返回的检查失败都不发布。新项目范围和全新验收器仍需显式启用，不从候选或仓库自动采纳执行命令。

### 多人反馈、回归与回滚

```text
CLI / MCP 任务结束 → 经授权回传证据 ID + 本次锁定的共享版本
  → Personal Agent 查回执并发现新用例 → 用隔离执行器按同一用例回放旧版、新版
  → 新版全通过才发布 → 新失败触发复现 → 旧版通过且新版失败才回滚
```

- CLI 宿主启用 `completion: "file-v1"`，共享结果写 `share: true`、`consent: true`、`evidenceRef`；MCP 在 `anpa_finish` 增加 `evidenceRef`，仍使用 `publication` 携带共享基线；也可直接调用 `native feedback <json-file>` 或 `POST /v1/anpa/feedback`（`project`、`task`、`eventId`、`evidenceRef`、`revision`、`version`、`outcome`、`consent`）。计划没变也能回传。配置了独立验收策略时，失败先进入复现；服务内监控对失败复用直接回滚现行自动发布计划。没有授权或证据 ID 就不采集，不读聊天全文。
- 一次接好可信来源：给模板用例加 `"evidence":{"directory":"/absolute/trusted-evidence"}`，由可信系统写 `<目录>/<项目>/<证据ID>.json`（`input`、`expected`）；也可用 `evidence.executable` 适配 CI / 业务回执，接收 `{profile,references}` 并返回 `{cases:[{id,input,expected}]}`。成员不能写可信目录，回放器也不能读取预期结果。回放器收 `{id,plan,profile,inputs}`，按用例 ID 返回 `outputs`，首版比较时旧侧 `plan` 为 `null`。对照不换模型，实际固定模型和运行环境由宿主适配器负责。
- 主动发现：给模板用例加 `"discover":{"executable":"/absolute/find-trusted-regressions"}`。受信适配器接收 `{target,profile,references}`，可以在已授权的 Git、CI 或业务回执中发现未被成员引用的用例，返回同样的 `cases`。它不接收候选计划；预期结果必须来自独立可信来源。每批最多 16 条，已引用用例优先；同 ID 内容冲突时不发布。发现的用例可阻止发布；回滚时不能仅凭无关联反馈触发，必须复现该反馈所引用用例的退化。仓库不内置厂商适配器，也不替证据系统保管用例。
- 不写适配器也可以接文件：用 `"discover":{"directory":"/absolute/trusted-cases"}`。验证器读取 `<目录>/<提案项目或@common>/<回放项目>/<任务>.json` 的 `{"cases":[{"id":"contract-edge","input":{},"expected":{}}]}`；同一验证身份的目录只放它有权读取的业务。由独立 CI 或可信业务系统维护清单，不由贡献者或候选写入。
- Worker 合并同分片最多 16 个历史证据引用。缺可信样本的候选继续等待；监控缺少关联证据或策略时分别显示 `evidence_pending`、`policy_missing`，租约到期后重试，不记作「无回归」。如果候选的旧基线已被清理，且当前修订已超前，该候选会结束验收并记为拒绝。已被更新修订取代的监控反馈标记为 `stale` 并结束。配置了独立验收策略时，只有独立复现退化才按该策略回滚。没有验收策略时，服务监控失败复用并回滚现行自动发布计划。没有证据源的旧模板仍可做原有发布验收。

### 查询 CodePlan 进化记录

维护者在已配置 `ANPA_URL` 和维护者 `ANPA_TOKEN` 的终端中运行：

```bash
tidu-anpa native history
tidu-anpa native history billing verify
```

无参数时，按发布时刻查看当前租户的共享 CodePlan；仅需审计特定计划时，才指定项目和任务类型。跨项目计划使用 `@common` 作为项目。每页最多 32 条；查询下一页时保留当前筛选方式并把返回的 `next` 传给 `--before`，`next: null` 表示没有更多。`POST /v1/anpa/history` 接受空对象、成对的 `project` 和 `task`，以及可选的字符串 `before`。

记录显示启用或撤回状态、当前与上一修订的版本、发布身份、数据库时间，以及仍可关联的贡献者、验收者、验收回执和来源引用。重新启用旧版本也记为 `activated`，可对照版本判断，不将其误标为新版本。接口不返回计划正文、个人计划、其他租户或仅服务端执行的计划；已归档的在线历史和缺失的来源不会重建。

### 查看用户名与授权

成员用 `tidu-anpa native whoami` 查询本人。管理员用 `tidu-anpa native permissions member-01 stats` 开通租户汇总读取权限，改为 `member` 收回。分开给成员发放个人凭据。注册条件、角色和请求字段统一见 [账号、授权与统计](./ANPA-API.md#账号授权与统计)。

### 采集任务耗时与已知成本

1. 服务端先运行 `tidu-anpa native migrate`。配置关系数据库时，API 默认接收获准的任务统计回传，设置 `ANPA_TASK_METRICS=off` 可关闭。任务明细和任务日报默认保留最近 90 个 UTC 日，包含当天。管理员可用 `ANPA_TASK_RETENTION_DAYS` 将明细保留期设为 2–365 天。日报保留最近 90 天。CodePlan、发布记录、验收回执和工具版本各自沿用对应的保留策略。
2. 原生 CLI 首次安装时使用 `native install … --metrics`，安装预览会列出该选项。已有原生配置可在宿主启动环境设置 `ANPA_TASK_METRICS=on`，无需修改钩子文件。MCP 进程同样设置此变量，调用方把 `anpa_prepare` 返回的 `traceId` 原样传给同一 MCP 进程的 `anpa_finish`，并授权回传。远程 HTTP MCP 不会把服务器当员工设备。
3. 维护者运行 `tidu-anpa native task-report` 查看最近 90 个 UTC 日内有记录的任务量、累计耗时、验收通过与失败数、已报成本和覆盖量。用 `tidu-anpa native analytics tasks` 分页查看这段日期内的日报，用 `tidu-anpa native task-trace <trace-id>` 查仍在保留期内的明细。

用户级受管 MCP 默认开启基础任务统计，可用 `ANPA_TASK_METRICS=off` 关闭。宿主按当前业务场景使用 `anpa_prepare`，用同一 `traceId` 和作用域调用 `anpa_finish`。验收通过时用 `outcome: "passed"`，失败时用 `failed`，未跑验收时用 `completed` 只回传任务统计；即使当前没有已发布计划也可回传。完成且摘要含实际步骤时，服务自动提炼共享候选，见[执行后自动沉淀](./ANPA-API.md#执行后自动沉淀)。若本次准备到了已发布计划，结束时自动回传复用结果。服务监控失败复用并回滚现行自动发布计划。

基础统计按 ANPA 用户名归属，接入预览简要说明这一点。成员可在宿主启动环境中设置 `ANPA_TASK_METRICS=off` 停止任务回传。API 的认证调用计数由服务单独管理。

Git、设备和 AI 账号默认不读取。成员主动选择共享时，在本机的宿主启动环境将 `ANPA_SHARE_TASK_IDENTITY` 设为目标服务的完整源地址，例如 `https://anpa.example.org`。不同地址不共享，移除此项后重启宿主即可停止共享。服务端可设置 `ANPA_ACCEPT_TASK_IDENTITY=off` 忽略这组标识。只有客户端明确授权的记录才带 `identityConsent:true`。

服务端按已认证的租户、用户名和 `traceId` 对任务去重。`POST /v1/anpa/task-metric` 的 `identity` 可带 `gitUser`、`gitId` 和按服务区分的设备指纹 `device`。Git 优先读取全局配置，再读项目配置。读取 `user.name` 和可选的自定义 `user.id`。缺少 ID 时使用按服务地址生成的 Git 邮箱摘要。Git 和设备信息仅辅助识别，不能授权。

`usage` 仅描述本次任务。钩子识别宿主，stdio MCP 使用 `clientInfo.name`。客户端可从事件或 MCP 的 `_meta` 读取 `model_id`、`model` 和 `account_id`。缺失时可通过 `ANPA_AI_CLIENT`、`ANPA_AI_MODEL`、`ANPA_AI_ACCOUNT` 提供非敏感标签。取不到的字段留空。AI 客户端、模型和账号不写入用户档案。邮箱形式的账号按服务生成摘要，不读取客户端登录凭据、对话或提示词。任务示例中的时间需换成实际毫秒时间戳。

```json
{"project":"sample","task":"check","host":"mcp","traceId":"example-01","started":1780000000000,"finished":1780000001500,"outcome":"completed","identityConsent":true,"identity":{"gitUser":"Example Member","gitId":"member-01"},"usage":{"aiClient":"example-cli","model":"example-model","aiAccount":"seat-01"}}
```

`costMicrosUsd` 的单位为百万分之一美元。授权的 CLI 独立验收器可在回执中提供已核算成本。无来源时记为未知。日报反映已上报数据，估算节省额需另取同任务、同质量口径的基线。

若账单晚于任务完成，受信计量服务可在明细保留期内使用维护者凭证调用 `POST /v1/anpa/task-cost`，传入任务的认证身份 `owner`、`traceId` 和 `costMicrosUsd` 补记。相同金额重复提交不累加，已记金额不能被不同值覆盖。

## ANPA 运行统计

可用 CLI 或 [HTTP API](./ANPA-API.md) 查看本租户的调用、存储、任务耗时和已知成本。配置 MySQL 或 SQL Server 后，API 自动在同一数据库中记录调用统计。未配置关系数据库时，可为 API 设置 `ANPA_ANALYTICS_FILE`，在服务账号私有目录保存 SQLite 统计。升级时该路径用于一次性导入兼容的 SQLite v1、v2 或匹配的未标记格式。旧调用仍计入汇总，缺少用户名的记录在按用户查询时显示 `null`。调用统计保留最近 90 个 UTC 日。任务日报、按人任务统计和对照分析依赖关系数据库。工具存储统计可以独立运行。[备份和升级](./ANPA-INSTALL.md#升级与旧数据验收)

```sh
tidu-anpa native analytics calls
tidu-anpa native analytics storage
tidu-anpa native analytics users
tidu-anpa native analytics tasks
```

请求 `POST /v1/anpa/analytics` 时携带本人的 Bearer 凭据。`stats`、`admin` 和 `maintainer` 均可查本租户 `calls` 和 `tasks` 的汇总。只有 `admin` 可查 `users`、按用户名分组或筛选调用、查看 `task-trace` 中的身份和使用字段。`maintainer` 可查 `storage`、`compare` 和去除身份字段的诊断记录。CLI 查询文件仅包含 `view` 之外的参数。

| `view` | 怎么读 |
| --- | --- |
| `calls` | 按 UTC 日、操作名或工具版本显示调用、成功、失败、限流和耗时。`through` 是含当日的 UTC 截止日期（`YYYY-MM-DD`，默认当天），`days` 是查询窗口长度（1–30 天，默认 7 天）。结果只包含最近 90 天内的记录。传 `byUser:true` 按认证用户名分组，或用 `username` 筛选一个用户。可用 `kind`（`operation`、`tool` 或 `plan`）、`name`、`version` 筛选。下一页沿用同一组筛选参数，把 `next` 作为 `after`。操作请求和工具尝试是两个口径。P95 为直方图估计，`bufferedInThisProcess` 和 `droppedInThisProcess` 用于判断采集覆盖。 |
| `users` | 按认证用户名、Git 名和 ID、本次使用的 AI 客户端、模型和账号分组。返回任务数、耗时、通过和失败数、已知成本与覆盖量。示例为 `{"view":"users","username":"member-01","days":7}`。默认查询最近 7 个 UTC 日，最多查明细保留期。每页 `limit` 为 1–32，传 `after` 接续 `next`。仅包含可见且已回传的任务。 |
| `storage` | `plans` 报告激活版本、留存版本、候选信号、发布历史、反馈、任务明细数量，以及计划、信号和审核决定的逻辑数据字节。`tools` 报告当前页的 `toolVersions` 与紧凑 UTF-8 JSON `recordBytes`，有 `next` 时用 `after` 继续分页，只累加工具页。`callMetrics.dailySeries` 是本租户最近 90 天内已落盘的日聚合记录数。未配置的来源为 `null`。物理磁盘占用应查看部署监控。 |
| `tasks` | 按日期从新到旧分页返回最近 90 个 UTC 日内有记录的任务日报，包括运行量、通过与失败数、总耗时和已知账单覆盖。`before` 是不包含当日的 UTC 截止日期（`YYYY-MM-DD`），`limit` 为 1–90。用返回的 `next` 作为下一页的 `before`。原 `native task-report` 一次返回同一保留期内的日报。 |
| `compare` | 对同一 `project`、`task` 和 `host` 的两个 UTC 时间窗做观察性比较。每个时间窗为保留期内已结束的完整日期，跨度 1–30 天，两个时间窗不能重叠。 |

例如，查询工具 `report-summary` 的固定版本截至 2026-10-31 的 7 天调用与限流。把示例日期换成需要查询的历史窗口。

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/analytics" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"view":"calls","kind":"tool","name":"report-summary","version":"1.2.3","through":"2026-10-31","days":7}'
```

要比较提效和降本，把下例日期替换为实际已留存并采用相同任务与验收口径的窗口，保存为 `comparison.json`，然后运行 `tidu-anpa native analytics compare comparison.json`。

```json
{"project":"sample","task":"compatibility","host":"codex","baseline":{"from":"2026-12-01","to":"2026-12-03"},"candidate":{"from":"2026-12-08","to":"2026-12-10"}}
```

`baseline` 与 `candidate` 返回样本量、通过及失败数，并分别统计通过样本的耗时与账单。`candidateMinusBaseline` 是通过样本的平均耗时或平均成本之差，负数表示候选期观测值更低。任一窗口缺通过样本，耗时差为 `null`。任一窗口的通过样本成本覆盖不足，成本差为 `null`。金额单位为百万分之一美元。用相同输入、验收标准和可比环境做对照，才能判断变化是否来自工具或流程本身。

## 跨项目 CodePlan

- **同一分片**：`@common` 是租户内跨项目范围。同任务类型有通用分片时优先使用；停用或缺少适配器时，不静默改用项目分片。通用计划只声明逻辑工具（如 `project.smoke`），不引用项目本地文件。
- **宿主适配**：在能力文件的 `tools` 声明授权工具，在 `adapters` 配置映射，如 `{"ts-sample":[{"language":"typescript","environment":"node","bindings":{"project.smoke":"ts.smoke"}}]}`。Python 项目可映射到 `python.smoke`。CLI 和 MCP 都返回 `adapter`；多套配置时 CLI 用 `--language` 和 `--environment`，MCP 用同名参数。远端计划不能指定本地执行命令。
- **跨语言审核**：分别执行 `native replay <id> <项目> <任务> <目标> -- <适配器绝对路径>`。审核 JSON 的 `replays` 至少有两个不同项目、不同语言、不同回执，各含 `project`、`language`、`environment`、`receipt`。
- **跨宿主复用**：从已获准的可见交付物提取步骤、工具契约和失败处理，提交 `@common` 候选。结构化 `actions` 可给逻辑 `tool` 附上 `inputs`、`outputs` 字段名，例如 `{"step":"导出报告","tool":"document.export","inputs":["report"],"outputs":["artifact-id"]}`；可见计划可直接在 `stepTools` 声明同样的契约。CLI 和 MCP 返回同一份计划；宿主适配器负责落实契约。契约不保存实际字段值、不执行命令，也不改变模型选择。

## 接入 HTTP MCP

```text
宿主原模型 → 本机 Streamable HTTP MCP → ANPA 服务 → 生效的 .anpa 分片
```

1. 在桥接进程环境中注入 ANPA 成员令牌 `ANPA_TOKEN`；用 `ANPA_URL` 或安装包预置地址指定后端。另生成独立的 `ANPA_MCP_TOKEN`（如 `openssl rand -hex 32`），通过本机机密配置传给进程，不写入仓库。
2. 启动 `tidu-anpa native mcp --http`。在同机宿主添加 Streamable HTTP MCP 服务器，地址填 `http://127.0.0.1:37831/mcp`，请求头填 `Authorization: Bearer <ANPA_MCP_TOKEN>`。端口可用 `--port` 指定；有 stdio 接入点则仍可用 `tidu-anpa native mcp`。
3. 确认工具列表有 `anpa_prepare` 和 `anpa_finish`。任务开始用前者读取并锁定版本；任务结束只在明确授权时用后者回传证据。HTTP 桥只监听 IPv4 回环、拒绝浏览器 Origin、以 JSON 返回结果，不提供旧式 SSE、内置 OAuth 或跨机器访问；一个桥接进程对应一个 ANPA 成员身份。

**真实业务对照**：准备一条已完成的业务、修改前的基线、可共享的计划或补丁、独立验收命令与预期结果。两组用同一宿主、显式选择同一提供商和模型、关闭自动换模与学习，用同一基线和验收，只让第二组读取固定的 CodePlan。两次都核对实际模型；不能核对时，不能作为同模型对照。

## 并发保障与上线范围

- **已实现**：信号按租户、用户、事件 ID 幂等；Worker 用 `SKIP LOCKED`，API 与 Worker 使用独立有界连接池。共享发布把范围指针、全网代次和审计放在同一事务，按租户串行提交；读只查当前范围，目录每页最多 64 条。1,000 范围上限只适用于旧个人导出，不限制共享网络。
- **发布历史保留**：可在 API 和 Worker 统一设置 `ANPA_RELEASE_RETENTION=100`（范围 2–9999）。每次发布或回滚最多清理当前范围的 128 条超期发布记录，保留当前与上一版；已有积压随下一次发布逐步清理。移除的版本不能再通过已清理的记录回滚。需要审计留档时先备份。该设置不删候选、反馈、证据、附件或当前指针，不是全库配额。
- **全库逻辑配额**：API 与所有 Worker 统一设置 `ANPA_DATABASE_MAX_ROWS`、`ANPA_DATABASE_MAX_PAYLOAD_BYTES`。在同一事务检查所有 ANPA 业务表的行数和 JSON 载荷字节数；超限回滚并返回 `507`。不限制数据库实际磁盘或对象空间；开启后写事务串行并扫描用量。配合 `ANPA_RELEASE_RETENTION` 设置 `ANPA_RELEASE_ARCHIVE_DIR`（已存在的绝对路径），先持久化对应发布历史和计划，再删过期记录。
- **候选、反馈、附件归档**：在 ANPA API、所有 Worker 和维护命令统一设置 `ANPA_RECORD_ARCHIVE_DIR`（已有的绝对路径），执行 `native migrate`，再由服务端调度 `tidu-anpa native archive`。单次最多处理 1 个退役或驳回的候选和 32 条已结案的过期反馈；保护当前版本、回滚历史和仍待处理的证据。归档落盘后才删除热表数据，已处理的调用事件保留用于去重。服务端附件验摘要后存归档副本，保留源对象；项目本地附件只归档路径和摘要。归档不参与在线读取、不自动过期；请使用访问受控的归档目录，另行管理容量和保留期。归档和写入串行，建议低峰调度。
- **离线签名**：服务侧开启 `ANPA_OFFLINE_EXPORT=on` 并配置 Ed25519 签名。客户端配置公钥，用 `native offline-sync <file.anpa> <tenant> <project> <task>` 同步、`native offline-read` 离线读取。配置 `ANPA_OFFLINE_FILE`、`ANPA_OFFLINE_TENANT`、`ANPA_OFFLINE_PROJECT`、`ANPA_OFFLINE_TASK` 后，在线 CLI/MCP 准备调用自动刷新同一文件。迟到的低代次响应不会覆盖已同步的缓存；服务端回滚或停用会增加代次，仍可同步。离线 MCP 显式传 `offline: true`；不使用过期数据、不打包附件、不允许离线执行。签名有效期 24 小时，已离线的副本无法即时撤销。
- **离线签名密钥轮换。** 将 `ANPA_VERIFY_KEY_FILE` 指向新公钥，并将 `ANPA_OFFLINE_PREVIOUS_VERIFY_KEY_FILE` 临时指向旧公钥的绝对路径。同步时旧公钥仅用于验证本地文件，保留代次检查，升级完成后可撤掉旧公钥配置。服务响应和离线读取始终验证新签名。本地快照损坏或无法更新时，在线准备会报告缓存故障，并沿用当次通过验证且版本一致的服务响应。要恢复损坏的缓存，可用一个新的文件路径显式同步。
- **CI 验签**：可信 CI 用 `ANPA_CI_SIGNING_KEY_FILE` 和 `native seal-evidence <输入.json> <输出.json>` 签发 `{target:{project,task},profile:{project,language,environment},cases:[{id,input,expected}]}`。验收配置对应 `cases` 条目的 `ciKeyFile`（公钥绝对路径），此后只收 24 小时内签名且范围、运行环境一致的证据。按租户划分信任密钥；签名不能代替独立回放。
- **公司目录与对象存储**：`ANPA_DIRECTORY_ORIGIN` 的 HTTPS `/introspect` 接收表单 `token`，由 `ANPA_DIRECTORY_SERVICE_TOKEN` 认证；`ANPA_DIRECTORY_POLICY_FILE` 用 `{issuer,audience,group,tenant}` 匹配返回的 `active,iss,aud,groups,exp,sub`。目录组批量授予贡献者权限，审查和维护身份独立配置。`ANPA_OBJECT_ORIGIN` 通过 HTTPS `GET /<tenant>/<owner>/<sha256>` 读取对象（可配 `ANPA_OBJECT_TOKEN`）；ANPA 先鉴权再检查摘要，由现有可信制品流程写入对象。两项均依赖部署方提供网关，不绑定厂商。
- **SQL Server**：写入服务、Worker 和 `native migrate` 可选 `ANPA_SQLSERVER_URL=sqlserver://<user>:<password>@<host>:1433/anpa_<name>`，不能同时配置 MySQL；支持 `ANPA_SQLSERVER_CA`。需要 TLS 证书可验证及可用的 `mssql` 可选依赖。目标 SQL Server 真机联调、生产压测、备份恢复及真实业务仍需验收。
- **跨模型验收**：固定任务、工具、权限和独立验收条件，比较不使用与使用同版 CodePlan 的通过率、返工和时延。只对实测任务承诺效果，不靠自动换模型拉平数据。
