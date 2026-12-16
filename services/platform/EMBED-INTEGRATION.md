# DSH × PixLab 接入与配置手册

> 协议：`dsh.embed` 2.0 ｜ 部署形态：两套独立 Compose（`pixlab` + `dsh-platform`）｜
> 本文所有命令、默认值、退出码均在本机实机核对过，第 9 节是本次实测记录。
>
> **父系统（PixLab / AAE 或任何宿主）必须实现的 iframe 接入协议、消息格式、接口契约与验收清单，见 [`EMBED-PARENT-GUIDE.md`](EMBED-PARENT-GUIDE.md)。**
>
> 相关代码位置（各自仓库）：
>
> - DSH：`services/platform/src/embed/`（config / protocol / host / page / control / runtime / isolation）、`src/gateway/index.ts`、`src/app.ts`
> - PixLab：`backend/app/modules/ai_embed/`（router / client / schemas）、`frontend/src/features/dshEmbed/`
> - 外层控制器（`PixLab-Platform` 目录，不在本仓）：`platform.sh`、`config/site.env`、`compose/*.yml`、`scripts/*.sh`

本文描述的是本服务的**被嵌入形态**：PixLab 作为父页面，用 iframe 装载 DSH 的原生 Web 界面，身份经一次性码绑定。文档检索关键词：`dsh.embed`、`DSH_EMBED_*`、embed-control。

---

## 1. 这套接入是什么

PixLab 是**父页面**（trusted parent），DSH 是**被嵌入的子页面**（framed child）。用户在 PixLab 里点「智能工作台」，PixLab 用一个 iframe 把 DSH 的原生 Web 界面装进来，用户看不到第二次登录。

三条硬边界，阅读后面所有配置时都要带着：

1. **浏览器从不直连用户 Runtime。** iframe 首屏只是 `/embed/workspace` 的空壳：不带用户数据、不加载外部资源、不发业务 API。
2. **一次性授权码只走私有控制口。** PixLab 后端 → DSH `embed-control`（`8091`，带共享 secret），码从不出现在浏览器地址栏或日志里。
3. **iframe 只拿到一个短期 host-only Cookie。** 之后所有请求由 DSH 网关按这个 Cookie 选择该用户自己的 Runtime，并附加 Ed25519 断言。

因此这套接入**不是** OAuth 跳转，也**不是**把 DSH 的用户体系接到 PixLab：两边各自认证，中间靠一次性码做**身份绑定**。

---

## 2. 拓扑与端口

```
浏览器
 ├─ http://127.0.0.1:5173   PixLab 前端（父页面）
 │     └─ <iframe src="{DSH_ORIGIN}/embed/workspace|assistant">
 │           http://127.0.0.1:8090   DSH 网关（子页面）
 │
 ├─ PixLab 后端  http://127.0.0.1:8000   POST /api/v1/ai-embed/launch
 │     └─ 私网  http://dsh-r04-platform:8091
 │            DSH embed-control   POST /embed-control/v1/grants | /revoke
 │
 └─ DSH 网关 → supervisor → 每用户独立 Runtime 容器（dsh-private 网络，不发布端口）
```

| 角色 | 容器 | 宿主端口 | 网络 |
|---|---|---|---|
| PixLab 前端 | `pixlab-frontend-1` | `5173` | `pixlab-internal` |
| PixLab 后端 | `pixlab-backend-1` | `8000` | `pixlab-internal` |
| DSH 网关 | `dsh-r04-platform` | `8090` → 容器 `8080` | `pixlab-internal` + `dsh-private` |
| DSH embed-control | 同容器内独立监听 | `8091`（容器内 `0.0.0.0`，宿主只映射 `127.0.0.1:8091`） | `pixlab-internal` |
| 用户 Runtime | 动态创建 | 不发布 | `dsh-private` |

两个容器之所以能互访，是因为**都挂在 `pixlab-internal`** 这个 external 网络上（见 `compose/dsh.local.yml`），不是靠 `LINK_NETWORK`。`pixlab-dsh-link` / `compose/*.link.yaml` 是 R03/R06 的预留，`LINK_ENABLED=0` 时完全不参与。

