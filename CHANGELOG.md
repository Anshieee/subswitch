# Changelog

All notable changes to **SUB/SWITCH** are documented here.

## [3.9.0] — 2026-12-27

### Added
- **Offline evidence report (`src/replay.mjs`, `src/server.mjs`):** Added `generateEvidenceReport()` and `--replay <events.jsonl> --report [--out <path>] [--policy <policy.json>] [--json]` producing a byte-for-byte deterministic Markdown or JSON scorecard (Run Metadata, Determinism & Replay Gate, Cost Evidence, Outcome Evidence for structural CPR / CLO median & p95 / cascade / hedge, Integrity & Capacity, plus **How to Reproduce** and **Scope & Non-Claims**). Exit codes: `0` pass, `1` mismatch or `enforce` policy violation, `2` malformed/unreadable JSONL, invalid policy, or missing `--out` path. Credential IDs are scrubbed via `safeCredentialId()`.
- **Sample fixture & docs:** Added `tests/fixtures/evidence_report_sample.jsonl` and `docs/evidence-report.md`; expanded `docs/comparison.md` to v3.9.0 with links to `determinism.md`, `continuity-heuristic.md`, and `evidence-report.md`.
- **Tests:** Added `tests/v39_evidence_report.test.mjs` and relaxed `tests/v38_pr3_proxy_integration.test.mjs` version check to `/^3\.(8|9)\.\d+$/`. Verified **`228/228`** passing on CT 410.

## [3.8.2] — 2026-12-27

### Fixed
- **Cascade activation & policy scanning (`src/proxy.mjs`, `src/cascade.mjs`):** Preserved `enabled: true` inside `normalizeCascadeConfig()` and treated lanes with `strategy === 'cascade' || lane.cascade?.enabled === true` as cascade lanes. Cascade escalation now scans forward for the first policy-allowed candidate.

### Added
- **Interaction-matrix test suite (`tests/v382_interaction_matrix.test.mjs`):** Covers (1) `cascade` × strategies (`cheapest_healthy`, `quota_headroom`, `fastest_healthy`, `auto`), (2) 3-way `cascade` × `policy` × `hedge`, and (3) cross-lane shared `capacityTracker` counters (`health.capacity.items[].day.requests`). Verified `226/226` passing on CT 410.

## [3.8.1] — 2026-12-27

### Fixed
- **Reset header priority (`parseResetHeaderMs`):** Takes `Math.max` of `x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens` instead of short-circuiting on requests with `||`.
- **Edge A (UTC midnight fallback):** At `00:00:01 UTC` with no `Retry-After` and no `x-ratelimit-reset-*` header, caps daily-quota cooldown to `<= 30m` (`Math.min(rawUtcResetMs, dailyFloorMs * 2)` when `rawUtcResetMs > 20h`).
- **Edge B (cascade policy pre-flight):** Runs `evaluatePolicy()` before cascade escalation (`nextAllowedByPolicy`).
- **Edge C (`x-switch-handoff-note`):** Emits single-line `<= 200` char response header (CORS-exposed).
- **Edge D (`decision.inputs` size cap):** Caps `candidates` and `cooldowns` at 50 entries each, with a 16 KB byte cap trimming both to 10 with `truncated: true`.
- **CORS & hedge safety:** Added `x-switch-policy-warning`, `x-switch-policy-violation`, and `x-switch-handoff-note` to `EXPOSE_SWITCH_HEADERS` (including on early `403` `policy_violation` responses). Guarded `recordHedgeLoss()` on hedge both-fail paths and pre-flighted `evaluatePolicy()` on `hedgeCandidate`.
- **Empty pre-commit SSE on cascade lanes:** Records `empty_output` metric/evidence and skips cooldown on `empty_stream`.

### Added
- `tests/v381_regressions.test.mjs` and `docs/v381-regression-audit.md` (`222/222` passing on CT 410).

## [3.8.0] — 2026-12-26

### Added
- **Routing policy engine (`src/policy.mjs`):** 8 declarative predicates with `warn`/`enforce` modes, `computePolicyHash`, and `validatePolicyConfig`.
- **Canary probes (`src/canary.mjs`):** `--canary [target]`, `canaryStatus` in `/api/health`, and `subswitch_canary_pass` in `/metrics`.
- **Offline replay policy gate (`src/replay.mjs`, `src/server.mjs`):** `--replay --policy --json` with deterministic exit codes (`0` pass, `1` mismatch/policy failure, `2` invalid input).
- **Opt-in `/v1/images/*` passthrough:** Disabled by default (`501`).
