# DSH iframe 嵌入父系统接入规范（`dsh.embed` 2.0）

本文是 **父系统（PixLab / AAE 或任何受信任宿主）把 DSH 嵌入 iframe 时必须实现的契约**。DSH 是被嵌入的子页面（framed child），负责身份兑换、会话 Cookie、原生页面和助手页面；父系统负责提供受信任的宿主页面、发起一次性授权、保持消息握手，并在自己的后端保管共享 secret。仓库内的部署配置、排错与运维说明见 [`EMBED-INTEGRATION.md`](EMBED-INTEGRATION.md)，协议实现见 [`src/embed/`](src/embed/)。

## 1. 核心边界（先读）

- **DSH 不信任浏览器传来的身份。** 父系统后端负责把已登录的父系统用户映射成 DSH 的 `subject` / `sessionRef` / `permissionVersion`，再通过私网控制口换取一次性 `code`。
- **一次性 `code` 只能走私有控制通道。** 父系统后端 → DSH `embed-control`（默认 `127.0.0.1:8091`）携带共享 `DSH_EMBED_CONTROL_SECRET`；`code`、`secret`、Cookie、`sessionRef` 不写入 URL、浏览器存储或日志。
- **iframe 首屏空壳不带用户数据。** `/embed/{mode}` 只返回握手页面和 CSP；在 `AUTH_OK` 之前不加载任何 DSH 业务 API、模型数据或用户资料。
- **Cookie 由 DSH 网关签发。** `dsh_embed_session` 是 host-only `HttpOnly; SameSite=Lax` Cookie；父系统不需要也不能读取它。
- **跨域消息严格绑定。** 子页面只接受父 origin allowlist 中的精确 origin，并校验 `event.source`、`channelId`、`requestId`、`seq`、`revision`、`frameNonce`；父页面只接受来自该 iframe `contentWindow` 且 origin 等于 DSH 网关 origin 的消息。
- **两种模式：** `workspace`（全页工作台）和 `assistant`（悬浮助手，在壳内再嵌一层同源 iframe）。两种模式共用同一套 `dsh.embed` 握手和授权。

## 2. 对方系统必须完成的接入清单

### 2.1 配置对齐

以下值必须由父系统与 DSH 两侧配置成同一事实，任何一项不一致都会表现为 `launch` 503 或 `redeem` 403，且错误信息不会泄露 `code` 或 secret：

| 事实 | 父系统侧 | DSH 侧 | 备注 |
|---|---|---|---|
| 实例标识 | `DSH_EMBED_INSTANCE_ID` | `DSH_EMBED_INSTANCE_ID` | 两侧逐字一致 |
| 签发方 | `DSH_EMBED_ISSUER` | `DSH_EMBED_ISSUER` | 两侧逐字一致 |
| 受众 | `DSH_EMBED_AUDIENCE` | `DSH_GATEWAY_AUDIENCE` | 父系统变量对齐 DSH 网关 audience，不是 DSH `DSH_EMBED_*` 变量 |
| 父页面 origin | `DSH_EMBED_PARENT_ORIGIN` | `DSH_EMBED_PARENT_ORIGINS` | 精确 origin；DSH 支持逗号分隔多个；禁止通配符、路径、凭证、`null` |
| 共享控制 secret | `DSH_EMBED_CONTROL_SECRET` | `DSH_EMBED_CONTROL_SECRET` | ≥32 字符，逐字一致，只存在于后端/容器环境 |
| 控制口地址 | `DSH_EMBED_CONTROL_URL` | `DSH_EMBED_CONTROL_HOST/PORT` | 父系统地址不带 `/embed-control` 后缀；默认 `http://127.0.0.1:8091`，跨容器使用私网地址 |
| 浏览器访问 DSH 的 origin | `VITE_DSH_EMBED_ORIGIN`（前端构建期） | `DSH_GATEWAY_PUBLIC_URL` | 必须是同一个 origin；修改后要重建父系统前端 |

父系统需要在浏览器侧加载、打开 iframe 前确认：