---

## 3. 握手时序（7 步，逐条可对日志）

| # | 方向 | 动作 | 关键约束 |
|---|---|---|---|
| 1 | 浏览器 → DSH | `GET /embed/{mode}` | `DSH_EMBED_ENABLED=true`；CSP `frame-ancestors` = `DSH_EMBED_PARENT_ORIGINS` |
| 2 | 父 → 子 | `HELLO {mode, theme, locale}`，`seq=1, revision=0` | 子页只认 allowlist 里的精确 origin，且 `payload.mode` 必须与 URL 的 mode 一致 |
| 3 | 子 → 父 | `READY {frameNonce}` | 子在收到 HELLO 时生成 UUID 作为 `frameNonce`，此后不可更换 |
| 4 | 父 → PixLab | `POST /api/v1/ai-embed/launch` | 需要 CSRF token + `dsh.embed` 权限 + `Origin` 精准等于 `DSH_EMBED_PARENT_ORIGIN`；grant TTL 30s |
| 5 | PixLab → DSH | `POST /embed-control/v1/grants`（Bearer secret） | 控制口校验 issuer / instanceId / audience / parentOrigin / mode，签出一次性 `code` |
| 6 | 父 → 子 | `AUTH {code, frameNonce}`，`seq=2` | 子页校验 `frameNonce` 与自己发出的一致 |
| 7 | 子 → DSH | `POST /api/embed/v1/redeem`（same-origin） | 成功则 `Set-Cookie: dsh_embed_session`（host-only，TTL 见配置），返回 `AUTH_OK` |

`AUTH_OK` 之后的两种收尾（`page.ts`）：

- **workspace 模式**：120ms 后 `location.replace('/' + location.search + '#dsh-embed-workspace')`，进入 DSH 原生界面，后续请求带 `dsh_embed_session`；保留查询参数以便 iframe 内的 `?settings=<section>` 深链在认证后恢复，并用 fragment 标记 iframe 工作台形态。
- **assistant 模式**：在壳内再嵌一个 `/` 的 iframe，并在 URL fragment 中写入只属于这一层同源信道的随机 channel：`/?<search>#dsh-embed-inner=<channel>`；壳的查询参数同样保留到内层页面。内层 DSH 客户端在身份快照与 Workspace/Session 列表就绪后向壳发送 `INNER_READY`；壳随后才转发导航，不再查找或点击任何中文按钮。

同源内层信道（`dsh.embed.inner`，v1）只接受壳与本页 iframe 之间通过 `event.source`、`event.origin` 与 channel 精确匹配的消息：

| 方向 | 消息 | 行为 |
|---|---|---|
| 壳 → 内层 | `NAVIGATE {requestId, action: "open", sessionId}` | 内层用当前已授权的 Session 快照校验 `sessionId`，已归档或无权限都返回 `SESSION_UNAVAILABLE`/`SESSION_ARCHIVED`，不导航 |
| 壳 → 内层 | `NAVIGATE {requestId, action: "new", workspaceId?}` | 带 `workspaceId` 时先校验 Workspace 存在；缺省时在当前上下文新建（个人空间经现有 managed 能力解析） |
| 内层 → 壳 | `INNER_READY` | 身份与列表就绪；壳隐藏加载层、刷新排队命令、启动旧宿主默认动作计时器 |
| 内层 → 壳 | `THREAD_CHANGED {threadRef}` | 当前选中 Session 的不透明引用，由平台按主体与 embed 会话签发 |
| 内层 → 壳 | `NAV_RESULT {requestId, ok, code?}` | 壳据此向外部父页面回 `ACK`（`replyTo` 原请求）或 `ERROR` |

