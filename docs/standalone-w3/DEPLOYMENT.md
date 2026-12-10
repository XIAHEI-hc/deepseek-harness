# 独立部署指南（DSH 多用户平台）

本平台与 W3 之外没有任何外部业务依赖：一个 HTTPS 入口、一个平台进程（Gateway + Identity +Runtime Manager/Supervisor）、一个 PostgreSQL/SQLite 身份库、N 个每用户 DSH Runtime 容器。W3 只负责账号认证；DSH 自己拥有用户、Session、Runtime 与数据。

## 1. 组件与部署拓扑

| 组件 | 进程/容器 | 对外端口 | 持久化 |
|---|---|---|---|
| `platform`（本仓库 `services/platform`） | 1 个 Node 进程或 `deploy/platform/Dockerfile` 镜像 | 唯一公网入口（默认 8080，由反代/负载均衡终止 TLS） | `/srv/dsh/management`（身份库、运行时注册表、Gateway 密钥、备份） |
| 用户 DSH Runtime | 每用户 1 个容器（`deploy/runtime/Dockerfile`，不可变 digest） | **无公网端口**，只挂 `dsh-private` 私有网络 | 每用户独立空间目录 `/srv/dsh/spaces/<space_key>/{dsh-home,home,agents-home,workspaces,uploads,tmp}` |
| W3 | 外部身份提供方 | — | — |

平台容器需要 `/var/run/docker.sock` 与 docker CLI（仅 Supervisor 用它创建用户容器）；用户 Runtime容器不挂 socket、不拥有宿主 root、不挂 Gateway 私钥或平台数据库。

## 2. 前置条件（生产）

1. Linux 部署机：Docker Engine 24+、docker compose v2 插件。
2. 宿主目录 `/srv/dsh/{management,spaces,backups,releases,current}`；`management/keys` 权限 700。
3. 私有网络 `dsh-private`（`init.sh` 创建）。
4. DNS + HTTPS 反代指向 `platform` 的 8080 端口；W3 应用回调白名单登记`https://<dsh-domain>/auth/callback`。
5. W3 租户信息：`W3_CLIENT_ID/W3_CLIENT_SECRET/W3_AUTHORIZE_URL/W3_TOKEN_URL/W3_USERINFO_URL`，确认 token 请求编码（JSON 或 form）与 userinfo 请求格式。
6. 生产 `.env`（从 `deploy/.env.example` 复制）注入：`APP_ENV=production`、`AUTH_MODE=w3`、`AUTH_COOKIE_SECURE=true`、`DSH_GATEWAY_PUBLIC_URL=https://<dsh-domain>`、`DSH_INTERNAL_API_KEY`（≥32）、`DSH_PLATFORM_SPACE_KEY_SECRET`（≥32，轮换会改变 space_key）、`DSH_RUNTIME_KIND=container`、`DSH_RUNTIME_IMAGE=<registry>/dsh-runtime@sha256:<digest>`；身份库后端用 `DSH_PLATFORM_STORAGE=postgres` + `DSH_POSTGRES_URL=postgres://…`（推荐生产）或默认 `sqlite`；可选 `AUTH_LOGIN_RATE_LIMIT_MAX`（默认 30，0 关闭）与 `AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS`（默认 60）。
7. 构建可用的运行时镜像（见 §3）。生产镜像必须使用 digest，不用 `latest`。

## 3. 构建与发布（构建机）

```bash
bash deploy/scripts/build-image.sh 2026.11.23-1
```

产物在 `deploy/release/`：

- `dsh-runtime-<version>.tar`、`dsh-platform-<version>.tar`
- `SHA256SUMS-<version>`、`compose-<version>.yml`、`env.example-<version>`、运行时 overlay 副本

离线复制整个 `deploy/release/` 到部署机同名目录即可，无需部署机联网或重新构建。

源码发布包（不含 `.env`/数据库/凭据，供内网 Git 或审计）：`bash deploy/scripts/make-source-release.sh <version>`，产物为 `deploy/release/dsh-platform-source-<version>.tar.gz` 与独立的 `SHA256SUMS-source-<version>`。交付入口与运维命令汇总见 [HANDOFF.md](HANDOFF.md)。

