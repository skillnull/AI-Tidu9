<div align="center">
  <h1>九门赛博提督</h1>
  <p>
    <a href="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml"><img alt="quality" src="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml/badge.svg"></a>
    <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.14-3c873a">
    <a href="./LICENSE"><img alt="license" src="https://img.shields.io/badge/license-AGPL--3.0--only-2563eb"></a>
    <a href="./docs/README.EN.md"><img alt="切换语言：English" src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-English-2563eb?style=flat"></a>
  </p>
</div>

<div align="center">
  <table align="center" style="display: table; width: auto; max-width: 100%; margin-inline: auto;">
    <thead>
      <tr><th scope="col">Agent</th><th scope="col">产品介绍</th><th scope="col">快速入口</th></tr>
    </thead>
    <tbody>
      <tr>
        <th scope="row"><a href="#tidu-anpa">Tidu ANPA</a></th>
        <td><strong>自我学习进化的企业级 Agent</strong><br>
          从实际任务中学习，把<strong>可跨模型复用的业务能力</strong>沉淀到企业，减少重复推理和返工。</td>
        <td><a href="#安装与部署-tidu-anpa">安装与部署</a> · <a href="./docs/ANPA-LOCAL-ONBOARDING.md">本机接入</a> · <a href="./docs/ANPA-EVOLUTION.md#共享工具库">共享工具库</a></td>
      </tr>
      <tr>
        <th scope="row"><a href="#tidu">Tidu</a></th>
        <td><strong>任务编排与交付 Agent</strong><br>
          围绕任务目标调度模型与工具，管控执行权限，依据<strong>验收标准验证交付结果</strong>。</td>
        <td><a href="./docs/TIDU.md">安装与使用</a> · <a href="./docs/REMOTE-DEPLOYMENT.md">远程部署</a></td>
      </tr>
    </tbody>
  </table>
</div>

---

## Tidu ANPA

Tidu ANPA（AI Native Personal Agent）从真实任务中学习。它把经过验收的业务方法、工具契约和桌面操作沉淀为团队可复用的能力，并用后续验收证据持续改进。

