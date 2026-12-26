# How SUB/SWITCH Compares

*Comparison reflects default self-hosted architectures.*

| Dimension | SUB/SWITCH (v3.5.0) | FreeLLMAPI | LiteLLM | Portkey |
| --- | --- | --- | --- | --- |
| **Determinism & Replay** | Deterministic decider; offline `--replay --json` (`decisionMatch`, exit `1` on mismatch) | Non-deterministic (Thompson-sampling bandit / exploration bias; no offline replay) | Configurable strategies; no built-in offline JSONL replay gate | Load-balancing/fallback geared toward cloud control plane |
| **Randomness Scope** | Isolated to cooldown/retry jitter and UI event IDs only | Core to selection/exploration | Strategy-dependent | Strategy-dependent |
| **Runtime & Deps** | Zero npm deps, single process, Node ≥ 20 (≥ 22 recommended) | TS + SQLite + Electron / monorepo | Python; budgets/scopes typically need `DATABASE_URL` / Redis | Gateway + optional control plane |
| **State & Persistence** | Flat files / JSONL + atomic ledger + audit chain + durability latch | Local DB / app state | External DB for enterprise governance | Managed/self-hosted telemetry store |
| **Cost & Outcome Evidence** | Attempt, abandoned (incl. SSE pre-commit), failed, and per-success cost; structural CPR + CLO | Catalog/availability focus | Spend tracking & virtual-key budgets | Gateway analytics, retries, fallbacks |
