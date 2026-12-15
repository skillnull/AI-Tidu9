# 自托管部署：服务器免 npm

[English](./SELF-HOST.EN.md) · [团队流程平台接入指南](./TEAM-AGENT.md)

在开发机把九门打成容器镜像，再把镜像和配置传到 Linux 服务器。服务器只需要 Docker 和 Compose，不需要 Node.js、npm、源码或 npm 仓库。默认启动使用 SQLite 的团队流程平台 `tidu-team-server`，无需模型配置。需要完整九门和 PostgreSQL 时开启 `full`。成员侧可安装官方 npm 包，或从<a href="./TEAM-AGENT.md#方式二定制源码并发布到内网-npm">内网 npm</a>安装预置团队服务地址的定制包。

ANPA 共享工具库由独立的 `tidu-anpa serve` 进程读取受管工具目录。自托管包的备份与恢复步骤针对团队流程平台及完整模式数据卷。 [共享工具库部署](./ANPA-EVOLUTION.md#共享工具库)

## 从开发机部署

1. 在仓库根目录执行下面的命令。按目标服务器架构选 `linux/amd64` 或 `linux/arm64`；为每次交付使用不同版本标签。需要完整模式时，在命令末尾加 `full`，以便把 PostgreSQL 镜像也带上。

   ```bash
   BUNDLE_DIR="$HOME/tidu-release-1.1.2"
   sh scripts/bundle-self-host.sh linux/amd64 1.1.2 "$BUNDLE_DIR"
   ssh operator@server 'install -d -m 700 "$HOME/tidu-deploy"'
   scp -r "$BUNDLE_DIR" operator@server:tidu-deploy/
   ```

2. 登录服务器，进入 `~/tidu-deploy/tidu-release-1.1.2`。首次部署在父目录复制配置样例为 `../team.json`，填写项目、成员和验证者凭据。令牌分别用 `openssl rand -hex 32` 生成，不要提交到 Git。父目录保持 `0700`；文件须能被容器的非 root 用户读取，例如在这个受保护目录内使用 `chmod 0444 ../team.json`。以后可以用 `TIDU_TEAM_CONFIG_FILE` 指向已有配置，避免为每个版本复制凭据。

   ```bash
   sha256sum -c SHA256SUMS
   docker load -i images.tar
   export TIDU_TEAM_CONFIG_FILE="$HOME/tidu-deploy/team.json"
   docker compose -p tidu-self-host --env-file release.env run --rm --no-deps team tidu-team-server --check-config
   docker compose -p tidu-self-host --env-file release.env up -d --no-build --pull never --wait
   curl -fsS http://127.0.0.1:9650/health
   ```

3. 完整模式使用打包时已包含 PostgreSQL 的制品。通过受保护的环境注入 `TIDU_POSTGRES_PASSWORD`（例如随机十六进制密码），执行同一条 `up` 命令但在 `up` 前添加 `--profile full`，并检查 `127.0.0.1:9639/health`。两个运行时分别用专用数据卷；PostgreSQL 不对主机发布端口。远程团队成员通过已有 HTTPS 反向代理访问 `127.0.0.1:9650`；代理保留 `Authorization`，不记录请求体或凭据。

完整模式的九门健康回执应显示 `deployment: "enterprise"`。开放员工模型入口前，配置独立的网关令牌、可信身份代理和请求额度。 [企业部署指南](./REMOTE-DEPLOYMENT.md#员工访问与配额)

## SQLite 配置入口

修改 `team.json` 的 `storage.path` 和 `storage.sqlite`。`storage.path` 是 SQLite 文件的绝对路径；在容器内必须位于可写的持久卷（默认 `/var/lib/tidu-team`），且父目录已存在。`TIDU_TEAM_DATABASE` 可覆盖文件路径，但不会覆盖 SQLite 参数。修改后先运行 `--check-config` 校验字段，再重建团队容器让配置生效；此检查不打开数据库，不能替代实际启动检查。

| `storage.sqlite` 字段 | 可选值与作用 |
| --- | --- |
| `busyTimeoutMs` | `0`–`60000` 毫秒；默认 `5000`，等待写锁的时间 |
| `journalMode` | `wal` / `delete`；省略时不强制切换，引导配置使用 `wal` |
| `synchronous` | `normal` / `full` / `extra`；引导配置使用 `full`，权衡写入成本与持久性 |
| `walAutoCheckpointPages` | `1`–`100000` 页；必须显式使用 `wal` |
| `journalSizeLimitBytes` | `-1`、`0`–`1073741824`；控制日志可回收后的保留大小，不是磁盘用量硬上限 |
| `cacheKiB`、`mmapBytes` | 页缓存建议值 `1`–`1048576` KiB；映射 `0`–`1073741824` 字节，`0` 关闭，受 SQLite 编译上限约束 |
| `tempStore`、`secureDelete` | 临时数据用 `default` / `file` / `memory`；`secureDelete` 接收布尔值，控制是否覆写已删除的数据库内容 |
| `pageSizeBytes` | `512`–`65536` 内的 2 的幂；可初始化新库。已有库页大小不匹配时拒绝启动，不在线迁移 |

除锁等待时间外，省略字段时沿用 SQLite 当前值或连接默认值。只接受这些字段，不接受任意 PRAGMA 或 SQL。不要让多个实例写同一个文件；使用 WAL 时将数据库和旁文件留在同一台服务器的本地持久卷。

## 升级与恢复

用相同的 Compose 项目名 `tidu-self-host` 和原配置启动新版本，保留卷。升级前用 SQLite 备份工具生成一致快照，或停机备份整个团队数据卷；不要在 WAL 写入期间只复制主文件。完整模式另外备份 PostgreSQL 与现有九门数据卷。回滚前先确认备份和版本兼容性；不要用 `down -v` 关闭生产实例。验收时用同一任务 ID 验证重建后仍能继续规划、查看 Trace 和完成独立验收。