首次构建前可先验证运行时镜像能启动：

```bash
docker run --rm --network dsh-private -e DSH_HOME=/data/dsh-home -e HOME=/data/home \
  dsh-runtime:<version> node --import tsx/esm apps/cli/src/bin.ts --help
```

## 4. 首次部署

### 推荐：一键离线安装（发布包）

前置：部署机有 `docker` + compose 插件 + `node`（生成密钥/校验配置），部署目录 `/srv/dsh` 由 root 或具备写权限的账号预先创建（`install.sh` 不会 sudo）。

```bash
# 1) 把构建机的 deploy/release/ 整目录复制到部署机同名位置
# 2) 生产：准备目标环境 .env（从 env.example-<v> 填写真实 W3/域名/密钥）
bash deploy/scripts/install.sh --version <version> --env-file /path/to/prod.env
#    本地冒烟（部署机 Docker 验证，Mock，无需 W3）：
bash deploy/scripts/install.sh --version <version> --profile local --port 18080
# 3) 脚本会：校验 SHA256 → 导入双镜像 → 建目录/网络/密钥 → 写编排与 overlay →
#    docker run 配置校验 → compose up → 等待 health；幂等保留 .env/密钥/用户卷
```

安装完成后访问 `DSH_GATEWAY_PUBLIC_URL`；生产还需在反代终止 TLS 并按 §2 登记 W3 回调。卸载：`docker compose -f /srv/dsh/compose.yml down`（用户空间目录保留）。

### 源码方式（开发机）

```bash
bash deploy/scripts/init.sh
# 按目标环境填写 deploy/.env（真实 W3、域名、密钥）
node --import tsx/esm services/platform/src/main.ts --check
docker compose -f deploy/compose.yml up -d --build
curl -fsS http://127.0.0.1:8080/health
```

浏览器访问 `https://<dsh-domain>/`：未登录会跳转 `/login`，点击“通过 W3 登录”完成授权码流程，回到原生 DSH 聊天界面；侧栏底部显示 W3 姓名与工号。

> 生产平台容器以 root 运行以访问 docker socket；Supervisor 在创建用户空间顶层目录后会 chown 到运行时容器 uid（默认 1000），用户 Runtime 本身始终以非 root 运行。

## 5. 数据与备份

- 身份库：默认 `/srv/dsh/management/identity.sqlite`（版本化迁移，启动时自动应用未执行迁移）；`DSH_PLATFORM_STORAGE=postgres` 时身份/会话/审计表位于 `DSH_POSTGRES_URL` 指定的 PostgreSQL（同样走版本化迁移，`schema_migrations` 记录版本）。运行时注册表仍为 `/srv/dsh/management/runtime/runtime.sqlite`（节点本地状态，随备份 tar 一起保存）。
- 运行时注册表：`/srv/dsh/management/runtime/runtime.sqlite`。
- Gateway 密钥：`/srv/dsh/management/keys/gateway-ed25519-{private,public}.pem`（私钥仅平台进程可读）。
- 用户空间：`/srv/dsh/spaces/<space_key>/...`，容器停止不删除。
- 托管工作区：`spaces/<space_key>/workspaces/default` 是个人对话目录；`spaces/<space_key>/workspaces/projects/project-<uuid>` 是托管项目目录；项目资料版本位于项目目录下的 `.dsh-project-files/<fileId>/`。备份与恢复必须包含整个 `spaces` 根，否则项目、项目资料和会话历史会分离。
- 备份：`bash deploy/scripts/backup.sh <label>`（维护窗口内同时停止 platform 与该主机的用户 Runtime 容器，保证 SQLite 与空间目录一致；PostgreSQL 身份库在 `DSH_PLATFORM_STORAGE=postgres` 时用 `pg_dump` 导出 `postgres-identity.sql.gz`，要求部署机安装 postgresql-client；逐用户打包空间目录、记录 SHA256 与容器 id，完成后按原 id 重启 Runtime 再启动 platform 以 adopt）。恢复：`bash deploy/scripts/restore.sh <label>`（PostgreSQL 备份用 `psql` 回放）。

