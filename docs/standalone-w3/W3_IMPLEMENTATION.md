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

## 5 项目资料面板

`ui-workspace` 在托管运行时的 Workspace 行菜单中增加「项目资料」：对话框按 Workspace ID 列出资料版本，可从本机添加文件（4 MiB 上限、base64 经 Remote 传输），可下载某个版本。添加成功后新版本立即出现在列表顶部；同一项目不同会话看到同一列表，Session 附件不出现在这里。托管个人工作区固定显示为「个人对话」，不以存储的 `default-workspace` 标题混入项目。

浏览器验收（`docs/standalone-w3/evidence/w3-browser/`）在本地平台实例上进行：进程后端为每个身份启动真实 `dsh web`，W3 由脚本 Provider 提供，模型指向 `llm-mock-server`（仅测试用）。测试脚本：两个独立浏览器上下文，A 发送「请回复收到」得到「收到」，仅输入名称创建「项目一」「项目二」，分别为两个项目添加 `说明.txt`；B 登录后看不到 A 的项目，创建自己的同名「项目一」，其项目资料列表为空；A 刷新后项目与资料仍在；通过网关 RPC 读取两个项目的资料内容分别为「蓝色」与「绿色」，且 A/B 的 workspaceId 不同。结果与截图见 [result.log](evidence/w3-browser/result.log)、`a-01-home.png`、`a-02-first-answer.png`、`a-05-project-files.png`、`b-02-same-name-project.png`。

浏览器启动时暴露了检出中若干客户端构建产物陈旧的问题：`ui-primitives` 与 `api-remotes` 的 `lib/` 早于当前源码，导致 `useHoverMarquee` 缺失、`workspace.capabilities` 未进入远端命名空间；重新 `tsdown` 这两个包并重建 `apps/web/dist` 后正常。默认 `pnpm run build:web` 在本机仍因 esbuild 临时文件删除 `Access is denied` 失败，本轮用临时 `target: esnext`、关闭压缩完成构建，配置已恢复；正式发布需在正常环境重跑默认构建。

## 6 迁移、备份与回滚演练（S8）

演练在隔离的本地进程后端实例上进行，数据目录与用户空间都在 `.w3/s8-platform-data`，不接触生产路径。脚本 `w3-s8-rehearsal.ts` 完成：A/B 各建同名项目、A 的项目加 `说明.txt`、A 建会话 → 停止并整体复制数据目录作为备份点 → 重启后新增「回滚后应当消失」→ 停止并恢复备份 → 重启并复核。结果：

| 检查 | 结果 |
|---|---|
| 恢复后 A 的项目 | `回滚项目一` 保留，`回滚后应当消失` 不存在 |
| 恢复后项目资料 | 名称 `说明.txt`，内容 `蓝色\n` |
| 恢复后会话 | 会话 ID 保留且仍为 blank |
| A/B 归属 | 两个身份都回到原 `user_id`，B 只看到自己的同名项目，资料列表为空 |
| 备份点 | `backup-point.json` 记录时间与目录 |

`admin migrate-home` 在同一副本上以 dry-run 与 `--confirm` 各执行一次：dry-run 后目标 `dsh-home` 没有迁移文件；`--confirm` 后只有 `w3-a` 的 `dsh-home/legacy-marker-b.txt` 出现，另一用户空间为 0 个，源目录仍在，manifest 写入 `<dataDir>/migrations/`。演练只覆盖 home 文件归属，未覆盖旧 `header.cwd` 绝对路径与缺失路径清单。

证据：[result.log](evidence/w3-s8/result.log)、[result.json](evidence/w3-s8/result.json)、[backup-point.json](evidence/w3-s8/backup-point.json)、[migrate-home.log](evidence/w3-s8/migrate-home.log)。部署与回滚步骤已更新到 [DEPLOYMENT.md](DEPLOYMENT.md) §5 与 [ROLLBACK.md](ROLLBACK.md) §4。

## 7 S4、S5、S7 补充验证