1. 父页面实际访问 origin 与 DSH `DSH_EMBED_PARENT_ORIGINS` 完全一致（`127.0.0.1` 与 `localhost` 是两个不同 origin）。生产环境必须是 `https:`，且建议与 DSH 处于同一 eTLD+1（例如 `https://pixlab.example.com` 嵌入 `https://ai.example.com`）。
2. 生产环境 iframe 中的 DSH 是第三方 Cookie 上下文。DSH 当前 Cookie 使用 `SameSite=Lax`；若两端跨站（不同 eTLD+1），浏览器不会在 iframe 子资源请求中发送 Cookie，握手会停在 `EMBED_SESSION_REQUIRED`。跨站部署需要另行修改 Cookie 策略并承担第三方 Cookie 限制，默认应使用同站子域。
3. 父页面若配置了自己的 CSP，需要在 `frame-src` / `child-src` 中允许 DSH 网关 origin；DSH 侧会用 `frame-ancestors` 只允许 `DSH_EMBED_PARENT_ORIGINS`。
4. 父页面需要允许 iframe 执行脚本并保持同源存储（不要用缺少 `allow-same-origin` 的 sandbox 限制；如需外部账户页在新标签打开，保留对应弹窗权限；被拦截时 iframe 内会显示“新标签页被拦截”并提供复制链接）。
5. 若父页面使用 `?settings=<section>` 深链，直接把查询放在 `/embed/workspace?settings=account` 即可；DSH 认证后保留查询并跳转到 `/#dsh-embed-workspace`。

### 2.2 父系统后端必须做的三件事

#### A. 提供 `launch` 端点

父系统后端需要一个已登录且已过 CSRF 校验的入口（PixLab 现有约定为 `POST /api/v1/ai-embed/launch`），只允许具备 `dsh.embed` 权限的角色调用。当前部署中 `ordinary_user` 默认没有该权限，需要在父系统角色策略中显式授予（`operator` 及以上默认具备，以实际部署策略为准）。

`launch` 至少需要完成：

1. 从父系统自己的会话中读取稳定的 `subject`、`sessionRef`、`permissionVersion`，不能接受浏览器伪造这些字段。
2. 校验 `Origin` 请求头精确等于 `DSH_EMBED_PARENT_ORIGIN`，并执行父系统既有 CSRF 校验。
3. 接受父页面当前 iframe 的握手参数：`mode`（`workspace` 或 `assistant`）、`channelId`（来自父页面生成的 channel）、`frameNonce`（来自子页面 `READY`）、以及父系统选择的非空 `contextRef`。`contextRef` 长度 1–512，用于后续 `NEW_CHAT` 上下文校验；同一 embed 会话期间保持稳定。
4. 向 DSH 私有控制口发送 `POST /embed-control/v1/grants`，使用 `Authorization: Bearer <DSH_EMBED_CONTROL_SECRET>`：

```http
POST http://dsh-r04-platform:8091/embed-control/v1/grants
Authorization: Bearer <至少 32 字符的共享 secret>
Content-Type: application/json

{
  "issuer": "pixlab-issuer",
  "subject": "<父系统稳定用户标识>",
  "sessionRef": "<父系统登录会话引用>",
  "permissionVersion": 3,
  "instanceId": "r03-dsh",
  "audience": "dsh-web",
  "parentOrigin": "https://pixlab.example.com",
  "channelId": "<父页面当前 channelId>",
  "frameNonce": "<子页面 READY 返回的 frameNonce>",
  "mode": "workspace",
  "contextRef": "<父系统上下文引用，1–512 字符>"
}
```

DSH 控制口成功时返回：

```json
{
  "code": "<一次性授权码，只在本次响应出现>",
  "grantRef": "<审计引用>",
  "expiresAt": 1760000000000,
  "contextRef": "<回显的 contextRef>",
  "revision": 1
}
```

5. 把 `code`（以及父页面需要的 `expiresAt`、`contextRef`、`revision`）返回给父页面，**绝不把 control secret、`grantRef` 或服务端内部细节返回浏览器**。一次 `READY` 只换取一个 `code`，不要重放或缓存复用。

父系统 `launch` 的失败处理：

- DSH 控制口 401/422/不可达：对浏览器返回明确错误（不泄露 secret），由父页面显示重试入口。
- `grant` TTL 默认 30 秒（`DSH_EMBED_GRANT_TTL_MS`，可配 5–300 秒）；过期后重新 `launch` 获取新 `code`。
- DSH 控制口 `/health` 可用于父系统健康检查：`GET http://<control-host>:<port>/health` 返回 `{"ok":true}`（仅私网/回环可达）。

#### B. 提供撤销入口（登出/切换身份）

父系统登出、撤销会话或切换身份时，应调用私有控制口让当前 embed 会话与一次性码立即失效：

```http
POST http://dsh-r04-platform:8091/embed-control/v1/revoke
Authorization: Bearer <DSH_EMBED_CONTROL_SECRET>
Content-Type: application/json

{ "sessionRef": "<要撤销的父系统会话引用>", "reason": "logout" }
```

或使用 `{"subject":"<父系统用户标识>","reason":"..."}` 撤销该用户全部 embed 会话。响应为 `{"revoked":true,"grants":N,"sessions":M}`。撤销后 DSH 侧会拒绝旧 grant / Cookie / `threadRef`；父页面也应销毁对应 iframe 与监听器，切换用户时必须重建 iframe 和新的 `channelId`。

