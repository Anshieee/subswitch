# Determinism & Replay Guarantee

SUB/SWITCH is built around a single operational invariant: **every routing decision is falsifiable offline**, with no database, no network call, and no external oracle.

## What Is Deterministic

Given the same configuration and the same recorded `decision.inputs` snapshot, SUB/SWITCH always produces the same routing outcome:

- **Route matching** (`path` → `x-switch-lane` header → `model` alias → `taskRules` → default lane)
- **Candidate filtering** (cooldowns, capability policy, context floor, session affinity)
- **Ordering strategies** (`priority`, `round_robin`, `auto`, `fastest_healthy` sorted by `p50 × (1 + errorRate)` with route-wide `N = 10` cold-start floor falling back to `auto`)
- **Offline replay verification** (`node src/server.mjs --replay <file.jsonl> --json`)

Replay evaluates each record strictly against its recorded `decision.inputs` snapshot — **never** live cooldown timers, live config drift, or live latency ring buffers. Any mismatch between the recorded decision and the fresh evaluation sets `"decisionMatch": false` and exits with status code `1`.

## `Math.random()` Audit

`Math.random()` is forbidden in `orderCandidates`, `resolveRoute`, and `fastest_healthy`. In `src/`, it appears in only four places — none of which influence target selection:

| Location | Purpose | Affects Target Selection? |
| --- | --- | --- |
| `src/proxy.mjs:595` (`applyCooldownJitter`) | Cooldown duration jitter | No |
| `src/proxy.mjs:610` (`parseRetryAfterMs`) | Positive jitter on `Retry-After` backoff | No |
| `src/proxy.mjs:1280` (`recordEvent`) | Non-security display ID suffix for UI log rows | No |
| `src/admission.mjs:33` (`computeRetryAfter`) | Small jitter (`+0..2s`) on `529` `Retry-After` header | No |

## Scope Boundary

Replay proves **routing decisions**, not upstream LLM output bytes. Upstream providers are non-deterministic by nature; SUB/SWITCH guarantees that you can always reproduce and audit *why* a given provider, model, and credential was selected, skipped, or failed over.

## Verifying Offline

```bash
node src/server.mjs --replay path/to/events.jsonl --json
```

Exit codes:
- `0` — all replayed records match (`decisionMatch: true`)
- `1` — one or more records diverged (`decisionMatch: false`)
