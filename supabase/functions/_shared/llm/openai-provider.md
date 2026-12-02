# OpenAI Responses provider

`createOpenAIProvider({ apiKey, fetch?, timeoutMs? }): LiveProvider` is a
server/eval-only HTTP adapter. It is not connected to `estimateTasks()` and does
not select live mode, read environment variables/files, load credentials, write
usage rows, or retry. A future trusted server caller supplies its secret and passes
the provider to `runGuardedCall()`, which reserves budget before HTTP. Never call
`invoke()` directly in application code. Tests substitute `fetch` and use only
synthetic responses. No SDK or additional dependency is needed.

The returned provider has the existing `prices`, `pricingVerified`,
`inputTokenUpperBound(request, schema)`, and `invoke(request, schema)` members.
The credential remains in a closure. No configurable URL, redirects, raw error
messages, refusal text, HTTP headers, or credential-bearing causes are exposed.
The timeout defaults to 20 seconds (configurable from 1 to 120,000 milliseconds)
and covers both the HTTP request and response-body decoding. Timeout aborts the
request; even a test transport that ignores abort cannot hold the caller open.

## Request and response contract

Requests use `POST https://api.openai.com/v1/responses`, exactly `ALLOWED_MODEL`,
and an integer output cap from 1 through `DEFAULT_MAX_OUTPUT_TOKENS` (1,500).
The adapter accepts the builders' system/user message pair unchanged, with at
most 32,000 characters per message. It sends no conversation history, tools,
user identifiers, or metadata. Response application-state storage, streaming,
background execution, automatic truncation, and reasoning effort are disabled.
`reasoning.effort: 'none'` leaves the small 1,500-token cap available for JSON rather
than hidden reasoning. `store: false` does not turn off OpenAI's default abuse
monitoring retention; see [data controls](https://developers.openai.com/api/docs/guides/your-data).
Input guardrails, ownership checks,
and context minimization remain the caller's responsibility.

`toOpenAISchema()` derives JSON Schema from the supplied Zod schema. It removes
the `$schema` dialect annotation and checks a deliberately limited supported
subset: object root, closed objects, every property required, supported primitive
types, arrays, enums, nullable types and nested unions, supported constraints,
and bounded nesting/properties/enums/schema size. Unsupported constructs such as
optional fields, defaults, transforms, dictionaries, tuples, references, or root
unions fail before reservation/HTTP. It does not copy domain response definitions
or remove their validation rules. Responses use
`text.format: { type: 'json_schema', name: 'structured_response', strict: true, schema }`.
Offline compatibility checks cannot establish actual service acceptance.

Completed responses require one completed assistant message with one JSON text
part; optional reasoning items are ignored. The adapter parses the JSON and
validates it with the original Zod schema. Task references, exact session sums,
and other semantic rules still belong to the guarded caller's `inspect()`.

## Usage, failures, and reservation bounds

The adapter returns `{ output, inputTokens, outputTokens }`, using actual
`usage.input_tokens` and `usage.output_tokens`. Output usage already includes
reasoning tokens; they are not added again. Total tokens must match the sum.
Both cache-read and cache-write counters must be present and zero to verify the
uncached pricing assumption; missing breakdowns are not silently treated as zero.
Terminal refusals, incomplete/failed/cancelled responses, and malformed output
with trustworthy usage return `{ output: null, inputTokens, outputTokens, error }`.
The backward-compatible optional `error` field in the internal provider envelope
allows `runGuardedCall()` to record actual cost and a failed row before releasing
the reservation. It does not change any LLM output schema or the service interface.
This small accounting change is in Bayasaa's area and needs that owner's review.
Detailed provider errors reach callers, while persisted refusal/incomplete errors
map to `invalid_output` and other new provider errors map to `model_call_failed`.
Those categories satisfy the existing database error constraint without a migration.
Existing provider results without an `error` field remain supported, including
the morning brief. Budget checks, reservation ordering, and mock defaults are unchanged.

HTTP errors without trustworthy final usage, network errors, timeouts, invalid
JSON envelopes, missing/inconsistent counters, nonterminal responses, mismatched
models/processing tiers, unexpected cache usage, or long-context usage throw
sanitized errors. The wrapper records failure and keeps the reservation because
cost is unknown. A zero-token failed row with a retained hold is not evidence of
zero spend. Holds have no expiry and remain counted across month boundaries.
They can indefinitely block the paid budget; mock mode remains usable. No polling,
automatic retry, or automatic release is added.

Reconciliation is an authorized operator procedure, not an implemented API. Compare
the ledger row with trusted provider billing evidence before changing its token
counts/cost, clearing `reserved_usd`, and setting `usage_known = true`. The existing
`finish_llm_usage` RPC rejects rows already marked completed, including unknown-usage
failures, so calling `UsageStore.finish()` again cannot release those holds.
Any manual database correction must use an administrator/service-role transaction
with the same advisory budget lock (823001) and row lock to avoid racing reservations.
No such correction is performed here. This checkpoint stores no provider response
IDs, so individual request reconciliation can be ambiguous after a network failure;
Bayasaa should establish a documented procedure before live use. Do not expire a
hold merely because a timeout elapsed or a month changed.

The request body is capped at 128,000 UTF-8 bytes, including the schema and role
framing. Reservation no longer depends on an assumed hidden-token allowance.
The documented model input ceiling is 922,000 tokens, including all billed input.
The returned bound is deliberately inflated to `2 * 922000 + 3 * maxOutputTokens`:
this also covers Standard long-context input at $0.20/M and output at $0.75/M
using the wrapper's fixed $0.10/$0.50 rates. Each extra reserved input token covers
$0.10/M; three per output token cover the $0.25/M output premium conservatively.
At the 1,500-token cap the hold is $0.1856, released on known usage and replaced
with the actual short-context cost. This reduces available concurrent capacity
and makes unresolved holds more significant, but avoids relying on a heuristic
tokenizer/framing bound. Unexpected long-context usage still retains its hold
because settlement through the two-rate interface would be inaccurate. Reverify
the ceiling and rates if model limits/pricing change. No remote counting occurs.

## Verified pricing and API references

Checked 2026-12-01 against official documentation:

- [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna): supports
  Responses and structured outputs; Standard short-context input is $0.10 and
  output is $0.50 per million tokens. The provider pins these verified rates to
  this model rather than treating the proposal's price table as authoritative.
- [Pricing](https://developers.openai.com/api/docs/pricing): cache writes and
  long-context/other processing modes have different rates.
- [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create):
  `service_tier: 'default'` selects Standard pricing;
  `prompt_cache_options: { mode: 'explicit' }` without breakpoints disables caching,
  avoiding cache-write premiums. The fixed global endpoint and text-only,
  tool-free request are the supported tariff assumptions. Regional processing,
  cache pricing, and other tiers are not supported by this adapter.
- [Structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs):
  strict JSON Schema subset, required fields, closed objects, and refusal handling.

Rates must be reverified when the model or billing conditions change. Shared
schemas, model restrictions, price constants, and estimation wiring are unchanged.

Run `npm run test:openai-provider`, the existing offline suites, and
`npm run check`. The adapter uses Zod, relative `.ts` imports, and standard Web
APIs (`fetch`, `AbortController`, `TextEncoder`, timers), without Node or Expo
runtime dependencies. Deno/Supabase execution still needs runtime verification
where the CLI and cached dependencies are available; no deployment is required.

AI-use disclosure: Codex implemented the provider, schema compatibility checks,
accounting failure envelope, and synthetic HTTP tests. Validation covers request
formatting, schema rejection, usage settlement/retained holds, error redaction,
timeouts, and single-attempt behavior without actual API requests.