#### C. 正确暴露 DSH 网关与私有控制口

- 浏览器只能访问 `DSH_GATEWAY_PUBLIC_URL`（公网网关）；用户 Runtime 端口不直接暴露。
- 私有控制口只绑私网或回环地址（跨容器时 `DSH_EMBED_CONTROL_HOST=0.0.0.0`，仅容器网络可达）；公网网关对 `/embed-control/*` 永远返回 404。
- 父系统后端需要网络可达 `DSH_EMBED_CONTROL_URL`，并保持 `DSH_EMBED_CONTROL_SECRET` 只在服务端环境变量中。

### 2.3 父系统前端必须完成的握手

父页面创建一个 iframe，加载以下路径之一：

- `GET <DSH_GATEWAY_PUBLIC_URL>/embed/workspace`：全页工作台。认证成功后壳在 120ms 后跳转到 `/?<search>#dsh-embed-workspace`，进入 DSH 原生界面。
- `GET <DSH_GATEWAY_PUBLIC_URL>/embed/assistant`：悬浮助手。认证成功后壳在内部再创建同源 iframe `/?<search>#dsh-embed-inner=<channel>`，通过同源信道转发导航。

父页面必须在 iframe 加载前注册 `message` 监听器，并且只接受 `event.origin === DSH_GATEWAY_ORIGIN` 且 `event.source === iframe.contentWindow` 的字符串消息（`postMessage` 只发送 JSON 字符串，不接受对象/数组/超长消息）。

#### 消息信封格式

所有消息都是 JSON 字符串，字段固定如下，不能带额外顶层字段或额外 `payload` 字段：

```json
{
  "protocol": "dsh.embed",
  "version": "2.0",
  "type": "HELLO",
  "channelId": "<1–128 字符，一次 iframe 挂载内保持不变>",
  "requestId": "<1–128 字符，每个方向唯一>",
  "seq": 1,
  "revision": 0,
  "payload": {
    "mode": "workspace",
    "theme": "light",
    "locale": "zh-CN"
  }
}
```

约束：

- 只接受原始字符串（`typeof event.data === 'string'`）；UTF-8 字节数上限默认 `16384`（DSH `DSH_EMBED_MAX_MESSAGE_BYTES`，范围 `1024–262144`）。
- `channelId`、`requestId` 必须是 1–128 字符字符串；`seq` 为从 1 开始的正整数，每个方向严格 `+1`；`revision` 为非负整数，接收方拒绝回退的 revision。
- `requestId` 在同一方向不能重复；重复、跳号、乱序、旧 revision 都会被丢弃并返回错误帧。
- `type` 只能取协议表里的类型；`payload` 的字段名和长度必须精确匹配（字符串默认 1–512 字符，`ERROR.retryable` 为布尔值）。
- `HELLO` 必须满足 `seq === 1`、`revision === 0`，且 `payload.mode` 与 iframe URL 的 `/embed/workspace` 或 `/embed/assistant` 一致。`theme` 和 `locale` 必填字符串（当前壳用于协议兼容，不改变父页面布局）。

#### 标准时序

1. 父页面挂载 iframe，等待壳加载。
2. 父页面生成唯一 `channelId`，向 iframe 发送 `HELLO`，其中 `seq=1`、`revision=0`、`payload.mode` 与 URL 模式一致。
3. 子页面校验父 origin 与信封后，产生 `frameNonce`（UUID），返回：

```json
{
  "protocol": "dsh.embed",
  "version": "2.0",
  "type": "READY",
  "channelId": "<同 HELLO>",
  "requestId": "<子页面生成的唯一 requestId>",
  "seq": 1,
  "revision": 0,
  "payload": { "frameNonce": "<≥16 字符的随机 nonce>" }
}
```

4. 父页面发送 `ACK` 确认 READY（推荐使用 DSH 仓库的 `EmbedHost`，它会自动发送；`ACK` 的 `payload.replyTo` 指向 `READY.requestId`），然后调用自己的 `launch` 端点换取一次性 `code`。注意父子双方各自维护自己的 `seq`：若发送了 `ACK`，父方向的下一帧 `AUTH` 使用 `seq=3`；若省略 `ACK`，`AUTH` 使用 `seq=2`。不要跳号。
5. 父页面发送 `AUTH`：

```json
{
  "protocol": "dsh.embed",
  "version": "2.0",
  "type": "AUTH",
  "channelId": "<同 HELLO>",
  "requestId": "<父页面新的唯一 requestId>",
  "seq": 2,
  "revision": 0,
  "payload": { "code": "<一次性码>", "frameNonce": "<READY 的 frameNonce>" }
}
```