> PostgreSQL 后端已实现并本地实测（迁移、登录/Session/审计、重启保持）；生产托管 PostgreSQL 的连接信息属于目标环境配置，不在仓库内保存。运行时注册表保持节点本地 SQLite，单平台实例部署下随备份恢复。

> 生产 PostgreSQL 后端已实现：`DSH_PLATFORM_STORAGE=postgres` + `DSH_POSTGRES_URL`，迁移版本记录在 `schema_migrations`；备份/恢复要求在部署机安装 `postgresql-client`（`pg_dump`/`psql`）。单平台实例下运行时注册表保留节点本地 SQLite，随 `management` 备份一起恢复。

### 备份、恢复与迁移演练（本地隔离副本，2026-12-01）

演练在同一台开发机的进程后端实例上完成，数据目录与用户空间都在独立副本中，不接触生产路径：两个脚本化 W3 身份各自创建同名项目，A 的项目添加 `说明.txt` 并创建一个会话；停止 platform 后复制整个数据目录（身份库、运行时注册表、Gateway 密钥、`spaces`）作为备份点；重启后新增一个项目，再停止并整体恢复备份；重新登录时 A/B 仍是原 `user_id`，A 保留项目、资料内容「蓝色」和会话 ID，备份后新增的项目不存在，B 只看到自己的项目。记录见 [evidence/w3-s8/result.log](evidence/w3-s8/result.log) 与 [backup-point.json](evidence/w3-s8/backup-point.json)。

旧 home 归属迁移用 `admin migrate-home` 在同一副本上演练：默认 dry-run 只打印目标 space 和将复制的条目，不写入；加 `--confirm` 后只有指定 subject（w3-a）的 `dsh-home` 出现迁移文件，另一用户的空间没有该文件，源目录保留，manifest 写入 `<dataDir>/migrations/`。命令与输出见 [evidence/w3-s8/migrate-home.log](evidence/w3-s8/migrate-home.log)。演练只覆盖 home 文件归属；旧会话 `header.cwd` 指向的旧绝对路径、缺失路径清单和同名文件映射仍需在目标数据副本上逐一核对。

### 旧历史数据归属迁移（一次性，OPS-05）

旧单用户部署的 `$DSH_HOME` 不会被自动归给首位登录用户。先让目标用户登录一次以建立稳定 `user_id`，再显式迁移：

```bash
# 默认 dry-run：只打印目标 space 与将复制的条目，不写任何数据
node --import tsx/esm services/platform/src/main.ts admin migrate-home \
  --from /home/legacy/.dsh --subject <W3 stable subject>

# 确认后执行复制，并在 <dataDir>/migrations/ 写 manifest
node --import tsx/esm services/platform/src/main.ts admin migrate-home \
  --from /home/legacy/.dsh --subject <W3 stable subject> --confirm
```

规则：`--subject` 与 `--user` 必须二选一；未知用户/未知 subject 直接拒绝；源不得位于托管 spaces 或平台数据目录内；目标已存在同名条目时需 `--overwrite`；符号链接不复制；迁移只复制、不删除旧 home，便于核对后再人工清理。

## 6. 升级（离线）

```bash
# 构建机：bash deploy/scripts/build-image.sh <new-version>，复制 deploy/release/ 到部署机
bash deploy/scripts/upgrade.sh <new-version>
```

`upgrade.sh` 依次：校验 SHA256 → 备份 → `docker load` → 把 `current` 指向新代码 → `compose up -d` →健康检查；任一步失败自动调用回滚（应用回滚 + 数据恢复）。升级保留 `.env`、密钥、用户卷与现有服务。运行中的用户任务有界排空：Supervisor 对旧 generation 容器在空闲后停止并替换（见 ROLLBACK.md）。

## 7. 回滚

```bash
bash deploy/scripts/rollback.sh <backup-label>
```

- 应用可回滚不等于数据库可安全降级：破坏性迁移必须先恢复备份（停平台窗口）。
- 回滚后 generation 更新使旧实例断言失效；复用同一 W3 subject 验证 user_id 与数据目录连续性。
- 回滚不得把 A 的空间卷挂到 B；`space_key` 只由 `HMAC(realm, user_id)` 派生。

## 8. 日常运维

