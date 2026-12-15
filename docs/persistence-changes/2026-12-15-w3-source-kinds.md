---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-w3-source-kinds

English | [中文](2026-12-15-w3-source-kinds.zh.md)

## Summary

Acknowledges additive message-source kinds for W3 run inputs and the current inbox and message sources: space inputs, plugin references, todo reminders, and IM attribution. The persisted message-source unions gain optional variants only; existing fields and variants remain unchanged.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Additive only: existing source kinds, fields, and event envelopes are unchanged. Older readers that do not know an added kind keep the message content and ignore the attribution; new readers decode every existing kind exactly as before. The added kinds identify messages already represented by these roots, so the Session format version stays the same. No reader is required to interpret a new kind to preserve or replay the message.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/api/space-bridge/tests/run-inputs.spec.ts (4 passed); pnpm run verify-persistence-catalog; pnpm run verify-persistence-formats; pnpm run test:platform (496 passed, 5 skipped); pnpm run typecheck; pnpm run build (10 passed).

<a id="dev-note"></a>
## Dev Note

None.