6. 子页面向同源 `POST /api/embed/v1/redeem` 提交 `{ code, channelId, frameNonce, parentOrigin }`。DSH 网关校验 `Origin`、一次性码、TTL、instance/audience/parentOrigin/channel/frameNonce 全部匹配后，设置 host-only `dsh_embed_session` Cookie（`HttpOnly; Path=/; SameSite=Lax`，生产 `Secure`），返回 `AUTH_OK`：

```json
{
  "protocol": "dsh.embed",
  "version": "2.0",
  "type": "AUTH_OK",
  "channelId": "<同 HELLO>",
  "requestId": "<子页面生成>",
  "seq": 2,
  "revision": 0,
  "payload": {}
}
```

7. 之后：
   - `workspace` 模式：壳在 120ms 后 `location.replace('/' + search + '#dsh-embed-workspace')`，进入完整 DSH 原生界面；设置入口（仅设置启动器）和 `?settings=<section>` 深链都在这个界面内生效。
   - `assistant` 模式：壳创建内层 iframe `/?<search>#dsh-embed-inner=<channel>`；内层加载完成身份与列表后向壳发 `INNER_READY`，壳隐藏加载层并开始处理导航命令。

> 直连同一份协议时，推荐直接复用或对照仓库里的父侧参考实现 [`src/embed/host.ts`](src/embed/host.ts)：它处理 `source`/`origin` 校验、信封校验、seq/revision、requestId 去重、READY 后自动 `ACK`、超时和监听器清理。该包是仓库内私有包，不是已发布的 npm SDK，父系统可以移植其规则或直接复用代码。

#### 父 → 子消息表

| 类型 | 必填 `payload` | 说明 |
|---|---|---|
| `HELLO` | `mode`, `theme`, `locale` | 必须是 `seq=1`、`revision=0`；`mode` 匹配 URL 模式 |
| `AUTH` | `code`, `frameNonce` | 必须在 READY 后发送；`code` 长度 32–512 |
| `SET_CONTEXT` | `contextRef` | 壳用 `/api/embed/v1/resolve` 校验，成功回 `CONTEXT_APPLIED`，失败回 `ERROR` |
| `SET_MODE` | `mode` | 当前壳回 `ACK` |
| `OPEN_THREAD` | `threadRef` | 壳解析 opaque `threadRef` 后向内层导航到对应 Session；无权限/不存在回 `ERROR`（`REF_NOT_FOUND`） |
| `NEW_CHAT` | `contextRef` | 壳校验 `contextRef` 等于当前 embed 会话上下文后在内层新建对话 |
| `ATTACH_RESOURCE` | `resourceRef` | 当前壳回 `ERROR` `UNSUPPORTED` |
| `OPEN_LIBRARY` | 无 | 当前壳回 `ERROR` `UNSUPPORTED` |
| `THEME_CHANGED` | `theme` | 当前壳回 `ACK` |
| `LOGOUT` | 无 | 当前壳回 `ACK`；父系统应同时调用私有 revoke 并销毁 iframe |
| `ACK` | `replyTo` | 确认收到子页面请求，`replyTo` 填对方 `requestId` |
| `ERROR` | `replyTo`, `code`, `retryable` | 父系统报告请求失败 |

#### 子 → 父消息表

| 类型 | 必填 `payload` | 说明 |
|---|---|---|
| `READY` | `frameNonce` | 对 HELLO 的响应；父页面保存 nonce 供 AUTH 使用 |
| `AUTH_OK` | 无 | redeem 成功并已设置 Cookie |
| `CONTEXT_APPLIED` | `contextRef` | `SET_CONTEXT` 成功 |
| `THREAD_CHANGED` | `threadRef` | 内层当前选中的 Session 的不透明引用；父页面只能回传该 `threadRef`，不能解析或伪造 Session id |
| `JOB_PROGRESS` | `jobRef`, `stage` | 协议保留类型；当前壳未主动发送 |
| `REPORT_READY` | `artifactRef`, `threadRef` | 协议保留类型；当前壳未主动发送 |
| `NAVIGATE` | `routeKey` | 协议保留类型；当前壳未主动发送 |
| `SESSION_EXPIRED` | 无 | 协议保留类型；当前壳未主动发送（会话失效由 `/api/embed/v1/status`、`/api/embed/v1/events` 的 `revoked` 和 Cookie 清除体现） |
| `ACK` | `replyTo` | 子页面对父命令的确认 |
| `ERROR` | `replyTo`, `code`, `retryable` | 子页面错误；`retryable=true` 表示可重新 `launch`/重试 |

#### 引用与导航（assistant 模式）