外层父页面只提交 `OPEN_THREAD {threadRef}` / `NEW_CHAT {contextRef}`。壳在 `POST /api/embed/v1/resolve` 由平台按当前 embed 主体解析引用，再把解析后的 `sessionId` 经同源内层信道交给 DSH；父页面从不提交裸 Session id。解析失败返回 `REF_NOT_FOUND` 类错误且不会隐式新建。壳对排队导航只保留最新有效意图，相同 `requestId` 的重复包按传输序列拒绝。旧宿主只发握手时，内层就绪后经过 `DSH_EMBED_DEFAULT_ACTION_DELAY_MS`（默认 800ms）且期间没有任何显式导航时才触发一次默认个人新建；迟到显式命令复用同一空白草稿。内层超时（`DSH_EMBED_INNER_TIMEOUT_MS`，默认 15s）显示可重试状态；重试只重建 iframe，不重新挂接 window 监听。

相关同源端点（均需 embed cookie，POST 要求同源 `Origin`）：

| 端点 | 请求 | 返回 |
|---|---|---|
| `POST /api/embed/v1/refs` | `{kind: "thread", sessionId}` | `{ok: true, kind: "thread", ref}`；同一主体同一 Session 复用引用 |
| `POST /api/embed/v1/resolve` | `{threadRef}` 或 `{contextRef}` | thread：`{ok, kind: "thread", sessionId}`；context：`{ok, kind: "context"}`（必须等于当前 embed 会话的 `contextRef`） |

一次性码的失败语义（`embed/runtime.ts`）：

| `redeem` 状态 | 码 | 含义 |
|---|---|---|
| 410 | `CODE_EXPIRED` | 码过期（超过 grant TTL），可重试 |
| 409 | `CODE_CONSUMED` | 码已被用过，**不可重放** |
| 403 | `INVALID_CODE` `WRONG_INSTANCE` `WRONG_AUDIENCE` `WRONG_ORIGIN` `WRONG_CHANNEL` `WRONG_NONCE` | 绑定事实不匹配，需按码定位 |

---

## 4. 配置

### 4.1 四个必须两边一致的值

这四项任意一项对不上，表现为 `launch` 返回 503 / `redeem` 返回 403，且**不会**在日志里出现码或 secret。

| 语义 | PixLab 变量 | DSH 变量 | 本机取值 |
|---|---|---|---|
| 实例标识 | `DSH_EMBED_INSTANCE_ID` | `DSH_EMBED_INSTANCE_ID` | `r03-dsh` |
| 签发方 | `DSH_EMBED_ISSUER` | `DSH_EMBED_ISSUER` | `pixlab-issuer` |
| 受众 | `DSH_EMBED_AUDIENCE` | `DSH_GATEWAY_AUDIENCE` | `dsh-web` |
| 父页面 origin | `DSH_EMBED_PARENT_ORIGIN` | `DSH_EMBED_PARENT_ORIGINS`（逗号分隔，可多个） | `http://127.0.0.1:5173` |

> 注意「受众」这一行：PixLab 的 `DSH_EMBED_AUDIENCE` 对齐的是 DSH 的 **`DSH_GATEWAY_AUDIENCE`**，不是 DSH 的 `DSH_EMBED_*` 前缀变量。

另有两条容易漏的约束（第一条是构建期，改完要重建镜像）：

1. 前端 `VITE_DSH_EMBED_ORIGIN`（默认 `http://127.0.0.1:8090`）必须等于浏览器访问 DSH 的地址，即 **`DSH_GATEWAY_PUBLIC_URL`**。它被 Vite 编译进 bundle，**改它要重建前端镜像**。
2. `DSH_EMBED_PARENT_ORIGIN(S)` 是**精确 origin**：`scheme://host:port`，不带路径、不带尾斜杠、不允许通配符、不允许 `null`。`127.0.0.1` 与 `localhost` 是两个不同的 origin。

### 4.2 DSH 侧变量（`deploy/.env` 或本机 `r04-dsh-container.env`）

