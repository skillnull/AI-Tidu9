# Tidu ANPA 安装与部署

[English](ANPA-INSTALL.EN.md) · [打开管理看板](#打开管理看板) · [本机接入远程服务](ANPA-LOCAL-ONBOARDING.md) · [ANPA 使用指南](ANPA-EVOLUTION.md) · [HTTP API 参考](ANPA-API.md)

独立包 `@skillnull/tidu-anpa` 提供 CLI、MCP 和本机驱动。部署服务可用 MySQL 或 SQL Server 保存已发布记录。桌面驱动在目标 Mac 上运行，团队目录由服务端维护。[桌面配置](./ANPA-API.md#桌面示范与复用)

| 方式 | 适用场景 |
| --- | --- |
| [A. 直接从 npm 安装](#a-直接从-npm-安装) | 公网或内网已有包；个人试用或连接已有服务 |
| [B. 本地打包、远程部署](#b-本地打包远程部署) | npm 未发布、服务器不访问公共 npm，或需要预置内网服务地址 |

## 打开管理看板

看板由 ANPA API 服务提供，路径固定为 `/v1/anpa/dashboard`。页面再加载同域的 `/v1/anpa/dashboard.css` 和 `/v1/anpa/dashboard.js`。服务器需要运行包含网页看板的版本。在浏览器输入 ANPA 账号。普通账号只看到 CodePlan、工具与能力。管理员看到全部内容。

当前标签页用 `sessionStorage` 保存服务端加密的登录票据，刷新页面会继续使用该票据。退出会清除此标签页的票据。服务重启、凭据撤销或角色变更后需要重新登录。

| 使用方式 | 浏览器地址 |
| --- | --- |
| 在自己的电脑运行 API | `http://127.0.0.1:9651/v1/anpa/dashboard`。如果改了 `serve --port`，使用实际端口。 |
| 在服务器或容器运行 API | `https://anpa.example.com/v1/anpa/dashboard`。使用 API 的实际 HTTPS 域名及端口。 |
| 从 npm 安装客户端并连接已有团队服务 | 直接打开团队服务的 HTTPS 根地址加 `/v1/anpa/dashboard`。 |

**本机启动。** 从 npm 安装包含网页看板的 `@skillnull/tidu-anpa` 版本后，创建仓库外的私有目录。按服务初始化步骤准备管理员身份文件，使用绝对路径配置身份文件和本机 SQLite 账号库，再启动服务。SQLite 账号库可在首次启动时创建。需要查看团队已发布的工具、CodePlan 和能力时，访问保存这些数据的团队服务，或将自己运行的服务接入相应数据源。<a href="#3-初始化数据库并启动服务">管理员身份配置</a>

```bash
ANPA_IDENTITIES_FILE=/absolute/private/path/identities.json \
ANPA_ACCOUNTS_FILE=/absolute/private/path/accounts.sqlite \
  tidu-anpa serve --port 9651
```

**远程部署。** 在 HTTPS 网关中将 `/v1/anpa/` 原样转发到 API，保留 `Authorization`、Cookie 和 `anpa-dashboard-session`。看板页面、样式和脚本都用 `GET` 加载，登录和加载明细使用同域 `POST`，其中用户列表走 `/v1/anpa/users`。部署后在实际域名检查页面、`/v1/anpa/dashboard.css` 和 `/v1/anpa/dashboard.js` 都能打开，再用 ANPA 账号登录并加载一项明细。使用内网证书时，先按部署方的指纹和信任流程配置浏览器。

如果已用 CLI 连接服务，`tidu-anpa dash` 成功后会打印网页地址。通过 `ANPA_URL` 指定服务时，填写根地址，例如 `https://anpa.example.com`。

看板用卡片展示汇总，各类记录使用标签页。列表的搜索、总数和翻页在同一工具栏，每页可选 10、20 或 50 条。打开记录详情后，选定版本即可滚动查看该版本的全部步骤、验收标准、进度和结果。点击流程图的节点可跳到对应行，点击遮罩可关闭抽屉。已发布的 CodePlan、工具、共享能力和桌面能力显示留存期内的使用次数。普通账号只看到次数。管理员点右侧「调用」或次数，用另一张表列出该条目的使用时间、ANPA 账号和 GitLab 账号。本机执行工具在分发给授权宿主时计入使用。管理员可从用户列表点击「查看任务」直接打开该用户的任务，从中打开单条任务可查看执行与验收。管理员点击「命中明细」可查看该用户命中的已发布条目及最近使用时间，再点次数可查看对应时间和用户。管理员展开「宿主接入」可查看该账号的接入诊断，以及各宿主的接入状态。未回传的宿主显示为未回传。注册后若宿主尚未接入，服务会要求本机继续修复，并在超过 5 分钟仍未接入时后台诊断。用户端常驻服务由安装、注册或一次接口调用拉起，随后定时核对宿主并处理客户端升级。机器换上含该服务的客户端后，再成功调用一次接口，就会拉起常驻服务并修复宿主接入。看板中的计划、工具、候选、桌面能力、账号和任务分组都显示对应记录时间。

「工具与能力」提供三个视图。「按工具」中同一工具只显示一行。管理员还能看到尚未对应已发布工具的候选，候选单独成行。每行显示说明，写明用途、共享能力、执行位置，以及输入和返回字段。说明若只是重复工具名或能力名，看板改用这些契约字段生成说明。管理员点右侧「调用」打开调用者表。「按共享能力」按用途查找已发布的工具，并同样显示说明。「桌面能力」显示可在电脑上执行的动作及其审核状态，并说明这些动作在已授权电脑上执行。

管理员在「API 调用」点击某一行的「详情」，可以按业务调用者查看该操作在对应统计日期的调用、成功、失败和限流。详情显示 ANPA 账号和 GitLab 账号。除用户列表外，其他列表只显示 GitLab 账号名。统计粒度为每天每项操作每位调用者。最近调用时间以北京时间显示到毫秒，仅留存日汇总的历史数据以日期显示。按日汇总仍使用服务端的统计日期。任务统计显示执行、通过、失败和成本，不显示耗时。

管理员看到的用户列表、用户总数、按 GitLab 用户分组的任务、任务汇总与 API 调用统计只包含业务账号。用户列表同时显示 ANPA 账号来源和 GitLab 关联状态。使用 `tidu-anpa users --ops` 单独查询服务器运维账号。

### 关联 GitLab 账号

ANPA 在安装注册、托管宿主连接和准备任务时自动读取安装者的 GitLab 账号。账号从这台电脑的本地 Git 配置读取：当前仓库、用户主目录，以及其他本地仓库里的 `gitlab.user`、`user.name` 或 `user.email` 账号名，以及 `gitlab.url`、`gitlab.host` 或 GitLab `remote.*.url`。当前仓库指向 GitHub 时，继续读取本机其他仓库的 GitLab 配置。本地 Git 配置不足时，再读取本机账号记录和 GitLab CLI。已有 ANPA 账号在下一次连接或准备任务时自动更新，无需重新注册。

看板直接显示自动读取到的 GitLab 账号。可选的 `ANPA_GITLAB_BINDINGS_FILE` 仍可提供稳定用户 ID；未配置时，服务用实例地址和用户名生成稳定分组。

```json
{
  "example-tenant": {
    "anpa-account": {
      "origin": "https://gitlab.example",
      "id": "42",
      "username": "example-member"
    }
  }
}
```

任务按 GitLab 实例根地址和账号归组。内网 HTTP 实例的地址也可作为身份标识。ANPA 仍使用其独立的 HTTPS 地址连接。本机读到的账号更新后，同一账号的历史任务也会出现在对应组里。[任务回传 API](./ANPA-API.md#任务内容与分页)

<a id="npm-install"></a>
## A. 直接从 npm 安装

**前置条件：** Node.js 22.14+、npm，以及所需包版本已发布。先执行 `node --version` 和 `npm --version`。

`npm install` 将软件包装到本机，不会启动服务，也不会改宿主配置。个人可先跑合成演示；团队要使用已发布计划，需连接团队服务，再在工作区确认启用。

连接后用 `native network-entry` 查看启用的目录，用 `native entry` 离线读取随包分发的共享计划入口。[入口差异](./ANPA-API.md#能力网络入口)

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

   配置 MySQL 或 SQL Server 后，计划、工具版本、团队桌面契约、项目账号、权限和调用统计都使用同一个关系数据库。全新团队安装无需设置 SQLite 文件路径。只有未配置关系数据库的轻量服务才使用 `ANPA_ACCOUNTS_FILE` 和 `ANPA_ANALYTICS_FILE` 启用相应的 SQLite 存储。

   在身份文件中为首位管理员单独配置 `"role":"admin"`，使用独立的用户名和令牌摘要。变更该管理员需要编辑文件并重启服务。现有 `owner` 凭据继续可用。

   团队安装包需要自动注册时，在 API 设置 `ANPA_REGISTRATION_TENANT=example`。仅对可信内网开放注册并在网关限流。能访问注册接口的客户端都可创建该租户的普通账号。关闭注册时移除该变量，已注册账号仍可使用。多进程须使用同一份账号库。不要在安装包中预置共享成员或管理员令牌。

3. 先运行迁移，再在不同进程运行 API 和 Worker；生产环境用服务管理器托管。API 启动后默认自动审核待审候选。候选入队后立即处理，队列清空后每 15 秒兜底巡检一次。设置 `ANPA_AUTO_REVIEW=off` 可关闭服务内循环。需独立回放时，按<a href="./ANPA-EVOLUTION.md#personal-agent-自动验收">自动验收指南</a>另行配置独立验证器。Worker 不等于验证器。审核标准见<a href="./ANPA-EVOLUTION.md#自动审核">自动审核</a>。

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
tidu-anpa native network-entry
tidu-anpa native shared-index
tidu-anpa native prepare sample compatibility
```

将 `sample compatibility` 换成团队已发布的项目与任务。`connect` 检查连通性，`shared-index` 读取成员所在租户的共享计划索引。`prepare` 返回非空版本表示已读取到可用计划。遇到 `401` 时检查令牌、身份文件和代理透传，遇到 `403` 时检查角色。计划版本为空时，核对项目、任务和发布状态。

## 远程控制 Docker 部署

为同一台主机上的 Docker 部署按需启用。使用独立的宿主机服务管理器运行下列入口，确保 ANPA 容器停止时控制进程仍在线。替换示例中的 Node.js、安装路径、租户和容器名。

```bash
ANPA_IDENTITIES_FILE=/srv/anpa/identities.json \
  /usr/bin/node /opt/anpa/node_modules/@skillnull/tidu-anpa/dist/native/service-control-server.js \
  --tenant example --container anpa --port 9653
```

控制进程需要读取身份文件并访问本机 Docker socket。把现有受限 HTTPS 网关的 `/v1/anpa/service/` 单独转发到 `127.0.0.1:9653`，保留来源限制、限流和 Authorization 头，为控制请求保留至少 70 秒的读取超时。控制进程仅绑定回环地址，按请求读取身份文件并校验控制租户配置的管理员。宿主机管理员仍可直接用 Docker 操作容器。

## 升级与旧数据验收

1. **保留基线。** 记下旧制品版本、实际数据库与文件路径、一个已发布的 CodePlan 版本和一个流程已锁定的工具版本。已打开调用统计时，同时记录维护者可见的历史窗口。先用备份副本在预发布环境演练升级与恢复。
2. **停写并备份。** 暂停新写入和工具登记，让在途任务完成。支持 `analytics calls` 的实例应直接查询各自的统计，等相关租户的结果不再出现 `bufferedInThisProcess`。正常关闭 API、学习 Worker、独立 `native verify-queue` 和维护作业，包括共享同一统计 SQLite 文件的所有旧进程。旧版本进程仍可能按旧规则清理历史。全部进程退出后，在同一个停写窗口内备份各项存储。

   | 数据 | 一致性备份 |
   | --- | --- |
   | CodePlan、候选、发布历史、任务明细 | 为相应的 MySQL 或 SQL Server 实例创建可恢复的一致性备份。按部署保留其引用的对象、附件和归档。 |
   | 共享工具版本 | 数据库模式随库备份。另存受信暂存记录及适配器，保留固定版本所需的部署配置。无数据库时备份完整的 `ANPA_TOOL_LIBRARY_DIR`。 |
   | 私有工具候选和桌面能力 | 保护 `ANPA_TOOL_CANDIDATES_DIR` 及已配置的 `ANPA_DESKTOP_POLICY_FILE`，恢复时核对文件归属、访问权限和当前应用授权。 |
   | 团队能力目录 | 数据库模式随库备份。文件模式或迁移前单独备份 `ANPA_CAPABILITY_CATALOG_DIR`。恢复后核对审核、发布和退役状态。 |
   | 调用统计 | 关系数据库已统一保存时随数据库备份。升级自 SQLite 的实例使用 `.backup` 生成独立快照。文件级备份应在所有写入进程退出后执行，尚未检查点的 WAL 与主文件一起保留。 |
   | 项目账号和授权 | 统一存储时随关系数据库备份。升级自 SQLite 时单独备份 `ANPA_ACCOUNTS_FILE`，并保护独立的 `ANPA_IDENTITIES_FILE`。恢复后验证用户名和角色，核对备份后已撤销的权限。 |

3. **升级已配置的服务。** 保留现有数据库和工具目录。从目标制品运行 `tidu-anpa native migrate` 更新表结构，再用同一制品启动 API、Worker 和验证器。旧调用统计表缺少毫秒时间列时，由迁移账号或数据库管理员为 `anpa_call_metrics` 添加可空的 `last_call_at BIGINT` 列。API 和 Worker 继续使用原有运行权限。升级自 SQLite 时，在首次启动 API 前，将 `ANPA_ACCOUNTS_FILE` 和 `ANPA_ANALYTICS_FILE` 指向停写后保留的旧库。服务通过运行账号将数据各导入一次，核对用户名、角色、令牌摘要和调用汇总，后续运行只读写关系数据库。全新部署省略这两个变量。若旧库格式不受支持，先用备份副本核实迁移路径。原 SQLite 文件保留用于回退。

   **从旧文件目录切换。** 启用数据库后，工具库和团队目录不会自动读取旧文件授权。在恢复写入前，维护者按租户完成两项核对。

   - 逐项核对仍应生效的工具、版本和成员。`ANPA_TOOL_LIBRARY_DIR` 仅作受信暂存区。用 `tidu-anpa native tool-publish <id> <version>` 发布每个获准版本。不要重新发布已撤销的版本。
   - 将 `ANPA_CAPABILITY_CATALOG_DIR` 指向原团队目录。在该租户写入新桌面记录前执行一次 `tidu-anpa native capability-import`，核对导入总数和审核、发布、退役状态。数据库已有该租户记录时停止导入，不合并或覆盖。用成员身份检查 `native network-entry` 和 `native capability-index`，确认退役动作未重新出现。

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

   为索引选择未使用的目标路径。如果该页未包含目标工具，按 `next` 翻页。使用原客户端和相同输入执行一次旧流程，核对结果。升级或迁移调用统计后，用 `analytics calls` 的 `through` 核对窗口内的升级前调用日期，用 `analytics tasks` 的 `before` 核对日报。迁移保留已有数据。服务运行后，调用和任务日报只统计最近 90 个 UTC 自然日（含当天），过期统计由后台分批清理。任务明细同样默认保留 90 天，可通过 `ANPA_TASK_RETENTION_DAYS` 调整。需要保留更早的记录时，应保存升级前的备份。已被旧配置或旧版本清理的记录需从仍包含它们的备份取回。[共享工具库](./ANPA-EVOLUTION.md#共享工具库) · [ANPA 运行统计](./ANPA-EVOLUTION.md#anpa-运行统计)
5. **回退时用相容副本。** 先备份新版存储。优先在独立实例验证旧制品能否直接使用新版快照，以便保留升级后的写入。如果旧制品无法读取新版快照，使用升级前的相容备份。该备份只包含快照时点的数据。若新版已接收写入，保留前后两份快照，切换流量前先核对与补齐新增记录，或为这些记录保留可读入口。最后用旧制品完成原有入口验收。按需在旧制品上显式设置 `ANPA_TASK_RETENTION_DAYS`，避免其较短的默认值清理已恢复的任务明细。

本次用 `v2.0.0-rc.2` 制品在隔离环境生成测试数据。两种数据库都验收了重复迁移、原流程复跑、升级前备份恢复，以及从包含新版新增发布和任务记录的备份回退到旧制品。演练时为旧制品显式设置了任务明细保留期，以核对 45 天前的记录。

| 数据库 | 备份和结果核对 |
| --- | --- |
| MySQL 8.4.13 | 一致性逻辑备份。新版迁移前后的转储逐字节一致。两份备份分别恢复后，旧制品均成功执行原流程。 |
| SQL Server 2022 Developer（16.0.4335.5） | 数据库原生备份和恢复均启用校验，恢复后通过 `DBCC CHECKDB`。旧制品能读取对应发布、任务明细和日报，并成功执行流程。容器运行在 ARM64 上的 x86-64 模拟环境，生产支持范围见 [Microsoft 容器平台说明](https://learn.microsoft.com/en-us/sql/linux/install-upgrade/quickstart-install-docker?view=sql-server-ver16)。 |

## 注册 DSH 桌面插件

支持 [MCP 桌面工具](./ANPA-API.md#mcp-桌面工具)的宿主可直接注册 stdio 或同机 HTTP 提供者。允许加载 Cordis 插件的 DSH 宿主也可按以下方式单独接入。

1. 在目标 Mac 上运行 `tidu-anpa native mcp --http --desktop`。使用当前用户持有的普通 JSON 文件（权限 `0600`），仅含 `url` 和 `token`，分别填写桥接进程返回的本机地址和专用 MCP 令牌。
2. 将同一版本的 `dist/native/desktop/dsh.js` 和 `dist/native/desktop/mcp-tools.js` 放在宿主获准读取的同一 ESM 目录。将以下条目加入获授权的 Cordis 装配，按实际位置替换占位符，重新加载后在新对话中[验收调用](./ANPA-EVOLUTION.md#从桌面示范学习)。

```yaml
- id: anpa-desktop
  name: '<插件目录>/dsh.js'
  config:
    connectionFile: '<连接文件绝对路径>'
```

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
