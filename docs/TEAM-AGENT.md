# 团队轻量 Agent

[English](./TEAM-AGENT.EN.md) · [本地开发](./LOCAL-DEVELOPMENT.md)

团队轻量版是独立运行的九门 Agent。默认不配置服务端模型：通过 CLI 或 MCP 接入的一套 AI Native 工作流使用客户端已有的模型提出计划、执行和检查，九门负责校验步骤、推进任务、记录 Trace 和独立验收。个人版、企业版和现有入口不变。

## AI Native 流程

`目标 → 固定项目规则 → Agent 规划 → 本地实施 → 本地检查 → 独立验证 → Trace`

- 首次提交时固定项目和规则版本。`planning` 提供阶段、版本化规划 ID 和可选的失败摘要。客户端只提出该阶段的一个步骤，九门校验后才签发可执行的步骤 ID；客户端不能跳过检查或验收。
- 本地失败或独立验证退回时，九门带着失败证据发出新规划请求。客户端断开也会保留已收回执；接续同一任务即可。每个任务最多签发八个本地步骤。
- 本地检查通过后，提交确切的 Git 提交 SHA。任务停在 `waiting_verification`，直到独立身份验证该 SHA；换一个 SHA 或普通成员自报通过均不能完成任务。验证凭据只交给受信人员或已核验提交和检查结果的 CI。服务不自动创建 MR、不触发 CI、不合并或发布。
- Trace 存在专用 SQLite：任务 ID 同时是 Trace ID。`team_tasks` 每个任务一行，状态、递增版本、幂等回执和按顺序排列的事件一起保存。`status` 返回规则版本、服务器时间、操作者、规划摘要、步骤结果和独立验证。它不采集完整提示词、源码、原始日志或密钥，也不是防篡改审计系统。

## 服务端部署与本地开发

服务器用[免 npm 自托管部署包](./SELF-HOST.md)。只有源码开发需要 Node.js 22.14 或更新版本，从仓库根目录执行：

```bash
npm install --no-package-lock
node --import tsx packages/tidu/src/team/server.ts
```

启动前注入以下环境变量。真实配置和 SQLite 数据应放在仓库之外的专用目录，并限制服务账号访问；不复用其他运行时的数据库。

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

## 示例 npm 包：复制、打包、安装

源码在 [`packages/team-client`](../packages/team-client)。示例是独立 TypeScript 包，**没有运行时 npm 依赖、不绑定模型、不启动守护进程、不修改宿主配置**。它以 `private: true` 防止误发布。复制示例不需要复制九门仓库。

1. 把 `packages/team-client` 复制到独立目录，不携带 `node_modules`、`dist` 或本地凭据。保留许可证义务及原许可文件。按需调整包名；只在明确打算自行发布时由维护者调整 `private` 和发布配置。本项目不发布这个示例。
2. 在复制目录执行 `npm install`、`npm test`、`npm pack`。生成的 tarball 包含编译后的入口与可复制 Skill；不会包含测试产物。
3. **推荐隔离安装**：为客户端选一个专用目录，从该目录运行 `npm install --prefix "$CLIENT_DIR" "$PACKAGE_ARCHIVE"`。把 `CLIENT_DIR` 和 `PACKAGE_ARCHIVE` 设为实际绝对路径；调用 `"$CLIENT_DIR/node_modules/.bin/tidu-team-client" --help`。不更改全局 npm 配置，无须修改 `PATH`。也可直接执行装包目录下的 `dist/cli.js`，由 `node` 启动。

独立 npm scope 只能隔离包名，**同名 `bin` 仍可能冲突**。默认命令是 `tidu-team-client`，不同于现有九门命令；建议保持隔离安装并使用绝对路径。如果改用全局安装，先用 `command -v tidu-team-client` 检查同名命令；已占用时不要强制覆盖，改用独立目录或在复制品里改 `bin` 名。示例不扫描、不安装也不修改其他 npm 包或 Skill。

