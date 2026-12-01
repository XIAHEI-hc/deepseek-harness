---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-01-project-context-project-files

[English](2026-12-01-project-context-project-files.md) | 中文

## 概述

为 project-context 消息来源增加可选的 projectFileIds 列表。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-01-project-context-project-files
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-23-fork-persistence-delta"
    after: "b79150f59ae0f4e82ee356f91ffb50f3328f515d6795dfff148ea21958e3a277"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-23-fork-persistence-delta"
    after: "d9e65890c3fdc65af3ccff7954f71f1cfc1252da806b10c39930d6d5ba5c2695"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-23-fork-persistence-delta"
    after: "cbc8716a10f3609359417e03c0313f4bdd712f40140899af21d6e422097521e1"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-23-fork-persistence-delta"
    after: "561c378437a2f59ffcf0af2ecabe4cc70cc0e0ff0ee581f6fd9f22d0db944d08"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

既有记录仍然有效：早先的 project-context 消息没有该字段，读取方把缺失视为没有列出项目资料。新的写入方记录当轮列出的资料版本 id，重放时可据此识别当轮使用的资料；不认识该字段的读取方仍读取相同的 workspaceId 与 instructionsRevision，并忽略这个额外列表。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/api/workspace-controller/tests/project-context.host.spec.ts：3 项通过；资料用例断言来源携带 projectFileIds，且文本包含相对工作目录的路径。

<a id="dev-note"></a>
## 开发备注

无。