1. **自我学习与进化。** 从经授权的任务提炼 CodePlan（适用范围、步骤、工具约束和验收标准）。可独立封装浏览器、API 和获准的模型子任务等共享工具。桌面示范是工具与能力的一类学习输入。例如，从 macOS 控件的选中状态变化学习动作，经独立验证可在本机复用。成员同意后，可提交动作契约与证明摘要，经自动审核后发布给其他成员。[共享工具](./docs/ANPA-EVOLUTION.md#共享工具库) · [桌面示范与团队共享](./docs/ANPA-EVOLUTION.md#从桌面示范学习)
2. **按场景复用。** 普通对话由宿主处理。业务请求按动作和场景匹配已发布 CodePlan，固定版本与修订号。无适用计划时优先用本地工具，再按权限和契约选择共享实现。结果不明时核对状态，授权拒绝或执行失败时交还宿主。[宿主自动路由](./docs/ANPA-API.md#宿主自动路由)
3. **用证据验证和改进。** 候选经独立验收后发布。成员通过 `network-entry` 发现租户开放的计划、工具及桌面索引。新验收记录可用于对照回放，确认退化后回滚生效版本。维护者按相同任务口径比较耗时和已知成本。[能力网络入口](./docs/ANPA-API.md#能力网络入口) · [运行统计](./docs/ANPA-EVOLUTION.md#anpa-运行统计)

**例如，** 高级模型首次梳理异常订单的检查顺序、阈值和人工复核条件。ANPA 将这些方法写入 CodePlan，独立验收后，低成本模型可按同一标准处理已验证范围内的订单。获准的确定性步骤也可由适配器直接执行。

[![ANPA 能力图，展示共享工具发布、桌面示范、自动审核、团队目录与本地执行、能力路由、CodePlan 验收和统计](./docs/assets/anpa-capability-map.png)](./docs/assets/anpa-capability-map.svg)

<a id="getting-started"></a>
### 安装与部署 Tidu ANPA

需要 Node.js 22.14+ 和 npm。安装 CLI 后，可以[本机试跑](#2-本机试跑可选)；已有团队服务时，直接[接入团队服务](#3-在日常-agent-中使用-codeplan)。

已有部署按升级指南备份数据、升级服务并核对旧流程和记录。 [升级与旧数据验收](./docs/ANPA-INSTALL.md#升级与旧数据验收)

<a id="anpa-npm-install"></a>
#### 1. 安装 CLI

```bash
npm install -g @skillnull/tidu-anpa --registry https://registry.npmjs.org/
```

团队提供内网包时，按[内网 npm 安装指南](./docs/ANPA-NPM-ROLLOUT.md)安装。

#### 2. 本机试跑（可选）

在第一个终端启动服务，保持运行：

```bash
tidu-anpa serve --port 9651
```

在另一个终端检查连通并运行演示：

```bash
export ANPA_URL=http://127.0.0.1:9651
tidu-anpa native connect
tidu-anpa native demo
```

返回 **`passed: true`**、`persisted: false` 即试跑成功。演示不需要数据库或令牌，不调用模型，也不接入 Agent。试跑结束后，在第一个终端按 `Ctrl+C` 停止服务。

#### 3. 在日常 Agent 中使用 CodePlan

1. **连接团队服务并取计划。** 进入实际项目目录，将示例地址、项目和任务类型换成管理员提供的值。通过团队密钥管理器将成员令牌 `ANPA_TOKEN` 注入当前终端。

   ```bash
   export ANPA_URL='https://anpa.example.com'
   ANPA_PROJECT='sample'
   ANPA_TASK='compatibility'
   tidu-anpa native connect
   tidu-anpa native prepare --shared "$ANPA_PROJECT" "$ANPA_TASK"
   ```

   返回非空的 `version` 和 `plan` 才表示取到了已发布的计划。

2. **为工作区启用钩子。** 确认要接入的受支持 CLI 已在 `PATH` 上。需要回传验收结果时，改用[本机接入指南](./docs/ANPA-LOCAL-ONBOARDING.md)中带验证器的安装命令。

   ```bash
   tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --preview
   ```

   核对预览中的宿主和目标文件后，再安装并输入 `y` 确认。安装器不会覆盖已有配置。

   ```bash
   tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK"
   ```

3. **执行一个匹配任务。** 在同一终端和项目目录启动原 CLI（例如 `codex`），按宿主提示信任已核对的钩子。运行团队提供的验证任务，确认宿主钩子取到预期的 CodePlan 版本；单独运行 `prepare` 不算接入成功。

<a id="anpa-remote-artifact"></a>
#### 自建 ANPA 服务

准备支持的关系数据库和成员身份，执行迁移后启动 API 与 Worker，再通过 HTTPS 发布入口。安装、离线构包、升级和回退命令见同一指南。[服务端安装与部署](./docs/ANPA-INSTALL.md)

[ANPA 使用指南](./docs/ANPA-EVOLUTION.md)

---

<a id="workflow-platform"></a>

## Tidu

Tidu（`@skillnull/tidu`）是任务编排与交付 Agent。运行时负责模型路由、工具接入与权限管控；团队流程平台支持任务分派、证据回传和独立验收。

[![Tidu 能力思维导图，涵盖模型路由、普通推理、完整任务、团队验收和运行原理](./docs/assets/tidu-capability-map.png)](./docs/assets/tidu-capability-map.svg)

### Tidu 文档

- [Tidu 使用指南](./docs/TIDU.md)：安装、首次启动、模型配置、诊断与卸载。
- [Tidu 远程部署](./docs/REMOTE-DEPLOYMENT.md)：服务器运行时与企业访问边界。
- [团队流程平台](./docs/TEAM-AGENT.md)：部署 `tidu-team-server`，配置成员接入与独立验收。

---

## 仓库开发与反馈

仓库级开发流程见[本地开发](./docs/LOCAL-DEVELOPMENT.md)。

提交问题时请标明是 Tidu ANPA 还是 Tidu，并附上已去除敏感信息的复现步骤和相关输出。

- [提交 Bug 或产品反馈](https://github.com/skillnull/AI-Tidu9/issues/new/choose)
- [私密报告安全漏洞](https://github.com/skillnull/AI-Tidu9/security/advisories/new)

项目使用 [GNU AGPL-3.0-only](./LICENSE)。品牌与署名规则见 [商标政策](./docs/TRADEMARKS.md) 和 [NOTICE](./NOTICE)。
