# 团队轻量 Agent

[English](./TEAM-AGENT.EN.md) · [本地开发](./LOCAL-DEVELOPMENT.md)

团队轻量版是独立运行的九门 Agent。它接收交付目标，用服务端模型规划、依据失败证据重规划，通过 CLI 或 MCP 委派本地实施和检查，最后以独立证据验收。个人版、企业版和现有 CLI/MCP 入口不变。本地只需要示例接入包，不需要安装或运行完整九门。

## AI Native 流程

`目标 → 固定项目规则 → Agent 规划 → 本地实施 → 本地检查 → 独立验证 → Trace`

- 首次提交时固定项目和规则版本。服务端生成下一条本地指令；客户端用当下可用的模型和工具实施，不替服务器决定下一步。
- 本地失败或独立验证失败时，九门把失败证据送回规划模型，再发出新步骤。计划故障保留已提交的步骤结果；恢复不会把它回退成未执行。每个任务最多派发八次本地尝试。
- 本地检查通过后，提交确切的 Git 提交 SHA。任务停在 `waiting_verification`，直到独立身份验证该 SHA；换一个 SHA 或普通成员自报通过均不能完成任务。验证凭据只交给受信人员或已核验提交和检查结果的 CI。服务不自动创建 MR、不触发 CI、不合并或发布。
- Trace 通过 `status` 返回：规则版本、时间、操作者、规划摘要、客户端报告和独立验证结果。只发送必要目标、规则和摘要，不发送完整对话、源码、原始日志或密钥。摘要仍须由提交方确认可分享。

## 服务端部署与本地开发

需要 Node.js 22.14 或更新版本。服务器上可用构建后产物中的 `tidu-team-server`；源码开发从仓库根目录执行：

```bash
npm install --no-package-lock
node --import tsx packages/tidu/src/team/server.ts
```

启动前注入以下环境变量。真实配置和 SQLite 数据应放在仓库之外的专用目录，并限制服务账号访问；不复用其他运行时的数据库。

| 变量 | 值 |
| --- | --- |
| `TIDU_TEAM_CONFIG` | 配置文件路径，格式见下例 |
| `TIDU_TEAM_DATABASE` | 独立 SQLite 文件绝对路径；父目录需已创建 |
| `TIDU_TEAM_MODEL_URL`、`TIDU_TEAM_MODEL` | 支持 Chat Completions 的模型基址和模型名；模型应能输出指令要求的 JSON |
| `TIDU_TEAM_MODEL_KEY` | 模型服务需要时才注入，不进配置文件或客户端 |
| `TIDU_TEAM_PORT` | 可选，默认 `9650`；只监听 `127.0.0.1` |

配置示例（占位符不可用于启动，请为每位使用者生成独立高熵令牌，例如 `openssl rand -hex 32`）：

```json
{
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

- **CLI 自动执行**：可选设置 `AI_NATIVE_EXECUTOR` 为用户明确授权的可执行文件的绝对路径。客户端不调用 Shell，向该程序 stdin 发送单个 JSON，含 `taskId`、`goal`、`policy`、`step`。执行器在当前目录运行，用任意获准的本地模型或工具，stdout 只返回 `{"passed":true,"summary":"Checks passed","revision":"<full-commit-sha>"}`；只有成功的 `check` 强制提供 SHA。执行器不接收团队令牌。没有执行器时，CLI 返回待执行步骤；故障接管可用 `report`。退出结果不明时检查本地改动后再恢复，避免重做。
- **MCP 自动接续**：将宿主启动命令设为装包后的绝对命令路径，参数设为 `["mcp"]`，从受控环境继承上面的变量。宿主用 `team_start`、`team_status`、`team_resume`、`team_report` 操作同一任务。宿主必须支持 stdio MCP 并允许本地工具，才能接续本地执行。服务端不反向调用宿主模型；无法接入的宿主用 CLI，不承诺透明接管所有模型调用。
- **独立验证**：仅验证人员或已完成检查的 CI 使用验证凭据执行 `tidu-team-client verify <task-id> <full-commit-sha> pass '<evidence-summary>'`。用 `fail` 可退回并附失败原因。验证报告含当前提交 SHA 和最小摘要；独立验证的真实性依赖验证方，不是由客户端自报推定。

HTTP 入口以 `/v1/team` 版本化；该地址返回 `protocol`、`project`、`role` 供客户端预检。CLI 和 MCP 用相同的 `POST /tasks`、`GET /tasks/:id`、`POST /tasks/:id/{resume,report}`，验证角色另用 `POST /tasks/:id/verify`。启动请求带 `requestId`，结果带 `stepId`；响应丢失后可用同一 ID 和同样正文重发。并发写入旧步骤会拒绝。不要同时让两个本地执行器处理同一步：服务端只接收一份结果，不能回滚已经发生的本地改动。

使用 `mcpServers` 配置的宿主可复制以下片段；其他宿主以相同命令和参数配置。示例支持经典 MCP `initialize` 握手，不写入或覆盖宿主配置。

```json
{"mcpServers":{"tidu-team-agent":{"command":"<absolute-path-to-tidu-team-client>","args":["mcp"]}}}
```

遇到 `blocked` 时，查看 Trace 的最后一条摘要。补充缺失信息或缩小目标后开启新任务。

## 快速复制 Skill 与验收

把 [`team-agent-client/SKILL.md`](../packages/team-client/skills/team-agent-client/SKILL.md) 所在文件夹复制到宿主的 Skill 目录。它只教宿主使用已配置的入口，不安装软件、不保存凭据、不替代验收。通过 `connect` 检查角色和 API 版本，再让模型提交一个示例目标。检查失败时，应看到同一任务产生新的步骤和规划摘要；本地检查通过后，应停在 `waiting_verification`；独立身份核验同一提交后才出现 `completed`。真实模型与客户端的可用性需要在各自部署环境确认。