| 变量 | 默认 | 约束 | 本机 |
|---|---|---|---|
| `DSH_EMBED_ENABLED` | `false` | 关闭时 `/embed/*` 与 `/api/embed/v1/*` 全部 404 | `true` |
| `DSH_EMBED_INSTANCE_ID` | 空 | 开启时必填 | `r03-dsh` |
| `DSH_EMBED_ISSUER` | `dsh-gateway` | 非空 | `pixlab-issuer` |
| `DSH_EMBED_PARENT_ORIGINS` | 空 | 至少一个精确 origin；生产必须 `https:` | `http://127.0.0.1:5173` |
| `DSH_EMBED_CONTROL_HOST` | `127.0.0.1` | 跨容器时必须是私网地址（`0.0.0.0`） | `0.0.0.0` |
| `DSH_EMBED_CONTROL_PORT` | `8091` | 1–65535，且**不得**与公网网关端口相同 | `8091` |
| `DSH_EMBED_CONTROL_SECRET` | 空 | 开启时必填，**≥32 字符** | 见 `r04-dsh-container.env` |
| `DSH_EMBED_GRANT_TTL_MS` | `30000` | 5000–300000 | `30000` |
| `DSH_EMBED_SESSION_TTL_MS` | `28800000`（8h） | 60000–86400000 | `3600000`（1h） |
| `DSH_EMBED_SESSION_COOKIE_NAME` | `dsh_embed_session` | `^[A-Za-z0-9_-]{1,64}$` | `dsh_embed_session` |
| `DSH_EMBED_MAX_MESSAGE_BYTES` | `16384` | 1024–262144 | 默认 |
| `DSH_EMBED_HANDSHAKE_TIMEOUT_MS` | `10000` | 1000–120000 | 默认 |
| `DSH_EMBED_INNER_TIMEOUT_MS` | `15000` | 1000–120000 | 默认 |
| `DSH_EMBED_DEFAULT_ACTION_DELAY_MS` | `800` | 0–60000 | 默认 |

与嵌入体验直接相关、但不属于 `DSH_EMBED_*` 的运行时变量：

| 变量 | 默认 | 作用 |
|---|---|---|
| `DSH_SPACE_ENABLED` | `false` | 打开资产空间；开启后每个 Runtime 会拿到 `DSH_SPACE_API_URL` + `DSH_SPACE_CAPABILITY_TOKEN` |
| `DSH_SPACE_CAPABILITY_TTL_SECONDS` | `86400` | space capability 寿命。Runtime **只在启动时签一次**，默认 24h（此前 15 分钟会导致长会话中途失权） |
| `DEEPSEEK_API_KEY` | 空 | 平台进程读到的值会被转发进每个用户 Runtime，使其连真实模型而非 mock 流 |
| `DSH_RUNTIME_KIND` | `process` | 生产用 `container`；容器后端**拒绝** `PlatformAppOptions.runtimeEnv` 这种进程级注入 |
| `DSH_RUNTIME_IMAGE` | — | 用户 Runtime 镜像，如 `dsh-runtime:w3-08933ea` |

### 4.3 PixLab 侧变量（`pixlab.env`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `AI_EMBED_ENABLED` | `false` | 关闭时 `/api/v1/ai-embed/*` 全部 404（`AI_EMBED_DISABLED`） |
| `DSH_EMBED_CONTROL_URL` | 空 | 控制口基址，**不带** `/embed-control` 后缀：`http://dsh-r04-platform:8091` |
| `DSH_EMBED_CONTROL_SECRET` | 空 | **必须与 DSH 的 `DSH_EMBED_CONTROL_SECRET` 逐字相同**且 ≥32 字符 |
| `DSH_EMBED_INSTANCE_ID` | 空 | 同 4.1 |
| `DSH_EMBED_ISSUER` | `pixlab-issuer` | 同 4.1 |
| `DSH_EMBED_AUDIENCE` | `dsh-web` | 同 4.1（对齐 DSH 网关 audience） |
| `DSH_EMBED_PARENT_ORIGIN` | 空 | 同 4.1，且用于校验 `launch` 请求的 `Origin` 头 |
| `DSH_EMBED_TIMEOUT_SECONDS` | `5.0` | 控制口 HTTP 超时，最小 1s |
| `VITE_DSH_EMBED_ORIGIN` | `http://127.0.0.1:8090` | 构建期变量，见 4.1 |

