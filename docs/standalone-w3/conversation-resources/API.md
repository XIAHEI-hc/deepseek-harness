# W3 对话资料 API

本文件记录「输出 / 来源」总览使用的 HTTP 接口。浏览器接口挂在 `/api/space/v1`，使用平台登录 Cookie 与 `x-csrf-token`；运行时内部接口挂在 `/api/space/internal`，只接受平台签发的短时 capability bearer token。所有响应只含不透明 id，不返回宿主路径、owner id、对象 key 或密钥。

## 浏览器接口

### 读取会话资料

`GET /api/space/v1/sessions/{sessionId}/resources`

查询参数：

| 参数 | 说明 |
|---|---|
| `role` | `all`（默认）、`output` 或 `source` |
| `limit` | 1–50，非法值返回 400，不做静默截断 |
| `outputCursor` / `sourceCursor` | 上一页返回的不透明 keyset cursor |

响应：

```ts
type SessionResourceView = Record<string, unknown>
type SessionResourcesResponse = {
  sessionId: string
  outputs: { items: SessionResourceView[]; nextCursor: string | null }
  sources: { items: SessionResourceView[]; nextCursor: string | null }
  draftSources: { items: SessionResourceView[]; nextCursor: string | null }
  counts: { outputs: number; sources: number; draftSources: number }
}
```

`SessionResourceView` 关键字段：`resourceId`、`role`、`kind`、`assetId`、`versionId`、`name`、`mime`、`size`、`sha256`、`status`、`origin?`、`evidence?`、`actions`。`origin` 含可信 `sessionId/eventSeq/itemIndex`；`actions` 由服务端按状态与类型计算（download/preview/locate/reuse/detach/retry）。

会话必须由该用户自己的运行时解析；未知会话、他人会话及未认证请求分别返回 404/404/401。功能关闭时返回 503 `space-disabled`，不代理到运行时。

### 草稿、绑定与撤销

| 方法与路径 | 作用 |
|---|---|
| `POST /sessions/{id}/selections` `{versionIds, draftId?}` | 把固定版本加入当前会话草稿；未发送不计来源 |
| `DELETE /sessions/{id}/selections/{selectionId}` | 取消草稿 |
| `POST /sessions/{id}/assets` `{assetId, versionId}` | 绑定固定版本为来源（浏览器显式操作） |
| `DELETE /sessions/{id}/assets?versionId={versionId}` | 撤销该会话下该版本的全部有效授权，返回 `{revoked, projectGrants}`；不删除资产/版本/对象 |

所有 mutation 需要 CSRF token 与同源 `Origin`；跨站或缺 token 返回 403 且无副作用。

### 固定版本下载与预览

| 方法与路径 | 说明 |
|---|---|
| `GET /versions/{versionId}/download` | 始终返回该固定版本字节，`content-disposition: attachment` |
| `GET /versions/{versionId}/preview` | 仅 text/* 与 png/jpeg/webp/gif 返回内联安全预览；其他类型返回 attachment 字节流 |

### 项目成果分页

`GET /api/space/v1/projects/{workspaceId}/outputs`

查询参数：`limit`（1 至 `DSH_SPACE_LIST_MAX_LIMIT`，默认 20；超出部署上限或非法值返回 400）、`cursor`（上一页返回的不透明 keyset cursor）。平台先通过认证用户自己的运行时解析该项目及其当前会话成员，再只读取这些会话的正式交付（`source = 'delivery'`），按归档时间从新到旧分页；项目未知或不属于该用户返回 404，游标只对同一用户、同一项目有效，跨项目或伪造返回 400。响应：

```ts
type ProjectResourceView = Record<string, unknown>
type ProjectOutputView = ProjectResourceView & { sessionId: string }
type ProjectOutputsResponse = {
  projectId: string
  items: ProjectOutputView[] // SessionResourceView + sessionId
  nextCursor: string | null
}
```

每一项保留 `resourceId`、`sessionId`、`assetId`、`versionId`、`name`、`size`、`status`、`origin` 与 `actions`；下载仍使用固定版本接口。项目成果页只渲染该响应的行，并按 `nextCursor` 追加下一页。

## 运行时内部接口

需要 `Authorization: Bearer <capability>`；capability 绑定 user 与 permission version，平台从 claims 取 owner。

| 方法与路径 | 作用 |
|---|---|
| `POST /deliveries/stage?sessionId&seq&index&name&mime&source` | 归档一次 presented/chat 事件中的一个文件（原始字节 body）；eventKey 由 owner/session/seq/index 派生，幂等 |
| `POST /sessions/{childSessionId}/inherit` `{sourceSessionId, endSeq}` | fork 继承：只复制 `seq ≤ endSeq` 的 ready 归档行与源会话有效授权；共享固定版本，不读工作区、不产生新发布事件，幂等 |

未携带或伪造 capability 返回 401；非法名称（含路径分隔/穿越形态）返回 422 `invalid-name`；超限/空文件返回 413/422。

## 功能开关与 UI 注册

| 层 | 开关/位置 |
|---|---|
| 平台 | `DSH_SPACE_ENABLED`（关闭时所有浏览器接口 503，内部接口 503） |
| 运行时 bridge | `deploy/runtime/platform-runtime.patch.yml` 的 `space-bridge`：缺少 `DSH_SPACE_API_URL` 或 `DSH_SPACE_CAPABILITY_TOKEN` 时禁用 |
| W3 UI | `deploy/runtime/platform-runtime.patch.yml` 的 `ui-space` 显式 `disabled: false`；个人 Web bundle `packages/bundle/web-app/cordis.patch.yml` 默认 `disabled: true`，非 W3 不加载 |
| 分区 | `conversation.session.panel.section` 的 `space-outputs`（order 10）与 `space-sources`（order 11），共享一个 store 与按会话去重的请求 |

## 权限与审计

- 资源查询、下载、预览、绑定、撤销都经平台会话策略桥解析真实会话；伪造 session/asset/version/cursor 不会产生关联。
- 撤销只更新 binding 的 `revoked_at`；fork 继承与撤销写入 `space_events` 审计（`session.inherit`、`binding.session.remove`）。
- 归档失败、配额不足、无效名称与能力伪造均有稳定错误码，响应不含宿主路径或 secret。
