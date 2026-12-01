# W3 多用户网页版 · 阶段实施记录

本文件记录在现有检出中按 `DSH_W3_Web_DevPack_v1.0` 的 S0–S8 实施进度、命令、测试证据与剩余项。逐条验收状态以 [W3_ACCEPTANCE.csv](W3_ACCEPTANCE.csv) 为准；本文件只记录阶段行为与可复现命令。

## 1 基线（S0）

| 字段 | 值 |
|---|---|
| 仓库 / 分支 | `D:\Vibe_coding\deepseek-harness`，`master`，工作树在阶段开始时无未提交改动 |
| 基线 commit | `35ae7d39347407c0e68f876b028bf2a73ee075a7`（与开发包核对 commit 相同） |
| Node / pnpm | Node v24.21.0，pnpm 11.28.5 |
| 入口 | 个人版 `pnpm run start:web`（`dsh web`）；平台版 `pnpm run start:platform`，编排见 `deploy/compose.yml` |
| 身份与运行入口 | `services/platform/src/app.ts` 组合 W3/Mock Identity、Gateway、Runtime Manager；每用户一个 DSH Runtime 与独立 `DSH_HOME` |
| 文件定位 | `python .w3/DSH_W3_Web_DevPack_v1.0/tools/check_source.py .`：51/51 条命中，0 条需重定位 |
| 模型接入 | 本机无 `DEEPSEEK_API_KEY`，真实模型验收（S3）仍为 BLOCKED |

S0 回归（2026-12-01）：

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck:platform` | 通过，退出码 0 |
| `pnpm run test:platform` | 27 文件通过、1 文件跳过；283 通过、4 跳过（PostgreSQL 用例按环境跳过） |
| `pnpm run test:platform:e2e` | 7 项全部通过（真实 process Runtime + 脚本化 W3 Provider） |

## 2 平台与身份回归（S1）

`test:platform:e2e` 覆盖：匿名访问被重定向到登录页、两个脚本化 W3 身份各自启动一个原生 DSH Runtime、同一身份复用 Runtime、注销后 WebSocket 在一个复验周期内关闭、管理员禁用身份后其连接失效、以及两个身份之间的 `session/list`、搜索、读取与变更隔离。测试使用平台自身启动的 `dsh web` 子进程，只有 W3 Provider 是脚本替身。真实 W3 租户（`W3_CLIENT_ID/SECRET`、授权/令牌端点、回调白名单）不在本机，S1-05 记为 BLOCKED。

## 3 托管个人工作区与项目（S2、S4）

### 3.1 行为

- 运行时 overlay `deploy/runtime/platform-runtime.patch.yml` 为 `workspace-controller` 配置 `personalWorkspacePath` 与 `managedProjectsRoot`；process/container 后端把这两个目录作为本用户空间内的固定路径注入（`workspaces/default` 与 `workspaces/projects`）。
- `workspace.ensurePersonal()` 解析固定个人目录；首个请求创建并登记，已有项目或历史时仍复用同一记录，`defaultWorkspaceId` 指向被删除的登记时补建。投影带 `personal: true`，不当作项目展示。
- `workspace.createManaged({ title, requestId })` 只接受显示名：目录名由 Host 生成 `project-<uuid>`，请求键在任何目录写入前持久化；同键重试返回同一项目，同键异标题为 `workspace/request-conflict`，重名项目为 `workspace/name-conflict`。
- 托管模式下 `workspace.create({ path })` 被 `workspace/managed-only` 拒绝；个人版模式保持原有路径选择。
- 首页「新对话」在托管模式解析个人工作区后打开；项目页传入项目 ID，切换页面不改变已打开会话的归属。

### 3.2 代码与测试

| 位置 | 变更 |
|---|---|
| `packages/workspace/workspace/src/spec.ts` | domain 版本 4（兼容 1–3），新增 `managedRequests` |
| `packages/workspace/workspace/src/index.ts` | `ensurePersonal`、`createManaged`、`defaultWorkspaceId`、冲突错误 |
| `packages/api/workspace-controller/src/index.ts` | `capabilities`、`ensurePersonal`、`createManaged` Remote；托管模式配置校验与 `create` 限制 |
| `packages/api/workspace-controller/src/client/{model,service}.ts` | 客户端类型化调用与 `personal` 投影 |
| `packages/client/ui-workspace/src/client/navigation.ts` | 启动恢复与无显式目标的新对话都落到个人工作区 |
| `packages/client/ui-workspace/src/client/rows/NewProjectDialog.tsx` | 仅输入项目名的创建对话框，一次打开复用同一请求键 |
| `packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx` | 托管模式＋按钮打开项目对话框，不再打开目录流程 |

测试：`pnpm exec vitest run packages/workspace/workspace/tests/workspace.spec.ts packages/api/workspace-controller packages/client/ui-workspace`。工作区包 91 个用例通过；3 个既有符号链接用例在本机因 Windows 无创建符号链接权限而失败（与本次改动无关），其余全部通过。控制器 host、project-context 与 ui-workspace 用例全部通过，含新增的托管创建、导航与项目资料用例。

## 4 项目上下文与项目资料（S5、S6）

- 已有 `project-context` 注入按执行目录解析项目指令并记录 revision；本轮在同一记录里追加项目资料清单（相对工作目录的路径与文件 ID），不改变消息来源种类。
- `workspace.projectFiles`、`workspace.addProjectFile`、`workspace.readProjectFile` 把显式项目资料存到 `<workspace>/.dsh-project-files/<fileId>/`；每个版本一个目录，`meta.json` 最后写入，未完成的上传不会出现在列表里。同名再添加产生新版本，旧版本字节保留。单个文件上限 4 MiB。
- 项目资料与 Session 附件相互独立：`workspace.projectFiles` 不读取任何 Session，附件链路未改动。

测试：控制器 host 用例覆盖空列表、同名版本、读取内容、路径穿越/非法内容/超限/未知版本；`project-context.host.spec.ts` 覆盖资料以相对路径进入模型可见记录。

## 5 尚未完成（下一轮输入）

1. 浏览器级验收：用两个浏览器上下文登录 A/B，验证首页首问、项目内多会话、切项目、项目资料面板与刷新/重启恢复；本轮只有服务层与组件级证据。
2. 项目资料面板：后端与管理面已可用，`ui-sidebar-files` 中的项目资料视图尚未接线。
3. S6-02/S6-03 的真实模型回答与结果下载，需要 `DEEPSEEK_API_KEY` 或目标模型服务。
4. S8 迁移/备份/回滚演练：使用隔离副本跑 `admin migrate-home`、`backup.sh`/`restore.sh`/`rollback.sh`，并对账。
5. 本机 `pnpm run build:web` 的默认（esbuild 压缩）路径因 Windows 临时文件删除 `Access is denied` 失败；本轮用临时 `target: esnext`、关闭压缩完成一次本地构建以运行 e2e，构建配置已恢复，正式发布需在正常环境重跑默认构建。
