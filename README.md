<div align="center">
  <h1>九门赛博提督</h1>
  <p><strong>Tidu ANPA · 自我学习进化的企业级Agent</strong><br>
    从实际任务中学习，把可跨模型复用的业务能力沉淀到企业，减少重复推理和返工。</p>
  <p><strong>Tidu · 任务编排与交付 Agent</strong><br>
    围绕任务目标调度模型与工具，管控执行权限，依据验收标准验证交付结果。</p>
  <p>
    <a href="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml"><img alt="quality" src="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml/badge.svg"></a>
    <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.14-3c873a">
    <a href="./LICENSE"><img alt="license" src="https://img.shields.io/badge/license-AGPL--3.0--only-2563eb"></a>
  </p>
  <p>
    <a href="#getting-started">安装 Tidu ANPA</a> ·
    <a href="#tidu-anpa">能力学习与复用</a> ·
    <a href="./docs/ANPA-LOCAL-ONBOARDING.md">本机接入</a> ·
    <a href="./docs/ANPA-EVOLUTION.md">ANPA 使用指南</a> ·
    <a href="#tidu">Tidu 任务编排</a> ·
    <a href="./docs/README.EN.md">English</a>
  </p>
</div>

---

## Tidu ANPA

**持续进化的 AI Native x Personal Agent**

Tidu ANPA（AI Native Personal Agent）从实际任务中学习，把通过验收的业务方法沉淀为可跨模型复用的 CodePlan。团队在已验证的场景中沿用同一套方法和验收标准，减少重复推理与返工；新的验收证据用于持续改进这些方法，让业务能力留在企业，而不是留在某个模型或一次对话里。

1. **向高级模型学习。** Personal Agent 把经验证的适用条件、执行步骤、工具约束和验收标准整理为候选 **CodePlan**（执行计划）。它学习的是做法，不是训练或更新模型权重。
2. **在使用中持续更新企业能力。** 候选计划通过独立验收和回归检查后，才发布到企业的 `.anpa` 能力网络。团队使用后回传经授权的验收结果，为下一轮改进提供证据；若确认退化，可回滚已发布版本。
3. **让低成本模型复用已验证的方法。** 在同一业务范围内，低成本模型可按成熟计划执行，以相同的验收标准检验结果，目标是达到与高级模型相当的交付效果。这样可以减少重复推理和返工；符合条件的确定性计划甚至无需调用模型。

**例如：** 高级模型首次梳理异常订单的判定方法，Personal Agent 将数据检查顺序、异常阈值和人工复核条件沉淀为 CodePlan。经过验证后，日常同类订单可交给低成本模型按同一流程处理；超出适用范围的新问题不套用旧计划。缩小的是特定业务中的交付差距，不是抹平模型的通用能力差异。

<a id="getting-started"></a>
### 安装与部署 Tidu ANPA

两种方式均需 Node.js 22.14+ 和 npm。不需要安装 `@skillnull/tidu`。按你的使用场景选择一条路线即可。

