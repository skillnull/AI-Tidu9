# 团队流程平台接入指南

[English](./TEAM-AGENT.EN.md) · [本地开发](./LOCAL-DEVELOPMENT.md)

本指南描述团队流程平台的既有兼容入口。安装并启动独立 Tidu ANPA 服务可处理 CodePlan 和共享工具库。两条部署路径使用各自的数据和成员凭据。 [Tidu ANPA 安装与部署](./ANPA-INSTALL.md) · [共享工具库](./ANPA-EVOLUTION.md#共享工具库)

Tidu ANPA 的兼容命令可以连接团队流程平台。成员使用已有的 AI 宿主、模型和本地工具规划、实施和检查；协调服务校验步骤、推进任务并记录 Trace，由独立验收者判定交付结果。默认不配置服务端模型，个人版与企业版入口不变。

## AI Native 流程

`目标 → 固定项目规则 → Agent 规划 → 本地实施 → 本地检查 → 独立验证 → Trace`

- 首次提交时固定项目和规则版本。`planning` 提供阶段、版本化规划 ID 和可选的失败摘要。客户端只提出该阶段的一个步骤，九门校验后才签发可执行的步骤 ID；客户端不能跳过检查或验收。
- 本地失败或独立验证退回时，九门带着失败证据发出新规划请求。客户端断开也会保留已收回执；接续同一任务即可。每个任务最多签发八个本地步骤。
- 本地检查通过后，提交确切的 Git 提交 SHA。任务停在 `waiting_verification`，直到独立身份验证该 SHA；换一个 SHA 或普通成员自报通过均不能完成任务。验证凭据只交给受信人员或已核验提交和检查结果的 CI。服务不自动创建 MR、不触发 CI、不合并或发布。
- Trace 存在专用 SQLite：任务 ID 同时是 Trace ID。`team_tasks` 每个任务一行，状态、递增版本、幂等回执和按顺序排列的事件一起保存。`status` 返回规则版本、服务器时间、操作者、规划摘要、步骤结果和独立验证。它不采集完整提示词、源码、原始日志或密钥，也不是防篡改审计系统。

## 服务端部署与本地开发

两条路线运行同一套协调服务。启动前将 [配置样例](../config/docker/team.example.json) 复制到仓库外，填写项目、规则和独立身份。SQLite 路径指向专用的可写目录，不复用其他运行时的数据库。仅允许服务账号访问真实配置和数据。

| 变量 | 值 |
| --- | --- |
| `TIDU_TEAM_CONFIG` | 配置文件路径，格式见下例 |
| `TIDU_TEAM_DATABASE` | 可选，覆盖配置里的 `storage.path` |
| `TIDU_TEAM_MODEL_URL`、`TIDU_TEAM_MODEL` | 默认都不设；已有服务端规划部署可继续同时设置两项 |
| `TIDU_TEAM_MODEL_KEY` | 仅上述兼容模式需要时注入 |
| `TIDU_TEAM_PORT`、`TIDU_TEAM_HOST` | 可选，默认 `9650`、`127.0.0.1` |

配置示例（占位符不可用于启动，请为每位使用者生成独立高熵令牌，例如 `openssl rand -hex 32`）：

```json
{
  "storage": { "path": "/absolute/path/to/team.sqlite" },
  "policy": {
    "project": "sample-web",
    "version": "1",
    "rules": "Limit edits to the requested page. Run the project checks and record the checked commit."
  },
  "actors": [
    { "id": "developer", "role": "member", "token": "<member-token>" },
    { "id": "reviewer", "role": "verifier", "token": "<distinct-verifier-token>" }
  ]
}
```

本机用 `curl --fail http://127.0.0.1:9650/health` 确认服务进程可用。远程部署由 HTTPS 反向代理转发服务，保留 `Authorization`，不要在代理日志中记录认证头或请求体。单实例运行；用 SQLite 备份工具或停机备份。修改规则时提高 `version`；替换凭据后重启即可撤销旧访问，不清理任务库。一个实例服务一个项目；每位成员只能读取自己的任务，验证角色可以检查该项目的任务。

## 部署与安装路线

运行 Node 版服务或成员客户端需要 Node.js 22.14 或更新版本。成员包没有运行时 npm 依赖，不绑定模型、不启动守护进程，也不修改宿主配置。

<a id="official-npm"></a>

### 方式一：官方 npm

管理员使用同时包含两个包的已发布版本。设置 `TIDU_TEAM_CONFIG` 为上节的真实配置路径，在服务器运行：

```bash
VERSION='<已发布版本>'
SERVER_DIR="$HOME/.local/share/tidu-team-server"
npm install --prefix "$SERVER_DIR" "@skillnull/tidu@$VERSION"
"$SERVER_DIR/node_modules/.bin/tidu-team-server" --check-config
"$SERVER_DIR/node_modules/.bin/tidu-team-server"
```

成员只装同版本的轻量包。设置 `AI_NATIVE_URL` 为管理员提供的 HTTPS 服务根地址，安全注入个人 `AI_NATIVE_TOKEN` 后执行 `connect`：

```bash
VERSION='<与服务匹配的版本>'
CLIENT_DIR="$HOME/.local/share/tidu-anpa"
npm install --prefix "$CLIENT_DIR" "@skillnull/tidu-anpa@$VERSION"
"$CLIENT_DIR/node_modules/.bin/tidu-anpa" connect
```

**等待 npm 上架时**，走下面的源码部署路线。仅试用官方默认客户端时，可从仓库根目录运行 `npm install --no-package-lock` 和 `npm pack --workspace @skillnull/tidu-anpa`，再用生成的 `.tgz` 的绝对路径替代 npm 包名。

<a id="internal-npm"></a>

### 方式二：定制源码并发布到内网 npm

**1. 在内网部署协调服务。** 项目规则、成员身份和 SQLite 用上面的配置文件调整；需要改代码或 Skill 时，在团队维护的源码中定制。Node 部署从仓库根目录执行，启动前设置 `TIDU_TEAM_CONFIG`：

```bash
npm install --no-package-lock
npm run build:tidu
node packages/tidu/dist/team/server.js --check-config
node packages/tidu/dist/team/server.js
```

本地调试可用 `node --import tsx packages/tidu/src/team/server.ts`。长期运行时交给系统服务管理器或容器；内网服务器不能访问 npm 时，在构建机制作[免 npm 自托管部署包](./SELF-HOST.md)，把镜像传入内网。通过内网 HTTPS 反向代理提供服务根地址，例如 `https://anpa.example.test`。

**2. 在构建机打包，再发布到团队的私有 npm。** 在仓库根目录操作，构建机未安装依赖时先执行 `npm install --no-package-lock`，并准备好 `tar`。使用团队自己的 scope。`--url` 填 ANPA 服务根地址，`--project` 与服务的 `policy.project` 一致；`--registry` 是用于分发客户端的 npm 仓库，不是 ANPA 服务地址。制品输出目录必须在源码仓库外。

```bash
ANPA_SCOPE='@example-team'
ANPA_REGISTRY='https://npm.example.test/repository/team/'
ANPA_DIST="$(mktemp -d)"
ANPA_VERSION="$(node -p "require('./packages/tidu-anpa/package.json').version")"
npm run pack:anpa:internal -- \
  --scope "$ANPA_SCOPE" --registry "$ANPA_REGISTRY" \
  --url 'https://anpa.example.test' --project 'sample-web' --output "$ANPA_DIST"
```

命令只生成 `.tgz`，不会发布。制品沿用源码版本，包含 CLI、MCP 入口和 Skill；只预置服务地址和项目，不包含 `team.json`、成员或验收令牌。发布前用团队的发布账号登录私有仓库，并将此 scope 关联到该仓库。不要复用官方发布命令，也不要将内网制品上传到公开仓库。

```bash
(
  cd "$ANPA_DIST" &&
  test "$(npm config get "${ANPA_SCOPE}:registry")" = "$ANPA_REGISTRY" &&
  npm publish "./${ANPA_SCOPE#@}-tidu-anpa-$ANPA_VERSION.tgz" \
    --registry "$ANPA_REGISTRY" --access restricted
)
```

**3. 成员从内网 npm 安装。** 管理员提供 scope、仓库地址和版本。成员连接内网，按团队方式登录有读权限的仓库；例如用 `npm login --scope "$ANPA_SCOPE" --registry "$ANPA_REGISTRY"` 同时关联 scope。npm 下载凭据与 ANPA 成员凭据不能混用。

```bash
ANPA_SCOPE='@example-team'
ANPA_REGISTRY='https://npm.example.test/repository/team/'
ANPA_VERSION='<团队发布版本>'
CLIENT_DIR="$HOME/.local/share/tidu-anpa-team"
npm install --prefix "$CLIENT_DIR" --registry "$ANPA_REGISTRY" \
  --no-audit "$ANPA_SCOPE/tidu-anpa@$ANPA_VERSION"
"$CLIENT_DIR/node_modules/.bin/tidu-anpa" connect
```

执行 `connect` 前给 Agent 注入个人 `AI_NATIVE_TOKEN`，不需要再设置 `AI_NATIVE_URL` 或 `AI_NATIVE_PROJECT`。若内网仓库或服务使用自签发机构证书，按团队配置在启动 npm 或 Agent 前通过 `NODE_EXTRA_CA_CERTS` 信任该机构，不要关闭 TLS 验证。`connect` 应返回正确的项目、协议和 `member` 或 `verifier` 角色。

旧示例用户可改用新包名和 `tidu-anpa`。新包保留 `tidu-team-client` 兼容命令。若旧命令已被全局安装占用，不要强行覆盖；使用隔离安装的绝对路径。

## 从 CLI 和 MCP 接入

CLI 和 MCP 共用连接设置。显式设置的 `AI_NATIVE_URL` 和 `AI_NATIVE_PROJECT` 分别覆盖包里的默认值；切换部署时同时核对两项。官方包没有默认值，`AI_NATIVE_PROJECT` 可选；本机调试可用 `http://127.0.0.1:9650`。始终通过受保护的进程环境注入 `AI_NATIVE_TOKEN`，不要写进公开配置、命令参数或 Skill。用上节的安装路径执行命令；源码调试可用 `node --import tsx packages/tidu-anpa/src/cli.ts` 替代命令名。

旧示例用户可改用新包名和 `tidu-anpa`。包里仍保留 `tidu-team-client` 兼容命令；如旧全局安装占用了该名字，用隔离安装的绝对路径，不必强行覆盖。

```bash
tidu-anpa connect
tidu-anpa run '完善示例页面的空状态提示'
tidu-anpa status <task-id>
tidu-anpa resume <task-id>
```

- **CLI 手动接续**：看到 `planning` 时，用 `tidu-anpa plan <task-id> <planning-id> '<summary>' '<instruction>'` 提议下一步；需人工澄清用 `block <task-id> <planning-id> '<reason>'`。取得 `step` 后，本地执行并用 `report` 提交结果。
- **CLI 自动接续**：可选设置 `AI_NATIVE_EXECUTOR` 为获授权的可执行文件绝对路径。客户端直接启动，不调用 Shell，不传团队令牌；stdin 发送 `taskId`、`goal`、`policy`，以及 `planning` 或 `step`。规划 stdout 返回 `{"summary":"...","instruction":"..."}`，需澄清返回 `{"blocked":true,"summary":"..."}`；执行 stdout 返回 `{"passed":true,"summary":"...","revision":"<full-commit-sha>"}`，SHA 仅在检查通过时必填。执行结果不明时先检查本地改动，再恢复任务。
- **MCP 自动接续**：将宿主启动命令设为客户端绝对路径，参数设为 `["mcp"]`。宿主用 `team_start` 或 `team_resume` 取回任务；看到 `planning` 用 `team_plan`，收到 `step` 才用本地工具执行并调用 `team_report`。服务器不会反向调用宿主模型，也不接管未接入的模型调用。
- **独立验证**：仅验证人员或已完成检查的 CI 使用验证凭据执行 `tidu-anpa verify <task-id> <full-commit-sha> pass '<evidence-summary>'`。用 `fail` 可退回并附失败原因。验证报告含当前提交 SHA 和最小摘要；独立验证的真实性依赖验证方，不是由客户端自报推定。

`/v1/team` 返回 `protocol`、`project`、`role`。CLI 和 MCP 共用 `POST /tasks`、`GET /tasks/:id`、`POST /tasks/:id/{resume,plan,report}`；验证角色另用 `POST /tasks/:id/verify`。启动、规划与报告分别使用 `requestId`、`planningId` 和 `stepId`；响应丢失后可用同一 ID 和同样正文重发。不要让两个执行器同时运行同一步：服务器能拒绝陈旧写入，不能回滚本地改动。

使用 `mcpServers` 配置的宿主可复制以下片段；其他宿主以相同命令和参数配置。Agent 支持经典 MCP `initialize` 握手，不写入或覆盖宿主配置。迁移旧配置时替换命令路径即可，`team_*` 工具名保持不变。

```json
{"mcpServers":{"tidu-anpa":{"command":"<absolute-path-to-tidu-anpa>","args":["mcp"]}}}
```

遇到 `blocked` 时，查看 Trace 的最后一条摘要。补充缺失信息或缩小目标后开启新任务。

## 快速复制 Skill 与验收

把 npm 包内 `skills/tidu-anpa`（[源码](../packages/tidu-anpa/skills/tidu-anpa/SKILL.md)）复制到宿主的 Skill 目录。它只教宿主使用已配置的入口，不安装软件、不保存凭据、不替代验收。通过 `connect` 检查角色和 API 版本，再让模型提交一个示例目标。检查失败时，应看到同一任务产生新的步骤和规划摘要；本地检查通过后，应停在 `waiting_verification`；独立身份核验同一提交后才出现 `completed`。真实模型与客户端的可用性需要在各自部署环境确认。