### 4.4 可直接粘贴的片段

**本机（当前形态，一切走 127.0.0.1）**

DSH `r04-dsh-container.env`：

```dotenv
DSH_EMBED_ENABLED=true
DSH_EMBED_INSTANCE_ID=r03-dsh
DSH_EMBED_ISSUER=pixlab-issuer
DSH_EMBED_PARENT_ORIGINS=http://127.0.0.1:5173
DSH_EMBED_CONTROL_HOST=0.0.0.0
DSH_EMBED_CONTROL_PORT=8091
DSH_EMBED_CONTROL_SECRET=<至少 32 字符，与 PixLab 相同>
DSH_EMBED_GRANT_TTL_MS=30000
DSH_EMBED_SESSION_TTL_MS=3600000
DSH_SPACE_ENABLED=true
DEEPSEEK_API_KEY=<模型凭据，勿提交>
```

PixLab `pixlab.env`：

```dotenv
AI_EMBED_ENABLED=true
DSH_EMBED_CONTROL_URL=http://dsh-r04-platform:8091
DSH_EMBED_CONTROL_SECRET=<与 DSH 相同>
DSH_EMBED_INSTANCE_ID=r03-dsh
DSH_EMBED_ISSUER=pixlab-issuer
DSH_EMBED_AUDIENCE=dsh-web
DSH_EMBED_PARENT_ORIGIN=http://127.0.0.1:5173
```

**生产（HTTPS，建议同一 eTLD+1 下的两个子域）**

```dotenv
# DSH
DSH_EMBED_PARENT_ORIGINS=https://pixlab.example.com
DSH_GATEWAY_PUBLIC_URL=https://ai.example.com
# PixLab
DSH_EMBED_PARENT_ORIGIN=https://pixlab.example.com
VITE_DSH_EMBED_ORIGIN=https://ai.example.com
```

生产额外要求（`loadEmbedConfig` 会直接抛错拒绝启动）：

- 父 origin 必须 `https:`，且仍是精确 origin（`scheme://host[:port]`）。
- `DSH_GATEWAY_PUBLIC_URL` 与 `VITE_DSH_EMBED_ORIGIN` 必须是同一个 HTTPS origin（`redeem` 校验 `Origin` 与
  `DSH_GATEWAY_PUBLIC_URL` 相等，前端又按 `VITE_DSH_EMBED_ORIGIN` 发请求）。
- **浏览器侧的 SameSite 与第三方 Cookie（最容易在切生产时踩到）**：`dsh_embed_session` 的实发属性是
  `HttpOnly; Path=/; SameSite=Lax`（`AUTH_COOKIE_SECURE=true` 时再加 `Secure`），且**不带 `Domain`**，即 host-only。  iframe 相对 PixLab 是第三方上下文，而 `SameSite` 是按**顶层文档**的 site 计算的：若 DSH 与 PixLab   不在同一个 eTLD+1，`Lax` Cookie 在 iframe 内**根本不会被发送**，握手会停在 `EMBED_SESSION_REQUIRED`。  因此生产应把两端放在同站（同一 eTLD+1 的不同子域，如 `pixlab.example.com` + `ai.example.com`）；  跨站部署则必须改 Cookie 策略（`SameSite=None; Secure`），并承担 Chromium 第三方 Cookie 拦截的风险。  本机两端都是 `127.0.0.1`（同站），**验证不到**这条路径。

---

## 5. 部署形态与路径映射

本机两个工程是**兄弟目录**，外层用 NTFS junction 暴露：

```
D:\Vibe_coding\paravite_pixlab   <->  PixLab-Platform\pixlab
D:\Vibe_coding\deepseek-harness  <->  PixLab-Platform\dsh
```

生产 Linux 目标必须用真实兄弟 checkout，**不能用 junction**（Compose 的 bind mount 会解析成宿主真实路径）。

`config/site.env` 的正确写法是**WSL 视角的 Linux 路径**（因为 `docker compose` 在 WSL 里执行）：

