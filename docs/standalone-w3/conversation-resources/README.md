# W3 对话资料（输出 / 来源）

本目录记录开发包 `DSH_W3_Conversation_Resources_DevPack_v1.0` 在本仓库的实施：当前会话的正式发布进入「输出」，上传与已提交引用进入「来源」，草稿单列，全部从现有 W3 身份、资料空间、Session Panel 与磁盘归档派生。

## 范围

- 复用 `services/platform/src/space` 的资料服务、`packages/api/space-bridge` 的受信 Host 桥、`packages/client/ui-space` 的资料空间客户端和 `packages/client/ui-session-panel` 的 dock/overlay。
- 新增会话资料读取与派生投影、`conversation.session.panel.section` 的「输出」「来源」两个分区、固定版本操作、刷新与历史兼容。
- 不重建存储、登录、全局侧栏，不引入跨用户共享，不把模型摘要或工作区扫描作为资料来源。

## 代码布局

| 路径 | 职责 |
|---|---|
| `services/platform/src/space/` | 资料服务：策略、存储、对象、配额、HTTP、归档、迁移、审计 |
| `packages/api/space-bridge/` | 受信 Host 桥：会话附件、正式交付、运行输入、作用域守卫 |
| `packages/client/ui-space/` | 资料空间页面、对话选择器、交付卡片动作，以及本功能的会话资料分区 |
| `packages/client/ui-session-panel/` | dock/overlay、分区注册、排序与折叠 |
| `docs/standalone-w3/conversation-resources/` | 本目录：阶段报告、基线与映射、验收结果与证据 |

## 状态口径

`results/RESULTS.csv` 的 `PASS` 只表示该编号由仓库内真实执行的命令或流程满足。真实 W3 身份、真实模型供应商、生产容器不可用时，对应编号记 `BLOCKED` 并写明缺失条件；脚本化 W3 Provider 与脚本化模型只作为本地开发证据，不写成生产验证。

## 本地命令

```sh
pnpm exec vitest run --config services/platform/vitest.config.ts
pnpm exec tsc -p services/platform/tsconfig.json --noEmit
node --import tsx/esm services/platform/tests/e2e/conversation-resources-probe.ts
```

最后一条启动真实平台网关、真实进程级 DSH Runtime、真实浏览器，只替换 W3 身份 Provider 与模型 Provider；证据写入 `results/evidence/`。若冒烟过程中出现已知的进程运行时 `RUNTIME_EXITED`，探针在发送前等待 `/api/runtime/retry` 恢复并复用同一 prompt 身份。

## 阶段记录

逐阶段报告在 `reports/`；阶段状态见 [PROGRESS.md](PROGRESS.md)，基线事实与源码映射见 [BASELINE.md](BASELINE.md)，验收结果见 [results/RESULTS.csv](results/RESULTS.csv)。
