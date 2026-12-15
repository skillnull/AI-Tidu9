# Tidu ANPA

[English](https://github.com/skillnull/AI-Tidu9/blob/main/packages/tidu-anpa/README.EN.md) · [九门赛博提督](https://github.com/skillnull/AI-Tidu9#tidu-anpa)

**持续进化的 AI Native x Personal Agent**

Tidu ANPA（AI Native Personal Agent）从实际任务中学习，把通过验收的业务方法沉淀为可跨模型复用的 CodePlan。团队可以继续使用原宿主和模型，在已验证的场景中按统一标准交付，减少重复推理与返工，并用新的验收证据持续改进方法。

## 安装与试用

需要 Node.js 22.14 或更高版本。按[直接从 npm 安装](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-INSTALL.md#a-直接从-npm-安装)或[本地打包、远程部署](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-INSTALL.md#b-本地打包远程部署)安装独立包 `@skillnull/tidu-anpa`。

在第一个终端运行 `tidu-anpa serve`，默认监听 `127.0.0.1:9651`。在另一个终端运行 `tidu-anpa native connect` 检查连通性，或运行 `tidu-anpa native demo` 验证合成样例。样例不调用模型、不写库，也不需要团队令牌。连接远程服务时，用 `ANPA_URL` 或制品预置的 HTTPS 地址；读取团队计划需要独立的 ANPA 成员令牌 `ANPA_TOKEN`。

## 宿主接入

- **原生 CLI：** 在目标工作区用 `tidu-anpa native install <项目> <任务类型> --preview` 预览，再去掉 `--preview` 交互确认。安装器只配置已支持的宿主；终端授权提示以宿主提供的能力为准。
- **MCP／自建 Agent：** 用 `tidu-anpa native mcp` 接入 stdio，或用 `tidu-anpa native mcp --http` 接入本机 Streamable HTTP，后者需要独立的 `ANPA_MCP_TOKEN`。自建 Agent 应在自身任务生命周期中主动取计划、展示授权和提交独立验收结果。
- **非交互 CLI：** 将能力文件配置为 `input: "cli"`，再用 `tidu-anpa native run <项目> <任务类型> <目标>`。用 `native preflight` 或 `anpa_preflight` 检查授权，不执行步骤。可另行配置独立验证器；证据回传默认关闭。

安装包自带 `entry.anpa`。用 `tidu-anpa native entry` 离线查看，或用 `tidu-anpa native entry entry.anpa` 导出文件。连接已配置的团队服务后，用 `tidu-anpa native shared-index` 查看当前成员可用的共享计划，用 `tidu-anpa native resolve entry.anpa <项目> <任务类型>` 在线读取指定计划。发布或回滚后，CLI 和 MCP 在下次取计划时同步服务端版本。

多宿主配置可用 `native --profile <名称>` 切换。`native feedback-retry` 只重试已显式启用的共享验收回传。详见 [Tidu ANPA 使用指南](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-EVOLUTION.md)。

工具可按名称和版本独立存放在租户工具库，供多个 CodePlan 引用。其他客户端可用 `tidu-anpa native tool-list` 发现工具，或用 `tidu-anpa native mcp --tools` 接入并调用。浏览器或桌面操作由部署方配置的授权适配器执行。详见[共享工具库](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-EVOLUTION.md#共享工具库)。

## 团队流程平台兼容入口

兼容命令仍连接既有的 `tidu-team-server`，不是独立运行 Tidu ANPA 的前置条件。可显式设置地址，或使用预置地址和项目的内网制品；团队流程平台始终使用单独的 `AI_NATIVE_TOKEN`。参见[团队流程平台接入指南](https://github.com/skillnull/AI-Tidu9/blob/main/docs/TEAM-AGENT.md)。

```bash
tidu-anpa --help
```
