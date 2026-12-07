# @deepseek-ai/dsh-api-space-bridge

Runtime-side bridge for the W3 asset space. In a platform runtime it listens for `deliverables/presented`, snapshots exactly the declared files, and posts them to `/api/space/internal/deliveries/stage` with the short-lived runtime capability token. Personal builds never load it.

## Summary

The bridge is the trusted half of delivery archival: the platform never scans a workspace, and the runtime never sends a host path. Each presented file is opened once, validated as a regular single-link file, bounded by size, and staged with the event's session, sequence, and index. Replayed events are deduplicated by the platform.

## Use this package

The platform overlay inserts the row with `DSH_SPACE_API_URL` and `DSH_SPACE_CAPABILITY_TOKEN` from the supervisor. When either variable is absent the row is disabled, so a personal or space-disabled runtime boots unchanged.

### Surfaces

- `ctx.on('session/event')` for `deliverables/presented`.
- Outbound `POST /api/space/internal/deliveries/stage` over the platform gateway.

## Model Experience

None, as this bridge only reads already-declared delivery files and posts them to the platform; it registers no tool, prompt section, or session event.

#### KV Cache effect

None; no model request content changes.

## Known Limitations and Deferred Work

- Only formal `deliverables/presented` events are archived; chat attachment receipts and saved answers are separate stages.
- The bridge reports failures through the runtime log and the platform delivery row; the delivery card status and retry button are client work.
- One staging request per file; a large delivery is sequential rather than parallel.