- 父页面不能直接提交 DSH Session id。内层应用通过同源接口 `POST /api/embed/v1/refs` 为当前 Session 铸造 `threadRef` 并通过 `THREAD_CHANGED` 交给壳、壳再转发给父页面；父页面保存 `threadRef`，之后可发 `OPEN_THREAD {threadRef}`。
- 父页面发 `OPEN_THREAD` / `NEW_CHAT` 时，壳先在内部调用 `POST /api/embed/v1/resolve`，由平台按当前 embed 主体解析引用；失败返回 `REF_NOT_FOUND`（或当前会话的 `contextRef` 不匹配），不会隐式新建或跨用户访问。
- 壳对排队导航只保留最新有效意图；被取代的请求收到 `SUPERSEDED`（`retryable=true`）。相同 `requestId` 的重复包按传输序列丢弃。
- 内层就绪后，如果父页面一直没有发显式导航，壳会在 `DSH_EMBED_DEFAULT_ACTION_DELAY_MS`（默认 800ms）后自动触发一次默认个人新对话；随后到达的显式命令复用同一空白草稿。
- 内层页面超过 `DSH_EMBED_INNER_TIMEOUT_MS`（默认 15000ms）未就绪时，壳显示“加载超时”与“重试”按钮；重试只重建内层 iframe，不重新挂父级消息监听。
- `workspace` 模式在 `AUTH_OK` 后直接进入完整 DSH 原生界面，父页面的主要职责是完成握手与授权；`OPEN_THREAD` / `NEW_CHAT` 的壳内信道主要用于 `assistant` 模式。

## 3. DSH 侧接口契约

### 3.1 公开网关路径（浏览器访问）

| 路径 | 方法 | 调用方 | 说明 |
|---|---|---|---|
| `/embed/workspace`、`/embed/assistant` | GET | 父页面 iframe | 返回空壳 HTML 与 CSP `frame-ancestors`；`DSH_EMBED_ENABLED=false` 时 404；非 GET 405 |
| `/api/embed/v1/redeem` | POST | 壳 | 同源要求；body `{code, channelId, frameNonce, parentOrigin}`；成功设置 `dsh_embed_session` 并返回 `{embedSessionRef, expiresAt, mode, contextRef, recovery}` |
| `/api/embed/v1/status` | GET | 壳/同源页面 | 需要有效 embed Cookie；成功返回 `{ok:true, embedSessionRef, subject, mode, contextRef, revision, expiresAt}`；否则 401 `EMBED_SESSION_REQUIRED` 和 `recovery` |
| `/api/embed/v1/refs` | POST | 壳/内层 | 同源 + Cookie；body `{kind:"thread", sessionId}`；返回 `{ok:true, kind:"thread", ref}` |
| `/api/embed/v1/resolve` | POST | 壳 | 同源 + Cookie；body `{threadRef}` 返回 `{ok:true, kind:"thread", sessionId}`；body `{contextRef}` 返回 `{ok:true, kind:"context"}`；无效引用 404 `REF_NOT_FOUND` |
| `/api/embed/v1/events` | GET | 同源页面 | SSE；有效 Cookie 返回 `event: ready`、每秒 heartbeat、会话失效时 `event: revoked`；否则 401 |
| `/embed-control/*` | — | 公网禁止 | 公网网关永远返回 404；不进入 Runtime 代理 |

`redeem` 错误状态：

| HTTP | `error.code` | 含义 | 父系统处置 |
|---|---|---|---|
| 410 | `CODE_EXPIRED` | 超过 grant TTL | 重新 `launch` 获取新码并重发 AUTH |
| 409 | `CODE_CONSUMED` | 一次性码被重放/重复使用 | 禁止重放；排查重复 launch，重新发起握手 |
| 403 | `INVALID_CODE`、`WRONG_INSTANCE`、`WRONG_AUDIENCE`、`WRONG_ORIGIN`、`WRONG_CHANNEL`、`WRONG_NONCE` | 绑定事实不匹配 | 按码核对四项对齐值、origin、channel、nonce；不要重试旧码 |
| 403 | `origin-rejected` | 浏览器 Origin 不是 DSH 公网 origin | 检查 `DSH_GATEWAY_PUBLIC_URL` 与页面实际访问 origin |
| 401 | `EMBED_SESSION_REQUIRED` | Cookie 缺失/过期/已撤销 | 重新握手；跨站部署检查 SameSite/第三方 Cookie |
| 404/405 | `not-found`、`method-not-allowed` | 开关关闭或方法不是 POST | 检查 `DSH_EMBED_ENABLED` 与请求方法 |
| 413 | `BODY_REJECTED` | 请求体超限或不是合法 JSON | 修正请求体大小/格式 |
| 422 | `REDEEM_REQUEST_INVALID` | 缺少 `code`、`channelId`、`frameNonce`、`parentOrigin` 或请求不是对象 | 修正 redeem 请求体 |

