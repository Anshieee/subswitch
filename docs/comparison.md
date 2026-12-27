# How SUB/SWITCH Compares

*Comparison reflects default self-hosted architectures.*

| Dimension | SUB/SWITCH (v3.9.0) | FreeLLMAPI | LiteLLM | Portkey |
| --- | --- | --- | --- | --- |
| **Determinism & Replay** | Deterministic decider; offline `--replay --json` (`decisionMatch`, exit `1` on mismatch) | Non-deterministic (Thompson-sampling bandit / exploration bias; no offline replay) | Configurable strategies; no built-in offline JSONL replay gate | Load-balancing/fallback geared toward cloud control plane |
| **Randomness Scope** | Isolated to cooldown/retry jitter and UI event IDs only | Core to selection/exploration | Strategy-dependent | Strategy-dependent |
| **Evidence Scorecard** | Offline `--replay --report` Markdown/JSON scorecard (cost, structural CPR, CLO, cascade, hedge, policy, integrity) | None built in | Dashboards/logs (DB-backed) | Control-plane analytics |
| **Policy Gate** | Zero-dep declarative 8-predicate policy (`warn`/`enforce`) evaluated live and offline in `--replay --policy` | None built in | Enterprise budgets / virtual-key scopes (DB-backed) | Managed/self-hosted guardrails |
| **Runtime & Deps** | Zero npm deps, single process, Node ≥ 20 (≥ 22 recommended) | TS + SQLite + Electron / monorepo | Python; budgets/scopes typically need `DATABASE_URL` / Redis | Gateway + optional control plane |
| **State & Persistence** | Flat files / JSONL + atomic ledger + audit chain + durability latch | Local DB / app state | External DB for enterprise governance | Managed/self-hosted telemetry store |
| **Cost & Outcome Evidence** | Attempt, abandoned (incl. SSE pre-commit), failed, and per-success cost; structural CPR + CLO | Catalog/availability focus | Spend tracking & virtual-key budgets | Gateway analytics, retries, fallbacks |

## Deep Dives

- [Determinism & Replay Guarantee](determinism.md) — `Math.random()` audit and offline replay contract
- [Structural Continuity Heuristic (CPR)](continuity-heuristic.md) — salient token Jaccard proxy, CLO, and explicit non-claims
- [Sample Evidence Report](evidence-report.md) — reproducible Markdown scorecard generated from `tests/fixtures/evidence_report_sample.jsonl`
