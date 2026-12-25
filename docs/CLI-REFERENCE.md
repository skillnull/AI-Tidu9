# CLI 命令参考

[README](../README.md) · [使用实例](./EXAMPLES.md) · [English](./CLI-REFERENCE.EN.md)

## ⚡ 安装与调用方式

```bash
npm install -g @skillnull/tidu  # 持久安装，提供 tidu 命令
tidu setup                      # 自动配置并按提示重启宿主
tidu --help                   # 已安装后的总帮助
tidu <命令> --help             # 任意命令的专属帮助
```

`tidu help <命令>` 与 `tidu <命令> --help` 等价。帮助请求会在命令执行前返回，不会启动服务、修改配置或触发登录。

## 🧭 按任务快速找命令

| 我想要…… | 从这里开始 | 接下来 |
| --- | --- | --- |
| 第一次体验 | `tidu setup` | 确认是否重启宿主；重启后直接使用九门 |
| 纯终端配置 | `tidu start --cli` | 跟随五步交互向导 |
| 接入已安装客户端 | `tidu setup` | 离线安装连接器并保留宿主官方模型 |
| 切换九门、官方或第三方模型通道 | `tidu channel list` | 用 `tidu channel run` 显式执行 |
| 页面打不开或行为异常 | `tidu doctor` | 需要分享时改用 `tidu doctor --json` |
| 修改配置但暂不生效 | `tidu config set ...` | 确认后增加 `--activate` |
| 回滚或彻底移除 | `tidu restore` / `tidu uninstall` | 永久删除前必须明确确认 |

## 📋 命令总览

| 命令 | 用途 | 是否修改状态 |
| --- | --- | --- |
| `tidu start [--cli]` | 启动当前安装版型的服务组；可进入终端向导 | 启动进程；安装版不能切换到另一版型 |
| `tidu service [status|start|stop|restart] [service-id|all]` | 查看或操作前端、CLI 与接口服务 | `status` 不修改；其他动作修改服务状态 |
| `tidu setup [动作]` | 离线安装、验证、修复、更新或卸载客户端连接器 | 除 `verify` 外会修改客户端配置 |
| `tidu mcp` | 运行供Agent宿主调用的stdio MCP桥 | 否 |
| `tidu doctor` | 检查运行时、配置API和页面；可输出隐私安全报告 | 否 |
| `tidu clients` | 发现本机支持的客户端 | 否 |
| `tidu clients connect/switch/rollback codex` | 准备、切换或回滚 Codex 原生双模式与同对话续聊 | 是；官方账号和 thread 不变，所有托管项均可恢复 |
| `tidu channel list/run` | 查看或显式调用九门、官方宿主与厂商通道 | 否；调用会消耗所选通道额度 |
| `tidu account` | 查看Codex和Cursor的可复用登录状态 | 否 |
| `tidu account relogin/switch` | 调用宿主官方登录或切换流程 | 是，需要主动执行 |
| `tidu config` | 引导式配置，或查看、修改隔离草稿 | `set`会保存草稿，`--activate`才启用 |
| `tidu uninstall` | 清理九门自有连接器、Profile、数据与安装内容 | 是，需要输入 `DELETE` |
| `tidu restore` | 恢复最近一次个人数据快照 | 是，需要确认 |
| `tidu enterprise recover-admin` | 在服务器生成新的管理员密钥 | 是，记录安全审计 |
| `tidu version` | 显示版本 | 否 |

## 🩺 启动与诊断

```bash
tidu start [--cli]
tidu service status [--endpoint <url>]
tidu service <start|stop|restart> <service-id|all> [--endpoint <url>]
tidu doctor [--json] [--endpoint <url>]
tidu mcp [--endpoint <url>]
```

`start` 输出配置中心地址。已安装 CLI 固定为安装时选择的版型：个人版只提供个人命令，企业版只提供企业命令。本地仓库开发才同时提供 `-p` 与 `-e` 两套 npm 命令。企业版要求通过部署环境注入 `TIDU_POSTGRES_URL`。个人版连接企业控制面时只读企业信息。`doctor` 不修改配置；`--json` 生成隐私安全摘要。

