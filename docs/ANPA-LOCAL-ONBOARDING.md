# Tidu ANPA 本机接入：连接远程团队服务

[English](./ANPA-LOCAL-ONBOARDING.EN.md) · [安装与部署](./ANPA-INSTALL.md)

**ANPA 服务部署在服务器。本机两种接入方式都不安装 Tidu（`@skillnull/tidu`），也不用运行 `tidu setup` 或启动本地数据库。**

| 方式 | 本机需要什么 | 怎么用 |
| --- | --- | --- |
| [一：安装 ANPA 接入包](#方式一安装-anpa-接入包启用原生钩子) | Node.js、npm、原 Agent CLI、`@skillnull/tidu-anpa` 或团队内网包 | 配置服务地址和成员令牌，工作区确认一次；之后通过原生钩子接入 |
| [二：不安装任何 Tidu 或 ANPA 包](#方式二本机不装包直接用远程-mcpcli-或-api) | 现有支持 HTTP MCP 的 Agent 与 SSH，或已有 HTTPS 对接的自建 Agent | 通过 SSH 隧道连接服务器的 MCP；也可通过 SSH 使用服务器 CLI，或直接调 API |

<a id="local-package"></a>
## 方式一：安装 ANPA 接入包，启用原生钩子

### 1. 向管理员拿到接入信息

| 信息 | 示例 / 核对事项 |
| --- | --- |
| ANPA 服务地址 | `https://anpa.example.com`，填 HTTPS 根地址，不带 `/v1/anpa`；内网服务先接入 VPN 或办公网络 |
| 客户端包 | npm 注册表、包名和已审核版本，或客户端 `.tgz` 与通过可信渠道提供的 SHA-256 摘要 |
| ANPA 成员令牌 | 由团队密钥管理器注入为 `ANPA_TOKEN`；不是 npm 下载凭据，也不是模型 API Key |
| 项目和任务类型 | 如 `sample` / `compatibility`，需要在你的租户内已有可读取的已发布计划 |
| 验收回传（可选） | 团队批准的验证器程序、配置文件及一条用于验收的测试任务；服务端需为该范围配置验收身份与权限 |

管理员：若服务还没启动，在服务器安装获准的 npm 包或<a href="./ANPA-INSTALL.md#2-上传校验并安装">上传并安装制品</a>，然后按<a href="./ANPA-INSTALL.md#3-初始化数据库并启动服务">初始化数据库并启动服务</a>完成迁移、服务启动和 HTTPS 接入。仅将包发布到 npm 不会创建团队服务。

### 2. 在本机安装 CLI（二选一）

先运行 `node --version` 和 `npm --version`，确认 Node.js 至少为 22.14。优先使用管理员指定、与服务器配套的版本。

**方式 A：从 npm 安装。** 按团队要求完成内网注册表认证，再替换示例包名、版本和注册表。若用公网包，将包名改为 `@skillnull/tidu-anpa`，使用团队核准的版本和[官方 npm 注册表](https://registry.npmjs.org/)。

```bash
npm install -g @company/tidu-anpa@1.2.3 --registry https://npm.example.com/
```

**方式 B：安装 `.tgz`。** 将客户端制品下载到本机，在文件所在目录执行。先把摘要和可信渠道提供的值核对一致，再安装。文件名请替换为实际文件名。

```bash
ARTIFACT='./company-tidu-anpa-1.2.3.tgz'
shasum -a 256 "$ARTIFACT"
# Linux 若没有 shasum，可用 sha256sum "$ARTIFACT"。
# 摘要一致后再执行：
npm install -g --offline --ignore-scripts --omit=optional "$ARTIFACT"
```

两种方式安装后都执行 `command -v tidu-anpa` 和 `tidu-anpa --help`。若团队打包时改了命令名，后文统一替换为实际名称。找不到命令时，检查当前终端使用的 Node 环境和 `npm prefix -g` 对应的 `bin` 是否在 `PATH` 中。

运行 `tidu-anpa native entry` 可离线查看安装包自带的 `entry.anpa`。如需文件副本，在选定目录运行 `tidu-anpa native entry entry.anpa`。

### 3. 连接服务并确认能取到计划

从终端进入实际的项目目录，替换下面的示例值。用团队密钥管理器把 `ANPA_TOKEN` 注入这个终端或执行进程；**不要**把真实令牌写进命令历史、项目文件或 npm 包。

```bash
cd "$HOME/work/sample"
export ANPA_URL='https://anpa.example.com'
ANPA_PROJECT='sample'
ANPA_TASK='compatibility'

tidu-anpa native connect
tidu-anpa native shared-index
tidu-anpa native prepare --shared "$ANPA_PROJECT" "$ANPA_TASK"
```

`ANPA_PROJECT` 和 `ANPA_TASK` 是此处方便传参的 Shell 变量。内网包若预置了正确地址、且没有旧的 `ANPA_URL` 覆盖，可以省略 `export`。`connect` 检查服务可达性，`shared-index` 检查成员鉴权并列出可见的共享计划。`prepare --shared` 返回非空 `version` 与 `plan` 时，表示已取到指定计划。已导出 `entry.anpa` 时，也可运行 `tidu-anpa native resolve entry.anpa "$ANPA_PROJECT" "$ANPA_TASK"`，通过同一个服务地址和成员令牌在线读取计划。

独立使用共享工具库时，沿用 `ANPA_URL` 与成员凭据，运行 `tidu-anpa native tool-list`。可用 `tidu-anpa native tool-index tools.anpa` 导出当前页，并用本地索引查看固定版本的契约。[工具发现、索引与调用](./ANPA-EVOLUTION.md#cli-调用与独立索引)

### 4. 在项目目录启用原生接入（二选一）

在同一终端和项目目录选择以下一组。`--preview` 不改配置。核对输出的服务地址、宿主、目标文件、首次信任要求和验收策略后，执行第二条，输入 `y` 确认。安装结果中预期宿主须为 `written`；安装器跳过已有配置，不会覆盖。

**只取计划，不回传验收结果：**

```bash
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --preview
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK"
```

**取计划并回传验收结果：** 首次安装就使用团队提供的验证器配置；不要先装基础版再重跑。

```bash
VERIFY_FILE="$HOME/.config/company-anpa/verify.json"
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --verify "$VERIFY_FILE" --preview
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --verify "$VERIFY_FILE"
```

将 `VERIFY_FILE` 换成真实绝对路径。配置的 `project`、`task` 必须匹配；`executable` 应指向独立、可信的可执行程序，由它核查实际交付证据。只有团队授权且文件配置 `"report": "shared"` 才发送结构化验收结果。不要使用仓库或模型临时生成的验证器来证明该任务通过。<a href="./ANPA-EVOLUTION.md#cli-原生钩子">验证器输入、输出和权限</a>

配置示例（按团队提供的实际值替换；这份 JSON 本身不包含验证逻辑）：

```json
{
  "project": "sample",
  "task": "compatibility",
  "executable": "/absolute/path/to/approved-verifier",
  "report": "shared"
}
```

**宿主怎样拿到令牌？** 默认继承启动环境里的 `ANPA_TOKEN`。若需从其他终端启动、又无法每次注入令牌，经团队允许可给所选组的两条命令都加 `--save-token`，在正式安装时将已注入的令牌保存到绑定服务地址的本机私有配置，不写入工作区。

### 5. 用原 CLI 验收

1. **启动宿主。** 在项目目录启动原 CLI，不用 `native run`。按安装预览和宿主的提示完成该工作区的首次信任。安装器只识别内置支持且在 `PATH` 上的 CLI；自研客户端按<a href="./ANPA-EVOLUTION.md#宿主接入">宿主接入指南</a>对接，不靠扫描自动启用。
2. **确认宿主实际收到计划。** 使用团队给出的测试任务，核对请求触发了原生钩子并使用了预期计划版本；仅终端里手动执行 `prepare` 成功不算宿主已接入。Cursor 是会话启动时取计划，验证时请开新会话。
3. **确认授权显示。** 支持宿主消息的入口会展示 ANPA 授权状态，但不会替你批准宿主工具权限。若预览为 `authorizationDisplay: not_supported`（如 Cursor 的原生入口），不要把看不到终端提示判为取计划失败，也不要把这项验收标成通过。
4. **确认验收与回传。** 若选择了回传方案，正常结束任务后核对验证器输出的证据引用和服务端回执。`feedback: recorded` 表示服务已收录证据，不代表验收结果一定是 `passed`；`queued` 表示待重试，不算送达。宿主不展示回执时，请管理员按项目、任务和证据引用核对服务端记录。

| 遇到的问题 | 先检查什么 |
| --- | --- |
| `connect` 失败 | VPN、服务域名、证书信任和服务器的 `/v1/anpa/` 代理；不要关闭 TLS 校验 |
| `shared-index` 或 `prepare` 返回 `401` / `403` | 令牌是否注入当前进程、代理是否转发认证头、租户与角色权限是否正确 |
| `prepare --shared` 的 `version` 为 `null` | 核对项目和任务类型，确认团队已发布对应计划且该成员可读 |
| 宿主未发现或提示已有配置 | 用 `tidu-anpa native detect` 检查发现结果；核对宿主可执行文件是否在 `PATH`。已有配置不要手工覆盖，先由管理员审核合并或迁移 |
| 没有收到验收结果 | 核对宿主是否正常结束，验证器是否匹配项目/任务、产出有效证据，分享是否获准；宿主退出不等于验收通过 |

<a id="no-local-package"></a>
## 方式二：本机不装包，直接用远程 MCP、CLI 或 API

### A. 用现有 Agent 接入服务端 HTTP MCP（推荐）

**服务器管理员：** 确认 ANPA API 已启动。将 `ANPA_TOKEN`（该成员的后端令牌）和新生成的独立 `ANPA_MCP_TOKEN` 注入服务器上的桥接进程，保持该进程运行。为每个成员配置独立桥接与端口，不共用一个后端身份。`ANPA_MCP_TOKEN` 可用 `openssl rand -hex 32` 生成，通过安全渠道发给对应成员；后端 `ANPA_TOKEN` 留在服务器。

```bash
# 在服务器运行；若 API 不在同机默认端口，换成实际服务根地址。
export ANPA_URL='http://127.0.0.1:9651'
tidu-anpa native mcp --http --port 37831
```

它会输出监听地址 `http://127.0.0.1:37831/mcp`。该桥接只监听回环，不是公网 MCP 网关。不要把端口直接暴露到公网，也不要转发浏览器 Origin 或关闭校验来绕过限制。

需要共享工具库的成员，可让管理员在同一个桥接命令中加 `--tools`，连接后调用 `anpa_tool_list` 验证可见范围。使用直连 HTTPS API 的客户端也可按同一成员范围调用工具。[MCP 与 HTTP 工具接口](./ANPA-EVOLUTION.md#接入-mcp-或直接调用-http)

**本机用户：** 确认管理员已允许 SSH 端口转发。把 `anpa-ssh.example.com` 和 `member` 换成经授权的服务器和 SSH 账号。保持这个终端运行：

```bash
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:37831:127.0.0.1:37831 member@anpa-ssh.example.com
```

本地和服务器的 MCP 端口用同一个值，因为桥接器会检查请求的 `Host` 与监听端口。如果本地端口冲突，请管理员分配另一个桥接端口，命令和地址一并替换。

在现有 Agent 的 MCP 设置里添加一项（各宿主界面不同，填写的是同一组参数）：

| 字段 | 值 |
| --- | --- |
| 名称 | `tidu-anpa` |
| 传输 | `Streamable HTTP`，不是 SSE 或 stdio |
| URL | `http://127.0.0.1:37831/mcp` |
| 请求头 | `Authorization: Bearer <管理员发给你的 ANPA_MCP_TOKEN>`；通过宿主的私有凭据设置填写，不提交到仓库 |

连接后，先确认宿主列出 `anpa_prepare`。用团队的项目与任务类型调用它，检查返回的 `version` 和 `plan`。任务结束后，仅在明确授权且有独立验收证据时调用 `anpa_finish`：用 `anpa_prepare` 返回的 `sharedBaseline` 确定范围、`revision` 和 `version`，并按<a href="./ANPA-EVOLUTION.md#personal-agent-自动验收">证据回传约定</a>提供 `evidenceRef` 与共享同意。**注册 MCP 不等于安装原生钩子**：任务何时调用工具由宿主或工作流决定；服务端桥接也不会接管本机文件或工具授权。

### B. 只用服务器 CLI，或由自建 Agent 调 HTTPS API

- **远程 CLI：** 从本机 `ssh member@anpa-ssh.example.com` 登入授权账号。在远端由团队配置服务地址和成员令牌后，运行 `tidu-anpa native shared-index` 和 `tidu-anpa native prepare --shared sample compatibility`。命令和文件路径都在服务器上；这不会把计划自动交给本机 Agent。
- **自建 Agent：** 使用现有 HTTPS 客户端和成员令牌调用 `POST /v1/anpa/shared-index` 发现共享计划。任务开始时调用 `POST /v1/anpa/sync` 并固定返回的 `prepared`，结束后按授权调用 `POST /v1/anpa/feedback`。Agent 负责生命周期调用与验收逻辑。见<a href="./ANPA-EVOLUTION.md#宿主接入">自研 Agent 接入</a>。
