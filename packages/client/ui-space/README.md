# @deepseek-ai/dsh-client-ui-space

W3 personal asset space: a persistent sidebar entry, the asset list with source, folder, and trash views, a detail drawer, and a direct upload. Every request goes to the authenticated platform surface `/api/space/v1`; the plugin is disabled outside the W3 platform overlay.

## Summary

The panel is the web management view of one user's archived uploads and finished AI deliveries. It lists assets by current version, filters by name, source, folder, favorites, and trash, previews safe text and images, downloads every version as an attachment, and uploads a local file through the reservation/commit protocol.

## Use this package

The row is registered in [`packages/bundle/web-app/cordis.patch.yml`](../../bundle/web-app/cordis.patch.yml) as `disabled: true` and enabled only by [`deploy/runtime/platform-runtime.patch.yml`](../../../deploy/runtime/platform-runtime.patch.yml). The plugin requires the `slots` and `locale` services and the platform identity session; it renders nothing useful when `/api/space/v1/capabilities` reports `enabled: false`.

### Surfaces

- `sidebar.panellist` row `space`, order 5, opens the keyed `main` panel.
- `main` key `space`: the asset list, folder chips, search, upload, and detail drawer.

### Pages and state

The page owns only view state: active tab, search text, folder selection, detail selection, preview, and upload progress. Capabilities, folders, assets, and previews arrive through the injected face; the browser never receives a host path or an owner id.

## Model Experience

None, as this plugin only reads and writes the platform asset API and adds no tool, prompt text, or model-visible input.

#### KV Cache effect

None; no model request content changes.

## Known Limitations and Deferred Work

- Only Simplified Chinese and English dictionaries are registered; other locales fall back to English until translations land.
- The list loads one page and does not yet append the next cursor; pagination arrives with the batch-selection work.
- Folder creation is single-level from the current folder; moving folders from the panel is deferred.
- The detail drawer previews text and images only; PDF and archives stay download-only by design.
