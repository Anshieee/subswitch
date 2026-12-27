# SUB/SWITCH v3.8.1 — Regression Audit & Remediation Status

**Date:** 2026-12-27  
**Baseline:** `v3.8.0` (`760d691` on Forgejo) → **Patch:** `v3.8.1`  
**Scope:** 10 targeted regression & edge-case checks across daily quota cooldowns, hedged deadlines, deterministic cascade, policy-as-code CORS/dialects/interactions, `handoffNote`, and `decision.inputs`.

---

## Summary Table

| # | Item | Initial Audit | v3.8.1 Action |
|---|---|---|---|
| 1 | `alignDailyQuotaToUtcReset` midnight boundary | Partial bug (`00:00:01` ignored `x-ratelimit-reset-*`) | Fixed: added `parseResetHeaderMs()`; uses provider reset hint (`min 120s`, `max maxQuotaCd`) instead of blind ~24h fallback. `23:59:59` already floored at 15m (`dailyFloorMs`). |
| 2 | Hedged deadline: both fail / primary wins | Bug + test gap | Fixed: both-fail path now records hedge loss cost and `recordPromHedge(lane.id, false)` once. Added tests for primary-wins-after-hedge and both-fail. |
| 3 | Cascade `length` & `malformed_tool_args` | Test gap | Added end-to-end proxy escalation tests for both `finish_reason: "length"` (structured JSON) and `malformed_tool_args` + Outcome v2 Prometheus assertions. |
| 4 | Cascade streaming empty content | Partial bug + test gap | Fixed: `!sseState.committed` on cascade lanes now records `subswitch_cascade_attempts_total{reason="empty_output"}` and `decision.inputs.cascade`, and skips cooldown on `empty_stream`. Added test. |
| 5 | Policy headers in `EXPOSE_SWITCH_HEADERS` | Bug | Fixed: appended `x-switch-policy-warning` and `x-switch-policy-violation` to `EXPOSE_SWITCH_HEADERS`. |
| 6 | Policy across `/v1/messages` & `/v1/responses` | Test gap | Verified all 3 dialects route through `executeLaneRequest()`. Added multi-dialect `403` regression test. |
| 7 | Policy + cascade interaction | Nuance + test gap | Verified post-escalation winning target is rejected with `403` (`policy_violation`). Added regression test. |
| 8 | Policy + hedged deadline interaction | Bug + test gap | Fixed: pre-flight `evaluatePolicy()` check on `hedgeCandidate` prevents firing hedges to policy-denied providers. Added test. |
| 9 | `handoffNote` prompt-injection / structure | Pass | No code change needed: deterministic template string stored in event metadata only; never sent to any upstream model. |
| 10 | `decision.inputs` size & policy content | Partial gap | Verified `decision.inputs.policy` carries `policyVersion`, `policyHash`, `mode`, and per-rule `{ id, result, reason }`. Bounded `candidates` and `cooldowns` arrays to 50 entries each. |

---

## Verification Status

- New regression suite: `tests/v381_regressions.test.mjs` (6 test blocks covering items #1–#8).
- Version bumped to `3.8.1` in `src/proxy.mjs`, `src/server.mjs`, and `package.json`.
- Zero external npm dependencies added; single-process / zero-DB / zero-telemetry constraints preserved.
- Pending: run `node --test` on CT 410, restart `subswitch.service`, and push `v3.8.1` to Forgejo staging.