| 键 | 本机值 | 作用 |
|---|---|---|
| `PIXLAB_DIR` | `/mnt/d/Vibe_coding/paravite_pixlab` | 业务仓根 |
| `DSH_DIR` | `/mnt/d/Vibe_coding/deepseek-harness` | DSH 仓根 |
| `PIX_ENV` | `/home/dev/pixlab_dev_state/config/pixlab.env` | PixLab 的 env 文件 |
| `DSH_ENV` | `/home/dev/dsh-r04/r04-dsh-container.env` | DSH 的 env 文件 |
| `PIXLAB_COMPOSE_FILES` | 三个文件，`:` 分隔 | 基础 + dev + 本地 dev-fix |
| `DSH_COMPOSE_FILE` | `.../compose/dsh.local.yml` | 本机覆盖生产 `deploy/compose.yml` |
| `DSH_WORKDIR` | `/mnt/d/Vibe_coding/PixLab-Platform` | dsh 这套 Compose 的 project-directory |
| `LINK_ENABLED` | `0` | R01 不启用融合网络 |

`config/site.env` 已被 `.gitignore` 忽略；`config/site.env.example` 是生产模板，别把真实凭据写进示例。

---

## 6. 起停与验收

```bash
bash platform.sh config all      # 两套 Compose 的 config -q，不启动（正确性最低成本门槛）
bash start.sh all                # = platform.sh start all：先 PixLab，健康后再 DSH
bash platform.sh status all
bash platform.sh logs dsh        # 或 logs pixlab
bash platform.sh stop all
bash platform.sh restart dsh
bash platform.sh doctor          # 端口/镜像/网络/健康 + 可选融合探针
```

`platform.sh` 的退出码是对外契约：

| 码 | 含义 |
|---|---|
| 10 | 参数非法、preflight 失败（缺文件 / docker 不可用），或 `config` 校验失败 |
| 11 | `install` / `upgrade` 路径上的 Compose `config` 校验失败 |
| 12 | 必需的 env / compose 文件缺失 |
| 13 | `PLATFORM_STRICT_PORTS=1` 下端口被占用 |
| 14 | 镜像不存在（`PIX_IMAGE` / `DSH_IMAGE`） |
| 15 | 融合网络缺失或被他人占用 |
| 20 | PixLab 启动或健康失败 |
| 30 | DSH 启动或健康失败 |
| 40 | 融合探针失败（`verify-integration.sh`） |
| 50 | 已有其它平台操作持锁（`.platform.lock`） |

**融合验收**用真实探针，不用健康 URL 冒充：

```bash
bash scripts/verify-integration.sh
# 期望：fusion verification: health=ok launch=200 redeem=200 session=200
```

它做四件事：PixLab 登录拿 CSRF → `launch` 取一次性码 → 用码 `redeem` 换 Cookie → 用 Cookie 查 `/api/embed/v1/status`。脚本只打印状态迁移，**不打印码、Cookie、secret**。

生产验收另用 `scripts/target-acceptance.sh`：强制 HTTPS、检查安全响应头、确认旧公开面（`/api/v1/ai-dsh`、`/api/v1/personal-space`、`/embed-control/v1/grants`）在公网返回 404，并用两个不同 W3 身份验证 A/B 都持有 `dsh.embed`。

---

## 7. 运行时拿到了什么

每个用户 Runtime 启动时由平台显式注入（`src/app.ts` → `envForUser`）：

| 变量 | 来源 | 说明 |
|---|---|---|
| `DEEPSEEK_API_KEY` | 平台进程环境 | 只透传这一个模型凭据；W3 secret、平台内部 key、数据库路径**均不透传** |
| `DSH_SPACE_API_URL` | 平台自身 URL | 容器后端为 `http://platform:8080` |
| `DSH_SPACE_CAPABILITY_TOKEN` | HMAC 签名 | 绑定 `user_id` + `permission_version`，TTL 见 4.2 |
| `DSH_INTEGRATION_*` | 仅融合开启时 | 与 space 独立，两者可同时注入；由 `DSH_INTEGRATION_ENABLED` 决定 |

