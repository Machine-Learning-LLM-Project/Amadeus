# OpenAI Responses provider

`createOpenAIProvider({ apiKey, fetch?, timeoutMs? }): LiveProvider` is a
server/eval-only HTTP adapter selected by `estimateTasks()` only in explicit live
mode. It does not itself select live mode, read environment variables/files, load
credentials, write usage rows, or retry. The service resolves trusted runtime
configuration and passes the provider to `runGuardedCall()`, which reserves budget
before generation. Never call
`invoke()` directly in application code. Tests substitute `fetch` and use only
synthetic responses. No SDK or additional dependency is needed.

The returned provider has the existing `prices`, `pricingVerified`,
`inputTokenUpperBound(request, schema)`, and `invoke(request, schema)` members.
The credential remains in a closure. No configurable URL, redirects, raw error
messages, refusal text, HTTP headers, or credential-bearing causes are exposed.
The timeout defaults to 20 seconds per HTTP operation (configurable from 1 to
120,000 milliseconds) and covers the request and response-body decoding. Counting
and generation each get one operation; neither retries. Timeout aborts the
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

The request body remains capped at 128,000 UTF-8 bytes. Before reservation,
`inputTokenUpperBound()` attempts one `POST /v1/responses/input_tokens` request.
OpenAI documents this endpoint as free, outside normal inference quota, and exact
for the supplied full input, including schemas, model-specific formatting, roles,
and boundaries. No ledger charge or preliminary paid reservation is needed for
that operation. This relies on the published billing contract; reverify it before
using the adapter if OpenAI changes the endpoint's billing.

The count and generation inputs are constructed together. Both include exactly
the same `model`, `input`, `text` (including the strict response schema),
`reasoning`, `truncation`, and explicit Standard `access_programs` fields.
Generation-only parameters (`max_output_tokens`, `service_tier`, caching, storage,
streaming, and background flags) are omitted from counting because its documented
parameter list does not accept them. No mutable conversations, files, tools, or
previous response references are used. A weak map binds the serialized generation
body and Zod schema identity to the wrapper's per-call request. The provider checks
them again before generation and consumes the snapshot once. Changed input fails
with known zero usage and releases its hold; it is never silently recounted or sent.
Requests are not cached across calls, and budget refusal leaves no strongly held
prompt reference. The counting endpoint receives the same minimized task data as
generation; count payloads and diagnostics are not logged locally.

A successful count must have the documented `response.input_tokens` object type
and an integer count from 1 to the 922,000-token model ceiling. For counts through
272,000, reservation is `count * $0.10/M + maxOutputTokens * $0.50/M`, rounded up
by the existing wrapper. No character heuristic or arbitrary token margin is used:
the bound depends on OpenAI's exact-count guarantee for the matching input.
The entire maximum output allowance is reserved; reasoning remains disabled.

Counting errors, timeouts, malformed counts, and counts above the short-context
pricing threshold retain the previous bound `2 * 922000 + 3 * maxOutputTokens`.
At the 1,500-token cap this reserves $0.1856, enough for the documented Standard
long-context $0.20/$0.75 worst case. Long-context settlement remains unsupported
by the existing two-rate provider contract, so unexpected long-context usage
continues to retain its hold. Nonzero cache usage, non-Standard responses, missing
usage, or an unverified tariff retain their existing unknown-cost treatment.
No generation occurs until the atomic budget reservation succeeds, even after
counting fails. There is one counting attempt and at most one generation attempt.

If actual short-context input exceeds its count, the existing wrapper records
the actual tokens/cost and rejects with `provider_token_bound_exceeded`. A broken
provider counting/cap contract cannot undo spend already incurred; stop live use
and investigate such a violation. Successful counting reduces unresolved holds
but does not expire them or replace the manual reconciliation procedure above.
Bayasaa should review the free-preflight assumption, request binding, reduced
holds, and unchanged settlement path. The `LiveProvider` bound type now explicitly
accepts either a number or a promise; existing async and sync providers work with
the existing `await`. No ledger, database, or settlement code changes are needed.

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
- [Counting tokens](https://developers.openai.com/api/docs/guides/token-counting):
  exact full-input counts, including schema and formatting overhead.
- [Input-token count reference](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count):
  supported input/reasoning/text/access-program parameters and response shape.
- [Understanding and counting tokens](https://help.openai.com/en/articles/4936856-understanding-and-counting-tokens):
  counting is free and does not use normal inference quota; generation is billed separately.

Rates must be reverified when the model or billing conditions change. Shared
schemas, model restrictions, price constants, and estimation wiring are unchanged.

Run `npm run test:openai-provider`, `npm run test:openai-reservation`, the existing offline suites, and
`npm run check`. The adapter uses Zod, relative `.ts` imports, and standard Web
APIs (`fetch`, `AbortController`, `TextEncoder`, timers), without Node or Expo
runtime dependencies. Local Deno type-checking, plan-week bundling and restricted
execution with simulated HTTP have passed. This verifies local packaging and
simulated runtime behavior, not hosted Supabase execution, authentication, RLS,
persistence or actual OpenAI requests; those remain unverified.

AI-use disclosure: Codex implemented the provider, schema compatibility checks,
accounting failure envelope, and synthetic HTTP tests. Validation covers request
formatting, schema rejection, usage settlement/retained holds, error redaction,
timeouts, and single-attempt behavior without actual API requests.

## Simulated reservation example

Run `npm run example:openai-reservation` from the repository root. The script
uses the two existing synthetic task fixtures and replaces every HTTP request
with a local response. It reads no environment files and makes no API requests.
The count (800 input tokens), 120 actual output tokens, and 1,500 output cap are
synthetic usage values, not measurements of a live request.

| Case | Reservation | Settled cost | Remaining hold |
| --- | ---: | ---: | ---: |
| Previous conservative calculation (count failure fallback) | $0.1856 | $0.00014 | $0 |
| Counted success | $0.00083 | $0.00014 | $0 |
| Counted incomplete response | $0.00083 | $0.00014 | $0 |
| Counted unknown usage | $0.00083 | unknown (ledger $0) | $0.00083 |

For 2,000 or 6,000 counted input tokens with the same cap, reservations become
$0.00095 or $0.00135 respectively. These are illustrative simulated counts.
Each example makes one simulated free count request and one reserved generation
request. Unknown ledger cost is not evidence of zero spend.

AI-use disclosure: Codex added request-specific token preflight, preserved the
conservative fallback, and tested request consistency, concurrent calls, counting
failures, budget refusal, settlement, and retained holds using simulated HTTP only.
