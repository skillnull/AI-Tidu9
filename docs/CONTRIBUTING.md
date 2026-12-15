# 贡献指南

[README](../README.md) · [系统架构](./ARCHITECTURE.md) · [CLI 参考](./CLI-REFERENCE.md) · [English](./CONTRIBUTING.EN.md)

感谢你帮助九门赛博提督变得更可靠。这里欢迎代码、测试、文档、兼容性验证和可复现的问题报告。每一次变更都应回答三个问题：**解决什么、如何证明、失败后如何恢复。**

## 🚀 最短贡献路径

```mermaid
flowchart LR
  Issue[问题或目标] --> Branch[创建工作分支]
  Branch --> Change[实现聚焦变更]
  Change --> Check[npm run check]
  Check --> PR[提交 Pull Request]
  PR --> Review[评审 + 必需 CI]
  Review --> Owner[维护者合并]
```

```bash
npm run tidu:setup
npm run check
```

## ♻️ 本地开发流程

开发环境的唯一操作说明见[本地开发文档](./LOCAL-DEVELOPMENT.md)。贡献指南只规定协作与质量规则，不重复维护启动、配置和停止步骤。

> [!IMPORTANT]
> `main` 和 `support/*` 是受保护发布线。只有仓库所有者 `@skillnull` 可以更新或合并；其他贡献者必须通过 Pull Request 参与，且不能自行合并。

## 🌿 选择正确的分支

工作分支使用 `<type>/[<issue>-]<kebab-description>`：

```text
feat/123-model-routing
fix/quota-settlement
docs/provider-guide
security/secret-redaction
```

允许的类型：`feat`、`fix`、`docs`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`security`。

| 发布线 | 接受的变更 | 不接受的变更 |
| --- | --- | --- |
| `main` | 面向未来的功能、架构、修复和维护 | 历史兼容代码的机械合并 |
| `support/<major>.x` | 缺陷、安全、文档、测试、构建、CI和维护 | 新功能、大范围重构、架构演进 |

- 不使用 `develop` 或 `release/*`；`main` 是唯一面向未来的集成主干。
- 仅当 `main` 进入下一不兼容 Major，且旧 Major 有明确维护承诺时，才从旧版最终 Tag 创建 `support/<major>.x`。
- 同一 Major 只能由 `main` 或对应 `support` 唯一持有，最多保留两条活跃维护线。
- 受保护发布线不能相互合并。适用修复通过聚焦的 Backport 或 Forward-port PR 同步。
- 工作分支使用小写，不超过 80 个字符，合并后删除。禁止强推和改写受保护历史。
- 自动化代理创建任何分支前须取得用户明确确认；修复、提交或推送授权不包含建分支授权。

验证分支名：

```bash
npm run policy -- branch
```

## 🎯 保持变更可评审

一份优秀的 PR 应该足够小，能让评审者在一次阅读中建立完整因果关系。

| 必须说明 | 期望证据 |
| --- | --- |
| 问题与用户影响 | Issue、复现步骤或明确目标 |
| 方案与边界 | 为什么在这一层解决，哪些内容刻意不改 |
| 验证 | 自动化命令和真实场景结果 |
| 兼容性 | Node、协议、客户端、数据与公开 API 影响 |
| 风险与恢复 | 安全、隐私、成本、资源、迁移和回滚方式 |
| 文档 | 面向用户的中英文内容同步更新；在 GitHub 和编辑器预览中核对链接目标 |

章节链接指向实际 Markdown 标题，不使用自定义 HTML 锚点。跨文件优先链接到文档；确需定位中文标题时，用保留原文片段的 `<a href="…">`，并在 WebStorm 预览中点验。

新增依赖、公开 API、协议、数据保留规则或策略绕过能力，需要明确的设计依据。生成文件必须可复现；大型二进制和内置第三方依赖需要维护者批准。

## ✍️ 提交与 PR 标题

提交标题和 PR 标题遵循 Conventional Commits：

```text
type(scope)!: imperative description
```

示例：

```text
feat(routing): add bounded specialist fallback
fix(storage): reject stale task revisions
docs(sdk): clarify provider trust levels
```

- 标题不超过 100 个字符，不以句号结尾。
- 不兼容变更使用 `!`，并在正文增加 `BREAKING CHANGE:`。
- 每个提交保持聚焦；合并前清理 fixup，优先使用 Squash Merge 和线性历史。
- 作者不能批准自己的 PR；合并前至少需要一名非作者批准和全部必需 CI。

验证标题：

```bash
npm run policy -- commit "feat(scope): description"
```

## ✅ 质量与安全门禁

提交前运行：

```bash
npm run check
```

该命令验证版本策略、代码规范、Node 测试、工作区测试和 Python SDK 测试。测试通过只是底线；涉及客户端、数据库、网络或升级路径时，还应记录真实环境验证。

