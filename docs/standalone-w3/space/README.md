# W3 资料空间

本目录是开发包 `DSH_W3_Space_DevPack_v1.0` 在 `feat/w3-space` 分支的实施记录：代码入口、逐阶段证据、验收结果与交接说明。开发包原始文件不进入仓库，验收表以 `results/RESULTS.csv` 为准。

## 范围

个人资料空间覆盖 S00–S09：上传与入库、跨对话选择、正式交付归档、项目固定版本、版本与回收站、审计、旧数据迁移。共享空间（S10）只在独立开关与额外授权下启用，当前不加载。

## 状态口径

`results/RESULTS.csv` 的 `PASS` 只表示该编号的通过标准已由仓库内真实执行的命令或流程满足，证据文件保存命令输出、请求响应或截图的脱敏副本。真实 W3 身份、真实容器或真实模型不可用时，对应编号记 `BLOCKED` 并写明缺失条件；本地模拟只作为开发证据，不写成生产通过。

## 代码布局

| 路径 | 职责 |
|---|---|
| `services/platform/src/space/` | 资料服务：策略、存储、对象、配额、HTTP、归档、生命周期、审计、迁移 |
| `packages/client/ui-space/` | 资料空间面板、详情抽屉与对话选择器 |
| `packages/api/space-bridge/` | 受信 Host 桥：会话/项目归属解析、运行输入清单、归档事件 |
| `deploy/` | 配置示例、隔离器校验与浏览器流程 |
| `docs/standalone-w3/space/` | 本目录：阶段报告、迁移对账、升级回退与证据 |

## 本地命令

```sh
python docs/standalone-w3/space/tools/source-baseline.py .w3devpack/W3_Space .
python .w3devpack/W3_Space/tools/check.py source .
pnpm exec vitest run --config services/platform/vitest.config.ts
pnpm exec tsc -p services/platform/tsconfig.json --noEmit
```

`source-baseline.py` 比较 51 个基线文件的 git blob 与开发包记录；工作树只有换行差异时输出 `OK-WITH-EOL`，提交内容不变。

## 阶段记录

逐阶段报告在 `reports/`，每份包含提交 SHA、变更文件、实际命令与结果、证据路径和回退点。设计说明见 [DESIGN.md](DESIGN.md)，验收结果见 [results/RESULTS.csv](results/RESULTS.csv)。

| 阶段 | 服务端 | 网页端 | 报告 |
|---|---|---|---|
| S00 | 基线与恢复演练完成；真实 W3 双身份 BLOCKED | 切号隔离以 Mock 身份验证 | [S00.md](reports/S00.md) |
| S01 | 策略与隔离参数完成；真实任务容器 inspect 完成；入口探针/撤权 BLOCKED | 不涉及 | [S01.md](reports/S01.md) |
| S02 | SQLite/PostgreSQL 存储、配额、版本完成 | 不涉及 | [S02.md](reports/S02.md) |
| S03 | 真实 Mock 浏览器完成入口/切号/筛选分页/两级目录/收藏/预览/失败态/axe | 面板、详情、选择器完成 | [S03.md](reports/S03.md) |
| S04 | 草稿选择、失效拒绝、聊天附件复用、运行输入物化、来源归档同步完成 | 选择器与输入框动作完成 | [S04.md](reports/S04.md) |
| S05 | 归档器、内部能力、Runtime 桥、卡片状态/重试、返回来源与新对话完成 | 交付卡动作完成；真实模型录像待补 | [S05.md](reports/S05.md) |
| S06 | 项目绑定、固定版本、回答快照、目录一致性守卫完成 | 面板删除影响已接入；项目页未接入 | [S06.md](reports/S06.md) |
| S07 | 影响预检/回收站/审计完成 | 真实浏览器删除流程录像完成 | [S07.md](reports/S07.md) |
| S08 | 旧数据扫描/映射/校验/回退服务完成 | 管理子命令未接入 `main.ts` | [S08.md](reports/S08.md) |
| S09 | 真实容器/PostgreSQL gate、性能、发布演练完成；真实 W3 与告警 BLOCKED | 不涉及 | [S09.md](reports/S09.md) |

当前 `results/RESULTS.csv`：**44 PASS、6 BLOCKED、4 TODO**。逐条状态以该表为准。

## 交接文档

- [BASELINE.md](BASELINE.md)：六个基线文件的差异、真实符号与新增/既有接口划分。
- [UPGRADE.md](UPGRADE.md)：数据布局、配置、升级、关闭开关、回退、队列与完整性处置。
- [RISKS.md](RISKS.md)：代码完成/模拟/真实环境/上线口径与遗留风险。
- [DESIGN.md](DESIGN.md)：模块边界与数据流。
- [BLOCKERS.md](BLOCKERS.md)：外部依赖缺失清单。