## 从 CLI 和 MCP 接入

给客户端进程注入 `AI_NATIVE_URL`（HTTPS 服务根地址；本机开发可用 `http://127.0.0.1:9650`）和 `AI_NATIVE_TOKEN`（成员凭据）。可用 `AI_NATIVE_PROJECT` 锁定预期项目。不要将凭据写进公开配置、命令参数或 Skill。以下命令可用上节的绝对路径替代；源码调试可用 `node --import tsx packages/team-client/src/cli.ts` 替代命令名。

```bash
tidu-team-client connect
tidu-team-client run '完善示例页面的空状态提示'
tidu-team-client status <task-id>
tidu-team-client resume <task-id>
```

- **CLI 手动接续**：看到 `planning` 时，用 `tidu-team-client plan <task-id> <planning-id> '<summary>' '<instruction>'` 提议下一步；需人工澄清用 `block <task-id> <planning-id> '<reason>'`。取得 `step` 后，本地执行并用 `report` 提交结果。
- **CLI 自动接续**：可选设置 `AI_NATIVE_EXECUTOR` 为获授权的可执行文件绝对路径。客户端直接启动，不调用 Shell，不传团队令牌；stdin 发送 `taskId`、`goal`、`policy`，以及 `planning` 或 `step`。规划 stdout 返回 `{"summary":"...","instruction":"..."}`，需澄清返回 `{"blocked":true,"summary":"..."}`；执行 stdout 返回 `{"passed":true,"summary":"...","revision":"<full-commit-sha>"}`，SHA 仅在检查通过时必填。执行结果不明时先检查本地改动，再恢复任务。
- **MCP 自动接续**：将宿主启动命令设为客户端绝对路径，参数设为 `["mcp"]`。宿主用 `team_start` 或 `team_resume` 取回任务；看到 `planning` 用 `team_plan`，收到 `step` 才用本地工具执行并调用 `team_report`。服务器不会反向调用宿主模型，也不接管未接入的模型调用。
- **独立验证**：仅验证人员或已完成检查的 CI 使用验证凭据执行 `tidu-team-client verify <task-id> <full-commit-sha> pass '<evidence-summary>'`。用 `fail` 可退回并附失败原因。验证报告含当前提交 SHA 和最小摘要；独立验证的真实性依赖验证方，不是由客户端自报推定。

`/v1/team` 返回 `protocol`、`project`、`role`。CLI 和 MCP 共用 `POST /tasks`、`GET /tasks/:id`、`POST /tasks/:id/{resume,plan,report}`；验证角色另用 `POST /tasks/:id/verify`。启动、规划与报告分别使用 `requestId`、`planningId` 和 `stepId`；响应丢失后可用同一 ID 和同样正文重发。不要让两个执行器同时运行同一步：服务器能拒绝陈旧写入，不能回滚本地改动。

使用 `mcpServers` 配置的宿主可复制以下片段；其他宿主以相同命令和参数配置。示例支持经典 MCP `initialize` 握手，不写入或覆盖宿主配置。

```json
{"mcpServers":{"tidu-team-agent":{"command":"<absolute-path-to-tidu-team-client>","args":["mcp"]}}}
```

遇到 `blocked` 时，查看 Trace 的最后一条摘要。补充缺失信息或缩小目标后开启新任务。

## 快速复制 Skill 与验收

把 [`team-agent-client/SKILL.md`](../packages/team-client/skills/team-agent-client/SKILL.md) 所在文件夹复制到宿主的 Skill 目录。它只教宿主使用已配置的入口，不安装软件、不保存凭据、不替代验收。通过 `connect` 检查角色和 API 版本，再让模型提交一个示例目标。检查失败时，应看到同一任务产生新的步骤和规划摘要；本地检查通过后，应停在 `waiting_verification`；独立身份核验同一提交后才出现 `completed`。真实模型与客户端的可用性需要在各自部署环境确认。
