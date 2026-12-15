# Tidu 远程部署

[Tidu 使用指南](./TIDU.md) · [English](./REMOTE-DEPLOYMENT.EN.md)

本文档只描述服务器、企业控制平面和跨设备访问。仓库本地开发请使用[本地开发指南](./LOCAL-DEVELOPMENT.md)，两套流程互不混用。

如需部署 Tidu 的[团队流程平台](./TEAM-AGENT.md)，请使用它自己的数据和凭据。独立的 Tidu ANPA 服务见 [Tidu ANPA 安装与部署](./ANPA-INSTALL.md)，不使用本页的 Tidu 企业部署流程。

只部署 ANPA 共享工具库时，由独立 ANPA 服务读取受管目录中的工具版本，并按成员身份授权。该部署可独立于 CodePlan 数据库和学习 Worker 运行。 [共享工具库部署](./ANPA-EVOLUTION.md#共享工具库)

如果部署 Tidu 的服务器不装 Node.js 或 npm，请使用[预构建自托管部署包](./SELF-HOST.md)，不要在服务器执行下面的构建命令。

## 企业单机试点

通过部署系统注入 PostgreSQL 密码后启动服务器运行时：

```bash
: "${TIDU_POSTGRES_PASSWORD:?inject with your deployment secret system}"
docker compose -f config/docker/compose.yml up --build
```

服务器运行时和 PostgreSQL 必须先在服务器本机通过健康检查：

```bash
curl -fsS http://127.0.0.1:9639/health
docker compose -f config/docker/compose.yml ps
```

Compose 显式启动企业版。确认健康检查回执包含 `deployment: "enterprise"`。

服务器运行日志写入持久卷内的 `/var/lib/ai-tidu9/logs/runtime.log`。服务页显示日志、运行配置和反向代理配置的位置；当前部署未提供 Nginx 时显示“未配置”。外接 Nginx 时，通过 `TIDU_NGINX_CONFIG_PATH` 提供运行时可见的配置路径。

## 跨设备访问边界

- 容器管理端口只映射到服务器回环地址。
- 跨设备访问必须经过 HTTPS 反向代理、身份认证和组织访问控制。
- 企业服务器不执行员工电脑上的 `tidu setup`，也不接管员工的个人 Codex 配置。
- 员工设备通过本地九门客户端连接管理员提供的 HTTPS 地址；企业配置与本地个人配置保持隔离。

## 员工访问与配额

在部署系统中为运行时和可信反向代理注入同一个独立的 `TIDU_ENTERPRISE_GATEWAY_TOKEN`，例如用 `openssl rand -hex 32` 生成。代理完成组织身份认证后，移除客户端传入的 `X-Tidu-Enterprise-Gateway-Token`、`X-Tidu-Employee-Id`、`X-Tidu-Enterprise-Scope`，再分别注入内部令牌、已认证身份和已验证组织范围。凭据和请求头不得进入代理日志。员工入口与管理员操作使用各自的访问规则。

首次配置可在可信服务器上使用 `tidu enterprise recover-admin --reason "Initial administrator setup"` 获取一次性展示的管理员密钥。若使用管理自动化的 `POST /api/enterprise/admin/initialize`，在部署系统中单独生成并注入 `TIDU_ENTERPRISE_BOOTSTRAP_KEY`，由可信管理入口通过 `X-Tidu-Enterprise-Bootstrap-Key` 提交。初始化完成后从部署环境移除引导密钥。通过回环地址或管理专用 HTTPS 访问管理入口。

管理员在配置中心的企业页登录后，可以保存、启用和回滚企业配置。企业服务控制和配置写入都验证管理员会话。CLI 可临时注入 `TIDU_ENTERPRISE_ADMIN_KEY`，由 CLI 兑换短期会话。管理员密钥和引导密钥均通过部署密钥系统传递。

使用 `TIDU_PROVIDER`、`TIDU_PROVIDER_MODEL` 和适用的 `TIDU_PROVIDER_BASE_URL` 配置服务端模型。需要上游凭据时从部署系统注入 `TIDU_PROVIDER_API_KEY`。由可信服务器接入现有企业状态 SDK 发布成员角色、组织范围、强制策略、模型资源和额度。模型资源 ID 须与运行时生效的虚拟模型 ID 一致。每个模型请求使用作用域内最近且唯一、账期有效的请求额度分配，其额度池须声明 `unit: "request"`。运行时在派发前原子校验并结算一个请求单位。已准入的请求即使上游失败或执行中断，仍计入请求额度。Token 继续按模型回执统计。已有历史或 Token 额度池的组织须另行配置请求额度池后开放员工模型入口。

强制策略可匹配 `model.inference`、`model.diagnostic`、`task.create`、`task.run`、`task.read`、`task.control`、`task.approve`、`capability.invoke` 和 `scaling.submit`。旧的无属主企业任务须由受信任的存储维护流程处理。

SDK 发布企业配置时，先读取 `snapshot()`，基于该快照构造更新，再调用 `publish(update, snapshot.revision)`。若有新的额度结算、管理员操作或其他配置更新，发布会返回 `CONFIGURATION_CONFLICT`。重新读取快照并应用本次配置改动后再发布。

标准容器未内置调度 Worker。嵌入方可通过调度 SDK 在同一控制平面登记业务 Worker。只有存在匹配租户和资源组且心跳有效的 Worker，HTTP 调度入口才接纳新任务。PostgreSQL 嵌入方须为 `createPostgresqlScalingTaskStore` 提供专用事务连接获取函数。

升级调度 SDK 时，从 `worker.lease()` 返回值保存 `task.lease.generation`，并将它作为 `worker.renew`、`worker.complete`、`worker.fail` 紧随任务 ID 的参数。续期保留原代次，重新派发生成新代次，过期或旧代次的回执将被拒绝。升级前排空旧 Worker；仍在执行的无代次租约会在过期后重新进入调度恢复流程。

## 上线前验证

- 验证容量、备份恢复、管理员密钥轮换、升级与回滚。
- 验证组织范围、审计日志、数据库持久化和最小权限。
- 禁止把服务器管理端口直接暴露到公网。

本地开发产生的协议、配置或数据库变更如果影响服务器部署，只在本文档和对应英文文档中同步远程步骤，不写入本地开发流程。
