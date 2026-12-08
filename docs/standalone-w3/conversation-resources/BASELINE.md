# 基线与源码映射

## 1. 基线事实

| 项 | 值 |
|---|---|
| 仓库 | `D:\Vibe_coding\deepseek-harness` |
| 目标 SHA | `efd890cbf43d6efe716620343b724cbf7a799a04`（`master`，与开发包一致） |
| 工作分支 | `feat/w3-conversation-resources` |
| 基线工作树 | 干净（`git status --short` 无输出） |
| 回滚点 | 基线提交 `efd890cbf4`；抛弃分支即可回到基线，本阶段无数据迁移 |
| 环境 | Windows 11；Node v24.21.0；pnpm 11.28.5；平台测试在 48 个 spec / 442 用例上 exit 0 |
| 文档入口 | `docs/standalone-w3/space/`（既有资料空间实施记录）、`deploy/runtime/platform-runtime.patch.yml`（W3 overlay） |

Node v24.21.0 低于根 `engines` 的 `^24.22.3`，但 `pnpm exec vitest` 与 `node --import tsx/esm` 均正常执行；记为环境风险，不修改引擎声明。

## 2. 基线与测试命令

```sh
pnpm exec vitest run --config services/platform/vitest.config.ts   # 48 files / 442 tests passed, 5 skipped, exit 0
pnpm exec tsc -p services/platform/tsconfig.json --noEmit          # exit 0
node --import tsx/esm services/platform/tests/e2e/conversation-resources-probe.ts  # 31 assertions PASS, exit 0
```

证据：`results/evidence/S00-platform-tests.log`、`S00-typecheck.log`、`S00-probe.log`、`s00-probe.json`。

## 3. 实际源码映射

开发包 `docs/02_REPO_BASELINE.md` 的路径全部存在，实际职责与包内描述一致；下列差异按本地源码记录。

| 开发包建议路径 | 本地实际 | 结论 |
|---|---|---|
| `services/platform/src/space/http.ts` | 存在，`SpaceHttp` 处理 `/api/space/v1` 与 `/api/space/internal/*` | 新增 `sessions/{id}/resources` 路由 |
| `services/platform/src/space/service.ts` | 存在，`SpaceService` 含 selections、bindings、runs、stage | 新增只读聚合与受信 scope |
| `services/platform/src/space/store.ts` | 存在，`SpaceStore` 覆盖 assets/versions/origins/outbox/bindings/runs/selections | 新增固定版本 join 与会话资源查询 |
| `services/platform/src/space/types.ts` | 存在，`SpaceAssetView`/`SpaceOriginView`/`SpaceBindingView`/`SpaceSource` | 新增资源 DTO |
| `services/platform/src/space/migrations.ts` | 存在，`SPACE_SCHEMA_VERSION = 5`，表 `space_origins/space_outbox/space_bindings/space_runs/space_run_inputs/space_selections` | 仅在需要时追加迁移与索引 |
| `services/platform/src/space/policy.ts` | 存在 `SpacePolicy` + `SpaceScopeResolver`，但 `app.ts` 的 `openSpaceService` 未传 resolver | **S01 必须补齐受信 scope** |
| `packages/api/space-bridge/src/index.ts` | 存在，监听 `session/event`：`user/message` 文件、`deliverables/presented` | 复用同一归档监听 |
| `packages/api/space-bridge/src/archive.ts` / `chat.ts` | 存在，受信事件坐标 + capability 上传 | 复用 |
| `packages/api/space-bridge/src/run-inputs.ts` | 存在，`agent/pre-step` 拉取 manifest 并物化 `.dsh-space-inputs/` | 复用，prepared 不等于 read |
| `packages/api/space-bridge/src/source-sync.ts` | 存在，通知 `sessions/{id}/deleted|restored` | 复用 |
| `packages/client/ui-space/src/client/index.ts` | 存在，注册 `sidebar.panellist`、`main`、`conversation.input.left`、`deliverables.file.actions` | 新增 `conversation.session.panel.section` 两个分区 |
| `packages/client/ui-space/src/client/api.ts` | 存在，capabilities/assets/upload/preview/download/selection | 新增 resources 读取 |
| `packages/client/ui-space/src/client/ComposerSpacePicker.tsx` | 存在，草稿选择/提交/撤销 | 来源 + 复用 |
| `packages/client/ui-space/src/client/DeliverySpaceAction.tsx` | 存在，归档状态/下载/返回来源会话 | 补精确定位语义 |
| `packages/client/ui-space/src/client/locales.ts` | 存在 | 加中英文条目 |
| `packages/client/ui-session-panel/src/client/sections.ts` | 存在，槽名确认为 `conversation.session.panel.section`，Environment 固定第一，分区顺序存 localStorage | 在 ui-space 注册两个分区，不新增全局右栏 |
| `packages/client/ui-session-panel/src/client/slots.ts` | 存在，分区条目有 `label`、`order`、标题动作槽（只读说明） | “+”先放分区内容内部，S06 再评估兼容扩展 |
| `packages/client/ui-deliverables/src/client/turn-deliverables.ts` | 存在，`presentedForClosing` 按 path 去重，仅适合同一回合 UI | 会话投影不复用该去重 |
| `services/platform/tests/` | 存在 50 个 spec，含 `space.http/policy/outbox/lifecycle/selections/project/postgres` | 新测试沿用 `vitest.config.ts` |
| `deploy/runtime/platform-runtime.patch.yml` | 存在，启用 `space-bridge`（`DSH_SPACE_API_URL`/`DSH_SPACE_CAPABILITY_TOKEN`）与 `ui-space` | 功能开关沿用既有配置 |
| `deploy/tests/installed-stack-w3-ab.mjs`、`deploy/scripts/verify-installed-stack-w3-ab.sh` | 存在，依赖真实 Docker 安装栈 | 本地进程后端探针是 S00 基线；安装栈验收留给 S09 |