运维手工重启某个 Runtime 时（`restartRuntime`）会**重算同一套环境**，所以「运维重启」与「用户首次唤起」得到的Runtime 权限一致，不会出现“重启后掉模型凭据”的差异。

---

## 8. 排错

先看两边日志与健康，再按错误码定位：

```bash
docker logs --tail=100 dsh-r04-platform
docker logs --tail=100 pixlab-backend-1
docker exec dsh-r04-platform node -e "fetch('http://127.0.0.1:8080/health').then(r=>r.text()).then(console.log)"
docker exec pixlab-backend-1 curl -fsS -o /dev/null -w '%{http_code}\n' http://dsh-r04-platform:8091/health
# 期望输出：200（body 为 {"ok":true}）
```

| 现象 | 定位 | 处置 |
|---|---|---|
| iframe 空白，Console 报 `Refused to display ... frame-ancestors` | CSP 拒绝 | `DSH_EMBED_PARENT_ORIGINS` 与浏览器实际 origin 不一致（含 `127.0.0.1` vs `localhost`） |
| `launch` 404 `AI_EMBED_DISABLED` | PixLab 侧开关 | `AI_EMBED_ENABLED=true` 后重启 backend |
| `launch` 503 `AI_EMBED_NOT_CONFIGURED` | 四项之一为空或 secret < 32 字符 | 补 `DSH_EMBED_CONTROL_URL` / `_SECRET` / `_INSTANCE_ID` / `_PARENT_ORIGIN` |
| `launch` 403 `ORIGIN_REJECTED` | 请求 `Origin` ≠ `DSH_EMBED_PARENT_ORIGIN` | 用同一个 host:port 访问前端；不要在 `localhost` 与 `127.0.0.1` 间混用 |
| `launch` 403 `PERMISSION_DENIED` | 当前用户缺权限 | 给角色补 `dsh.embed`：该权限在 `operator` 及以上角色，`ordinary_user` 默认没有 |
| `launch` 503 `AI_EMBED_UNAVAILABLE` | 控制口不可达 / 401 / 422 | 查上面的 `8091/health`；再核对 secret 与 instanceId/issuer/audience 四项对齐 |
| `redeem` 403 `WRONG_*` | 绑定事实不匹配 | 按码区分：origin / instance / audience / channel / nonce |
| `redeem` 410 `CODE_EXPIRED` | 码超过 grant TTL | 用户重试即可；自动化场景可调 `DSH_EMBED_GRANT_TTL_MS`（上限 300000） |
| `redeem` 409 `CODE_CONSUMED` | 码被重放 | 检查是否重复触发 `launch`；一次 `READY` 只换一个码 |
| 后续接口 401 `session-invalid` | Cookie 丢失或会话过期 | `DSH_EMBED_SESSION_TTL_MS` 太短；或跨站部署时 `SameSite=Lax` 被浏览器丢弃（见 4.4） |
| 握手超时（前端 150s，DSH 10s） | iframe 未真正加载 | 检查 `VITE_DSH_EMBED_ORIGIN` 是否可达、网关 8090 是否健康 |
| 模型回显像 mock | Runtime 未拿到 key | 确认平台进程有 `DEEPSEEK_API_KEY`，并重建该用户 Runtime（重启后才会重算环境） |

---

## 9. 验证记录（2026-12-14，本机）

```
$ bash platform.sh config all
config exit=0

$ bash scripts/verify-integration.sh
fusion verification: health=ok launch=200 redeem=200 session=200
verify exit=0
```

服务侧（DSH 仓库）：

```
$ node node_modules/typescript/bin/tsc -p services/platform/tsconfig.json --noEmit
exit=0
$ node node_modules/vitest/vitest.mjs run --config services/platform/vitest.config.ts
Test Files  54 passed | 2 skipped (56)
     Tests  484 passed | 5 skipped (489)
```

（跳过的 5 个是需要真实 Postgres 的用例；`DSH_PLATFORM_STORAGE=sqlite` 时不执行。）

---

## 10. 安全清单