> 父系统 `launch` 端点调用 DSH 私有控制口失败时，由父系统对浏览器返回自己的错误（常见为 503 `AI_EMBED_UNAVAILABLE`）。这不是 `/api/embed/v1/redeem` 的返回码；此时检查控制口 `8091/health`、共享 secret、控制口网络与四项对齐值后重新发起 `launch`。

`recovery` 字段示例：`{"action":"open_top_level","url":"<网关>/login?return_to=%2Fembed%2Fworkspace"}`。父页面收到 `EMBED_SESSION_REQUIRED` 时，可以在顶层重新登录或重新走 `launch → AUTH`（由父系统决定交互，但不要尝试从父 origin 读取 DSH Cookie）。

### 3.2 DSH 私有控制口（仅父系统后端访问）

| 路径 | 方法 | 认证 | 说明 |
|---|---|---|---|
| `/health` | GET | 无 | `{"ok":true}` |
| `/embed-control/v1/grants` | POST | `Authorization: Bearer <secret>` | 签发一次性码；请求字段全部必填且校验；成功 `{code, grantRef, expiresAt, contextRef, revision}` |
| `/embed-control/v1/revoke` | POST | `Authorization: Bearer <secret>` | 按 `sessionRef` 或 `subject` 撤销 grant/session/threadRef；成功 `{revoked:true, grants, sessions}` |

`/embed-control/v1/grants` 请求字段与校验：

- 字符串字段（均非空、≤512 字符）：`issuer`、`subject`、`sessionRef`、`instanceId`、`audience`、`parentOrigin`、`channelId`、`frameNonce`、`mode`、`contextRef`。
- `permissionVersion` 必须是非负整数。
- `issuer`、`instanceId`、`audience` 必须等于 DSH 配置；`parentOrigin` 必须在 `DSH_EMBED_PARENT_ORIGINS` 列表中；`mode` 只能是 `workspace` 或 `assistant`。
- 请求体上限 64 KiB；未授权返回 401 `CONTROL_UNAUTHORIZED`；字段不合法返回 422 `GRANT_REQUEST_INVALID`；控制口不记录 code/secret/raw body。

## 4. 父系统 DSH 配置项速查

### 4.1 DSH 侧（`deploy/.env` / `r04-dsh-container.env`）

| 变量 | 默认 | 约束 |
|---|---|---|
| `DSH_EMBED_ENABLED` | `false` | 开启后 `/embed/*` 与 `/api/embed/v1/*` 才提供；关闭全部 404 |
| `DSH_EMBED_INSTANCE_ID` | 空 | 开启时必填 |
| `DSH_EMBED_ISSUER` | `dsh-gateway` | 非空 |
| `DSH_EMBED_PARENT_ORIGINS` | 空 | 至少一个精确 origin；生产必须 `https:` |
| `DSH_EMBED_CONTROL_HOST` | `127.0.0.1` | 跨容器必须私网地址（如 `0.0.0.0`） |
| `DSH_EMBED_CONTROL_PORT` | `8091` | 1–65535，且不得与公网网关端口相同 |
| `DSH_EMBED_CONTROL_SECRET` | 空 | 开启时必填，≥32 字符 |
| `DSH_EMBED_GRANT_TTL_MS` | `30000` | 5000–300000 |
| `DSH_EMBED_SESSION_TTL_MS` | `28800000`（8h） | 60000–86400000 |
| `DSH_EMBED_SESSION_COOKIE_NAME` | `dsh_embed_session` | `^[A-Za-z0-9_-]{1,64}$` |
| `DSH_EMBED_MAX_MESSAGE_BYTES` | `16384` | 1024–262144 |
| `DSH_EMBED_HANDSHAKE_TIMEOUT_MS` | `10000` | 1000–120000 |
| `DSH_EMBED_INNER_TIMEOUT_MS` | `15000` | 1000–120000 |
| `DSH_EMBED_DEFAULT_ACTION_DELAY_MS` | `800` | 0–60000 |

### 4.2 父系统侧（PixLab 变量名）

| 变量 | 说明 |
|---|---|
| `AI_EMBED_ENABLED` | 父系统 embed 功能总开关；关闭时 `/api/v1/ai-embed/*` 404 |
| `DSH_EMBED_CONTROL_URL` | DSH 私有控制口基址，不带 `/embed-control` 后缀 |
| `DSH_EMBED_CONTROL_SECRET` | 与 DSH 逐字一致的共享 secret（≥32 字符） |
| `DSH_EMBED_INSTANCE_ID` | 对齐 DSH `DSH_EMBED_INSTANCE_ID` |
| `DSH_EMBED_ISSUER` | 对齐 DSH `DSH_EMBED_ISSUER` |
| `DSH_EMBED_AUDIENCE` | 对齐 DSH `DSH_GATEWAY_AUDIENCE` |
| `DSH_EMBED_PARENT_ORIGIN` | 精确父 origin，同时用于校验 `launch` 的 `Origin` |
| `DSH_EMBED_TIMEOUT_SECONDS` | 父系统访问控制口 HTTP 超时，最小 1s |
| `VITE_DSH_EMBED_ORIGIN` | 父前端构建期加载的 DSH 网关 origin；必须等于 `DSH_GATEWAY_PUBLIC_URL`，修改需重建前端 |