开发包建议新增的 `session-resources.ts`、`SessionOutputs.tsx`、`SessionSources.tsx` 等文件尚未创建，按上表在 S02/S03 创建。

## 4. 基线发现的关键事实与缺口

1. **浏览器侧受信 scope 未接线。** `createPlatformApp` 调用 `openSpaceService` 时没有传 `scopeResolver`，因此 `SpacePolicy.session/project` 在浏览器路径上抛 `isolation-unavailable`（503）。现有 UI 只用到不需要浏览器 scope 的 selections 与 capability 内部接口。S01 必须为 `GET /sessions/{id}/resources` 提供可从认证会话验证 owner/session 的受信来源，并顺带修复相邻的 bind/revoke 路径；不得仅信任浏览器传入的 sessionId。
2. **归档事件坐标的稳定键。** `deliveryEventKey = sha256(owner|session|seq|itemIndex)[:32]`，`space_outbox` 以 `(owner_id, event_key)` 为主键，`source` 区分 chat/delivery。同一事件重放不新增行；同名不同发布事件因 seq 不同而独立。
3. **固定版本。** 下载/预览按 `versionId` 读取，`space_assets.current_version_id` 只是最新指针；查询历史必须 join `space_versions`，不能看 current 指针。
4. **草稿与已提交分离。** `space_selections` 有未消费草稿；`createRunManifest` 在运行准备时把草稿转为 `space_bindings` 并消费草稿。草稿不计来源，run manifest 的 `grant_reasons` 可区分 project / session-selection / run-input，但仍不等于“已读取”。
5. **会话面板分区。** 分区条目由 `conversation.session.panel.section` 注册，Environment 固定第一，标题动作槽当前不是可点击控制；`+` 应先在分区内容内实现。
6. **进程运行时不稳定。** 真实探针在首个模型回合出现 `RUNTIME_EXITED`，`/api/runtime/retry` 后 generation 2 恢复并完成全部断言；该现象与既有 `docs/standalone-w3/space/RISKS.md` 第 4 条一致，S04/S08 继续观察并记录。
7. **证据路径。** 本项目证据提交在 `docs/standalone-w3/conversation-resources/results/`；开发包原件保存在忽略目录 `.w3devpack/resources/devpack/`，不进入仓库。