- [ ] `DSH_EMBED_CONTROL_SECRET` ≥32 字符，只存在于两个 env 文件与容器内，从不写日志、不进浏览器。
- [ ] 控制口只绑私网/回环；公网路径 `/embed-control/*` 永远 404（网关显式拦截）。
- [ ] `DSH_EMBED_PARENT_ORIGINS` 用精确 origin，不用通配符、不带路径。
- [ ] 生产 `APP_ENV=production`、`AUTH_MODE=w3`、`AUTH_COOKIE_SECURE=true`、父 origin 为 `https:`。
- [ ] `DSH_SPACE_ENABLED` 打开时，capability TTL 不要随意缩短（Runtime 只签一次，不自动续）。
- [ ] 只有 `DEEPSEEK_API_KEY` 进入用户 Runtime；W3 secret、`DSH_INTERNAL_API_KEY`、`DSH_PLATFORM_SPACE_KEY_SECRET` 绝不透传。
- [ ] 旧公开面（`/api/v1/ai-dsh`、`/api/v1/personal-space`、`/embed-control/v1/grants`）在目标环境返回 404。
- [ ] 生产验收必须跑 `target-acceptance.sh` 的 A/B 双身份用例。

> 一处需要留意的放宽：网关在 embed 部署下把「该用户 Runtime 处于 `READY`」也视为有效会话
> （因为 embed 登录只存在于平台内存）。这意味着只要 runtime 还在跑，一个有效期内签出的能力 token 就不会因会话内存丢失而被拒。
> 登出走 `revoke` 才真正停止。若后续接入别的登出通道，这里是首个需要复核的判定点。

---

## 11. 版本、镜像与升级

`versions.lock`（外层）记录这套部署**实际跑的东西**：

```yaml
pixlab: { branch: feature/knowledge-spaces, sha: 4680c1e4…, image: pixlab-backend:devfix }
dsh:    { branch: master, sha: <构建基线>, image: dsh-platform:w3-08933ea-llm3,
          runtime_image: dsh-runtime:w3-08933ea }
platform: { protocol: dsh.embed, protocol_version: "2.0" }
```

**镜像 tag 里的 sha 与 `git log` 不一定相等**：`dsh-platform:w3-08933ea-llm3` 是在 `08933ea` 基线之上叠加 5 处`services/platform` 本地补丁构建的；这 5 处补丁已于 2026-12-14 提交为 `b1e476ccaf`（`feat(platform): keep embedded runtimes signed in and reachable`）。源码面已等价，但镜像 tag 尚未重建，`versions.lock` 的 `sha` 字段仍是旧基线。

重建与升级：

```bash
cd dsh && bash deploy/scripts/build-image.sh <version>     # 产出 dsh-platform / dsh-runtime tar + SHA256SUMS
bash platform.sh upgrade dsh dsh-platform:<version>        # 外层脚本：备份 → 换镜像 → 起 → 验
bash platform.sh rollback dsh <backup-dir>
```

升级后必须重跑 `verify-integration.sh`：`launch`/`redeem` 任一不是 200，都算升级失败。

---

## 12. 已知缺口

1. **两边的 `.env.example` 都没有 embed 段**：DSH `deploy/.env.example` 77 个键里无 `DSH_EMBED_*`，
   PixLab `deploy/pixlab.env.example` 与 `.env.example` 也无 `AI_EMBED_*` / `DSH_EMBED_*`。   本文 4.4 的片段是目前唯一的完整清单，建议回填到两个 example 文件。
2. 本机 `AUTH_MODE=mock`、`DSH_PLATFORM_STORAGE=sqlite`，生产要求的 W3 + Postgres 形态**未在本机验证**。
3. `verify-integration.sh` 只覆盖 workspace 模式；assistant 模式的同源内层信道已有受控壳测试（`services/platform/tests/embed.shell.spec.ts`、`packages/client/ui-workspace/tests/w3-embed-inner.client.spec.ts`），真实 PixLab 父页面联调仍需另做验证。
4. `LINK_ENABLED=1` 的融合网络路径（R03/R06）尚未启用，两个 `compose/*.link.yaml` 仍是预留。