常用启动环境变量：

| 变量 | 作用 |
| --- | --- |
| `TIDU_HOST`、`TIDU_PORT` | 监听地址和端口；个人版默认仅回环 |
| `TIDU_DATABASE_PATH` | 自定义SQLite路径；生命周期命令不会自动删除该路径 |
| `TIDU_PROVIDER`、`TIDU_PROVIDER_MODEL` | 可选的供应商与模型覆盖；默认使用当前已登录的 Codex 或 Cursor 宿主模型 |
| `TIDU_PROVIDER_API_KEY`、`TIDU_PROVIDER_BASE_URL` | OpenAI 兼容服务覆盖的运行时密钥和服务地址 |
| `TIDU_POSTGRES_URL` | 启用企业控制平面和PostgreSQL任务状态 |
| `TIDU_ENTERPRISE_ADMIN_KEY` | CLI 写入企业配置或控制企业服务时兑换短期管理员会话 |
| `TIDU_ENTERPRISE_BOOTSTRAP_KEY` | 部署端启用首次管理员初始化接口，须与员工网关令牌独立 |
| `TIDU_EDITION` | 安装时确定的运行版型；可用 `personal` 或 `enterprise` |
| `TIDU_ENDPOINT` | CLI默认管理地址，等价于 `--endpoint` |
| `OPENAI_API_KEY`、`OPENAI_MODEL` | CI或无宿主环境中的OpenAI官方API通道 |
| `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` | DeepSeek兼容通道 |
| `DASHSCOPE_API_KEY`、`DASHSCOPE_MODEL` | 阿里云百炼/千问兼容通道 |
| `ZHIPU_API_KEY`、`ZHIPU_MODEL` | 智谱GLM兼容通道 |
| `MOONSHOT_API_KEY`、`MOONSHOT_MODEL` | Moonshot/Kimi兼容通道 |
| `ARK_API_KEY`、`ARK_MODEL` | 火山方舟/豆包兼容通道 |
| `HUNYUAN_API_KEY`、`HUNYUAN_MODEL` | 腾讯混元兼容通道 |
| `TIDU_CHANNEL_BASE_URL`、`TIDU_CHANNEL_API_KEY`、`TIDU_CHANNEL_MODEL` | 自定义OpenAI兼容通道 |

密钥只应通过当前进程环境注入，不要写入命令历史、配置文件或 `--reason`。

## 🔌 连接器与客户端

```bash
tidu setup [install|verify|repair|update|uninstall] [--endpoint <url>]
tidu clients
tidu clients connect codex [--yes] [--endpoint <url>]
tidu clients switch codex <official|ai-tidu9> [--yes] [--endpoint <url>]
tidu clients rollback codex [--yes]
tidu-codex --install-desktop
tidu-codex --uninstall-desktop
```

`setup` 默认动作是 `install`，不要求预先启动运行时。它会为 Codex 准备九门原生 Agent 模式和续聊接入、为其他宿主安装所需连接器，并自动启动当前版型的全部服务，但保持官方模式生效。用 `clients switch codex ai-tidu9` 切到“九门赛博提督”，用 `clients switch codex official` 恢复用户最近的官方模型、Provider 与模型目录选择。切到九门时，显式 `--endpoint` 或 `TIDU_ENDPOINT` 会在同一事务内准备对应连接；未指定时沿用已安装地址。官方、公司或自定义上游只在九门配置页三选一，不会成为独立 Codex 模型项。官方账号、套餐和额度始终由官方 Codex 管理。九门自有备份只保留首次安装基线与最新回滚点。

