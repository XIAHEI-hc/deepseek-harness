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
| S00 | 基线核对完成；双身份与真实 W3 启动 BLOCKED | 未开始 | [S00.md](reports/S00.md) |
| S01 | 策略与隔离参数完成；真实容器检查 BLOCKED | 未开始 | [S01.md](reports/S01.md) |
| S02 | 已完成并通过本地证据 | 不需要 | [S02.md](reports/S02.md) |
| S03 | 真实 Mock 浏览器完成入口/切号/筛选分页/两级目录/收藏/预览/失败态/axe | 面板/API/组件测试完成 | [S03.md](reports/S03.md) |
| S04 | 草稿选择、失效拒绝、聊天附件复用、运行输入物化完成；模型读取受容器阻塞 | 选择器已注册 | — |
| S05 | 归档器、内部能力、Runtime 桥、卡片状态/重试、返回来源与新对话动作完成；真实模型录像待补 | 未开始 | [S05.md](reports/S05.md) |
| S06 | 项目绑定、固定版本、回答快照完成；不一致检查未实现 | 项目页未接入 | [S06.md](reports/S06.md) |
| S07 | 服务端与影响提示完成；缺浏览器录像 | 未开始 | [S07.md](reports/S07.md) |
| S08 | 服务层完成；管理命令未接入 | — | [S08.md](reports/S08.md) |
| S09 | 真实 W3/容器/模型/性能检查 BLOCKED | — | — |

真实 W3 身份、真实容器与真实模型未接入时，相关编号只记录本地或模拟证据，状态保持 TODO 或 BLOCKED。