| 操作 | 命令/位置 |
|---|---|
| 健康检查 | `bash deploy/scripts/healthcheck.sh`；GET `/health` |
| 平台日志 | `docker compose -f deploy/compose.yml logs -f platform`（不含 Cookie/token/密钥） |
| 用户 Runtime 列表 | `docker ps --filter label=dsh.platform=1` |
| 禁用用户 | `admin user disable --subject <w3-subject> --confirm`：拒绝后续认证并撤销全部活动 Session |
| 恢复用户 | `admin user enable --subject <w3-subject> --confirm`：旧 Session 仍失效，需重新登录 |
| 强制下线（不禁用账号） | `admin session revoke-all --subject <w3-subject> --confirm`：Gateway ≤20s 内断开现存 WebSocket |
| 旧历史归属 | `admin migrate-home --from <legacy> --subject <subject> [--confirm]`（默认 dry-run） |
| 查看审计流 | `admin audit list [--limit n] [--offset n]`：登录/注销/限流/管理员操作，JSON 输出 |
| 到期数据清理 | `admin session cleanup [--retention-days 7] [--confirm]`：默认 dry-run，确认后删除过期 Session/OAuth state 并写审计；可由 cron 按天执行 |
| Runtime 状态 | `admin runtime status (--user|--subject|--all)`：state/generation/runtimeId/错误码 |
| 强制重启 Runtime | `admin runtime restart (--user|--subject) --confirm`：仅容器后端；停止旧实例并启动新 generation。容器化部署在 platform 容器内执行：`docker exec dsh-platform-platform-1 node services/platform/src/main.ts admin runtime restart --user <id> --confirm` |
| 清理空闲 Runtime | 自动：`DSH_RUNTIME_IDLE_SECONDS`（默认 1800s），仅在无 WebSocket/lease 时停止，数据保留 |
| Runtime 失败自愈 | 记录进入 `FAILED` 后，普通 `ensure`（失败页每 3s 自动刷新走的就是它）在 `DSH_RUNTIME_FAILED_RETRY_SECONDS`（默认 60s）冷却后自动重启新 generation；冷却期内仍拒绝以防刷新风暴，显式 `admin runtime restart` 或 `/api/runtime/retry` 立即生效 |

## 9. 本地开发与容器隔离验证（Windows/Linux）

```bash
bash deploy/scripts/run-dev.sh          # Linux/WSL
pwsh -File deploy/scripts/run-dev.ps1   # Windows
# 真实容器隔离验证（需要 Docker；WSL 内执行）
wsl -d Ubuntu --exec bash deploy/scripts/verify-container-isolation.sh
# 完整运行时镜像构建 + 真实容器模式双用户 e2e
bash deploy/scripts/build-runtime-image.sh dev
wsl -d Ubuntu --exec bash deploy/scripts/verify-container-runtime.sh
# 并发 Agent 文件/会话隔离（keyless Mock LLM，真实 headless Agent）
pwsh -File deploy/scripts/verify-agent-isolation.ps1
# Session WebSocket 流事件隔离与注销实时撤销（真实浏览器）
pwsh -File deploy/scripts/verify-ws-stream-isolation.ps1
# 后台 Job 跨用户隔离（keyless Mock LLM 驱动真实 Runtime）
pwsh -File deploy/scripts/verify-job-isolation.ps1
# 原生 MCP stdio 工具往返（keyless）
pwsh -File deploy/scripts/verify-mcp-native.ps1
# 浏览器自动化原生往返 / 跨用户上下文隔离（需要本机 Chromium）
pwsh -File deploy/scripts/verify-browser-native.ps1
pwsh -File deploy/scripts/verify-browser-isolation.ps1
# 部署机安装栈 W3 双身份 A/B（测试 W3 Provider + 两个真实 Runtime 容器；--fresh 会清空 /srv/dsh，仅用于一次性验证机）
bash deploy/scripts/verify-installed-stack-w3-ab.sh --version <release-version> --fresh
```

开发模式：`AUTH_MODE=mock`、`DSH_RUNTIME_KIND=process`（受限进程，非生产安全边界），数据位于仓库根 `.dsh-platform/`。真实 A/B 双用户与隔离验收见`services/platform/tests/e2e/`，真实 W3 登录需要目标环境凭据。
