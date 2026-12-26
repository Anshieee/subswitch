# Open Responses API — Scope & Deviations

`POST /v1/responses` is a zero-dependency translation layer over SUB/SWITCH's internal Chat Completions IR (`src/responses_ir.mjs`).

## Supported

- Text, multimodal (`input_text` / `input_image`), `instructions`, `function_call`, and `function_call_output` input translation.
- Non-streaming response shape (`object: "response"`, `status: "completed"`, `output[]`, `output_text`, `usage.input_tokens_details.cached_tokens`).
- Streaming SSE lifecycle (`response.created` → `response.output_item.added` → `response.output_text.delta` / `response.function_call_arguments.delta` / `response.reasoning_summary_text.delta` → `response.completed`).
- Dialect headers: `x-switch-inbound-dialect: openai-responses`, `x-switch-translated: true`.
- Empty input validation: returns HTTP `400` (`invalid_request_error`) when both `input` and `previous_response_id` / `conversation` are absent or empty.

## Intentional Deviations

- **No server-side response storage (`store`):** SUB/SWITCH is stateless and stores no prompt/response bodies. Omitted `store` defaults to `true` on `/v1/responses` (dialect-aware):
  - Under `continuityPolicy: "preserve"`, a cooling originating credential returns `409 continuity_unportable` (including cross-credential failover on the same provider).
  - Under `continuityPolicy: "best-effort"`, `previous_response_id` / `conversation` without `input` returns `409 previous_response_id_unresolvable`; with `input`, the stateful ID is stripped and served with `x-switch-continuity: degraded` (`response_not_stored`).
- **No external compliance oracle:** `tests/open_responses_compliance.test.mjs` runs strictly offline against mocked upstreams.
