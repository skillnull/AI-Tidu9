# Tidu ANPA：用内网 npm 接入已部署的 ANPA 服务

[English](./ANPA-NPM-ROLLOUT.EN.md) · [服务端部署](./ANPA-INSTALL.md) · [员工接入](./ANPA-LOCAL-ONBOARDING.md)

**内网 npm 仓库只负责分发客户端，员工电脑直接连接 ANPA 服务器。** 不需要让 npm 仓库代理 ANPA 请求，也不需要在员工电脑安装 `@skillnull/tidu`、启动 ANPA 服务或连接数据库。服务器从公网 npm 安装还是从上传的 `.tgz` 安装，不影响接入方式。

## 核心做法：同一套程序，换成内网发布

1. **管理员创建内网包。** 从公网 ANPA 包对应的已审核源码版本运行 [`pack:anpa:internal --native`](#内网-npm-快速搭建参考)，用 `--scope` 指定公司包名的 scope、`--registry` 指定发布仓库、`--url` 预置已部署的 ANPA 地址。它重打包同一套 CLI、MCP、宿主钩子和 Skill，不用自己写客户端或 npm 转发层，也不要往包里放成员令牌。
2. **员工只安装一个包。** 运行 `npm install -g @company/tidu-anpa@1.1.2`（替换为批准版本）。服务地址已在包里；由公司密钥管理器向员工或宿主进程注入 `ANPA_TOKEN`。在各工作区首次启用原生接入，并按需注册一次 MCP。两种入口共用这一个包，不需要为 MCP 再装一个包。
3. **接入完成后，日常不用重配。** 员工继续使用原 CLI 或已配置的 MCP。受支持的原生钩子会在相应任务或会话中取计划；配置并授权了独立验证器的工作区可自动回传证据。MCP 由宿主调用工具取计划和回传，不等于每次对话都会自动触发。服务器发布新 CodePlan 后，后续取计划时生效，不用重装。

**当前边界：** 「内网包与公网包功能相同」已经可用；「只执行一次 `npm install` 就自动注入成员凭据、配置所有宿主的 CLI 和 MCP、并在后台升级程序」尚未实现。两种包目前都需要首次接入，宿主信任与权限确认不能由 npm 代替。

| 地址或凭据 | 示例 | 用途 |
| --- | --- | --- |
| 内网 npm 仓库与下载凭据 | `https://npm.example.com/`、`NPM_TOKEN` | 下载 `@company/tidu-anpa`；不用于 ANPA 运行时鉴权 |
| ANPA 服务地址与成员凭据 | `https://anpa.example.com`、`ANPA_TOKEN` | CLI 与 MCP 取计划、回传获准共享的验收证据 |

## 1. 服务端：提供员工可访问的 HTTPS 入口

服务管理员确认 API 与 Worker 已运行，反向代理原样转发 `/v1/anpa/` 和 `Authorization`，并为试点成员开通身份和可访问的已发布计划。交给员工的是 **ANPA 的 HTTPS 源地址、成员凭据、项目和任务类型**；不发数据库或服务管理员凭据。若服务尚未部署，先完成<a href="./ANPA-INSTALL.md#3-初始化数据库并启动服务">服务端安装与启动</a>。

在**员工电脑**的办公网或 VPN 内执行；不要拿服务端自己的 `127.0.0.1` 当员工接入地址：

```bash
curl -fsS 'https://anpa.example.com/v1/anpa/health'
```

健康检查验证服务可达性。服务启动后也可通过 `GET /v1/anpa/entry.anpa` 下载通用入口文件。共享计划列表和计划内容仍要求成员鉴权。

推广共享工具库时，在 API 进程配置 `ANPA_TOOL_LIBRARY_DIR`，为试点成员登记可调用的工具版本。员工沿用同一个 HTTPS 地址和成员令牌。[共享工具库部署](./ANPA-EVOLUTION.md#启动服务与登记工具)

## 2. 员工端：安装内网包并验证服务连接

以下命令使用默认包名。构包时若指定了 `--command company-anpa`，应安装 `@company/company-anpa`，并在接入步骤中使用 `company-anpa` 命令。

用企业提供的只读 npm 凭据安装团队批准的版本。以下版本为示例，替换为实际发布版本。内网包预置地址时，地址来自构包的 `--url`；不用再填。首次排障可以显式设置 `ANPA_URL`，它优先于包内预置。地址只填 `https://anpa.example.com`，**不要加 `/v1/anpa`**。

```bash
npm install -g @company/tidu-anpa@1.1.2 --registry https://npm.example.com/
command -v tidu-anpa
tidu-anpa native entry

# 仅在包未预置正确地址，或要显式覆盖时设置：
# export ANPA_URL='https://anpa.example.com'
# 先通过公司密钥管理器向当前终端注入成员 ANPA_TOKEN。
tidu-anpa native connect
tidu-anpa native shared-index
tidu-anpa native prepare --shared sample compatibility
```

`native entry` 离线读取随包安装的 `entry.anpa`。`connect` 验证服务可达性，`shared-index` 验证成员鉴权并列出可见的共享计划。把 `sample compatibility` 换成管理员给出的项目与任务类型，`prepare --shared` 返回非空 `version` 和 `plan` 时表示已取到指定计划。索引为空或版本为 `null` 时，先核对租户、项目、任务类型和发布状态。

## 3. 用原 CLI 和 MCP 分别验收

- **原 CLI：** 在目标工作区执行 `tidu-anpa native install sample compatibility --preview`，核对预览的 `origin` 是服务器 HTTPS 地址，再去掉 `--preview` 并确认。有共享回传要求时，**预览和正式安装都加** `--verify /absolute/path/verify.json`，使用团队批准且 `report` 为 `shared` 的独立验证器。按宿主提示完成信任后，在同一工作区直接启动原 CLI，不用 `native run`。[验证器配置与原生验收步骤](./ANPA-LOCAL-ONBOARDING.md)
- **本机 MCP：** 在宿主的私有 MCP 设置中新增一个 **stdio** 服务。命令填 `command -v tidu-anpa` 返回的绝对路径，参数依次填 `native`、`mcp`。让**启动宿主的进程**能取得 `ANPA_TOKEN`；未预置服务地址时也须取得 `ANPA_URL`。仅在另一个终端设置变量，不会让已启动的宿主取得凭据。重启或重载后，调用 `anpa_prepare`，参数为 `{"project":"sample","task":"compatibility"}`。这是本机进程访问同一个 ANPA HTTPS API，服务器不需要另开 MCP 端口。原生安装不会自动替所有宿主注册 MCP。<a href="./ANPA-EVOLUTION.md#接入-http-mcp">HTTP-only 宿主的接入方式</a>
- **通过标准：** CLI 和 MCP 各用一条独立测试任务，核对两边取到的计划版本与 `prepare --shared` 一致，且不绕过宿主权限。若要求回传，CLI 核对独立验证器的证据与服务端回执；MCP 通过 `anpa_finish` 提交获准共享的证据并核对服务端是否收录。排队不等于已收录，不能只凭本地任务结束判为通过。
- **共享工具：** CLI 用 `tidu-anpa native tool-list` 验证成员可见版本。MCP 启动参数增加 `--tools`，再用 `anpa_tool_list` 核对同一身份可见的版本。需要离线核对契约时用 `tidu-anpa native tool-index tools.anpa`。[独立工具调用与索引](./ANPA-EVOLUTION.md#共享工具库)

| 失败位置 | 先排查 |
| --- | --- |
| `npm install` | 内网仓库、scope、版本和 `NPM_TOKEN` |
| 健康检查或 `native connect` | 办公网或 VPN、DNS、证书信任、HTTPS 代理和 `ANPA_URL`；不要关闭 TLS 校验 |
| `shared-index` 或 `prepare` 返回 `401` / `403` | `ANPA_TOKEN` 是否注入当前进程、代理是否保留认证头、成员租户及权限 |
| 终端取计划成功，原 CLI 或 MCP 失败 | 宿主信任、工作区、MCP 命令路径及宿主启动时取得的凭据；核对安装预览中的地址，别把修改当前终端变量当成已更新旧钩子 |

## 内网 npm 快速搭建参考

1. 在组织已有的私有 npm 注册表中分配 `@company` scope，给发布 CI 写权限，给员工和终端管理平台只读权限。若还没有注册表，先由基础设施团队开通支持 npm 的 HTTPS 仓库。把下列两行加到 npm 的**用户级**配置（用 `npm config get userconfig` 查路径），或由 CI 生成到独立的 `NPM_CONFIG_USERCONFIG` 文件。`npm install -g` 不读取项目级 `.npmrc`。保留现有配置，不要覆盖整份文件或提交凭据。

   ```ini
   @company:registry=https://npm.example.com/
   //npm.example.com/:_authToken=${NPM_TOKEN}
   ```

   从密钥管理器向当前进程注入 `NPM_TOKEN`，发布端和员工端各用自己的凭据；员工需要另外取得 `ANPA_TOKEN` 才能访问 ANPA 服务。若注册表使用专有登录方式或带路径的 URL，按其要求配置认证并将凭据限定到对应主机与路径。私有 CA 由团队分发信任链，不关闭 TLS 校验。
2. 从与公网包对应的已审核源码版本构建，不从不同分支维护一份「内网功能版」。预置的是 ANPA HTTPS 地址，不是 npm 源，也不含令牌。在源码根目录运行：

   ```bash
   npm install --no-package-lock
   OUTPUT_DIR="$(mktemp -d /tmp/anpa-internal.XXXXXX)"
   npm run pack:anpa:internal -- --native \
     --scope @company \
     --registry https://npm.example.com/ \
     --url https://anpa.example.com \
     --output "$OUTPUT_DIR"
   ```

3. 脚本生成待发布的制品。发布前用第一条 `tar` 命令核对 `package.json` 的 `tiduAnpaNative.url` 等于第 1 节在员工电脑验通的 ANPA 地址。再检查包名、版本、`bin` 和文件列表。包内应含 CLI、`package/dist/entry.anpa`、原生宿主接入和 Skill，令牌和工作区配置留在安装环境。将示例替换成实际版本，由已授权的管理员或发布 CI 发到**内网**注册表的 `pilot` 渠道。

   ```bash
   REGISTRY='https://npm.example.com/'
   PACKAGE='@company/tidu-anpa'
   VERSION='1.1.2'
   ARTIFACT="$OUTPUT_DIR/company-tidu-anpa-$VERSION.tgz"
   tar -xOf "$ARTIFACT" package/package.json
   tar -tzf "$ARTIFACT"
   shasum -a 256 "$ARTIFACT"
   npm publish "$ARTIFACT" --registry "$REGISTRY" --access restricted --tag pilot
   npm view "$PACKAGE@pilot" name version dist.integrity --registry "$REGISTRY"
   ```

4. 用干净的测试账号和独立安装位置，分别安装公网包和内网包的同一**精确版本**，指向同一个测试服务，执行下一节的 CLI 与 MCP 验收。不要在同一 npm 全局前缀安装两份，两个默认包共用 `tidu-anpa` 命令。试点通过后，发布 CI 可执行 `npm dist-tag add "$PACKAGE@$VERSION" stable --registry "$REGISTRY"`；终端管理平台读取 `stable` 后记录解析出的精确版本，再按批次安装。保留上一批准版本及验收记录；出现回归时先暂停分发，再在原安装位置重装上一精确版本、重启宿主并复验。移动标签不会让已安装的程序自动降级。

## 对照方式：从公网 npm 安装员工端

如需对比公网包，用独立测试账号或 npm 全局前缀安装同一版本。显式设置同一服务地址，注入同一试点成员身份，重复第 2、3 节的验收。两份包使用相同的 CLI 与 MCP 能力。

```bash
npm install -g @skillnull/tidu-anpa@1.1.2 --registry https://registry.npmjs.org/
export ANPA_URL='https://anpa.example.com'
```

## 动态更新：计划和程序分开

| 更新对象 | 生效方式 |
| --- | --- |
| CodePlan 发布或回滚 | CLI 或 MCP 在后续取计划时同步服务端版本；进行中的任务固定原版本，不需重装 npm 包 |
| 共享工具新增版本 | 服务端新增独立版本记录。原有工作流按自己的固定版本使用仍获授权的记录 |
| ANPA npm 程序版本 | 公网与内网分别发布同一已审核版本；由企业的软件分发在原 npm 安装位置升级，重启常驻宿主或 MCP；npm 标签不会主动更新已安装的客户端 |
| 服务端程序与数据库 | 在升级窗口备份并预检，按版本说明迁移；受管服务重启后验证健康、鉴权、取计划及回传。不能用降级 npm 包代替数据库恢复 |

现有包没有安装后接管宿主的 `postinstall`、自带的服务进程编排器或后台二进制更新器。这个参考可纳入团队 CI/软件分发，但不把一次 npm 下载、一次工作区确认或计划热更新说成已经实现所有配置和程序的无人值守部署。