macOS 默认目录只在九门模式通过 `CODEX_CLI_PATH` 注册启动器。`tidu-codex --install-desktop` 可显式准备启动器。切回官方或正常停止服务时，撤销九门的覆盖，恢复先前的可执行文件设置；之前没有覆盖时使用 Codex 应用默认设置。若已使用官方模型但还保留旧的九门启动覆盖，可以在配置页选择「恢复官方启动」，或再次执行 `tidu clients switch codex official`。若本机 HTTP 服务异常退出，下一次经九门启动器启动时确认连接被拒绝后也会恢复官方启动。启动设置变更后，已打开的 Codex 需完全退出并重新打开；不会强制退出应用。卸载会删除九门自有启动器。

若 Codex 仍通过九门接入运行，现有对话会通过官方 `thread/resume` 应用当前模式；若新版拒绝跨 Provider 恢复，则使用官方 `thread/fork` 和只含标识的映射保留原聊天入口。原生重试与自动压缩继续兼容续聊，已完成轮次不改写。命令执行与审批仍交给官方 CLI；接入不新增会话存储。

桌面启动时的组织设置读取、守护进程管理及帮助和协议生成命令直接交给官方 CLI，原样保留输出与退出状态；只有持续的 stdio app-server 会话进入恢复接入。

桌面登录和账号查询始终使用接受登录的同一个官方进程；九门执行使用独立原生进程，不复制官方令牌。

原生过程事件、命令输出和子 Agent 状态按官方数据透传，保留独立条目与增量，不合并为一行。官方目录与实际宿主版本匹配时，协议模板变化自动在下一轮生效；在途轮次继续由原进程处理。模型执行能力仍以九门实际路由声明为准；不兼容的协议变更需单独验证。

Codex 使用原生 Provider 接入，不注册九门 MCP。官方模式保留停用的九门 Provider 定义，避免历史聊天因 Provider 缺失而无法加载。Cursor 可使用 stdio 连接器作为传输层，但 `route_tidu_task` 仍进入与 Codex、CLI 和 OpenAI 兼容入口相同的 Agent 内核，传输协议不会绕过九门的规划、能力补位和验收。

企业服务器不执行员工电脑上的 `setup`，也不提供独立员工页面。员工安装个人版后，在本地页面的“企业接入”中填写管理员提供的公司链接。正式企业入口必须使用 HTTPS；本地开发仅允许回环地址使用 HTTP。企业配置在个人版中只读，并与个人草稿和生效配置分开保存。

## 👤 宿主账号与登录状态

```bash
tidu account
tidu account status [codex|cursor]
tidu account relogin [codex|cursor]
tidu account switch [codex|cursor] [--yes]
```

不指定宿主时默认操作Codex；`account` 和 `account status` 只显示官方CLI提供的脱敏状态。AI-Tidu9 不读取或复制宿主Token。`relogin`、`switch` 才会调用宿主官方流程，`switch --yes` 仅跳过 AI-Tidu9 自己的确认提示。

## 🔀 双通道与CI

```bash
tidu channel list [--json] [--endpoint <url>]
tidu channel run tidu --input-file prompt.txt --json
tidu channel run codex --input-file prompt.txt [--model <id>] --json
tidu channel run cursor --input-file prompt.txt --json
tidu channel run qwen --input-file prompt.txt [--model <id>] --json
```

`tidu`、`codex`、`cursor` 分别代表九门虚拟通道、Codex官方宿主和Cursor官方ACP。厂商通道包括 `openai`、`deepseek`、`qwen`、`glm`、`kimi`、`doubao`、`hunyuan`，另有 `custom`。通道必须显式选择，失败时不会静默切换供应商。

CI建议使用厂商API通道，并把密钥保存在CI Secret中。以下示例不把密钥写入参数或仓库：

```yaml
- name: Run AI-Tidu9 channel
  run: npx @skillnull/tidu channel run qwen --input-file .ci/prompt.txt --json > channel-result.json
  env:
    DASHSCOPE_API_KEY: ${{ secrets.DASHSCOPE_API_KEY }}
    DASHSCOPE_MODEL: qwen-plus
```

