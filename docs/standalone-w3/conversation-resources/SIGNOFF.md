# S09 final verdict: W3 conversation resources V1.0

## Verdict

All 74 mandatory acceptance rows in `results/RESULTS.csv` are **PASS**. No P0/P1 defects are open. The feature was delivered locally on branch `feat/w3-conversation-resources`, was not pushed, and was not deployed to production.

## Acceptance summary

| Stage | Rows | Result |
|---|---|---|
| S00 baseline | T001–T004 | PASS |
| S01 contract, scope, permissions | T005–T010 | PASS |
| S02 durable aggregation | T011–T020 | PASS |
| S03 panel UI | T021–T027 | PASS |
| S04 refresh, polling, archival state | T028–T034 | PASS |
| S05 fixed-version operations and locating | T035–T041 | PASS |
| S06 reuse, publication, revocation | T042–T050 | PASS |
| S07 history, backfill, lifecycle | T051–T058 | PASS |
| S08 security, performance, regression | T059–T069 | PASS |
| S09 delivery, rollback, sign-off | T070–T074 | PASS |

`RESULTS.csv` is the authoritative per-row mapping.

## Final verification commands

| Command | Exit | Result |
|---|---|---|
| `node --import tsx/esm services/platform/tests/e2e/conversation-resources-probe.ts` | 0 | 186 assertions PASS (`S09-probe.log`) |
| `pnpm exec vitest run --config services/platform/vitest.config.ts` | 0 | 54 files / 478 tests passed, 5 skipped (`S09-platform-tests.log`) |
| `pnpm exec vitest run packages/client/ui-space/tests packages/client/ui-session-panel/tests/components.client.spec.tsx` | 0 | 7 files / 93 tests passed (`S09-ui-tests.log`) |
| `pnpm exec vitest run services/platform/tests/space.rollback.spec.ts` | 0 | feature off/on keeps fixed version and bytes (`S09-rollback-drill.log`) |
| feature-off checks | 0 | server 503, client section renders null (`S09-feature-off-*.log`) |
| `pnpm exec tsc -p services/platform/tsconfig.json --noEmit` | 0 | clean |
| `pnpm exec tsc -p packages/client/ui-space/tsconfig.json --noEmit` | 0 | clean |
| 1000-row query performance | 0 | P95 13.35 ms, budget 500 ms (`S08-perf.log`) |
| legacy backfill report | 0 | dry-run/apply/replay/verify/rollback counts (`S09-backfill-report.log`) |
| schema/storage diff vs baseline | 0 files | no migration (`S09-schema-diff.log`) |

## Delivered surfaces

- Backend: `GET /api/space/v1/sessions/{id}/resources`; draft selections, source binding and version-grant revocation; fixed-version download/preview; capability-only delivery staging and fork inheritance.
- Runtime: `space-bridge` archives presented/chat files and announces `session/forked` to inherit fixed-version facts.
- Client: `space-outputs` and `space-sources` registered on `conversation.session.panel.section`, sharing one store/request, with fixed-version detail actions (download, safe preview, locate, reuse, revoke, view historical version), fold, load-more, empty/error states, dark theme and zh/en copy.
- Host: `session/forked` Cordis event emitted after a fork; no new write capability is exposed to the browser.

API reference: `API.md`. Stage reports and evidence: `reports/`, `results/evidence/`. Change list: `results/evidence/S09-change-manifest.log` (22 implementation/test commits through `35fc8a7d81`, plus the sign-off docs commit, since baseline `efd890cbf43d6efe716620343b724cbf7a799a04`).

## Reproducibility

1. `git switch feat/w3-conversation-resources`
2. `pnpm install`
3. Run the final verification commands above.
4. Browser evidence: `results/evidence/s09-account-a.png`, `s09-account-b.png`, plus the S03–S08 panel screenshots listed in the reports.

## Known limitations (declared, not blocking sign-off)

- PostgreSQL is not available in this environment; its migration/integration cases are conditionally skipped. Re-run them with a database URL before a Postgres deployment.
- Performance is measured on local SQLite with a 1000-row synthetic index; re-measure on target hardware, database, and cold cache.
- Two `tool-present` symlink tests cannot run on Windows (EPERM); Linux CI must cover them.
- The four `test:gui` failures are pre-existing environment/parallel flakes (ui-deliverables ×2, one session-panel timeout, documentpreview pnpm timeout), unrelated to this feature.
- Fork inheritance requires the runtime to mount `space-bridge` with platform capability variables; without them the feature is disabled by design.

## Rollback

- Runtime switch: set platform `DSH_SPACE_ENABLED=false`, set `ui-space` `disabled: true` in the runtime overlay, and unset `DSH_SPACE_API_URL`/`DSH_SPACE_CAPABILITY_TOKEN`.
- Code rollback: `git revert 720d1827d4^..HEAD` or return to `efd890cbf43d6efe716620343b724cbf7a799a04`. No schema migration runs and archived assets, versions and objects remain readable.