| 安装大纲 | 适用场景 | 步骤 |
| --- | --- | --- |
| [方式一：直接从 npm 安装](#anpa-npm-install) | 已有公网或内网 npm 包，想在本机试用或接入团队 | 安装 CLI → 试用或连接服务 → 在工作区启用 |
| [方式二：本地打包、远程部署](#anpa-remote-artifact) | 要自建团队服务、使用源码版本，或服务器不访问公共 npm | 构建制品 → 上传校验 → 初始化 MySQL → 启动服务 → 客户端验收 |

<a id="anpa-npm-install"></a>
#### 方式一：直接从 npm 安装

`npm install` 只安装 `tidu-anpa` 命令，不会启动服务、修改宿主配置或提交验收结果。不需要下载源码。

1. **选择包来源。** 公网包使用以下命令。如果查询返回 `E404`，先核对源地址、包名和版本；没有可用包时走方式二。

   ```bash
   npm view @skillnull/tidu-anpa dist-tags --registry https://registry.npmjs.org/
   npm install -g @skillnull/tidu-anpa --registry https://registry.npmjs.org/
   tidu-anpa --help
   ```

   如果团队已发布到内网 npm，先按团队要求配置注册表认证，再安装团队指定的**包名和版本**。下面的包名、版本和域名均为示例；若团队自定义了命令名，后续用实际命令名替换 `tidu-anpa`。

   ```bash
   npm install -g @company/tidu-anpa@1.2.3 --registry https://npm.example.com/
   tidu-anpa --help
   ```

2. **本机试用。** 一个终端运行 `tidu-anpa serve`，另一个终端执行：

   ```bash
   export ANPA_URL=http://127.0.0.1:9651
   tidu-anpa native connect
   tidu-anpa native demo
   ```

   看到 `passed: true`、`persisted: false` 表示合成样例验证通过。演示不需要数据库或团队令牌，不保存数据，也不调用模型。

3. **接入团队时跳过本机试用，直接连接团队服务。** 设置 `ANPA_URL` 为团队的 ANPA HTTPS 地址；内网包若已预置正确地址，可省略。由密钥管理器注入成员令牌 `ANPA_TOKEN`，然后运行 `tidu-anpa native connect`、`tidu-anpa native catalog`，分别检查连通和鉴权。npm 源是下载地址，不是 ANPA 服务地址；npm 凭据也不能替代成员令牌。

<a id="anpa-remote-artifact"></a>
#### 方式二：本地打包、远程部署

1. **在构建机生成制品。** 在源码根目录执行，生成 `.tgz` 和 SHA-256 校验文件：

   ```bash
   npm install --no-package-lock
   OUTPUT_DIR="$(mktemp -d /tmp/tidu-anpa-artifacts.XXXXXX)"
   npm pack --workspace @skillnull/tidu-anpa --pack-destination "$OUTPUT_DIR"
   (cd "$OUTPUT_DIR" && shasum -a 256 ./*.tgz > SHA256SUMS)
   ```

2. **上传并在服务器离线安装。** 将 `.tgz` 和 `SHA256SUMS` 传到 Linux 服务器，独立核对预期摘要，再在制品目录执行。先把 `ARTIFACT` 替换为实际文件名：

   ```bash
   sha256sum -c SHA256SUMS
   ARTIFACT='replace-with-actual-filename.tgz'
   npm install -g --offline --ignore-scripts --omit=optional "./$ARTIFACT"
   tidu-anpa --help
   ```

3. **初始化 MySQL 并启动服务。** 准备独立的 `anpa_` 数据库，通过密钥管理器注入 `ANPA_MYSQL_URL`，为 API 配置 `ANPA_IDENTITIES_FILE`。先运行 `tidu-anpa native migrate`，再分别托管 `tidu-anpa serve --port 9651` 和 `tidu-anpa native work`。用同机 HTTPS 代理转发 `/v1/anpa/`，不对外开放回环服务端口。
4. **从客户端验收。** 安装同一制品或同版本 npm 包。配置 HTTPS 地址和成员令牌后，依次执行 `tidu-anpa native connect`、`tidu-anpa native catalog` 和 `tidu-anpa native prepare sample compatibility`。把 `sample compatibility` 换成已发布的项目和任务；返回非空版本才表示取到了计划。服务端身份配置、私有制品和故障排查见[远程部署详解](./docs/ANPA-INSTALL.md#remote-artifact)。

#### 安装后接入日常 CLI

在实际使用 Agent 的项目目录执行。用团队已发布的项目与任务类型替换 `sample compatibility`：

```bash
tidu-anpa native prepare sample compatibility
tidu-anpa native install sample compatibility --preview
tidu-anpa native install sample compatibility
```

`prepare` 返回非空 `version` 才表示取到计划。预览核对将启用的宿主、目标文件和首次信任要求；正式安装时输入 `y` 一次确认，之后从该目录直接用原 CLI，无需 `native run`。**如需验收回传，预览和正式安装都要加 `--verify` 指定团队提供的独立验证器配置，并显式允许共享证据。** 令牌如何传给宿主、如何验收，以及哪些宿主支持终端授权提示，见[工作区接入与验收](./docs/ANPA-INSTALL.md#host-setup)。

### Tidu ANPA 文档

- [安装与部署](./docs/ANPA-INSTALL.md)：直接从 npm 安装，或本地打包后远程部署。
- [用内网 npm 接入已部署的 ANPA 服务](./docs/ANPA-NPM-ROLLOUT.md)：验证服务器 HTTPS 入口、安装内网包、验证成员鉴权及 CLI/MCP 取计划与回传。
- [本机接入远程服务](./docs/ANPA-LOCAL-ONBOARDING.md)：安装 ANPA 接入包启用原生钩子，或不装包，通过远程 MCP、SSH CLI 或 HTTPS API 接入。
- [使用指南](./docs/ANPA-EVOLUTION.md)：宿主接入、CodePlan 学习、发布、验收与回滚。

<a id="workflow-platform"></a>
## Tidu

Tidu（`@skillnull/tidu`）是任务编排与交付 Agent。运行时负责模型路由、工具接入与权限管控；团队流程平台支持任务分派、证据回传和独立验收。

- [Tidu 使用指南](./docs/TIDU.md)：安装、首次启动、模型配置、诊断与卸载。
- [Tidu 远程部署](./docs/REMOTE-DEPLOYMENT.md)：服务器运行时与企业访问边界。
- [团队流程平台](./docs/TEAM-AGENT.md)：部署 `tidu-team-server`，配置成员接入与独立验收。

仓库级开发流程见[本地开发](./docs/LOCAL-DEVELOPMENT.md)。

## 🤝 问题反馈

提交问题时请标明是 Tidu ANPA 还是 Tidu，并附上已去除敏感信息的复现步骤和相关输出。

- [提交 Bug 或产品反馈](https://github.com/skillnull/AI-Tidu9/issues/new/choose)
- [私密报告安全漏洞](https://github.com/skillnull/AI-Tidu9/security/advisories/new)

项目使用 [GNU AGPL-3.0-only](./LICENSE)。品牌与署名规则见 [商标政策](./docs/TRADEMARKS.md) 和 [NOTICE](./NOTICE)。