Codex和Cursor宿主通道适合已有官方登录的开发机。无交互CI不复用桌面端凭据，应使用独立API通道。Cursor执行 `tidu setup` 并重启后，可通过其连接器传输进入同一个九门 Agent 内核。

## ⚙️ 配置管理

```bash
tidu config [--endpoint <url>]
tidu config show [--endpoint <url>]
tidu config set --mode <managed|expert> \
  [--profile <id>] [--name <显示名>] [--activate] [--endpoint <url>]
```

- `config`：进入低门槛引导流程。
- `config show`：查看生效快照和两个隔离草稿。
- `config set`：至少提供 `--profile` 或 `--name`；必须指定 `--mode`。
- `--activate`：保存草稿，待健康检查通过且草稿与当前生效配置的修订均匹配时启用。其他操作已更新生效配置时，本次草稿仍保留。省略时只保存草稿。

## ♻️ 卸载、恢复与回滚

```bash
tidu uninstall [--confirm DELETE] [--endpoint <url>]
tidu restore [--yes]
```

`uninstall` 会清理 AI-Tidu9 连接器、专属Codex Profile及备份、默认数据、快照和检测到的全局npm安装。进程互斥文件不含配置或会话，保留以避免并发进程持有不同锁。`restore` 仅用于恢复旧版本留下的可恢复快照。

永久操作必须输入 `DELETE`，自动化环境可显式传入 `--confirm DELETE`。宿主账号、会话、无关插件、无关配置和自定义数据库路径不会被删除。

## 🏢 企业服务器操作

```bash
TIDU_POSTGRES_URL='<private-url>' \
tidu enterprise recover-admin --reason '<non-secret audit reason>'
```

该命令只能在可信服务器主机执行，可用于首次初始化和后续恢复。它生成一次性展示的新管理员密钥并写入安全审计。`--reason` 必填，且不能包含密码、Token或其他秘密。

## ANPA 工具库命令

