---
description: "Runtime-side bridge for the W3 asset space: archive presented deliveries and materialize authorized fixed versions as read-only run inputs."
kind: "package-reference"
---

# @deepseek-ai/dsh-api-space-bridge

English | [中文](README.zh.md)

Runtime-side bridge for the W3 asset space. In a platform runtime it listens for `deliverables/presented`, snapshots exactly the declared files, and posts them to `/api/space/internal/deliveries/stage` with the short-lived runtime capability token. Personal builds never load it.

## Summary

The bridge is the trusted half of delivery archival: the platform never scans a workspace, and the runtime never sends a host path. Each presented file is opened once, validated as a regular single-link file, bounded by size, and staged with the event's session, sequence, and index. Replayed events are deduplicated by the platform.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The platform overlay inserts the row with `DSH_SPACE_API_URL` and `DSH_SPACE_CAPABILITY_TOKEN` from the supervisor. When either variable is absent the row is disabled, so a personal or space-disabled runtime boots unchanged.

<a id="surfaces"></a>
### Surfaces

- `ctx.on('session/event')` for `deliverables/presented`.
- Outbound `POST /api/space/internal/deliveries/stage` over the platform gateway.
- `agent/pre-step` for run inputs: fetch the platform run manifest, verify each fixed version's digest and size, and write read-only copies under `.dsh-space-inputs/<alias>/` in the session workspace before prepending the logged `space-inputs` message. Each alias directory is cleared before writing, so a later turn can replace a read-only copy at the same path.

<a id="model-experience"></a>
## Model Experience

### Run inputs

#### What the model sees

When a run manifest authorizes fixed versions, the bridge prepends one logged user message with source `space-inputs`; it names each materialized read-only copy as `.dsh-space-inputs/<alias>/<name>` with its sha256. It adds no tool, prompt section, or other message.

#### Token effect

One user message per turn that has authorized inputs, with one line per materialized version; tokens grow with the number of files and digest text.

#### KV Cache effect

The prepended run-inputs message can change between turns as the authorized versions change, so the request prefix before later conversation content can change; the bridge does not rewrite earlier history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Only formal `deliverables/presented` events are archived; chat attachment receipts and saved answers are separate stages.
- The bridge reports failures through the runtime log and the platform delivery row; the delivery card status and retry button are client work.
- One staging request per file; a large delivery is sequential rather than parallel.
- Run-input materialization shares the workspace-level `.dsh-space-inputs/<alias>/` paths; concurrent Sessions in one project that use the same alias can replace each other's copies, and completed run inputs are not automatically cleared from the workspace.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
