# W3 多用户网页版 · 交付索引

本文件汇总本轮交付的代码、部署、验收与回滚入口。逐条状态以 [W3_ACCEPTANCE.csv](W3_ACCEPTANCE.csv) 为准，阶段过程见 [W3_IMPLEMENTATION.md](W3_IMPLEMENTATION.md)。

## 1 当前结论

| 项 | 状态 |
|---|---|
| 验收台账 | PASS 29 / BLOCKED 8 / NOT_RUN 0（共 37） |
| 可运行代码 | 已提交到 `master`，工作树干净；`pnpm run test:platform` 与平台 e2e 通过 |
| 部署步骤 | [DEPLOYMENT.md](DEPLOYMENT.md)，含托管工作区路径与备份范围 |
| 回滚说明 | [ROLLBACK.md](ROLLBACK.md)，含恢复点语义与本地隔离副本演练结果 |
| 未完成 | 8 项依赖真实 W3、正式模型、旧路径数据或目标机容量，记 BLOCKED 并给出解除步骤 |

未把 Mock 身份、脚本模型或本地副本结果当作真实 W3/生产验收通过。

## 2 代码交付

| 提交 | 内容 |
|---|---|
| `1c8dc267f7` | workspace domain v4、`ensurePersonal`、`createManaged`、项目资料存储、workspace-controller Remote/客户端、平台 overlay 与运行时环境注入 |
| `52d450eae6` | 客户端能力探测、名称创建项目对话框、导航到个人工作区 |
| `eaa1f479f9` | 项目资料对话框、个人对话标签、同步配置缺失时的默认值 |
| `1fd715cee3`、`e3398fd7d2` | 测试：创建故障恢复、改名连续性、个人准备、项目指令、attach 重试、中断资料 |
| `f316b8a276`、`a7e0435d4a`、`c4996edc4c` 等 | 验收台账、部署/回滚说明与浏览器/备份证据 |

功能落点：

- **身份与空间**：沿用 `services/platform/src/identity/`、`gateway/`、`runtime/`；每用户一个 Runtime 与独立空间，平台 overlay 见 `deploy/runtime/platform-runtime.patch.yml`。
- **个人工作区与项目**：`packages/workspace/workspace/src/index.ts`（`ensurePersonal`、`createManaged`）、`packages/api/workspace-controller/src/index.ts`（`capabilities`、`ensurePersonal`、`createManaged`、`projectFiles`、`addProjectFile`、`readProjectFile`）。
- **项目资料与上下文**：`packages/api/workspace-controller/src/project-files.ts`、`project-context.ts`；存储为每个版本一个目录，`meta.json` 最后写入，上限 4 MiB。
- **客户端**：`packages/client/ui-workspace/src/client/navigation.ts`、`rows/NewProjectDialog.tsx`、`rows/ProjectFilesDialog.tsx`、`rows/WorkspaceBrowser.tsx`；托管个人工作区显示为「个人对话」。
- **平台模式约束**：托管运行时拒绝 `workspace.create({path})`；项目目录由 Host 在用户空间 `workspaces/projects/project-<uuid>` 分配。

## 3 部署

按 [DEPLOYMENT.md](DEPLOYMENT.md) 执行：准备 `.env`（真实 W3/域名/密钥/镜像 digest）→ `deploy/scripts/install.sh --version <v> --env-file <prod.env>` → `/health` 与 `/login` 冒烟。关键数据：

- 身份库与运行时注册表、Gateway 密钥在 `/srv/dsh/management`；
- 用户空间在 `/srv/dsh/spaces/<space_key>`；
- 个人目录 `workspaces/default`，项目目录 `workspaces/projects/project-<uuid>`，项目资料在其下 `.dsh-project-files/`；
- 备份/恢复必须同时覆盖 management 与整个 spaces 根。

本地开发：`pnpm run start:platform`（平台）、`pnpm run start:web`（个人版）；平台模式需要 `DSH_GATEWAY_PUBLIC_URL`、`DSH_INTERNAL_API_KEY`、`DSH_PLATFORM_SPACE_KEY_SECRET`。

## 4 验收与证据

- 台账：[W3_ACCEPTANCE.csv](W3_ACCEPTANCE.csv)（PASS/BLOCKED/NOT_RUN 与逐条证据）。
- 阶段记录与命令：[W3_IMPLEMENTATION.md](W3_IMPLEMENTATION.md)。
- 平台/身份回归：`pnpm run test:platform`（283 通过、4 跳过）、`pnpm run test:platform:e2e`（7/7）。
- 浏览器证据：`evidence/w3-browser/`（首问、项目创建、项目资料、同名项目隔离、附件隔离、流式切换、切号、个人版）。
- 后台 Job 隔离：`evidence/job-isolation/`（11 条断言，A 注册 Job、B 不可见且不可 kill）。
- 备份/恢复/迁移证据：`evidence/w3-s8/`。

## 5 回滚

按 [ROLLBACK.md](ROLLBACK.md)：`rollback.sh <backup-label>` 恢复 management 与全部用户空间；恢复后校验同一 W3 subject 的 user_id 与 `space_key` 不变，项目、资料与会话回到备份时刻。2026-12-01 的隔离副本演练验证：备份前的项目/资料/会话保留原 ID，备份后新增项目消失，A/B 归属不变（[evidence/w3-s8/result.log](evidence/w3-s8/result.log)）。

## 6 剩余项与外部条件

| 用例 | 状态 | 缺失条件 |
|---|---|---|
| S1-05 | BLOCKED | 真实 W3 租户、回调白名单与两个授权账号 |
| S3-01–S3-03 | BLOCKED | 正式模型服务与供应商凭据 |
| S6-02、S6-03 | BLOCKED | 真实模型逐字读取项目资料并生成回执 |
| S8-02 | BLOCKED | 旧工作目录、缺失旧路径与同名文件的现场数据 |
| S8-05 | BLOCKED | 目标机资源、预期在线人数与长稳观察窗口 |
