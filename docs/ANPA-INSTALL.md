# Tidu ANPA 安装与部署

[English](ANPA-INSTALL.EN.md) · [本机接入远程服务](ANPA-LOCAL-ONBOARDING.md) · [ANPA 使用指南](ANPA-EVOLUTION.md)

两种方式都安装独立的 `@skillnull/tidu-anpa` 包，不依赖 Tidu（`@skillnull/tidu`）。安装后仍使用原来的 Agent 和模型。

只部署共享工具库时，用以下任一方式装包，再按工具库指南配置受管目录、成员身份和服务并发。客户端用 `tidu-anpa native tool-list` 检查工具库。下文的数据库迁移和 Worker 用于 CodePlan 服务。[共享工具库的启动与验收](./ANPA-EVOLUTION.md#共享工具库)

| 方式 | 适用场景 |
| --- | --- |
| [A. 直接从 npm 安装](#a-直接从-npm-安装) | 公网或内网已有包；个人试用或连接已有服务 |
| [B. 本地打包、远程部署](#b-本地打包远程部署) | npm 未发布、服务器不访问公共 npm，或需要预置内网服务地址 |

<a id="npm-install"></a>
## A. 直接从 npm 安装

**前置条件：** Node.js 22.14+、npm，以及所需包版本已发布。先执行 `node --version` 和 `npm --version`。

`npm install` 只把 CLI 装到本机，不会启动服务，也不会改宿主配置。个人可先跑合成演示；团队要使用已发布计划，需连接团队服务，再在工作区确认启用。

安装包自带默认共享入口 `dist/entry.anpa`。运行 `tidu-anpa native entry` 可离线查看，运行 `tidu-anpa native entry ./entry.anpa` 可导出。服务启动后，也可通过 `GET /v1/anpa/entry.anpa` 下载同一个文件。用 `native resolve ./entry.anpa <项目> <任务>` 读取计划时，客户端使用已配置的服务地址和成员令牌。首次发布前，已授权成员可查到空的共享计划索引。

1. **公网 npm：** 查询并安装。`E404` 时先核对注册表、包名和版本；公网包不可用时使用团队提供的内网包，或走方案 B，不要改装名称相似的包。

   ```bash
   npm view @skillnull/tidu-anpa dist-tags --registry https://registry.npmjs.org/
   npm install -g @skillnull/tidu-anpa --registry https://registry.npmjs.org/
   tidu-anpa --help
   ```

   团队建议将包名改为 `@skillnull/tidu-anpa@版本号` 固定已审核的版本。若系统不允许写全局目录，使用用户级 Node/npm 安装，不必用管理员权限运行 ANPA。

   **内网 npm：** 向团队获取 npm 注册表地址、已审核的包名与版本，以及 ANPA 服务地址、成员令牌和项目/任务类型。先完成内网网络和 npm 注册表认证，再执行以下命令（替换示例值）：

   ```bash
   npm view @company/tidu-anpa@1.2.3 version --registry https://npm.example.com/
   npm install -g @company/tidu-anpa@1.2.3 --registry https://npm.example.com/
   tidu-anpa --help
   ```

   用 `pack:anpa:internal --native` 生成的包默认使用 `tidu-anpa`。团队若通过 `--command` 改名，请在后续步骤使用实际包名和命令名。内网 npm 凭据只用于下载包，不是 `ANPA_TOKEN`。只有 `.tgz` 时，可按[制品安装步骤](#2-上传校验并安装)安装，不需要先发布到 npm。

2. **本机试用：** 在两个终端分别运行以下命令。服务默认仅监听 `127.0.0.1:9651`。示例不需要数据库或令牌，不调用模型，也不保存数据。若端口冲突，启动时用 `--port 19651`，并在客户端命令前设置 `ANPA_URL=http://127.0.0.1:19651`。

   ```bash
   # 终端 1：保持服务运行
   tidu-anpa serve
   ```

   ```bash
   # 终端 2：显式指定本机服务，避免使用其他环境的地址
   export ANPA_URL=http://127.0.0.1:9651
   tidu-anpa native connect
   tidu-anpa native demo
   ```

   `demo` 应返回 `passed: true`、`persisted: false`。试用结束在服务终端按 `Ctrl+C`。

3. **连接已有团队服务：** 不用启动本机服务。用密钥管理器注入成员令牌 `ANPA_TOKEN`，在同一终端运行：

   ```bash
   export ANPA_URL=https://anpa.example.com
   tidu-anpa native connect
   tidu-anpa native shared-index
   ```

   用团队的 ANPA HTTPS 根地址替换示例。内网包若已预置正确的服务地址，且环境没有其他 `ANPA_URL` 覆盖，可以省略 `export`。`connect` 检查连通，`shared-index` 验证成员能读取共享计划索引。索引为空时先确认是否已发布计划。接下来进入[工作区接入与验收](#接入工作区)。

<a id="remote-artifact"></a>
## B. 本地打包、远程部署

以下示例使用 POSIX 构建机、Linux 服务器和 MySQL。构建机需要 Node.js 22.14+、npm 和安装构建依赖的网络；服务器需要 Node.js 22.14+、npm、部署账号、MySQL 连接和同机 HTTPS 反向代理。服务器不需要源码或 TypeScript。先选定源码版本与实际 HTTPS 域名，再打包。

### 1. 在本地生成 `.tgz`

在源码根目录执行。安装构建依赖后，直接用 npm 生成 `.tgz`，无需启动 Docker 或数据库。普通包由客户端通过 `ANPA_URL` 配置远端地址。

```bash
npm install --no-package-lock
OUTPUT_DIR="$(mktemp -d /tmp/tidu-anpa-artifacts.XXXXXX)"
npm pack --workspace @skillnull/tidu-anpa --pack-destination "$OUTPUT_DIR"
cd "$OUTPUT_DIR"
shasum -a 256 ./*.tgz > SHA256SUMS
cat SHA256SUMS
```

**可选：直接分发自定义内网制品。** 用下面的命令替代上面的 `npm pack` 步骤，在源码根目录执行，然后再生成校验文件。它创建 `company-anpa-<版本>.tgz`，制品中的包名、CLI、Skill、API 服务标识和 MCP 服务名称均使用 `company-anpa`。用实际 HTTPS 服务地址替换示例。制品标记为 npm 私有包，供文件安装，禁止经 npm 发布。不要在制品中写入任何令牌或数据库密码。

```bash
npm run pack:anpa:internal -- --native \
  --command company-anpa \
  --url https://anpa.example.com \
  --output "$OUTPUT_DIR"
```

计划通过内网 npm 分发时，同时加 `--scope @company --registry https://npm.example.com/`，生成 `@company/company-anpa` 的待校验制品。

<a id="artifact-install"></a>
### 2. 上传、校验并安装

私有包可直接分发，或通过团队现有的内网 npm 流程发布。自定义名用于新生成的 MCP 注册，已有注册应核对命令路径。升级已安装的内网客户端时使用新包名。若旧包占用了同一可执行命令，先从相同 npm 安装目录卸载旧包，再安装新包。切换自定义服务前先更新客户端，以便 `native connect`、`demo` 和 `ready` 识别新服务标识。`--cache off` 可预置关闭诊断缓存；旧团队模式使用 `--project`，不能与 `--native` 混用。

在制品目录执行以下示例；替换 SSH 主机。生产环境通过可信渠道另行核对 SHA-256，不只信任与制品一起传输的校验文件。

```bash
scp ./*.tgz SHA256SUMS deploy@anpa.example.com:~/
```

登录服务器后执行；把文件名替换为实际制品名。安装在专用账号的用户级 npm 目录，服务管理器须使用能找到同一 Node.js 和 CLI 的 `PATH`。

```bash
cd "$HOME"
sha256sum -c SHA256SUMS
ARTIFACT='replace-with-actual-filename.tgz'
npm install -g --offline --ignore-scripts --omit=optional "./$ARTIFACT"
tidu-anpa --help
```

MySQL 驱动随制品分发；此命令不安装 SQL Server 所需的可选依赖。

<a id="server-startup"></a>
### 3. 初始化数据库并启动服务

1. 准备独立的 MySQL 8.4/InnoDB 数据库，库名以 `anpa_` 开头。通过密钥管理器向迁移进程注入 `ANPA_MYSQL_URL`；API 和 Worker 使用独立的运行账号。TCP 使用经验证的 TLS；私有 CA 用 `ANPA_MYSQL_CA`，同机 Unix socket 可用 `ANPA_MYSQL_SOCKET`。
2. 在仓库外创建仅服务账号可读的身份文件。用 `ANPA_IDENTITIES_FILE` 传入其绝对路径。键是成员高熵令牌的 SHA-256 十六进制摘要，不是令牌明文。按角色分别发凭据，不共用身份。

   ```json
   {"<令牌的SHA-256摘要>": {"tenant": "example", "user": "member-01", "role": "owner"}}
   ```

   要启用项目内置账号，在 API 设置 `ANPA_ACCOUNTS_FILE=/srv/anpa/private/accounts.sqlite`，目录仅允许服务账号访问。在上述文件中为首位管理员单独配置 `"role":"admin"`，使用独立的用户名和令牌摘要。文件内的管理员只能通过修改该文件并重启服务来变更。普通成员仍可使用原有的 `owner` 身份。

   团队安装包需要自动注册时，在 API 设置 `ANPA_REGISTRATION_TENANT=example`。仅对可信内网开放注册并在网关限流。能访问注册接口的客户端都可创建该租户的普通账号。关闭注册时移除该变量，已注册账号仍可使用。多进程须使用同一份账号库。不要在安装包中预置共享成员或管理员令牌。

3. 先运行迁移，再在不同进程运行 API 和 Worker；生产环境用服务管理器托管。需自动验收时，按<a href="./ANPA-EVOLUTION.md#personal-agent-自动验收">自动验收指南</a>另行配置独立验证器。Worker 不等于验证器。

   ```bash
   tidu-anpa native migrate
   tidu-anpa serve --port 9651
   # 另一进程
   tidu-anpa native work
   ```

4. 先在服务器检查 `curl -fsS http://127.0.0.1:9651/v1/anpa/health`；再由同机反向代理以 HTTPS 提供 `/v1/anpa/`，原样转发路径和 `Authorization`，限制网络访问、请求速率和并发。不直接暴露 `9651` 或数据库端口，也不要记录认证头或请求正文。

#### Linux：用 systemd 托管 API 和 Worker

1. 用专用的 `anpa` 系统账号运行服务。确认该账号可以执行 Node.js 和已安装的 `tidu-anpa`。以下以 `/opt/anpa/bin/tidu-anpa` 为例：替换成实际 npm 安装路径；若 Node.js 不在系统默认搜索路径中，在单元的 `Environment=PATH=...` 中加上 Node.js 的 `bin` 目录。
2. 迁移成功后，由密钥管理器或服务管理员分别写入 `/etc/anpa/api.env` 和 `/etc/anpa/worker.env`，文件权限 `0600`、由 root 管理。两个文件都设置自己的 `ANPA_MYSQL_URL`，按实际连接方式配置 CA 或 socket；API 文件还要设置 `ANPA_IDENTITIES_FILE`，其指向的文件必须对 `anpa` 账号可读。不要把迁移凭据或验证器令牌放进这两个文件。
3. 将下面的单元保存为 `/etc/systemd/system/anpa-api.service`。复制为 `anpa-worker.service` 时，将 `Description` 改为 `Tidu ANPA Worker`，`EnvironmentFile` 改为 `/etc/anpa/worker.env`，`ExecStart` 改为 `/opt/anpa/bin/tidu-anpa native work`。如已手动启动演示 API 或 Worker，先停止本次启动的那两个进程，避免端口占用或重复运行。

   ```ini
   [Unit]
   Description=Tidu ANPA API
   After=network.target

   [Service]
   User=anpa
   EnvironmentFile=/etc/anpa/api.env
   ExecStart=/opt/anpa/bin/tidu-anpa serve --port 9651
   Restart=on-failure
   RestartSec=5s
   NoNewPrivileges=true

   [Install]
   WantedBy=multi-user.target
   ```

4. 检查配置并启用两个服务；状态为运行中后，继续从员工端验收鉴权、取计划和回传。

   ```bash
   sudo systemd-analyze verify /etc/systemd/system/anpa-{api,worker}.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now anpa-api.service anpa-worker.service
   systemctl is-active anpa-api.service anpa-worker.service
   curl -fsS http://127.0.0.1:9651/v1/anpa/health
   ```

   启动失败时用 `sudo journalctl -u anpa-api -u anpa-worker -n 50 --no-pager` 查原因，分享日志前脱敏。此配置负责服务启动与故障重启，不会自动执行数据库迁移或安装新版 npm 包。

### 4. 在客户端验收

客户端可安装同一制品或使用已发布的同版本 npm 包。普通包设置 `ANPA_URL=https://anpa.example.com`；私有包已预置正确地址时可省略。由密钥管理器注入 `ANPA_TOKEN` 后执行：

```bash
tidu-anpa native entry
tidu-anpa native connect
tidu-anpa native shared-index
tidu-anpa native prepare sample compatibility
```

将 `sample compatibility` 换成团队已发布的项目与任务。`connect` 检查连通性，`shared-index` 读取成员所在租户的共享计划索引。`prepare` 返回非空版本表示已读取到可用计划。遇到 `401` 时检查令牌、身份文件和代理透传，遇到 `403` 时检查角色。计划版本为空时，核对项目、任务和发布状态。

## 升级与旧数据验收

1. **保留基线。** 记下旧制品版本、实际数据库与文件路径、一个已发布的 CodePlan 版本和一个流程已锁定的工具版本。已打开调用统计时，同时记录维护者可见的历史窗口。先用备份副本在预发布环境演练升级与恢复。
2. **停写并备份。** 暂停新写入和工具登记，让在途任务完成。支持 `analytics calls` 的实例应直接查询各自的统计，等相关租户的结果不再出现 `bufferedInThisProcess`。正常关闭 API、学习 Worker、独立 `native verify-queue` 和维护作业，包括共享同一统计 SQLite 文件的所有旧进程。旧版本进程仍可能按旧规则清理历史。全部进程退出后，在同一个停写窗口内备份各项存储。

   | 数据 | 一致性备份 |
   | --- | --- |
   | CodePlan、候选、发布历史、任务明细 | 为相应的 MySQL 或 SQL Server 实例创建可恢复的一致性备份。按部署保留其引用的对象、附件和归档。 |
   | 共享工具版本 | 备份 `ANPA_TOOL_LIBRARY_DIR` 的完整目录结构，并保留已锁定版本所需的可执行适配器和部署配置。 |
   | 调用统计 | 用 SQLite `.backup` 创建新的备份文件。若选择文件级备份，在所有写入进程正常退出后取一致快照。仍有未检查点的 WAL 时，主库文件和对应的 `-wal` 必须保存在同一快照中。 |
   | 项目账号和授权 | 对 `ANPA_ACCOUNTS_FILE` 单独执行 SQLite `.backup`。连同受保护的 `ANPA_IDENTITIES_FILE` 一起保管。恢复后核对本人查询和角色，尤其是备份后已撤销的授权。 |

3. **升级已配置的服务。** 保持原有数据库、工具目录和统计文件配置。配置了 CodePlan 数据库时，使用目标版本的制品运行 `tidu-anpa native migrate`。用同一版本启动 API、学习 Worker 和独立验证器。`serve` 启动时校验调用统计库，将 v1 及结构匹配的未标记 SQLite 库迁移到 v2。回退旧程序前先恢复升级前的调用统计快照。工具库按原有路径读取旧 v1 记录。遇到不支持的格式，先在备份副本上确认兼容路径。
4. **核对升级前的记录。** 用下列命令验证实际旧项目和工具版本。`prepare` 应返回既有共享计划版本。在线工具解析与新导出索引均应找到仍获授权的旧版本。统计由维护者用新版客户端检查，按已配置的数据源运行对应命令。

   ```sh
   tidu-anpa native prepare --shared sample compatibility
   tidu-anpa native tool-resolve report-summary 1.2.3
   tidu-anpa native tool-index upgrade-check-tools.anpa
   tidu-anpa native tool-resolve report-summary 1.2.3 upgrade-check-tools.anpa
   tidu-anpa native analytics storage
   tidu-anpa native analytics calls
   tidu-anpa native analytics tasks
   ```

   为索引选择未使用的目标路径。如果该页未包含目标工具，按 `next` 翻页。使用原客户端和相同输入执行一次旧流程，核对结果。启用 SQLite 调用采集后，用 `analytics calls` 的 `through` 核对窗口内的升级前调用日期，用 `analytics tasks` 的 `before` 核对日报。迁移保留已有数据。服务运行后，调用和任务日报只统计最近 90 个 UTC 自然日（含当天），过期统计由后台分批清理。任务明细同样默认保留 90 天，可通过 `ANPA_TASK_RETENTION_DAYS` 调整。需要保留更早的记录时，应保存升级前的备份。已被旧配置或旧版本清理的记录需从仍包含它们的备份取回。[共享工具库](./ANPA-EVOLUTION.md#共享工具库) · [ANPA 运行统计](./ANPA-EVOLUTION.md#anpa-运行统计)
5. **回退时用相容副本。** 先备份新版存储。优先在独立实例验证旧制品能否直接使用新版快照，以便保留升级后的写入。如果旧制品无法读取新版快照，使用升级前的相容备份。该备份只包含快照时点的数据。若新版已接收写入，保留前后两份快照，切换流量前先核对与补齐新增记录，或为这些记录保留可读入口。最后用旧制品完成原有入口验收。按需在旧制品上显式设置 `ANPA_TASK_RETENTION_DAYS`，避免其较短的默认值清理已恢复的任务明细。

本次用 `v2.0.0-rc.2` 制品在隔离环境生成测试数据。两种数据库都验收了重复迁移、原流程复跑、升级前备份恢复，以及从包含新版新增发布和任务记录的备份回退到旧制品。演练时为旧制品显式设置了任务明细保留期，以核对 45 天前的记录。

| 数据库 | 备份和结果核对 |
| --- | --- |
| MySQL 8.4.13 | 一致性逻辑备份。新版迁移前后的转储逐字节一致。两份备份分别恢复后，旧制品均成功执行原流程。 |
| SQL Server 2022 Developer（16.0.4335.5） | 数据库原生备份和恢复均启用校验，恢复后通过 `DBCC CHECKDB`。旧制品能读取对应发布、任务明细和日报，并成功执行流程。容器运行在 ARM64 上的 x86-64 模拟环境，生产支持范围见 [Microsoft 容器平台说明](https://learn.microsoft.com/en-us/sql/linux/install-upgrade/quickstart-install-docker?view=sql-server-ver16)。 |

<a id="host-setup"></a>
## 接入工作区

团队服务已部署？按[本机接入手册](ANPA-LOCAL-ONBOARDING.md)完成客户端安装、服务地址与令牌配置、宿主启用和实际任务验收。

在 macOS/Linux 的项目目录运行以下命令。将 `sample compatibility` 换成团队已发布的项目和任务类型。先确认能取到计划，再预览要接入的宿主和配置文件：

```bash
tidu-anpa native prepare sample compatibility
tidu-anpa native install sample compatibility --preview
tidu-anpa native install sample compatibility
```

- **确认并启用：** `prepare` 返回非空 `version` 后再继续；安装器只扫描 `PATH` 中已内置支持的 CLI，已有配置会跳过。正式安装输入 `y`，按宿主要求完成首次信任，再从同一目录启动原 CLI。宿主进程需继承 `ANPA_TOKEN`；若不能继承，可在预览和正式安装命令都加 `--save-token`，由安装器将令牌存入与服务地址绑定的本机私有配置，不写入项目。
- **如果要回传验收结果，从预览时就带上验证器：** 在两条 `native install` 命令末尾都加 `--verify /absolute/path/verify.json`，替换为团队提供的可信配置文件。配置的 `project`、`task` 必须与安装参数一致；只有获准共享且配置 `"report": "shared"` 才会回传结构化证据。注意已有配置会跳过，不要先装基础版再指望重跑安装器覆盖。
- **用原 CLI 验收：** 启动一条匹配任务，核对宿主是否取得计划、是否显示支持的授权提示；正常结束后，核对独立验证器是否产出证据，以及团队服务是否收到该次证据。`native demo` 通过不代表这条链路通过。部分宿主不支持终端授权提示；自建 Agent 需接入自身任务生命周期。详见<a href="./ANPA-EVOLUTION.md#宿主接入">原生钩子、通用 CLI 和自研接入</a>。
