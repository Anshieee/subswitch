# SUB/SWITCH v3.8.1 — Regression Audit & Final Hardening Status

**Date:** 2026-12-27  
**Baseline:** `v3.8.0` (`760d691` on Forgejo) → **Patch:** `v3.8.1`  
**Verification:** Initial v3.8.1 hardening passed **`219/219`** on CT 410 (`Node v20.19.2`, `duration_ms: 28140.663`); final A/B/C/D follow-up fixes are applied locally and ready for final CT 410 `node --test` rerun and Forgejo tag.  
**Constraints Preserved:** Zero external npm dependencies, single process, zero DB, zero telemetry SDK, full offline replayability via `decision.inputs`.

---

## 10-Item Regression Audit Matrix

| # | Item | Verdict | Resolution in v3.8.1 |
|---|---|---|---|
| 1 | `alignDailyQuotaToUtcReset` midnight boundary | Fixed | `23:59:59 UTC` floored to `15m` (`dailyFloorMs`). Added `parseResetHeaderMs()` for `x-ratelimit-reset-requests` / `x-ratelimit-reset-tokens` (`120s` floor, capped at `maxQuotaCd`). Without a reset header, `utcResetMs > 20h` is capped to `dailyFloorMs * 2` (`30m` default) instead of cooling ~24h at `00:00:01 UTC`. |
| 2 | Hedged deadline: both fail / primary wins | Fixed + Tested | Primary-wins aborts secondary, accrues abandoned cost, records `recordPromHedge(false)`. Both-fail path now records hedge loss and `recordPromHedge(false)` once via guarded `recordHedgeLoss()`. |
| 3 | Cascade `finish_reason: "length"` & `malformed_tool_args` | Tested | End-to-end proxy escalation tests added for both `finish_reason: "length"` (structured JSON) and `malformed_tool_args` + Outcome v2 Prometheus assertions. |
| 4 | Cascade streaming empty content | Fixed + Tested | `!sseState.committed` on `strategy: "cascade"` lanes records `subswitch_cascade_attempts_total{reason="empty_output"}` and `decision.inputs.cascade`, fails over pre-commit, and skips cooldown on `empty_stream`. |
| 5 | Policy headers in `EXPOSE_SWITCH_HEADERS` | Fixed + Tested | Added `x-switch-policy-warning`, `x-switch-policy-violation`, and `x-switch-handoff-note` to `EXPOSE_SWITCH_HEADERS`; added `Access-Control-Expose-Headers` on early `403` `policy_violation` responses. |
| 6 | Policy enforcement across dialects | Tested | All 3 dialects (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`) route through `executeLaneRequest()`. Multi-dialect `403` regression test added. |
| 7 | Policy + cascade interaction | Fixed + Tested | Added pre-flight `evaluatePolicy()` check on `nextCandidate` before cascade escalation (`nextAllowedByPolicy`), matching hedge behavior so policy-denied secondaries are skipped without incurring upstream spend. |
| 8 | Policy + hedged deadline interaction | Fixed + Tested | Pre-flight `evaluatePolicy()` check on `hedgeCandidate` prevents firing hedges to policy-denied providers. |
| 9 | `handoffNote` prompt-injection & client surface | Fixed + Pass | Deterministic template string (zero untrusted model text, never injected into any prompt). Now also exposed to clients on failover via `x-switch-handoff-note` (single-line, max 200 chars, CORS-exposed). |
| 10 | `decision.inputs` size & policy content | Bounded | Carries `policyVersion`, `policyHash`, `mode`, and per-rule `{ id, result, reason }`. Bounded to 50 entries each for `candidates` and `cooldowns`, plus a **16 KB** total byte cap (`Buffer.byteLength > 16_384` trims both to 10 entries and sets `truncated: true`). |

---

## Changed Files in v3.8.1

- `src/proxy.mjs` — Hardening fixes for #1–#10 (including follow-ups A–D) + `APP_VERSION` / UI badge bump to `3.8.1`.
- `src/server.mjs` — `APP_VERSION` bump to `3.8.1`.
- `package.json` — `"version": "3.8.1"`.
- `tests/v38_pr3_proxy_integration.test.mjs` — Relaxed version check to `/^3\.8\.\d+$/`.
- `tests/v381_regressions.test.mjs` — 6 regression test blocks covering items #1–#8 (updated #7 for pre-flight cascade policy skip).
- `docs/v381-regression-audit.md` — Repo copy of this status document.