- S4-03：控制器 host 用例覆盖目录创建失败（托管根下的 `projects` 被文件占用）、注册写入失败（注入 `putRecord` 失败）和同请求键响应丢失重试；三组都只留下一个项目，已有内容保留。
- S4-04：托管项目改名后 `workspaceId` 不变，项目资料仍可列出；项目没有独立 URL，聊天与文件按 Workspace/Session ID 访问。
- S5-01：浏览器在「S5项目一」新建两条会话、在「S5项目二」新建一条，分别发送提示；三个提示各落入自己的会话存储，续聊只追加打开的会话。会话分组计数 2/1，证据见 [s5-sessions.json](evidence/w3-browser/s5-sessions.json) 与 [s5-project-sessions.png](evidence/w3-browser/s5-project-sessions.png)。
- S7-01：同一浏览器上下文 A 注销后 B 登录，页面没有 A 的项目标题、未发送草稿、项目文件或会话搜索结果，同一查询显示「无匹配会话」；证据见 [s7-switch.json](evidence/w3-browser/s7-switch.json) 与 [s7-after-switch.png](evidence/w3-browser/s7-after-switch.png)。
- S1-03：`runtime.manager.spec.ts` 覆盖空闲 Runtime 停止并保留数据、下次访问以新 generation 启动，以及失败状态只经显式重试恢复（模拟后端单测）。
- S2-02/S2-04：workspace 注册表覆盖已有项目、仅有历史、默认登记被移除三种旧数据状态；个人目录被文件占用时失败、清理后重试成功；并发准备只产生一个个人工作区。
- S5-02/S5-04：两个项目分别注入自己的指令与 revision，另一项目指令不出现；Session 已创建但 attach 失败后用返回的 sessionId 重试成功，只有一个 Session。
- S6-04：中断的添加目录（无 meta）不出现在资料列表；随后同名添加成为完整版本，旧目录保持隐藏。
- S5-05：Session 的显示归属与执行 cwd 分离（`sessionProjectIds` 移动不修改会话日志），project-context 按真实目录解析；平台 UI 不提供跨项目移动操作。
- S6-01：浏览器第一条会话显示聊天附件「说明.txt」，同项目第二条会话不显示该附件；项目资料「项目资料.txt」独立存在并可列出。证据见 [s6-attachments.json](evidence/w3-browser/s6-attachments.json) 与 [s6-second-session.png](evidence/w3-browser/s6-second-session.png)。
- S5-03：浏览器用慢速测试模型在项目 A 发起流式回答，切到项目 B 并选中 B 会话后，B 的主对话区为空（显示「探索未至之境」），没有 A 的片段或提问；返回 A 后完整回答仍在，刷新后仍在。侧栏保留 A 的会话标题是正常导航信息。第一版脚本误把侧栏标题当作对话内容而判 FAIL，按 `mainPanel` 区域复测后改为 PASS。证据见 [s5-streaming.json](evidence/w3-browser/s5-streaming.json) 与 [s5-streaming-b.png](evidence/w3-browser/s5-streaming-b.png)。
- S7-04：独立 `DSH_HOME` 启动个人版 `dsh web`（测试模型）：首页、工作区入口、首问「收到」正常；刷新后 Session 行仍在并可重新打开完整回答；平台模式仍只需项目名。原生目录选择对话框无法在无桌面自动化中完成，只验证入口存在。证据见 [s7-personal.json](evidence/w3-browser/s7-personal.json)。
- S7-03：平台隔离探针让 A 的脚本模型调用后台 shell 工具注册真实 Job；A 的 `job/list` 含该 Job，B 的列表不含，B 按 id kill 被拒，A 可 kill 自己的 Job，共 11 条断言。证据见 [result.log](evidence/job-isolation/result.log) 与 [result.json](evidence/job-isolation/result.json)。

## 8 剩余外部条件

以下验收项需要本机没有的现场条件，按开发包规则记 BLOCKED，解除步骤见 [W3_DELIVERY.md](W3_DELIVERY.md)：

- 真实 W3 租户与回调（S1-05）；
- 正式模型与凭据边界（S3-01 至 S3-03、S6-02、S6-03）；
- 旧工作目录/缺失路径现场数据（S8-02）；
- 目标机容量与长稳（S8-05）。
