---
description: "W3 personal asset space: sidebar entry, asset list with source/folder/trash views, detail drawer, upload, and the project home's fixed-version Outputs and asset-name search."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-space

English | [中文](README.zh.md)

W3 personal asset space: a persistent sidebar entry, the asset list with source, folder, and trash views, a detail drawer, and a direct upload. Every request goes to the authenticated platform surface `/api/space/v1`; the plugin is disabled outside the W3 platform overlay.

## Summary

The panel is the web management view of one user's archived uploads and finished AI deliveries. It lists assets by current version, filters by name, source, folder, favorites, and trash, previews safe text and images, downloads every version as an attachment, and uploads a local file through the reservation/commit protocol. It also fills the project home's Outputs tab with the fixed-version deliveries of the conversations the Host currently accounts to that project.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The row is registered in [`packages/bundle/web-app/cordis.patch.yml`](../../bundle/web-app/cordis.patch.yml) as `disabled: true` and enabled only by [`deploy/runtime/platform-runtime.patch.yml`](../../../deploy/runtime/platform-runtime.patch.yml). The plugin requires the `slots` and `locale` services and the platform identity session; it renders nothing useful when `/api/space/v1/capabilities` reports `enabled: false`.

<a id="surfaces"></a>
### Surfaces

- `sidebar.panellist` row `space`, order 5, opens the keyed `main` panel.
- `main` key `space`: the asset list, folder chips, search, upload, and detail drawer.
- `w3.project.outputs` root-scoped single seat: the project home's Outputs tab, listing that project's fixed-version deliveries newest first with cursor paging, fixed-version download, source-message locate, and reuse into a new project conversation.
- `w3AssetSearch` Cordis service: the personal-asset name provider for the V2 unified search dialog. `search(query, limit, signal)` returns ready asset names or an unavailable marker when the capability is off; `openAsset(assetId, versionId)` selects the Space panel and opens that fixed version's detail drawer.

<a id="pages-and-state"></a>
### Pages and state

The page owns only view state: active tab, search text, folder selection, detail selection, preview, and upload progress. The project outputs tab owns its loaded rows, continuation cursor, and per-row reuse/locate status; it reads pages from the platform project listing and never receives a host path or an owner id. The asset-search provider requests one page of ready assets for a non-empty name query and reads capabilities first, so a disabled asset space is reported as unavailable instead of as an empty result. Capabilities, folders, assets, and previews arrive through the injected face.

<a id="model-experience"></a>
## Model Experience

None, as this plugin only reads and writes the platform asset API and adds no tool, prompt text, or model-visible input.

#### KV Cache effect

None; no model request content changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Only Simplified Chinese and English dictionaries are registered; other locales fall back to English until translations land.
- The list loads one page and does not yet append the next cursor; pagination arrives with the batch-selection work.
- Folder creation is single-level from the current folder; moving folders from the panel is deferred.
- The detail drawer previews text and images only; PDF and archives stay download-only by design.
- The project outputs tab relies on `GET /api/space/v1/projects/{workspaceId}/outputs`; locating an output opens its source conversation and highlights the Turn's delivery card (the source message for the artifacts), while reuse opens a new project conversation with the fixed version staged as a draft. Revoking an asset through trash updates the project output row to unavailable and removes its download and reuse actions; committed run-input sources remain as prepared references.
- Personal asset-name search has no project filter: `assets({ q, status: 'ready' })` returns the owner's ready assets across sources, so project-scoped search excludes this provider and reads explicit project files instead. The provider returns one asset page and does not page further.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
