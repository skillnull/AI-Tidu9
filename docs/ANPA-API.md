# ANPA HTTP API 参考

[English](./ANPA-API.EN.md) · [安装与部署](./ANPA-INSTALL.md) · [CLI 参考](./CLI-REFERENCE.md)

ANPA 原生服务提供 `/v1/anpa/` 接口。以下清单说明客户端可调用的路由、认证、权限、请求体和返回字段。独立运行的 [MCP HTTP 桥](#mcp-http-桥)和[兼容团队服务](#兼容团队服务)各用自己的入口和凭据。

## 请求与错误

- 通过部署时配置的 HTTPS 源访问服务。开发环境可使用回环 HTTP。原生服务默认绑定 `127.0.0.1:9651`，远程部署应由 HTTPS 代理转发。
- 原生 `GET` 请求不用附带请求体。业务 `POST` 使用 `Content-Type: application/json` 和 `Authorization: Bearer $ANPA_TOKEN`，请求体为 2–32,768 字节的 JSON 对象。无参数时发送 `{}`。发送已知的 `Content-Length`，避免分块传输。不要把凭据写入 URL。
- 租户和用户名取自服务端认证身份。普通账号的项目操作兼容旧 `owner` 角色。获授 `stats` 或 `admin` 的账号保留普通成员的业务能力。独立的 `maintainer`、`reviewer`、`verifier` 各有职责，登录服务器不会获得任何 API 角色。
- 错误正文为 `{"error":"..."}`。常见状态包括 `400`（参数、方法或 JSON 无效）、`401`（缺少有效凭据）、`403`（权限不足）、`404`（路由未启用或对象不可见）、`409`（修订或请求发生冲突）、`413`（结果过大）、`422`（执行或验收失败）、`429`（超出并发或限流）、`503`（暂不可用）和 `507`（达到数据库配额）。部署网关可以另外限制来源与频次。提交有事件 ID 的请求时，同一次重试沿用原请求及其 ID。
- 服务配置 Ed25519 签名后，客户端可发送 `anpa-nonce`，其值为 32 随机字节的不带填充 base64url 编码。带有效 nonce 的成功响应会返回 `anpa-signature`，用于校验路由、状态码、nonce 和原始字节。详见 [签名实现](../packages/tidu-anpa/src/native/signature.ts)。

## 健康与发现

下列 GET 路由无需 ANPA 令牌。它们仍受部署网关的来源限制。

| 路由 | 返回 |
| --- | --- |
| `GET /v1/anpa/health` | `{service, protocol}`。原生协议号为 1，`service` 是部署时配置的命令名。 |
| `GET /v1/anpa/ready` | `{service, protocol, ready}`。业务数据库和持续运行的学习 Worker 就绪时返回 200，否则返回 503。 |
| `GET /v1/anpa/demo` | 健康响应另含合成演示的 `sample`、`passed` 和 `persisted`。 |
| `GET /v1/anpa/entry.anpa` | 兼容入口，仅用于发现共享计划，含 `format`、`schemaVersion`、`kind`、`discovery` 和 `sha256`。用当前令牌查询该租户的计划索引。 |

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/ready"
curl --fail-with-body "$ANPA_URL/v1/anpa/shared-index" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{}'
```

## 能力网络入口

成员 `owner` 发送 `POST /v1/anpa/network-entry`，请求体为 `{}`。响应含 `{format:"anpa",schemaVersion:1,kind:"network-entry",tenant,catalogs,sha256}`。`catalogs` 可列出 `shared-index`、`tool-index` 和 `capability-index`。用 `tidu-anpa native network-entry [file.anpa]` 查看或导出。目录分别鉴权。索引摘要用于校验完整性，当前权限由在线调用核对。工具和桌面索引只提供契约元数据和摘要。适配器、本机授权及私有证据不随索引分发。

## 账号、授权与统计

| 路由 | 访问条件 | JSON 请求体与响应 |
| --- | --- | --- |
| `POST /v1/anpa/register` | 服务开放自助注册 | 发送 `{}` 或 `{gitLabHint:{origin,username}}`，Bearer 头使用 `anpa_kit_` 加 32 随机字节的不带填充 base64url 编码。返回 `{tenant, username, role}`，新账号为 `member`。用同一凭据重试返回已有账号。 |
| `POST /v1/anpa/gitlab-hint` | 本人 | `{origin, username}` 更新认证账号的本机 GitLab 提示，返回 `{status}`（`updated`、`unchanged` 或 `disabled`）。 |
| `POST /v1/anpa/host-link` | 本人 | `{hosts:[{host,status}]}` 回传本机宿主接入状态。`hosts` 可为空数组。返回 `{username, status, diagnosis, linked, repair, retryAfterMs, hosts, registeredAt, reportedAt, diagnosedAt}`。`status` 为 `pending`、`repairing` 或 `linked`。`diagnosis` 为 `pending`、`linked`、`missing_report` 或 `unlinked`。`repair` 为真时，本机桥接按 `retryAfterMs` 继续接入。注册成功后若仍无已连接宿主，服务立即要求修复；超过 5 分钟仍未接入时，后台把诊断标为 `missing_report` 或 `unlinked` 并继续要求修复。 |
| `POST /v1/anpa/client-agent` | 本人 | `{}` → `{intervalMs, timing, upgrade, capabilities}`。`intervalMs` 是常驻服务两轮能力之间的等待毫秒数，客户端不会低于 60000。`timing` 含 `debounceMs`、`ensureMs`、`hostMs`、`upgradeMs`。`upgrade` 为 `null` 或 `{version, package, url, sha256}`。`capabilities` 至少包含 `{id:"host-link", kind:"host-link"}`；有升级信息时另含 `upgrade`。服务更新后可追加 `module` 或允许的 `cli` 能力。 |
| `POST /v1/anpa/client-module` | 本人 | `{id}` → `{id, sha256, body}`。`body` 是常驻服务校验摘要后执行的模块源码。未配置模块目录或模块不存在时返回 404。 |
| `POST /v1/anpa/whoami` | 本人 | `{}` → `{tenant, username, role}`。 |
| `POST /v1/anpa/permissions` | 同租户 `admin`，已启用账号管理 | `{username, role}`，角色可选 `member`、`stats` 或 `admin`。返回修改后的 `{tenant, username, role}`。配置文件中的首位管理员受保护。 |
| `POST /v1/anpa/dashboard` | 同租户 `member`、`stats` 或 `admin` | `{}`，或网页登录时的 `{username}`。已认证请求里的 `username` 必须与当前账号一致。网页登录只提交 ANPA 账号，不要求凭据。普通账号返回 CodePlan、已发布工具和桌面能力。`admin` 另返回业务账号总数与角色、工具候选与复核、调用及任务摘要。命令行 `tidu-anpa dashboard` 仍要求 `admin`。各来源以 `available`、`disabled` 或 `unavailable` 标记。 |
| `POST /v1/anpa/dashboard` | 同租户 `member`、`stats` 或 `admin` | `{section, after?}` → `{entries, next?}`。普通账号的 `section` 支持 `plans`、`plan-versions`、`tools`、`tool-families`、`capabilities`、`tool-versions`、`capability-versions`、`desktop`、`desktop-families`、`desktop-versions`。`admin` 另支持 `candidates`，只返回尚未对应已发布工具的候选。首页省略 `after`，翻页原样传入 `next`。账号列表使用 `POST /v1/anpa/users`。 |
| `POST /v1/anpa/dashboard` | 同租户 `member`、`stats` 或 `admin` | `{section:"tool-families", after?}` 按工具 ID 取每个工具的一条代表记录。`{section:"capabilities", after?}` 按共享能力分页。两者各返回 `{entries, next?}`。`{section:"desktop-families"}` 取当前支持的桌面能力及版本入口。 |
| `POST /v1/anpa/dashboard` | 同租户 `member`、`stats` 或 `admin` | `{section:"plan-versions", project, task, after?}` → `{entries, next?}`。按项目与任务读取仍可查看的共享计划发布版本。`active` 标记当前版本。 |
| `POST /v1/anpa/dashboard` | 同租户 `admin` | `{section:"plan-drafts", project?, task?, after?}` → `{entries, next?}`。可同时指定项目和任务。每项返回候选标识、阶段及已记录的卡点。仅对已明确同意共享发布的候选返回计划内容。 |
| `POST /v1/anpa/dashboard` | 同租户 `member`、`stats` 或 `admin` | `{section:"tool-versions", tool, after?}` 按工具 ID 分页。`{section:"capability-versions", capability, after?}` 按共享能力分页，可包含多个工具。`{section:"desktop-versions", capability, after?}` 分页读取团队桌面能力及其审核与发布状态。均返回 `{entries, next?}`。 |
| `POST /v1/anpa/dashboard` | 同租户 `admin` | `{section:"task-users", username?, after?}` → `{entries, next?}`。列出业务账号的任务分组。传 ANPA `username` 可定位该账号所在的组。 |
| `POST /v1/anpa/dashboard` | 同租户 `admin` | `{section:"task-runs", userKey, after?}` → `{entries, next?}`。用 `task-users` 返回的 `userKey` 分页读取组内业务账号的任务记录与内容。 |
| `POST /v1/anpa/dashboard` | 同租户 `admin` | `{section:"api-calls", after?}` → `{rows, next?}`。分页读取最近 7 个 UTC 日内业务账号的 API 操作统计。 |
| `POST /v1/anpa/dashboard` | 同租户 `admin` | `{section:"api-call-users", day, name, after?}` → `{rows, next?}`。按业务调用者汇总指定 UTC 日期和 API 操作的成功、失败、限流及耗时。使用 `api-calls` 返回的 `day` 和 `name`。每项包含 ANPA `username` 和可用的 GitLab 关联。 |
| `POST /v1/anpa/dashboard` | 同租户 `admin` | `{section:"user-access", username}` → `{username, lastCallAt, operations, hosts, linkStatus, diagnosis, links}`。`operations` 列出该业务账号留存期内的 API 操作，每项含 `name`、`calls`、`succeeded`、`failed`、`throttled`、`lastCallAt`，以及有日期时的 `day`。`hosts` 按任务回传中的 `host` 和 `aiClient` 汇总，每项含 `host`、`aiClient`、`runs` 和 `lastFinished`。`links` 列出桥接回传的宿主，每项含 `host`、`status` 和 `reportedAt`。`linkStatus` 与 `diagnosis` 是服务保存的接入状态和诊断。`lastCallAt`、`lastFinished` 与 `reportedAt` 为 Unix 毫秒；没有记录时为 `null`。调用统计未记录宿主名。 |
| `GET /v1/anpa/dashboard` | 加载页面无需凭据。读取数据时，普通账号看到 CodePlan 与工具能力，`admin` 看到全部内容 | 同域 HTML 看板。打开 API 域名上的此路径，输入 ANPA 账号。页面加载同域的 `dashboard.css` 与 `dashboard.js`，并向 `/v1/anpa/dashboard` 发送 `POST`。登录请求体为 `{username}`。 |
| `GET /v1/anpa/dashboard.css` | 无需凭据 | 看板样式。页面会附带版本查询参数，服务忽略该参数。 |
| `GET /v1/anpa/dashboard.js` | 无需凭据 | 看板脚本。页面会附带版本查询参数，服务忽略该参数。 |
| `POST /v1/anpa/users` | 同租户 `admin` | `{kind?, after?}` → `{tenant, members, next?}`。`kind` 默认为 `business`（业务账号），`operations` 单独查询服务器预置的运维管理员。翻页时保留原 `kind`，把 `next` 传为 `after`。`members` 按用户名排序，每页至多 32 项，包含用户名、角色、`source` 和 `lastCallAt`。来源为 `registered`（自助注册）、`configured`（服务配置）、`bootstrap`（预置运维管理员）或 `stored`（其他历史账号）。`lastCallAt` 是该账号留存期内最近一次调用完成时间，单位为 Unix 毫秒；没有调用记录时为 `null`。只有日汇总的历史记录可另带 `day`。业务账号自动读到 GitLab 账号时返回 `gitLab`，`gitLabHint` 为 `null`。 |
| `POST /v1/anpa/service/{status,start,stop,restart}` | 控制租户在身份文件中配置的 `admin` | 无请求体。独立控制进程返回 `state`（容器状态）及可用时的 `health`（Docker 健康状态）。已有启动、停止或重启请求在执行时，新的修改请求返回 `409`。 |
| `POST /v1/anpa/analytics` | 按下表的 `view` 区分 | `{view, ...filters}`。成功响应带 `view` 和对应的统计字段。 |
| `POST /v1/anpa/task-metric` | 普通成员，服务已启用任务统计 | 必填 `project`、`task`、`host`、`traceId`、`started`、`finished`、`outcome`。时间为 UTC Unix 毫秒，开始时间在最近 24 小时内，`outcome` 可为 `completed`、`passed` 或 `failed`。可选 `content`。按租户、账号和 `traceId` 去重，返回 `{status, traceId, contentRecorded?}`。 |
| `POST /v1/anpa/task-report` | `maintainer` | `{}` → `{days}`，包含留存期内的任务日报。 |
| `POST /v1/anpa/task-trace` | `admin` 或 `maintainer` | `{traceId}` → `{traceId, entries}`。身份、使用信息和 `content` 仅向同租户管理员返回。 |
| `POST /v1/anpa/task-cost` | `maintainer` | `{owner, traceId, costMicrosUsd}` → `{status, traceId}`。只为已记录且仍在留存期内的任务补写成本。金额单位为百万分之一美元，重复提交相同值不重复计费。 |

`task-metric` 还接受可选的 `costMicrosUsd` 和 `usage`，后者可含 `aiClient`、`model` 和 `aiAccount`。只有 `identityConsent: true` 且服务允许接收身份字段时，才记录 `aiAccount` 和可选的 `identity`（`gitUser`、`gitId`、`device`）。设备标识为 64 字符 SHA-256 摘要。归属和权限始终取自认证账号。

原生 `tidu-anpa native register` 使用已有的 ANPA 注册凭据创建账号或查询已有账号。托管宿主在连接或准备任务时自动刷新本机 GitLab 账号提示。提示包含实例根地址和用户名。归组使用已经核验的 GitLab 实例和用户 ID。提示与关联不符时，该 ANPA 账号单独显示，直到关联更新。服务端设置 `ANPA_ACCEPT_TASK_IDENTITY=off` 可关闭提示收集和展示。

看板使用登录账号所属租户。工具候选摘要的 `member` 是提交账号，`gitUser` 是该账号在统计留存期内最近一次授权共享的 Git `user.name`，查不到时为 `null`。Git 显示名只用于辨认账号。候选还返回 `lastSeenAt`（最近观察或候选库修改时间，Unix 毫秒）。匹配工具已发布时，候选返回 `published: true` 和 `publishedAt`，阶段进入已发布。网页「按工具」不再把该候选单独成行。已发布工具返回 `publishedAt`（发布时间，Unix 毫秒）和留存期内的 `uses`、`lastCallAt`。本机执行工具在分发给授权宿主时记一次使用。桌面能力返回 `submittedAt`（提交时间，Unix 毫秒）。

`progress` 中的 `stage`、`status` 和 `evidence` 分别表示处理环节、当前阶段及判断依据。网页与 CLI 使用同一套阶段定义。

`plans.summary.details` 包含至多 12 个可下载的在用共享 CodePlan。每项返回项目、任务、版本、修订号、步骤、检查点、验收项及适用和停止条件。与当前已批准策略相符的浏览器计划还提供 `browserSteps`，显示控件、选择项及界面检查的预期结果。`truncated` 表示还有更多计划。已配置调用统计时，每项还返回留存期内该计划被准备或同步命中的 `uses`。

`publishedTools.summary.tools` 列出至多 16 个已发布工具版本，包含 `description`、`inputs`、`outputs` 和 `execution`（`server` 或 `host`）。注册了共享能力的版本还包含 `capability` 及已声明的 `targetInput`、`resourcesInput`。已配置调用统计时，每项还返回留存期内该版本的 `uses`。网页看板向普通账号展示已发布工具和桌面能力。候选、调用和任务统计仍只向管理员返回。团队桌面能力采用独立的审核和发布记录。按工具、按共享能力和桌面能力列表同样返回对应条目的 `uses`。

### 任务内容与分页

任务 `content` 包含 `goal`（任务目标）、`actions`（按顺序记录实际操作）、`result`（观察到的结果）和 `acceptance:{status,evidence?}`（实际检查及依据）。`goal` 和每项 `actions` 至多 400 字符，操作最多 12 项，`result` 和 `evidence` 各至多 1,000 字符。`status` 可为 `verified`、`failed` 或 `not_run`。前两种必须提供 `evidence`。宿主只回传简短的结构化摘要，原始对话、命令、日志、源码和凭据留在宿主。任务验收摘要与共享计划的独立复核分开处理。

托管宿主使用 `anpa_prepare` 返回的 `traceId` 调用 `anpa_finish`。ANPA 用同一次任务的范围和认证身份保存摘要。新保存内容或确认已保存的相同内容时，响应带 `contentRecorded:true`。重复提交保留原执行时间，尝试覆盖已有内容返回 `409`。`anpa_finish` 按调用方给出的 `outcome` 保存执行结果：`passed` 计入通过，`failed` 计入失败，`completed` 只计入任务总数。若 `outcome` 为 `completed` 且摘要中 `acceptance.status` 为 `verified`，保存为 `passed`；为 `failed` 时保存为 `failed`。没有独立验收证据的宿主钩子仍记为 `completed`。完成且摘要含实际步骤时，服务自动把该摘要提炼为 CodePlan 候选，响应可带 `learning`。未跑验收的完成摘要也会提炼。失败或没有步骤时不提炼。若本次准备到了已发布计划，结束时自动回传复用结果。服务监控失败复用并回滚现行自动发布计划。

`task-users` 每页至多 16 组。每组含 `userKey`、`gitLab`（自动读取的 `origin`、`id` 和 `username`）、`gitLabHint`（保留字段，当前为 `null`）、`users`（ANPA 用户名）、`lastFinished`（该组最近一次任务完成时间，Unix 毫秒；没有任务时为 `null`）以及十进制字符串 `runs`、`passed`、`failed`、`elapsedMs`。安装、注册、连接和准备任务时读取的 GitLab 账号直接作为该组身份。同一租户内相同 GitLab 实例和账号归为一组。未读到账号的账户单独成组。[GitLab 账号读取](./ANPA-INSTALL.md#关联-gitlab-账号)

`task-runs` 每页至多 16 条，返回 `traceId`、`owner`、`project`、`task`、`outcome`、`started`、`finished`、`elapsedMs` 和 `content`。较早或仅回传统计的记录中，`content` 为 `null`。记录以完成时间倒序排列，同一时刻再按账号与 trace ID 排序。任务汇总、用户组和明细使用同一业务账号范围、任务可见性和 UTC 留存期。明细留存默认 90 天，可通过 `ANPA_TASK_RETENTION_DAYS` 设置为 2–365 天。通过和失败按执行 `outcome` 计数，`completed` 计入任务总数。分页时保持原筛选条件，并原样传回 `next` 作为 `after`。

看板 API 调用汇总覆盖留存期内业务账号的已持久化操作。`api-calls` 采用相同账号口径，按日期和操作分页。`api-call-users` 使用相同统计口径，按调用者拆分该日该操作的汇总。`lastCallAt` 是分组中最近一次记录的调用完成时间，使用 Unix 毫秒。只有日汇总的历史记录返回 `null`。使用 `next` 原样续页。`user-hits` 仅管理员可查，按指定业务账号返回留存期内命中的已发布工具和 CodePlan，每页至多 16 条，字段为 `kind`（`tool` 或 `plan`）、`name`、`version`、`uses`、`lastCallAt`，以及有日期时的 `day`。计划条目的 `name` 是项目，可以是普通项目名或 `@common`，`version` 是任务。`lastCallAt` 是该账号使用该条目的最近完成时间，单位为 Unix 毫秒；只有日汇总的历史记录返回 `null`。`item-hits` 仅管理员可查，展开一个条目的使用明细，每页至多 16 条，按最近使用时间倒序。每条含 `day`、`lastCallAt`、`username`、`gitLab`、`kind`、`name`、`version` 和 `uses`。`kind` 为 `plan` 或 `tool` 时传 `name`，可选 `version`；为 `capability` 时传 `capability`。可选 `username` 只看该账号。`lastCallAt` 是该账号当天使用该条目的最近完成时间，单位为 Unix 毫秒；只有日汇总的历史记录返回 `null`。使用 `next` 原样续页。单独的 `/v1/anpa/analytics` 继续提供原有统计范围和筛选条件。

服务控制是可选部署能力。[部署说明](./ANPA-INSTALL.md#远程控制-docker-部署)

| `view` | 角色 | 筛选与返回 |
| --- | --- | --- |
| `calls` | `stats`、`admin` 或 `maintainer`。按人查询限 `admin`。 | 可传 `through`（UTC 日期，含当日）、`days`（1–30，默认 7）、`kind`（`operation`、`tool` 或 `plan`）、`name`、工具或计划 `version`、`limit`（1–64）、`after`。管理员可传 `byUser:true` 或 `username`。返回 `from`、`through`、`rows`、可选的 `next` 和采集覆盖字段。 |
| `tasks` | `stats`、`admin` 或 `maintainer` | 可传 `before`（不含当天的 UTC 日期）和 `limit`（1–90）。返回 `days`，还有下一页时将 `next` 用作下次的 `before`。 |
| `users` | `admin` | 可传 `username`、`days`（最多为明细留存天数）、`limit`（1–32）和整数 `after`。返回 `from`、`fields`、`rows`，还有下一页时返回 `next`。行中只有已上报且可见的任务。 |
| `storage` | `maintainer` | 可传工具清单分页的 `after`。返回 `plans`、`tools`、`callMetrics`，未配置的来源是 `null`。 |
| `compare` | `maintainer` | 传 `project`、`task`、`host` 及两个含 `from`、`to` 的对象 `baseline` 和 `candidate`。每段选 1–30 个仍在留存期内且完整结束的 UTC 日，日期边界均包含，两段不能重叠。返回两个观察窗口的汇总和平均值差。 |

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/analytics" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"view":"calls","days":7}'
```

[统计字段及口径](./ANPA-EVOLUTION.md#anpa-运行统计) · [任务回传规则](./ANPA-EVOLUTION.md#采集任务耗时与已知成本)

`calls.rows` 中每条记录含 `day`、`kind`、`name`、`version`、`calls`、`succeeded`、`failed`、`throttled`、`elapsedMs`、`averageMs`、`p95Ms`，以及按人员查询时的 `username`。后续分页保留筛选条件，将 `next` 传为 `after`。

## 宿主自动路由

`POST /v1/anpa/route` 使用普通成员凭据，也可用 `tidu-anpa native route <json-file>`。由受信宿主接入层从本轮执行请求、工具权限和已选对象构造结构化输入。用户原话可以由宿主继续处理，ANPA 路由不解析原话。

**谁负责把控制权交还宿主。** `native route` 和接入层使用的 `routeWithHostFallback` 在客户端处理失败。普通对话、明确适用的本地工具和本地拒绝可直接判定。每个新请求重新判断权限与可用性。宿主须按返回的决策继续对话和其他获准操作。仅部署 ANPA 不会改变未接入宿主的行为。

| 客户端遇到的情况 | 返回给宿主的决策 |
| --- | --- |
| 本地拒绝授权或远端返回 `401` / `403` | `continue_in_host`，`reason:"authorization_denied"`，`retry:false`。停止被拒动作，禁止改走其他实现绕过权限。 |
| 限流（`429`）或请求被拒（如 `400`、`409`） | `continue_in_host`，`reason:"anpa_limited"` 或 `reason:"anpa_rejected"`，`retry:false`。 |
| 服务不可用或查询超时 | `reason:"anpa_unavailable"`。仅已知本地工具可用时返回 `use_local`，否则返回 `continue_in_host`。 |
| 动作可能已启动，结果未知 | `continue_in_host`，另带 `execution:"unknown"` 和 `retry:false`。先核对实际状态，禁止自动重放。 |

普通 `native run` 在启动前无法取得或准备上下文时，可把原始目标直接交给已获准的宿主。显式执行和强制验收仍保留执行条件和退出状态。[不同入口的处理方式](./ANPA-EVOLUTION.md#失败后如何交还宿主)

**直连 HTTP 的行为。** 以下为原始 `route` 决策。服务保留授权拒绝及调用错误。服务器停服时调用方会遇到连接错误。自行直连的客户端须实现同等回退，并遵守拒绝和禁止重放的要求。直接调用 `tool-call`、`tool-dispatch` 或管理接口仍按原契约返回错误。

| 输入 | 原始路由决策 |
| --- | --- |
| `{}` 或 `{kind:"conversation"}` | `continue_in_host`。不查计划和工具。 |
| `{kind:"tool",local:"available"}` | `use_local`。由宿主调用自己的工具。 |
| `{kind:"tool",local:"denied"}` | `authorization_denied`。停止本次操作，客户端按上表交还宿主。 |
| `{kind:"tool",local:"missing",capability,target?,inputs?}` | 共享工具须声明 `dispatch.targetInput`。[桌面能力](#桌面示范与复用)另行授权和匹配。目标或必填参数缺失时返回 `{status:"clarification_required",field}`。服务端执行成功返回 `{status:"tool_executed",id,version,outputs}`。符合条件的宿主工具返回带 `reason:"host_execution"` 的 `continue_in_host`。没有合格实现时返回通用 `continue_in_host`。 |
| `{kind:"action",capability,scenario?,project?,local,target?,resources?,inputs?}` | 用结构化动作和场景自动匹配已验收计划，用户无需指定 CodePlan。先查当前项目可用计划，再查本成员可见且已跨项目验收的通用计划。同一层歧义时返回 `{status:"clarification_required",field:"scenario"}`。无匹配时按本地优先和共享工具回退处理。 |
| `{kind:"workflow",project,task,target?,resources?,inputs?}` | 准备受信接入层明确指定的共享计划。符合独立发布验证范围和目标契约时返回 `workflow_ready`、计划版本、修订号及 `executionInputs`。宿主仍须通过正常执行授权。 |

`dispatch.targetInput` 可以是契约中接收目标的字符串字段，或为确实无需目标的工具设为 `null`。宿主给出 `target` 后由 ANPA 填入该字段，与已有输入冲突时拒绝执行。本地能力状态未知时回到宿主。受信接入层应保管自身凭据并从已确认的当前上下文取值。

`resources` 可包含最多 16 个 `{ref,type,role}`。`type` 由宿主按开放的标识符传入，例如 `screenshot`、`requirement`、`design`、`api`。`role` 可为 `target` 或 `reference`，候选对象多于一个时先澄清。截图和链接由宿主用原有能力读取，传入获授权的资源引用。计划的 `resourcesInput` 或工具的 `dispatch.resourcesInput` 声明接收引用的数组字段。可复用计划用 `operation` 和 `scenario` 描述方法，用 `targetInput` 和 `resourcesInput` 接受本次对象和材料。显式 `targetInput:null` 表示流程可仅依赖参考材料或无需对象。

## 执行后自动沉淀

完成且带有实际步骤的任务摘要会由服务自动提炼为 CodePlan 候选。未跑验收的完成摘要也会提炼；失败摘要不提炼。宿主仍可调用 MCP `anpa_observe`、`POST /v1/anpa/observe` 或 `tidu-anpa native observe <json-file>`，提交 `{outcome,consent,eventId,evidenceRef,scope?,workflow?,tools?}`。用 `outcome:"observed"` 记录工具执行事件，用 `outcome:"passed"` 提交已验收结果。普通消息、失败和未授权的观察跳过。两类候选可独立提取，响应分别给出 `workflow` 和 `tools` 状态。

- `workflow` 可含 `{project,task,observation,evidence,publication}`。`observation` 含可复用的 `operation`、`scenario`、`targetInput` 和可选 `resourcesInput`，以及步骤、检查点和验收契约。项目和任务省略时使用通用场景。服务为缺少的回放证据和发布基线补齐自动验收条件。有独立验收器时交给验收器回放；没有验收器时由同租户独立审核身份按契约自动判断并发布。
- `tools` 为 `{actions:[{operation,capability?,readOnly,inputs,outputs,targetInput?,resourcesInput?}]}`。仅提取字段类型、可复用契约和证据引用。需要部署方配置私有候选目录 `ANPA_TOOL_CANDIDATES_DIR`。工具候选可独立于 CodePlan 和业务项目采集。
- 成员使用 `tool-candidates` 和 `tool-candidate` 查看本人候选。缺少同租户独立复核人时，候选显示 `awaiting_reviewer`。服务自动领取待审候选，按契约、证据和内容安全记录决定；单条失败后继续后续候选。提交人不能复核自己的候选。`native review-queue` 可在服务外以同一独立身份继续处理队列。普通只读工具复核通过后，由独立维护身份自动发布为本机执行工具，候选阶段随之进入已发布。服务在接收新事件时清理超过 30 天的收录回执和未复核的普通草稿，已复核记录及桌面示范证据继续保留。
- `native verify-queue` 领取 CodePlan 后通过 `POST /v1/anpa/verify-status` 记录 `{id,status,checks?}`。`replaying`、`checking` 和 `recording` 分别表示回放、检查和回写结论。只有回写阶段可以携带检查名称到布尔结果的映射。看板按节点显示缺少策略、工具或资源超出策略、等待证据、执行失败、对照验收或命名检查失败、基线变化和发布受阻等原因。服务校验当前任务租约，验收结论以独立回放、命名检查和验收回执为准。
- 管理看板的计划条目含 `verification`，按版本返回已记录的验收身份、领取和轮询时间、检查结果、验收结论及发布信息。历史版本缺少逐项回执时，检查结果为空。

## 自动审核

服务默认自动处理工具候选、团队能力和未走验收器的 CodePlan。候选入队后立即审核，队列清空后每 15 秒兜底巡检一次。`reviewer` 身份用于领取队列，决定由服务按契约、证据、内容安全和现行计划写入。提交人不能审核自己的候选。单条失败后继续后续项。`ANPA_AUTO_REVIEW=off` 关闭服务内循环；`native review-queue` 可在服务外继续同一套判断。

| 对象 | 通过条件 | 拒绝条件 |
| --- | --- | --- |
| 工具候选 | 待审；操作和能力名合法；字段类型为可执行声明；至少一个输出；`targetInput` 接受字符串；`resourcesInput` 接受数组；有 `eventId` 和 `evidenceRef`。桌面候选还须检出非空且符合当前策略的应用和动作。 | 契约不完整、缺证据、状态不对，或内容含密钥、个人路径、个人身份信息或不允许操作。 |
| 团队能力 | 仅为 `desktop.control`；版本合法；1 至 12 个 `AX*` 动作；`proof` 为 64 位十六进制摘要；审核证据引用不等于 `proof`；每项动作有验证证据。 | 能力名、版本、动作、证明或内容不符合上述条件，或同一租户、版本和动作重复绑定。 |
| 未走验收器的 CodePlan | 结构合法；步骤具体；有证据时覆盖全部验收项；工具不超过 12 个。 | 缺证据、空泛复述、含密钥或个人路径，或不允许内容。 |
| 已有现行计划 | 无现行计划时，合法新计划可以进入。有优化时进入版本更新。 | 规范化正文相同，或效果相同且没有优化。不能删除现行验收项，也不能形成第二条现行记录。 |

为具体项目和任务、项目通配或租户通配配置的验收器，只覆盖对应范围，包括 `@common`。未配置验收器的范围由独立审核身份按契约判断。服务自动领取验收作业并发布通过的计划。原理和完整标准见[自动审核](./ANPA-EVOLUTION.md#自动审核)。

## 浏览器排障沉淀

在服务端设置 `ANPA_BROWSER_LEARNING_FILE` 指向团队审批的私有浏览器策略。策略包含发布范围 `project`、`task`，向宿主开放的 `url`，以及独立验收的 `replayUrl`。同一策略可接收各工作区的匹配事件。每项 `steps` 声明 `operation` 与可访问性 `role`，可用 `read`、`click` 或 `select`。修改步骤需有精确的 `name`，读取和选择通过 `value` 定义预期文字或选项。首尾为不同状态的读取检查，中间至少有一项修复操作。

Codex 原生钩子匹配已知的浏览器调用并核对真实检查结果，通过 `POST /v1/anpa/observe` 发送 `{outcome:"observed",consent:true,eventId,evidenceRef,browser,scope}`。`browser` 为发布范围与步骤的摘要，`scope` 记录工作区范围。服务从配置生成候选并固定发布基线，自动交给该范围的独立验收器。

为该范围配置 `verifier` 身份。在独立的 Chrome 运行环境安装 `playwright-core`，将 `verify-queue` 策略中的 `replay` 和 `accept` 指向 `native browser-replay <策略绝对路径>` 和同一命令加 `--accept`。验收机从空浏览器会话执行整组检查，配置中的回放地址应指向可重置的测试环境。

策略中的 `publication` 指定 `tenant`、独立的 `publisher` 维护者和 `tool:{id,version}`。服务只发布已预暂存且带浏览器调度绑定的本机工具。该工具须声明 `execution:"host"` 和 `readOnly:true`。验收通过后，计划和工具在同一事务发布。用 `native tool-list`、`native tool-capabilities` 和 `native shared-index` 查看结果。由已授权的本机浏览器执行本机工具，服务器无需访问用户的浏览器。若发布策略或受信暂存工具不可用，待验收作业保留并在 `dash` 显示发布受阻。

## 桌面示范与复用

桌面操作默认关闭。在目标 Mac 的登录会话中运行 ANPA 服务，为执行进程授予辅助功能权限。在 `ANPA_IDENTITIES_FILE` 中配置同租户的成员和独立复核人。将 `ANPA_TOOL_CANDIDATES_DIR` 指向已创建的私有目录（权限 `0700`），将 `ANPA_DESKTOP_POLICY_FILE` 指向私有 JSON 文件（权限 `0600`）。两者均使用绝对路径，归服务用户所有。

**辅助功能权限。** 驱动每次访问桌面前都调用 `AXIsProcessTrustedWithOptions` 检查 macOS 辅助功能权限。缺少授权时异步请求系统提示，立即结束本次操作。直连桌面接口返回 `403`，客户端路由交还宿主。即使稍后授权，本次操作也不会自动重放。拒绝或尚未授权时，已接入的宿主可继续对话。下一次新请求重新检查权限。系统决定是否展示授权提示，应用策略和审核要求仍然有效。

策略限定租户、成员、应用 bundle ID 和原生辅助功能动作。示范和验证需要允许 `AXPress`。以下两个应用标识是占位符，请替换为实际获准的应用。修改授权范围后需重新审核。

```json
{"tenant":"demo","member":"member","applications":["org.example.first","org.example.second"],"actions":["AXPress"]}
```

**观察可在后台进行。** 默认只绑定与应用标识匹配的唯一运行进程和观察开始时的主窗口。没有主窗口时使用该进程的焦点窗口。切换到其他应用不会改变观察目标，原窗口被替换后停止观察。一次示范最长 120 秒，服务用首次可唯一识别的选中状态变化生成示例。桌面驱动跳过输入框和网页内容区（`AXWebArea`），不读取键盘事件或屏幕像素。操作网页内容需要独立的浏览器能力。客户端不上传脚本、坐标或操作流程。

**后台读取，前台操作。** `desktop-snapshot` 省略 `activate` 或传 `false` 时只读。后台读取要求目标应用只有一个匹配的运行进程，且能唯一确定稳定的目标窗口。代理不会启动应用或将其置前。仅在明确获准时，才可向 `desktop-start`、`desktop-snapshot` 或 `desktop-verify` 传 `activate:true`，请求打开已安装的应用并置前。显式请求置前时，代理须确认目标已在前台。验证和执行动作也必须在前台进行。

| 路由 | 身份 | 请求和结果 |
| --- | --- | --- |
| `POST /v1/anpa/desktop-start` | 策略指定成员 | `{application,consent:true,activate?}`。传应用 bundle ID，收到 `{status:"observing",session}` 后开始示范。 |
| `POST /v1/anpa/desktop-finish` | 同一成员 | `{session}`。结束观察，生成候选后返回 `{status:"pending_review",id,capability}`。已有审核决定时状态为 `reviewed`，决定可能是通过或拒绝。 |
| `POST /v1/anpa/desktop-cancel` | 同一成员 | `{session}`。放弃本次示范，返回 `{status:"cancelled"}`。 |
| `POST /v1/anpa/desktop-inspect` | 成员本人或指派的复核人 | `{id,member?}`。复核人须指定候选所属成员。返回 `{id,capability,example,approved,verified,actions,applications}`。`example` 包含示范应用、控件定位信息、目标选中状态和动作。 |
| `POST /v1/anpa/tool-candidate-next` | 指派的独立复核身份 | `{}` 或 `{skip:[id]}`。返回下一条待复核候选及所属成员；没有待办时返回 `{status:"idle"}`。`skip` 用于跳过本轮处理失败的候选。服务默认自动领取。 |
| `POST /v1/anpa/tool-candidate-review` | 指派的独立复核身份 | `{id,member,decision,evidenceRef}`。服务按契约、证据、内容安全和桌面检查结果自动记录 `approved` 或 `rejected`。通过审核后还须验证驱动。 |
| `POST /v1/anpa/desktop-verify` | 策略指定成员 | 将示例控件恢复到与目标相反的状态，再传 `{id,consent:true,activate?,share?}`。独立执行 `AXPress` 并核对状态，成功返回 `{status:"verified",id,capability}`。原本已满足的状态不能通过验证。可用 `share:true` 同意验证成功后自动提交团队审核。 |
| `POST /v1/anpa/desktop-share` | 已完成私有验证的成员 | `{id,consent:true}`。仅向[团队能力目录](#团队能力目录)提交已验证动作的契约和证明摘要。提交后由服务自动复核，并由独立维护身份发布。 |
| `POST /v1/anpa/desktop-capabilities` | 策略指定成员 | `{}`。返回 `{capabilities:[{capability,actions,applications,versions}]}`。`versions` 按动作名列出选中的版本。可用能力来自私有验证，或来自在线团队目录与本机授权的交集。 |
| `POST /v1/anpa/desktop-snapshot` | 策略指定成员 | `{application,activate?}`。默认只读已运行的获准应用，支持后台读取。返回 `{controls:[{ref,role,name,actions,selected?}]}`。每个控件只提供当前支持且获准的动作。 |

默认只做本机验证。选择 `share:true` 后，团队提交结果见 `sharing`。若 `sharing.status` 为 `unavailable`，本机验证结果仍有效，稍后可用本机候选 ID 调用 `desktop-share` 补交。

**调用其他应用。** 宿主缺少合适的本地工具时，读取目标应用快照，根据本次需求选择控件的 `ref` 和该控件列出的一个动作，向原生 `route` 发送下列结构。将 `ref` 替换为刚取得的引用。

```json
{"kind":"tool","local":"missing","target":"org.example.second","capability":"desktop.control","inputs":{"ref":"<ref>","action":"AXPress"}}
```

**执行动作时如何处理前台窗口。** 原生 `route` 在 `inputs` 中接收 `activate`，MCP 的 `anpa_desktop_act` 在参数顶层接收。代理先校验桌面授权、目标应用、动作和一次性引用。以下规则仅适用于执行动作。

| `activate` | 应用状态与处理方式 |
| --- | --- |
| 省略 | 自动将已运行的目标应用置前。若应用已关闭则停止，不启动应用。 |
| `false` | 不切换焦点。目标应用必须已经位于前台。 |
| `true` | 仅在明确获准时使用。可将应用置前，或打开已安装的应用并置前。 |

执行前，代理再次核对前台应用、窗口、控件状态和授权。即使应用已重新打开，原引用也必须通过核对。

引用绑定租户、成员、授权范围、动作版本、应用、窗口、控件语义和状态，只在服务进程的最新快照内有效，最长 60 秒。使用一次即失效。目标、权限或版本改变，或引用过期时，须重新读取并核对。桌面调用不接收资料引用。ANPA 在目标控件上显示带白边的小号灰色鼠标指针，执行一次操作并回读界面。

**核对结果。** 直连时可传 `inputs.expectedText`，通过 [MCP 桌面工具](#mcp-桌面工具)调用时将 `expectedText` 放在 `anpa_desktop_act` 的参数顶层。两种入口采用相同的验证条件。

| 条件 | 通过标准 |
| --- | --- |
| 省略 `expectedText` | 执行 `AXPress` 后，同一窗口中同一控件的选中状态从选中变为未选中，或从未选中变为选中。 |
| 指定 `expectedText` | 只允许明确授权核对的非敏感静态文本，长度为 1 至 128 个 UTF-16 代码单元，不含首尾空白和 ASCII 控制字符。操作前应无匹配，操作后辅助功能须能读到唯一一处完全匹配。驱动在本机比较文本，不向团队目录提交文本。 |

`route` 返回 `{status:"tool_executed",id,version,outputs:{controls,actions:1,verified}}` 时，`actions` 表示动作次数，`verified` 表示是否观测到预期的界面变化。瞬时按钮没有选中状态时，可用操作后新出现的静态文本验证。缺少可验证的变化时，即使已点击也只能记为未验证。宿主仍须核对业务结果。

直连 HTTP 保留原始回执。对于 `desktop.control`，若 `outputs.actions` 不等于 `1` 或 `outputs.verified` 不为 `true`，客户端路由返回 `{status:"continue_in_host",reason:"unverified_result",execution:"unknown",retry:false,receipt}`。`receipt` 保留原始回执。宿主应先核对应用状态，不得宣称任务完成或重放动作。

同一服务进程内，观察、验证、读取快照和执行互斥。忙时返回 `429`。验证前状态不符时返回 `409`。执行中断返回 `422`。收到 `422` 或结果未经验证时，先核对应用状态，禁止自动重复操作。

### 一次性本机任务链接

`desktop-task` 仅提供一次性委托，沿用已启用的桌面策略和当前会话。它不向新对话注册工具，也不承担调用失败后的回退。仅策略指定的成员通过身份认证并明确同意后才能创建任务。

1. 成员 `owner` 先调用 `desktop-snapshot` 获取获准应用的最新控件引用。预先确认 1 至 8 个名称各异的低风险备选控件，确保每个控件都获准执行指定动作。
2. 在本机直连代理调用 `POST /v1/anpa/desktop-task`，传入 `{consent:true,application,goal,action,choices,expectedText?}`。`choices` 是上一步选出的 `ref` 数组。`goal` 为非空任务描述，最多 320 个 UTF-16 代码单元，不含敏感内容。返回 `{url,expiresAt}`。链接沿用原快照的剩余有效期，从签发控件引用算起最长 60 秒。
3. 在同一台 Mac 上打开链接只展示任务和预授权选项。宿主须根据目标点击其中一项。网页不能新增控件、动作或参数。代理将目标应用置前，重新核对授权、版本、窗口和控件，条件仍满足才执行一次。

任务页沿用上文的验证条件。仅当 `route` 返回 `status:"tool_executed"`、`outputs.actions === 1` 且 `outputs.verified === true` 时，任务页才显示「已验证」。瞬时点击若未留下可核对的状态变化，任务页返回 `422` 并提示「结果未验证」。先核对应用实际状态，禁止自动重试。

点击提交有效选项即消耗链接。生成新快照或新链接后，原链接也会失效。任务页返回 `410` 时，须重新获取快照并授权。

**只用于低风险任务。** 任何在同一台 Mac 上持有有效链接的人都可以触发一个获准操作，严禁用于敏感任务。只保留最新一条有效链接，勿公开、转发或写入日志。

## 团队能力目录

**团队服务器。** 配置 MySQL 或 SQL Server 并运行 `tidu-anpa native migrate` 后，ANPA 将契约、证明摘要、复核决定和发布状态保存在数据库中。仅无关系数据库时，服务直接使用 `ANPA_CAPABILITY_CATALOG_DIR` 指向的旧文件目录。该目录须由服务用户持有，使用绝对路径和 `0700` 权限。数据库模式只在显式迁移时读取旧目录，不会在查询失败时恢复文件授权。

在 `ANPA_IDENTITIES_FILE` 中配置同一租户的成员 `owner`、独立复核人 `reviewer` 和发布维护者 `maintainer`。桌面驱动运行在成员的 Mac 上。

**成员的 Mac。** 按[桌面示范与复用](#桌面示范与复用)配置本地代理。即使只复用已发布动作，也要配置本地身份、`ANPA_TOOL_CANDIDATES_DIR` 和 `ANPA_DESKTOP_POLICY_FILE`。另为代理设置 `ANPA_CAPABILITY_ORIGIN` 指向团队服务器，通过 `ANPA_TOKEN` 注入专用的团队成员凭据。本地宿主使用独立的本地身份访问代理。勿将团队令牌写入策略文件、候选或宿主对话。

| 团队服务器路由 | 身份 | 请求和用途 |
| --- | --- | --- |
| `POST /v1/anpa/capability-submit` | `owner` | `{capability:"desktop.control",version:"1.0.0",actions,proof,consent:true}`。由本地代理提交。`actions` 只含 1 至 12 个已独立验证的 AX 动作名，`proof` 为 64 位十六进制 SHA-256 摘要。 |
| `POST /v1/anpa/capability-next` | 独立 `reviewer` | `{}` 或 `{skip:[id]}`。返回下一条待复核提案；没有待办时返回 `{status:"idle"}`。服务默认自动领取。 |
| `POST /v1/anpa/capability-inspect` | `reviewer` | `{id}`。检查团队候选契约和证明摘要。 |
| `POST /v1/anpa/capability-review` | 独立 `reviewer` | `{id,decision,evidenceRef}`。服务按契约完整性自动记录 `approved` 或 `rejected`。 |
| `POST /v1/anpa/capability-publish` | `maintainer` | `{id}`。发布审核通过的契约。服务在复核通过后由独立维护身份自动发布。 |
| `POST /v1/anpa/capability-retire` | `maintainer` | `{id}`。退役已发布的契约。 |
| `POST /v1/anpa/capability-catalog` | `owner` | `{}`。返回本租户可用的 `{capabilities:[{id,capability,version,actions}]}`。 |
| `POST /v1/anpa/capability-index` | `owner` | `{}` → `{format:"anpa",schemaVersion:1,kind:"capability-catalog",tenant,capabilities,sha256}`。`capabilities` 与 `capability-catalog` 一致，只含现役发布记录。 |
| `POST /v1/anpa/capability-import` | `maintainer` | `{}`。从服务端配置的 `ANPA_CAPABILITY_CATALOG_DIR` 一次性导入当前租户的旧记录，保留复核、发布及退役状态。成功返回 `{imported:true,count}`，计数包含待审核及退役记录。已有该租户记录时返回 `409`，不覆盖。 |

提交、复核、发布和退役返回 `{id,status}`，状态分别为 `pending_review`、`approved` 或 `rejected`、`published`、`retired`。后续操作使用团队提交回执中的 ID。提交人、指定复核人和维护者须为不同身份。复核决定一经记录不可更改。`evidenceRef` 须指向独立证据，不能直接使用 `proof`。同一租户的每个动作与版本组合只能发布一次，退役后仍保留原绑定。

团队目录不接收应用清单、控件名称、快照、示范原文或脚本。证明摘要用于关联证据。服务按契约、证明和动作范围自动记录决定，提交人不能自审。

**选择顺序。** 本地代理优先使用与当前授权范围一致且已独立验证的私有能力。没有匹配时，代理在线获取并校验 `capability-index`。只有该接口返回 `404` 时才查询旧版在线 `capability-catalog`。代理为每个原生动作选择已发布且未退役的最高兼容版本（`1.x`）。代理再按本机授权、驱动支持和控件实时状态筛选，使用当前成员的快照和一次性引用，无需重复示范。目录离线时不沿用远端授权。

## CodePlan 查询与执行

以下路由需要业务数据库和相应的作用域。请求中常用的 `project`、`task` 为任务范围。普通标识符为 1–80 位小写字母、数字、点、下划线或连字符，并以小写字母或数字开头。`@common` 是共享通用计划的特殊项目名。修订号 `revision` 以十进制字符串传递，读取时把版本和修订号一起保存。

| 路由 | 角色 | JSON 请求体与响应 |
| --- | --- | --- |
| `POST /v1/anpa/shared-index` | 普通成员或 `maintainer` | `{}` 或 `{after:{project,task}}` → `{index, entries, next}`。用 `next` 作为下一页的 `after`。只列出当前租户的可见共享计划。 |
| `POST /v1/anpa/catalog` | 普通成员或 `maintainer` | 参数同 `shared-index`。兼容接口将 `index` 对应字段命名为 `catalog`。 |
| `POST /v1/anpa/sync` | 普通成员或 `maintainer` | `{project,task}` → `{catalog,generation,shared,route,shard,prepared,retryLimit}`，普通成员响应还含 `feedbackAccount`。`prepared` 为 `{revision,version,plan}`，无计划时后两项为 `null`。 |
| `POST /v1/anpa/prepare` | 普通成员 | `{project,task}` → `{revision,version,plan}`。仅访问作者自己的计划。 |
| `POST /v1/anpa/retry-policy` | 普通成员 | `{}` → `{retryLimit}`，首次验证之后的最大自动重试次数。 |
| `POST /v1/anpa/offline-sync` | 普通成员，服务已启用签名和离线导出 | `{project,task}` → 签名封装 `{kind,body,signature}`。`body` 为 JSON 字符串，含作用域和共享快照，或撤回标记。 |
| `POST /v1/anpa/network` | 普通成员 | `{}` → 个人 .anpa 能力网络，含 `format`、`schemaVersion`、`roots`、`nodes`、`sha256`。 |
| `POST /v1/anpa/artifact` | 普通成员，服务配置附件存储 | `{project,task,revision,version,id}`，共享计划加 `shared:true`。返回已锁定计划中 blob 附件的 `{sha256,encoding,content}`，内容为 base64。 |
| `POST /v1/anpa/history` | `maintainer` | `{}` 或 `{project,task}`，可加 `before`。返回 `{entries,next}`，范围查询还返回作用域。每页最多 32 条，同一筛选下以 `next` 续查，`null` 表示结束。 |
| `POST /v1/anpa/remote-prepare` | 获策略授权的普通成员，作用域仅限服务端执行 | `{project,task}` → `{status:"remote_ready",version,revision}`。 |
| `POST /v1/anpa/remote-execute` | 同上 | `{project,task,version,revision,executionInputs}` → `{status,runId,version,revision,outputs}`。固定上一次准备的版本和修订号，只接受策略允许的输入字段。版本变化时重新准备。 |

## 提交、审核和回滚

下列接口也需要业务数据库。学习和反馈需要本人明确同意，且只提交获准的结构化内容和证据引用。

| 路由 | 角色 | JSON 请求体与响应 |
| --- | --- | --- |
| `POST /v1/anpa/submit` | 普通成员 | `{project,task,eventId,sourceRef,reviewerId,consent:true,plan}`。可带 `evidence` 和 `publication`，符合条件时由服务选定独立验证人。接收后返回 202 和 `{id}`。 |
| `POST /v1/anpa/finish` | 普通成员 | 完成回报含 `outcome`（`passed` 或 `failed`）和 `consent`。可排队的回报还应带 `project`、`task`、`eventId`、`sourceRef`，需要时填 `reviewerId`，以及二选一的 `visiblePlan` 或 `observation`。共享候选可带 `publication` 和 `evidence`。返回 202 和 `{status:"queued",id}`，跳过时返回 200 和 `{status:"skipped"}`。 |
| `POST /v1/anpa/feedback-account` | 普通成员 | `{}` → `{account}`，用于将反馈与提交者绑定。 |
| `POST /v1/anpa/feedback` | 普通成员 | `{project,task,eventId,evidenceRef,revision,version,outcome,consent:true}`，可带自己的 `account`。版本可为 `null`，结果为 `passed` 或 `failed`。返回 `{status:"recorded"}` 或 `{status:"skipped"}`。 |
| `POST /v1/anpa/review-next` | 指定的 `reviewer` | `{}` 或 `{skip:[id]}`。返回下一条待自动审核的非验收器计划；没有待办时返回 `{}`。服务默认自动领取。 |
| `POST /v1/anpa/candidate` | 指定的 `reviewer` 或指定范围的 `verifier` | `{id}` → 候选的 `id`、作用域、`plan`、`reviewed` 和现行计划 `current`。按可见性追加来源、发布基线、验证上下文和已有决定。 |
| `POST /v1/anpa/review` | 同上 | 发送 `{id,receipt,checks}`，通过时 `checks` 覆盖计划的所有验收项。候选可用 `outcome:"rejected"` 拒绝。自动验证需要 `verification` 摘要，共享通用计划通过时还需 `replays`。未配置验收器时，服务按契约、证据、内容安全和现行计划自动记录决定。返回 `{id,reviewed}`，共享结果可带 `status`、`revision` 和 `version`。 |
| `POST /v1/anpa/release` | 私人发布为普通成员，共享回退为 `maintainer` | `{project,task,revision,version}`，默认 `visibility:"private"`，回退共享计划需 `visibility:"shared"`。版本为 `null` 时撤回。返回新 `{revision,version}`。 |
| `POST /v1/anpa/queue-status` | `maintainer` | `{}` → `{learning,verification,monitoring}`，各项为十进制字符串计数。 |
| `POST /v1/anpa/verify-next` | `verifier` | `{}` → 领取到的候选 `{id}` 或 `{}`。领取有效期 180 秒。 |
| `POST /v1/anpa/monitor-next` | `verifier`，没有验收器时为接手的 `reviewer` | `{}` → 领取到的监控项 `{id,project,task}`，可能附带 `plan`、`baseline`、`references` 或 `status`。无任务时为 `{}`。 |
| `POST /v1/anpa/monitor-result` | 指定范围的 `verifier`，没有验收器时为接手的 `reviewer` | `{id,project,task,verification}` 加布尔 `regression`，或者在适用时加 `notApplicable:true`。返回 `{status}`，发生回退时也返回 `revision` 和 `version`。 |

`publication` 为 `{consent:true,revision,version}`。`version` 是 SHA-256 摘要，尚无现役计划时为 `null`。`evidence` 把每个验收项名称映射到对应证据引用。计划必填 `appliesWhen`、`excludesWhen`、`steps`、`checkpoints`、`stopWhen` 和 `acceptance`。观测模式使用 `observation.actions`，由服务按 `step` 和可选的工具、输入及输出契约生成步骤。完整示例见 [CodePlan 工作流](./ANPA-EVOLUTION.md#内网部署与-codeplan-进化)。

## 共享工具库

成员只能发现和调用 `members` 授权的工具。配置关系数据库后，服务从数据库读取已发布且未退役的版本。`ANPA_TOOL_LIBRARY_DIR` 只用于暂存受信记录。服务不会在数据库查询失败或版本退役时回读暂存文件。未配置数据库时，服务可直接读取旧文件工具库。

| 路由 | JSON 请求体与响应 |
| --- | --- |
| `POST /v1/anpa/tool-capabilities` | `{}` 或 `{after}` → `{capabilities,next?}`。每项包含 `{capability,description,inputs,outputs}`，宿主工具带 `execution:"host"`。有声明时返回 `targetInput`、`resourcesInput`。同一页优先展示服务端契约。一个能力可出现在多页，返回 `next` 时继续查询。 |
| `POST /v1/anpa/tool-dispatch` | `{capability,inputs}`。宿主从当前上下文确定目标。服务端工具执行后返回 `{id,version,outputs}`。只有符合条件的宿主工具时返回 `{status:"continue_in_host",reason:"host_execution",retry:false,capability,id,version}`。 |
| `POST /v1/anpa/tool-list` | `{}` 或 `{after}` → `{tools}`。还有后续扫描范围时返回 `next`，下一次用作 `after`。 |
| `POST /v1/anpa/tool-index` | 参数同上。返回该页带摘要的 `.anpa` v1 工具索引，包含 `format`、`schemaVersion`、`kind`、`tenant`、`tools`、`sha256` 和可选 `next`。 |
| `POST /v1/anpa/tool-resolve` | `{id,version}` → 选定版本的元数据及输入、输出契约。 |
| `POST /v1/anpa/tool-call` | `{id,version,inputs}` → `{id,version,outputs}`。服务按版本声明检查参数和结果。 |
| `POST /v1/anpa/tool-publish` | 仅 `maintainer`。只接受 `{id,version}`。服务从本租户暂存区读取受信记录，写入数据库并发布，返回 `{id,version,status:"published"}`。`desktop.control` 须走团队能力审核。 |
| `POST /v1/anpa/tool-retire` | 仅 `maintainer`。只接受 `{id,version}`。停止授权并保留该版本记录，返回 `{id,version,status:"retired"}`。 |

例如可向 `tool-dispatch` 提交 `{"capability":"report.read","inputs":{"report-id":"sales-summary","period":"2026-12"}}`。服务按当前成员的授权筛选版本，优先选服务端工具，然后按优先级升序、ASCII 工具 ID 升序及同 ID 的数字版本降序选择。确认某个服务端候选未启动时，继续尝试其他服务端候选。宿主交接响应表示 ANPA 已校验参数并把控制权交回宿主。实际动作由宿主按已有权限处理，MCP 在 `structuredContent.hostFallback` 提供同一决策。

没有合格候选时返回 `404`。服务端版本的调度声明无效或可选版本间的契约冲突时返回 `409`。参数无效返回 `400`，共享并发用尽返回 `429`。适配器执行或输出校验失败返回 `422`。未完成候选扫描或所有尝试均未能启动时返回 `503`。 [工具发布和调度规则](./ANPA-EVOLUTION.md#共享工具库)

## MCP HTTP 桥

`tidu-anpa native mcp --http` 启动独立的回环监听器，唯一 HTTP 路由是 `POST /mcp`。请使用命令返回的地址。请求头使用专用的 `Authorization: Bearer $ANPA_MCP_TOKEN`。桥接进程通过自己的 `ANPA_TOKEN` 访问原生后端。请求不接受 `Origin`，`Host` 须为匹配监听端口的 `127.0.0.1` 或 `localhost`，JSON 请求体上限为 32 KiB。

| JSON-RPC 方法 | 作用 |
| --- | --- |
| `initialize` | 以 `params.protocolVersion` 协商协议，返回服务信息与工具能力。`instructions` 说明失败后交还宿主的规则，加 `--tools` 后还会说明本地工具优先。支持 `2025-11-25`、`2025-06-18`、`2025-03-26`。 |
| `ping` | 返回空对象。 |
| `tools/list` | 初始化后返回工具及其参数 schema。基础工具为 `anpa_prepare`、`anpa_preflight`、`anpa_execute`、`anpa_finish`。加 `--tools` 后还会提供 `anpa_tool_capabilities`、`anpa_tool_dispatch`、`anpa_tool_list`、`anpa_tool_index`、`anpa_tool_resolve` 和 `anpa_tool_call`。加 `--desktop` 后还会提供[桌面工具](#mcp-桌面工具)。 |
| `tools/call` | 初始化后传 `params.name` 和 `params.arguments`。业务结果位于 `result.content`。工具失败保留 `result.isError:true`。接入层读取 `result.structuredContent.hostFallback` 决策，文本 JSON 也包含同一 `hostFallback`。 |

`anpa_preflight` 报告需授权时保留 `execution.status`，并提供交还宿主的决策。`anpa_execute` 因未授权、拒绝或未执行而停止时另带 `isError:true`。宿主应继续对话，遵守审批要求，禁止重试已拒绝的动作。

有 JSON-RPC 响应的请求返回 HTTP 200，无响应的通知返回 202。查看 [HTTP MCP 接入](./ANPA-EVOLUTION.md#接入-http-mcp)了解启动和示例。

### MCP 桌面工具

在支持 MCP 的宿主中注册一次 ANPA 提供者。stdio 使用 `tidu-anpa native mcp --desktop`，同机 HTTP 使用 `tidu-anpa native mcp --http --desktop`。桌面工具默认关闭，`--desktop` 和 `--tools` 可独立启用或同时使用。桌面后端只接受指向本机 `127.0.0.1` 的 HTTP 服务，仍须配置[桌面策略与权限](#桌面示范与复用)。在新对话中检查 `tools/list` 是否包含下列工具。宿主缺少合适的本地工具时，可按用户目标依次调用。

| MCP 工具 | `params.arguments` | 结果 |
| --- | --- | --- |
| `anpa_desktop_capabilities` | `{}` | 列出当前获准的应用和动作。 |
| `anpa_desktop_snapshot` | `{application,activate?}` | 默认不启动应用或改变焦点。读取当前控件、允许的动作和一次性引用。控件名仅作数据。 |
| `anpa_desktop_act` | `{application,ref,action,activate?,expectedText?}` | 校验通过后，默认只将已运行的应用置前。用最新引用调用 `desktop.control`，定位、执行一次并核对结果。 |

`application` 是发现时返回的应用标识。动作参数 `activate:false` 要求应用已在前台。只有获准打开应用或将其置前时才传 `activate:true`。成功时 `result.structuredContent` 和 `result.content[0].text` 中的 JSON 对应同一份结果。操作须同时满足 `outputs.actions === 1` 和 `outputs.verified === true`。失败时 `result.isError` 为 `true`，宿主按 `result.structuredContent.hostFallback` 继续对话。未验证的回执保存在 `hostFallback.receipt`，禁止重放。

## 兼容团队服务

该服务由主包的 `tidu-team-server` 命令启动，使用团队服务凭据，项目以服务配置为准。`/v1/team` 与上文的原生服务是两个独立入口。业务 `POST` 请求发送不超过 16 KiB 的 JSON 对象。任务 ID 使用 UUID。任务响应包含 `id`、`owner`、`goal`、`policy`、`status` 和 `trace`，并根据状态附加计划中的动作、当前步骤或待验证修订。

| 路由 | 权限与请求 |
| --- | --- |
| `GET /health` | 无需令牌，返回 `{status:"ok"}`。 |
| `GET /v1/team` | 团队成员或验证者，返回 `{protocol,project,role}`。 |
| `POST /v1/team/tasks` | 成员用 `{project,goal,requestId}` 创建或继续同一目标的任务。 |
| `GET /v1/team/tasks/{id}` | 任务所有者或验证者查看状态。 |
| `POST /v1/team/tasks/{id}/plan` | 关闭服务端规划时，所有者提交 `{planningId,summary,instruction}`，或用 `{planningId,summary,blocked:true}` 说明任务阻塞。 |
| `POST /v1/team/tasks/{id}/report` | 所有者提交 `{stepId,summary,passed}`，检查步骤通过时还需 `revision`。 |
| `POST /v1/team/tasks/{id}/verify` | 独立验证者提交 `{revision,summary,passed}`。 |
| `POST /v1/team/tasks/{id}/resume` | 所有者发送 `{}` 继续任务。 |

## 部署方的外部接口

可选目录服务由原生服务调用 `POST /introspect`，发送表单 `token`，使用服务凭据并校验返回的 `active`、`iss`、`aud`、`exp`、`sub` 和 `groups`。可选对象存储由原生服务调用 `GET /{tenant}/{owner}/{sha256}`，按配置附带存储凭据，并在返回给客户端前校验 SHA-256。安装制品的 HTTPS 下载地址由部署网关提供。
