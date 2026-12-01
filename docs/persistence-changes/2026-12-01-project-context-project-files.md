---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-01-project-context-project-files

English | [中文](2026-12-01-project-context-project-files.zh.md)

## Summary

Adds an optional projectFileIds list to the project-context message source.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid: the field is absent on every earlier project-context message and readers treat absence as no listed project material. New producers write the ids of the versions they listed, so a replay can identify the material a turn ran with; a reader that does not know the field still reads the same workspaceId and instructionsRevision and ignores the extra list.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/api/workspace-controller/tests/project-context.host.spec.ts: 3 tests passed; the material test asserts the stored source carries projectFileIds and the rendered text carries the workspace-relative path.

<a id="dev-note"></a>
## Dev Note

None.
