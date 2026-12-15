---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-w3-source-kinds

[English](2026-12-15-w3-source-kinds.md) | 中文

## 概述

确认 W3 运行输入及当前收件箱与消息来源的增量 source kind：资料空间输入、插件引用、待办提醒与 IM 归属。持久化消息来源联合只增加可选变体；已有字段与变体保持不变。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-w3-source-kinds
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-01-project-context-project-files"
    after: "17091c1e5902a70125328f0e21227b039dc318811f12e86dd3869202a7132f04"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-01-project-context-project-files"
    after: "8453a17af1ceb7614509c4c50183f69b079d1bca7d9cb7ae58b5d3b793c14fa8"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-01-project-context-project-files"
    after: "e0b3fefdd67f5621ed3fd29b6d68d9e7fe53675b665f638422f85f039f2d7325"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-01-project-context-project-files"
    after: "ba3c106e57ef3547f3e60825db44d5f7c34a1c36849ed11a7198ee3e8a0e73eb"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

仅做增量新增：已有 source kind、字段与事件信封不变。不认识新增 kind 的旧读取方保留消息内容并忽略归属信息；新读取方按原样解码所有已有 kind。新增 kind 标识这些根已经承载的消息，因此 Session 格式版本保持不变。任何读取方都不需要解释新 kind 才能保留或回放消息。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/api/space-bridge/tests/run-inputs.spec.ts（4 个通过）；pnpm run verify-persistence-catalog；pnpm run verify-persistence-formats；pnpm run test:platform（496 通过，5 跳过）；pnpm run typecheck；pnpm run build（10 项通过）。

<a id="dev-note"></a>
## 开发备注

无。