## 5. iframe 内的 DSH 页面行为（父系统需知）

- `workspace` 模式进入 `/#dsh-embed-workspace` 后，DSH 页面隐藏品牌与账号身份入口，但保留“设置”启动器：点击后在 iframe 内打开完整 Settings Shell（通用、模型、账户等分区），账户页的用量/充值走统一安全转跳卡，不把凭据放入 URL。
- `assistant` 模式内层 iframe 为 `/?<search>#dsh-embed-inner=<channel>`，保留正常设置与账号菜单；外层壳负责路由和默认新会话，父页面只通过 `dsh.embed` 协议发指令。
- 设置深链：父页面可加载 `/embed/workspace?settings=account`；DSH 认证后保留查询并进入 `/?settings=account#dsh-embed-workspace`，刷新或关闭设置时只维护 `settings` 查询参数，保留其它查询和 hash。可用的 section id 包含内置 `general`、`models`、`account`、`agent-presets`、`remote-connection` 以及插件通过 `settings.section` 注册的 id；默认分区是 `general`。
- 点击用量/充值默认在浏览器新标签页打开 Host 提供的目标 URL；目标 URL 只来自账户状态，不带 DSH token、用户标识或前端拼接 query。新标签页被浏览器/iframe 权限拦截时，卡片提供“复制页面链接”和“重新打开”，不破坏原设置上下文。
- 父页面若只想要设置或账户页面深链，不要把 `code`/token/用户标识放在 URL 中；只用非敏感的 `?settings=<section>`。

## 6. 安全与失败恢复

### 6.1 安全要求

- `DSH_EMBED_CONTROL_SECRET` 只存在于两侧服务端环境和容器私网；不得写入前端代码、日志、监控或仓库。
- 一次性 `code` 只在父后端 → 父前端 → `AUTH` 帧中短暂使用；不得出现在 URL、localStorage、sessionStorage、Referer 或控制口日志。
- 父页面必须校验 postMessage 的 `event.origin` 和 `event.source`（精确 iframe `contentWindow`）；DSH 壳同样校验精确父 origin 和 `HELLO` 模式。
- 父页面必须在 `HELLO` 前生成新的 `channelId`；每个 iframe 挂载/重建都生成新 `channelId`，不要把上一个用户的 channel 或 Cookie 复用到新用户。
- 生产环境必须使用 HTTPS、父 origin 精确 HTTPS origin、`AUTH_COOKIE_SECURE=true`、同一 eTLD+1 或明确处理第三方 Cookie。
- 父系统路由权限 `dsh.embed` 必须只授予受信任角色；父系统 `launch` 端点必须同时校验父会话、CSRF 和 `Origin`。
- 不在父页面显示外部账户页的 token；外部页面只交给浏览器自身登录态访问，目标地址来自 DSH 账户状态或父系统配置的安全链接。

### 6.2 失败与恢复

