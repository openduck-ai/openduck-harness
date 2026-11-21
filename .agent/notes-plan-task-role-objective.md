# Task Notes: Cost-Aware Multi-Agent Orchestrator — "省钱战绩单" (Cost & Quality Receipt)

## Objective (Priority 1) — COMPLETE AND VERIFIED

---

## Build & Gate Status (all green)
- `cargo fmt --check` — clean
- `cargo build` — Finished
- `cargo clippy --all-targets -- -D warnings` — **WHOLE WORKSPACE GREEN** (Finished)
  (required fixing 4 pre-existing latent clippy errors captured in "Opportunistic fixes" below)
- `cargo test -p openduck-harness --lib` — 39 passed
- `cargo test -p openduck --lib control::tui_management` — 25 passed; `::quota` — 14 passed
- `cargo test -p openduck-mcp --lib tui_session` — 11 passed
- `cargo test -p openduck --test adaptive_routing_test` — 3 passed
- `ui/hub`: `pnpm run typecheck` clean; `pnpm test` 417 tests, 415 pass (1 pre-existing fail);
  `pnpm run i18n:check` parity OK (2211 keys en/zh)
- `ui/hub/src/taskPdfExport.test.ts` — 13/13 pass
- LIVE CLI SMOKE: `./target/debug/openduck harness run --echo --prompt "..."` prints the receipt

---

## Implementation Map

| Layer | File | What |
|---|---|---|
| cost fallback | `crates/openduck/src/control/harness.rs` | `resolve_call_cost()` + `resolve_provider_name()` at both provider-call record sites |
| receipt core | `crates/openduck-harness/src/receipt.rs` (NEW, ~700 lines) | `CostQualityReceipt`, `collect_work_stats`, `infer_role`, `build_receipt`, `estimate_single_flagship_cost`, `render_markdown`, `format_duration`, `parse_test_pass_rate` |
| CLI | `crates/openduck-cli/src/commands/harness.rs` | `print_receipt()` in 4 branches (record/echo/goose/replay) |
| DTO | `crates/openduck/src/control/harness.rs:~1644` | `HarnessRunResponseDto.receipt: Option<CostQualityReceipt>`, built in `to_run_dto` |
| hub types | `ui/hub-core/src/types.ts` | `CostQualityReceipt` interface + `receipt?: ... \| null` |
| hub UI | `ui/hub/src/components/ReceiptDashboard.tsx` (NEW, 163 lines) | stat grid, cost hero, role grid, model list, copy-Markdown |
| hub wiring | `TaskTrajectoryViewer.tsx`, `taskTrajectory.ts` | `'receipt'` view mode, toolbar button + metric chip entry points |
| hub i18n | `locales/{en,zh}.json` | `receipt.*` + `trajectory.viewer.receipt*` |
| hub CSS | `ui/hub/src/styles.css` | `receipt-*` block (~290 lines) on existing design tokens |
| PDF export | `ui/hub/src/taskPdfExport.ts` | `TaskPdfReceipt`, `buildReceiptSection()` HTML card + binary-PDF text block |

## Opportunistic pre-existing clippy fixes (needed for green workspace gate)
- `crates/openduck-mcp/src/tui_session/profiles/codex.rs`: `m.div_ceil(60)`; `sort_by_key(|b| Reverse(b.1))`
- `crates/openduck/src/control/tui_management/service.rs`: `AgyQuotaRead::Record(Box<QuotaSnapshotRecord>)` (large_enum_variant)
- `crates/openduck/src/control/tui_management/quota.rs`: `const { assert!(...) }`
- `crates/openduck/tests/adaptive_routing_test.rs`: `match` -> `if let` (single_match)

## Pre-existing test failures NOT caused by this work (verified on clean tree via `git stash`)
- `ui/hub` `describeTranscriptConclusion maps statuses across casing` (taskTrajectory.test.ts:188)
- `openduck` lib: 4 `control::harness` snapshot-DTO tests (cancellation message format changed upstream)
- `openduck-cli` lib: 2 `session` model-config tests

## Remaining (optional)
- Hub smoke through `openduck serve` + curl the run JSON to observe `receipt` over the wire.
