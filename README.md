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

Tidu ANPA（AI Native Personal Agent）从实际任务中学习，把通过验收的业务方法沉淀为可跨模型复用的 CodePlan。团队在已验证的场景中沿用同一套方法和验收标准，减少重复推理与返工；新的验收证据用于持续改进这些方法，让业务能力留在企业，而不是留在某个模型或一次对话里。

1. **向高级模型学习。** Personal Agent 把经验证的适用条件、执行步骤、工具约束和验收标准整理为候选 **CodePlan**（执行计划）。它学习的是做法，不是训练或更新模型权重。
2. **在使用中持续更新企业能力。** 候选计划通过独立验收和回归检查后，才发布到企业的 `.anpa` 能力网络。团队使用后回传经授权的验收结果，为下一轮改进提供证据；若确认退化，可回滚已发布版本。
3. **让低成本模型复用已验证的方法。** 在同一业务范围内，低成本模型可按成熟计划执行，以相同的验收标准检验结果，目标是达到与高级模型相当的交付效果。这样可以减少重复推理和返工；符合条件的确定性计划甚至无需调用模型。
4. **让不同流程共用工具。** 工具按租户和版本存放在独立工具库，有自己的分页 `.anpa` 索引。多个 CodePlan 可以锁定同一个工具版本，获授权的客户端也能通过 CLI 或 MCP 直接调用。 [共享工具库配置与用法](./docs/ANPA-EVOLUTION.md#共享工具库)
5. **用数据看实际效果。** 维护者可以查询调用成功、失败和限流，查看工具与计划的存储用量，并按同一任务口径比较验收结果、耗时和已知成本。 [ANPA 运行统计与查询接口](./docs/ANPA-EVOLUTION.md#anpa-运行统计)

**例如：** 高级模型首次梳理异常订单的判定方法，Personal Agent 将数据检查顺序、异常阈值和人工复核条件沉淀为 CodePlan。经过验证后，日常同类订单可交给低成本模型按同一流程处理；超出适用范围的新问题不套用旧计划。缩小的是特定业务中的交付差距，不是抹平模型的通用能力差异。

[![ANPA 能力图，展示计划学习与回归、独立工具库与 .anpa 索引、运行统计和历史数据升级](./docs/assets/anpa-capability-map.png)](./docs/assets/anpa-capability-map.svg)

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

1. **准备服务器。** 安装同一个 ANPA CLI；服务器不能访问 npm 时，使用<a href="./docs/ANPA-INSTALL.md#b-本地打包远程部署">离线制品部署</a>。准备 MySQL 8.4（库名以 `anpa_` 开头），按<a href="./docs/ANPA-INSTALL.md#3-初始化数据库并启动服务">服务端配置</a>设置数据库连接和成员身份。
2. **初始化并启动。** 先运行 `tidu-anpa native migrate`，再用两个独立进程分别运行 `tidu-anpa serve --port 9651` 和 `tidu-anpa native work`。通过同机 HTTPS 反向代理对客户端提供 `/v1/anpa/`。
3. **发布首个计划。** 按 <a href="./docs/ANPA-EVOLUTION.md#内网部署与-codeplan-进化">CodePlan 提案、验收与发布</a>发布计划并向成员发放令牌，然后[在日常 Agent 中使用 CodePlan](#3-在日常-agent-中使用-codeplan)。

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