| 现象/错误 | 可能原因 | 恢复动作 |
|---|---|---|
| iframe 空白，控制台 `Refused to display ... frame-ancestors` | 父 origin 不在 `DSH_EMBED_PARENT_ORIGINS`，或 `http/https`、`localhost/127.0.0.1` 混用 | 修正 DSH 精确 origin 并重建 iframe |
| 一直 loading，没有 `READY` | 消息监听未绑定、`event.source/origin` 校验失败、iframe 未加载、CSP 拒绝 | 确认 iframe URL、origin、父页面监听逻辑；超时后重建 iframe |
| `AUTH_INVALID` | `frameNonce` 不匹配、`code` 格式异常、未收到 READY 就发 AUTH | 确认保存的 READY nonce 与 code；重建握手，不要复用旧 nonce/channel |
| `redeem` 410 `CODE_EXPIRED` | 超过 grant TTL（默认 30s） | 重新 `launch` 获取新码，重新发 AUTH |
| `redeem` 409 `CODE_CONSUMED` | 同一个 code 被重放/并发发送 | 检查 launch 调用次数；每次 READY 只换一次码；重新开始握手 |
| `redeem` 403 `WRONG_*` | instance/audience/parentOrigin/channel/frameNonce 不匹配 | 按错误码逐项核对配置与当前 iframe 状态，重新生成 grant |
| `redeem` 401 `EMBED_SESSION_REQUIRED` | Cookie 未设置、SameSite 拦截、会话过期或已撤销 | 检查同 eTLD+1 / HTTPS，重新 `launch`；必要时回顶层重新登录 |
| `CONTROL_UNAUTHORIZED` / `GRANT_REQUEST_INVALID` | secret 不一致、四项对齐值错误、缺少字段 | 核对父系统环境变量和控制口请求体 |
| 子页面 `ERROR` `UNSUPPORTED` | 父页面发送了当前壳未实现的 `ATTACH_RESOURCE`/`OPEN_LIBRARY` | 改用当前支持的 `OPEN_THREAD`/`NEW_CHAT` 或隐藏入口 |
| `REF_NOT_FOUND` | `threadRef`/`contextRef` 过期、属于其他用户、或 `contextRef` 不匹配 | 重新通过 `THREAD_CHANGED` 获取新 ref，或重新 `launch` 获取当前上下文 |
| 助手内层超时 | 内层 DSH 页面未就绪、网络或 Runtime 问题 | 在壳内点重试（只重建内层 iframe）；父页面可重新发起完整握手 |
| 用户登出/切换账号 | 旧 Cookie/threadRef 仍可能被持有 | 父系统调用 `/embed-control/v1/revoke`，销毁 iframe，销毁旧监听器并用新 channel/新 grant 重建 |

## 7. 最小验收清单（父系统上线前逐项确认）

- [ ] 父页面 origin 与 DSH `DSH_EMBED_PARENT_ORIGINS` 精确一致，生产为 HTTPS；同站子域部署满足 `SameSite=Lax` Cookie。
- [ ] 父系统 `DSH_EMBED_CONTROL_URL`、`DSH_EMBED_CONTROL_SECRET`、`DSH_EMBED_INSTANCE_ID`、`DSH_EMBED_ISSUER`、`DSH_EMBED_AUDIENCE`、`DSH_EMBED_PARENT_ORIGIN` 与 DSH 侧完全对齐。
- [ ] 父系统构建变量 `VITE_DSH_EMBED_ORIGIN` 与 DSH `DSH_GATEWAY_PUBLIC_URL` 同 origin。
- [ ] 父系统后端 `launch` 端点校验登录态、CSRF、`Origin`、`dsh.embed` 权限，调用私有控制口，且不泄露 secret/code 到日志。
- [ ] 父前端校验 `event.source`/`event.origin`/信封/seq/revision/requestId，使用唯一 `channelId`，正确处理 `READY`、`ACK`、`AUTH`、`AUTH_OK`、`ERROR`。
- [ ] 覆盖失败场景：错误 origin、错误 nonce、过期 code、重放 code、`EMBED_SESSION_REQUIRED`、控制口不可达、切换用户/登出撤销。
- [ ] `workspace` 模式可进入 DSH 原生界面，`assistant` 模式可完成 `OPEN_THREAD`/`NEW_CHAT`（refs/resolve）并处理 `ACK`/`ERROR`。
- [ ] 嵌入页内 Settings 入口可用：打开设置、切换分区、关闭回焦、刷新恢复 `?settings=<section>`、账户页用量/充值转跳与返回流程正常，Console 无错误。
- [ ] 运行 DSH 既有验证：`bash scripts/verify-integration.sh`（期望 `health=ok launch=200 redeem=200 session=200`），以及 `services/platform` 的 `vitest` embed 相关测试。

## 8. 代码与测试位置

- 协议落点与校验：[`src/embed/protocol.ts`](src/embed/protocol.ts)
- 父侧参考 Host：[`src/embed/host.ts`](src/embed/host.ts)
- 配置加载：[`src/embed/config.ts`](src/embed/config.ts)
- 壳页面与握手脚本：[`src/embed/page.ts`](src/embed/page.ts)
- grant/session/ref 状态：[`src/embed/runtime.ts`](src/embed/runtime.ts)、[`src/embed/control.ts`](src/embed/control.ts)
- 网关路由：[`src/gateway/index.ts`](src/gateway/index.ts)
- 测试：[`tests/embed.host.spec.ts`](tests/embed.host.spec.ts)、[`tests/embed.shell.spec.ts`](tests/embed.shell.spec.ts)、[`tests/embed.gateway.spec.ts`](tests/embed.gateway.spec.ts)、[`tests/embed.runtime.spec.ts`](tests/embed.runtime.spec.ts)、[`tests/embed.protocol.spec.ts`](tests/embed.protocol.spec.ts)
- 部署、环境变量与运维排错：[`EMBED-INTEGRATION.md`](EMBED-INTEGRATION.md)