以下命令由独立包 `@skillnull/tidu-anpa` 提供。通过环境配置 `ANPA_URL` 和 `ANPA_TOKEN` 连接受管工具库。 [服务启动与并发配置](./ANPA-EVOLUTION.md#共享工具库)

| 常用命令 | 用途 |
| --- | --- |
| `tidu-anpa dash [--all]` | 按表查看 CodePlan、工具、候选、桌面能力、账号、API 调用与任务统计。加 `--all` 展开看板明细。仅管理员可用。 |
| `tidu-anpa plans [<project> <task>]` | 列出已发布共享计划。下一页使用上一页返回的项目和任务游标。 |
| `tidu-anpa plans show <project> <task>` | 查看指定共享 CodePlan 的步骤、验收标准和版本。 |
| `tidu-anpa tools [after]` / `tidu-anpa tools show <id> <version>` | 分页查看已发布工具，或查询精确版本的用途和输入输出字段。 |
| `tidu-anpa tools call <id> <version> <inputs.json>` | 调用指定版本的服务端工具。 |
| `tidu-anpa tools run <capability> <inputs.json>` | 按能力选择授权工具。收到 `continue_in_host` 后，在已授权的宿主中继续。 |
| `tidu-anpa caps [after]` / `tidu-anpa caps --desktop` | 查看共享工具能力或团队桌面能力目录。 |
| `tidu-anpa help all` | 查看完整命令清单。用 `tidu-anpa help tools` 或 `tidu-anpa tools show --help` 查看分组和子命令。 |

`tools call` 和 `tools run` 的文件只放契约声明的输入字段。无参数的工具使用 `{}`。例如，一个服务端报表工具声明了 `period: string`，可将 `{"period":"current"}` 存到 `inputs.json`，再运行 `tidu-anpa tools call report 1.0.0 inputs.json`。实际工具 ID、版本、执行位置和参数以 `tools`、`tools show` 和 `caps` 为准。

| 命令 | 用途 |
| --- | --- |
| `tidu-anpa native route <json-file>` | 由受信宿主提交当前动作、已选对象和本地工具状态，接收[原生路由决策](./ANPA-API.md#宿主自动路由)。失败或拒绝时按决策交还宿主，禁止自动重放。 |
| `tidu-anpa native observe <json-file>` | 从获授权且通过验收的观察中自动提取场景流程及工具候选。 |
| `tidu-anpa native tool-candidates [after]` | 分页查看本人私有工具候选。 |
| `tidu-anpa native tool-candidate <id> [member]` | 查看本人候选，或由指派的独立复核人查看候选。 |
| `tidu-anpa native tool-candidate-next` | 以独立复核身份领取下一条待复核候选。服务默认自动领取。 |
| `tidu-anpa native tool-candidate-review <json-file>` | 记录候选决定和证据。服务默认自动判断并记录。 |
| `tidu-anpa native review-queue [--once]` | 自动处理工具、能力和计划队列，按契约、证据、内容安全和现行计划记录决定。单条失败后继续后续项。 |
| `tidu-anpa native tool-capabilities [after]` | 分页发现授权的能力及输入输出契约。 |
| `tidu-anpa native tool-dispatch <json-file>` | 用 `{capability,inputs}` 调用业务能力。响应包含服务端执行结果或宿主交接信息。 |
| `tidu-anpa tool-list [after]` | 分页查看授权的工具版本。短写 `tidu-anpa tools [after]`。 |
| `tidu-anpa native tool-publish <id> <version>` | 维护者将服务端暂存的受信版本发布到数据库。 |
| `tidu-anpa native tool-retire <id> <version>` | 维护者退役指定版本并保留原记录。 |
| `tidu-anpa native network-entry [file.anpa]` | 查看或保存[本租户的能力网络入口](./ANPA-API.md#能力网络入口)，列出已启用的计划、工具和桌面能力索引。 |
| `tidu-anpa native tool-index [file.anpa] [--after <cursor>]` | 查看或保存独立的工具索引页。 |
| `tidu-anpa native capability-index [file.anpa]` | 查看或导出已发布且未退役的团队桌面能力索引。 |
| `tidu-anpa native capability-import` | 维护者一次性从已配置的旧目录导入当前租户的桌面契约和审核记录，不覆盖现有数据库记录。 |
| `tidu-anpa native tool-resolve <id> <version> [file.anpa]` | 在线查看精确版本的契约，或从已导出的索引页离线读取。 |
| `tidu-anpa native tool-call <json-file>` | 用 `{id,version,inputs}` 调用授权工具。 |
| `tidu-anpa hosts [status] [host]` | 查看宿主的 MCP 接入、握手及重试状态。 |
| `tidu-anpa hosts connect [host] [--save-token]` | 用 ANPA 原生入口配置 MCP 并检查握手。可选保存与服务地址绑定的成员令牌，供宿主启动时使用。 |
| `tidu-anpa native host-link [--watch]` | 向服务回传本机宿主接入状态。服务要求修复时继续接入。`--watch` 由用户端常驻服务执行。 |
| `tidu-anpa native agent [status]` | 运行或查看用户端常驻服务。安装、注册和接口调用会按节流检查并拉起该服务。 |
| `tidu-anpa native mcp --tools [--http]` | 向 MCP 客户端提供工具库。 |
| `tidu-anpa native mcp --desktop [--http]` | 在支持 MCP 的宿主中注册一次，提供[桌面能力发现、快照和操作](./ANPA-API.md#mcp-桌面工具)。仅连接目标 Mac 上的 IPv4 回环 HTTP 后端。可同时加 `--tools`。 |

用 `tidu-anpa whoami` 查询本人。`tidu-anpa token`（短写 `tidu-anpa tok`）显示令牌来源和配置路径。服务端身份文件存放令牌摘要与角色，管理员令牌通过团队授权渠道领取。

管理员运行 `tidu-anpa permission`（短写 `tidu-anpa perm`）设置成员角色。终端依次提示管理员令牌、用户名和角色，令牌输入隐藏。自动化可用 `tidu-anpa permissions <用户名> <member|stats|admin>`。

`dash` 页尾的网页入口为当前服务域名下的 `/v1/anpa/dashboard`。在浏览器打开该地址，输入 ANPA 账号。普通账号只看到 CodePlan、工具与能力，管理员看到全部内容。管理员可在用户列表展开「宿主接入」，查看该账号各宿主的接入状态。未回传的宿主显示为未回传。注册成功后，服务保存接入状态并在未接入时要求本机继续修复。机器运行含该服务的客户端后，一次接口调用会按节流拉起用户端常驻服务并修复宿主接入。命令行 `dash` 仍使用管理员凭据。[本机、npm 与远程部署的访问方式](./ANPA-INSTALL.md#打开管理看板)

网页按工具、项目与任务、能力分组。同一工具只显示一行。管理员点右侧「调用」用另一张表列出调用者。点「详情」在右侧抽屉里切换版本，CodePlan 也可在抽屉里查看仍保留的发布历史。

用 `tidu-anpa users` 查看当前租户的业务用户和角色。用 `tidu-anpa users --ops` 单独查看服务器运维账号。启用远程控制后，可用 `tidu-anpa service <status|start|stop|restart>` 管理部署。命令行看板和用户列表校验租户管理员角色。网页看板按登录账号的角色展示。服务控制校验服务端身份文件中为控制租户配置的管理员。`dash`、`users` 和 `service` 均可从 `ANPA_ADMIN_TOKEN_FILE` 的绝对路径读取当前账号私有的令牌文件，或使用 `ANPA_TOKEN`。也可使用已有凭据配置，或在交互式终端隐藏输入。[启用远程控制](./ANPA-INSTALL.md#远程控制-docker-部署)

既有脚本可继续调用 `shared-index`、`tool-list` 和 `dashboard`，或沿用相应命令的 `native` 前缀。

CLI 的 CodePlan、工具、候选和桌面能力表在各条记录内显示阶段和时间。时间按北京时间显示。工具表的说明列写明用途、共享能力、执行位置，以及输入和返回字段。CodePlan 下方的处理队列显示服务报告的阶段与卡点。加 `--all` 展开看板返回的计划步骤、验收标准、工具调用方式和用户名单。工具候选表显示提交账号和该账号最近一次授权共享的 Git 用户名。没有可用 Git 名时显示 `–`。用户名单显示最近活动时间。

任务和 API 调用汇总只计算业务账号。API 调用总量为成功、失败和限流次数之和。只提供日聚合项数的服务会显示该值。

独立验收显示验收器是否轮询、草稿是否等待分派，以及已报告的策略缺失、等待证据和回放失败。工具候选在缺少独立复核身份时显示待分派。服务默认自动领取并按契约、证据、内容安全和现行计划记录决定。

「浏览器排障」显示等待钩子、已入库、等待验收、回放、发布及阻塞原因。发布后的浏览器工具可在 `native tool-list` 和 `native tool-capabilities` 查看。标为 `execution:"host"` 的能力由已授权的本机浏览器使用。[浏览器排障策略](./ANPA-API.md#浏览器排障沉淀)

`tidu-anpa native analytics <calls|tasks|users|storage|compare> [query.json]` 查询统计。`stats` 可查调用和任务汇总。只有 `admin` 可按用户查询，维护者可查存储和时段对照。[统计口径](./ANPA-EVOLUTION.md#anpa-运行统计) · [ANPA HTTP API 参考](./ANPA-API.md)

## ℹ️ 版本、帮助与退出码

```bash
tidu version
tidu --version
tidu -v
tidu help
tidu help config
tidu config set --help
```

成功返回退出码 `0`；参数错误、诊断失败、连接器不健康或安全边界拒绝返回非零退出码。自动化脚本应判断退出码，不要只匹配输出文字。