本地校验按完成阶段显示百分比，测试成功不逐条刷屏，失败时显示诊断。校验在 Git 本地目录保存验证摘要：推送时仍实时检查分支和发布线，仅当待推内容与当前干净工作区一致，才有资格复用版本、代码规范和测试结果。交互发布重试也可在干净工作区复用这三项。复用要求源码、实际依赖文件和运行环境与成功检查完全相同；缺少有效记录、输入改变或检查失败时执行全量检查。同仓库并发检查合并执行，并将失败传给等待方。独立运行 `npm run check` 和 CI 仍执行完整检查。提交钩子直接运行相同策略脚本，避免重复启动 npm。

本地成功仅覆盖输出所列的 Node 和系统环境。Git 提交或推送成功不代表远端 `Quality` 通过；推送后须核对同一提交的远端结果，失败不会自动撤销已经完成的提交或推送。

以下内容不得进入仓库：

- 密钥、Token、密码、证书和生成凭据；
- 个人数据、本机私有路径、账号标识和内部域名；
- 企业机密、真实会话正文和未脱敏诊断信息；
- 无法复现的生成文件或未经批准的大型二进制。

安全漏洞不得提交公开 Issue，请使用 [GitHub Private Vulnerability Reporting](https://github.com/skillnull/AI-Tidu9/security/advisories/new)。任何变更都不得削弱强制策略、额度、审批、Secret Gate 或独立验收。

## 📦 版本与发布

版本遵循 SemVer，预发布标识仅允许 `alpha.N`、`beta.N` 和 `rc.N`，Git Tag 使用 `v<version>`。

```mermaid
flowchart LR
  Prepare[准备版本与 Changelog] --> Verify[质量门禁]
  Verify --> Confirm[维护者确认精确版本]
  Confirm --> Commit[推送发布提交]
  Commit --> BranchCI[分支 Quality 成功]
  BranchCI --> Tag[推送不可变 Tag]
  Tag --> TagCI[Tag Quality 成功]
  TagCI --> Agent[发布 Personal Agent npm 制品]
  Agent --> NPM[发布主包 npm 制品]
  NPM --> Release[创建 GitHub Release]
```

- 私有根工作区不持有发布版本。公开包 `@skillnull/tidu` 和 `@skillnull/tidu-anpa` 独立安装，使用同一版本与同一发布 Tag。Agent 的版本随主包同步。
- 本库工作区不提交依赖锁文件。直接开发依赖保持精确版本，CI 每次解析全新依赖树。
- 发布只来自与包版本一致的不可变 Tag，不能直接从可变分支发布。
- 同一 Commit 只构建一次；已验证制品在发布渠道间晋级，不重复构建。
- 首个稳定版之前，最新公开预发布默认更新所属渠道和 `latest`。已有稳定版时，预发布默认只更新所属渠道。若双包的 `latest` 已指向同一预发布序列的紧邻上一版，维护者可明确使用 `npm run publish:tidu -- --latest` 将其推进一版。续发可兼容任一包的 `latest` 已推进；稳定版的 `latest` 不会被预发布替换。
- 发布入口是 `npm run publish:tidu`。它准备版本和 Changelog、展示摘要并要求输入完整版本号确认。
- 新版本先将发布版本和中英文 Changelog 写入发布提交。发布脚本推送该提交并等待分支 `Quality` 成功，再推送不可变 Tag 并等待 Tag `Quality` 成功。手工推送 Tag 时，本地 pre-push 和远端 `Quality` 也会检查 Tag 所指提交的发布版本及中英文 Changelog。
- 若当前版本已有远端 Tag 且 npm 发布未完成，在同一发布线重跑发布命令即可续发该版本。Tag 必须指向发布线历史中的提交，脚本会从该提交构建制品，并核对该提交的分支和 Tag `Quality`。已经推送的发布提交和 Tag 可直接复用，远端 Tag 保留原指向。
- 若已有 Tag 的提交缺少版本日志，且发布线对应的待发布内容仍与 Tag 一致，脚本会生成中英文版本条目并通过单独的提交补录。若日志内容冲突，发布会停止，等待人工核对。补录提交也必须通过分支 `Quality`。所有检查通过后才会发布 npm。
- npm 分两步发布，先发 Personal Agent，再发主包。两个制品和目标渠道都就绪才报告完成。若只成功一部分，续发时核对 npm 已发布版本的 `gitHead`，只补发缺失包或未同步的渠道，保留已发布的版本。
- `npm run publish:tidu -- --dry-run` 验证已准备版本的两个制品，不写入发布元数据、不打 Tag、不发布。
- 未经维护者明确确认，禁止提交发布变更、推送、打 Tag 或发布 npm。

稳定版以证据判定，而不是以热度判定。公开观察期至少 14 天；所有可处理反馈必须修复、记录为已接受风险，或以无法复现关闭。零反馈不会无限延长观察期，但缺少质量、真实试用、升级回滚、安全评审或兼容性证据会阻断稳定版。

## 🔒 仓库保护模型

远端 Ruleset `Protect release lines — owner only` 同时保护 `main` 与 `support/*`，仅允许 `@skillnull` 绕过，并要求稳定的 `Policy` 与 `Verify` 检查。本地 Git Hooks 只提供提前反馈；远端 Ruleset 和必需 CI 才是最终门禁。

参考规范：[Semantic Versioning](https://semver.org/) · [Conventional Commits](https://www.conventionalcommits.org/)
