# Schedule explanations

`generateScheduleExplanation(options)` explains a selected complete or partial
result from `planSchedulingWorkflow()`. `planAndExplainSchedule(options, dependencies?)`
is the opt-in composition: it captures a task snapshot, runs the bounded workflow,
then explains the selected candidate exactly once. The original single-attempt
service and bounded workflow remain independently usable.

```ts
const { workflow, explanation } = await planAndExplainSchedule({
  authenticatedUserId: verifiedUser.id,
  tasks, classes, commitments, preferences, existingBlocks,
  now: new Date(), store,
  getEnv: name => Deno.env.get(name),
});
```

Use this only on the server or in evaluation. Authenticate first and load records
under the user's RLS session. Standalone explanation options accept the same
trusted `mode`, `provider`, `getEnv`, `fetch`, and `timeoutMs` dependencies as
estimation, plus `authenticatedUserId`, `tasks`, `workflow`, and `store`. Supply the
same task snapshot used for planning. The composition captures it before awaiting;
standalone callers must preserve it themselves. The existing workflow result does
not store original task deadlines or titles, so it cannot independently detect
every stale standalone task snapshot.

The composition keeps the selected workflow's effective mode for explanation,
without reading `LLM_MODE` a second time, unless its trusted `explanationMode`
option explicitly overrides it. The `plan-week` endpoint uses this option to keep
deterministic explanation enabled by default even with live estimation.
Standalone callers can explicitly choose
a different explanation mode without changing schedule provenance. Calling the
bounded workflow directly continues to perform estimation and correction only.
Calling the composition opts into at most one additional live generation when live
mode is explicitly configured. There are no explanation retries, scheduling
restarts, endpoints, frontend changes or proposal writes.
The bound is per invocation. Explicitly invoking the standalone live service again
creates another separately billed operation; no cross-request idempotency store is
introduced. Future endpoint callers must prevent duplicate submissions.

## Contract and grounding

The existing `ScheduleExplanationSchema` has `summary` and proposed `changes`,
with no existing consumers. `GroundedScheduleExplanationSchema` extends it without
changing that base contract. Explanation `changes` must be empty. Additional fields
are `completion`, `selectedAttempt`, `planningAttempts`, `correctionSummary`, and
per-task facts with a short `reason`.

Per-task facts distinguish estimated effort, protected required effort, accepted
minutes, newly proposed minutes, outstanding minutes, scheduler-reported unplaced
minutes and its recorded reason. Priority ranks identify the selected ordering.
Coverage retains distinct-time accounting from the workflow; minimum-session
padding, excess allocation and disagreements with reported unplaced minutes are
not silently converted into completed work.

The service validates the full workflow, ownership, active task references and
protected duration requirements before generating context. It copies only the
selected candidate's facts, projected accepted/new blocks, initial and selected
splits/ranks, deadlines, stored priorities and warning count. Task titles,
descriptions, courses, user IDs, raw warnings, other calendar events, checker
diagnostics, rationales and unselected candidate blocks are omitted. Original task
text and all warnings pass existing guardrails first. The context includes the fixed planning
time and schedule provenance.

Live output must match every task fact, selection/completion field and the supplied
server-rendered summary, correction summary and task reasons exactly.
Unknown, missing or duplicate task references, changed numerical claims, proposed
changes and inconsistent completion claims fail guarded validation. All output
prose also passes existing text guardrails before factual comparisons, so an
ordinary mismatch cannot hide a detected guardrail failure. Instructions and evidence are separate
system and JSON user messages; serialized live input is capped at 32,000 characters.
Oversized context stops before secret resolution, reservation or generation.

All displayed factual prose is rendered deterministically. Arbitrary model
rewrites cannot be reliably verified and are rejected as invalid output, followed
by the ordinary settled fallback policy. Successful live output therefore does
not add unconstrained narrative; this intentionally trades stylistic freedom for
verifiable claims. The final answer uses server-defined priority order even if
the provider reorders otherwise matching task rows. The shared result schema
checks internal consistency; grounding against a plan still needs the service's
context validation.

Task reasons distinguish estimated splits from actual proposed session lengths,
including minimum-session padding. Accepted and proposed minutes remain separate.

## Modes and results

Mock mode builds deterministic text directly from validated facts, actual unplaced
reasons, selected/initial decisions and termination. Identical context gives
identical output. It never invokes a model, resolves credentials, reserves usage
or creates usage rows. This deliberately differs from mock estimation, which uses
the existing zero-cost ledger path. No accounting implementation was changed.

`ScheduleExplanationResultSchema` returns:

- `available`: explanation present, failure null. Mock provenance is
  `deterministic_mock`/`aiGenerated: false`; live is `llm`/`aiGenerated: true`.
- `fallback`: deterministic explanation after an ordinary, safely accounted live
  failure. Source is `deterministic_fallback`, AI provenance is false, and sanitized
  failure metadata remains visible.
- `unavailable`: no explanation; sanitized failure metadata is retained and
  `persistenceBlocked` is true. The independently returned schedule remains intact.
- `skipped`: a validly shaped failed or unresolved planning result, including a
  retained diagnostic candidate, receives no explanation or model/configuration
  access. `persistenceBlocked` is true.

Schedule and explanation provenance are independent. A live explanation does not
convert mock schedule blocks into AI proposals. Mock explanation does not remove
the original provenance of live or accepted blocks. Acceptance is never implied.

`persistenceBlocked: false` means this explanation operation added no blocking
failure. It is not persistence authorization or comprehensive scheduling proof.
Future persistence must also gate on workflow status, dependency correctness,
snapshot freshness, the replacement RPC contract and explicit user acceptance.

## Accounting and fallback policy

Live generation reuses `createOpenAIProvider()` and `runGuardedCall()`, with
`ALLOWED_MODEL`, the existing 1,500-token cap and team-wide $8 reservation limit.
Provider configuration is shared with estimation. The existing database and shared
usage enums support `feature: 'explain'`; `attempt: 1` is the separate explanation
operation's first and only attempt, even after planning attempt three. Each call
gets its own call ID, reservation and settlement. No fourth estimation is made.
The maximum is four generations per composition invocation: three estimation
generations and one optional explanation generation. Each may have one separate
free counting request. Failures and early stops lower these bounds.

A forwarding store observes successful settlement without adding or replacing
accounting writes. `accounting` reports `not_started`, `settled`, or `uncertain`.
Lost reservation/settlement acknowledgements, unknown usage and transport failures
remain uncertain; reservations are never refunded or cleared by this service.
Raw store exceptions are classified as `usage_store_unavailable`, with no raw
diagnostics exposed.

Fallback is allowed only after successful settlement with known usage for
`invalid_output`, `invalid_task_reference`, `provider_refusal`,
`provider_incomplete`, or `provider_api_error`. It requires no additional model
request or usage row. Structured fact mismatches count as invalid output.
The deterministic answer is constructed and validated before live configuration or
generation, so fallback does not depend on building another answer after a failure.

Budget, storage, settlement, unknown-usage, token-bound, guardrail, authentication,
configuration and unclassified failures are blocking `unavailable` results, even
if tokens were known. No fallback conceals them and no automatic call follows.
Guardrail failures with settled usage still remain blocking. These result flags
do not silently make a valid schedule invalid; they distinguish schedule
availability from whether proceeding toward persistence is safe.

## Verification and dependencies

Run `npm run test:schedule-explanation`, the existing offline automated suites,
`npm run check`, whitespace checks and restricted Deno verification. Tests use only
synthetic records, in-memory stores and simulated HTTP, including three guarded
estimation attempts followed by one separately accounted explanation.

Fernando's scheduler, Kadin's checker and Bayasaa's accounting implementation are
unchanged. Their documented calendar, session-limit, heuristic and planning-window
limitations remain in [scheduling-service.md](scheduling-service.md). Successful
checker output and full coverage do not prove every scheduling rule. Local Deno
type-checking, plan-week bundling and restricted execution with simulated HTTP
have passed, as has synthetic frontend/browser verification. Hosted execution,
auth transport, RLS/persistence, actual OpenAI requests, real-model reproduction of
canonical text and token adequacy remain unverified. Larger outputs may hit the
cap and safely fall back.

Shared contracts, the provider-configuration extraction, opt-in live composition
and the fallback/persistence-blocking policy need teammate review before committing.

AI-use disclosure: Codex assisted with the explanation contracts, deterministic and
live paths, composition, tests and documentation. Verification used synthetic data,
simulated providers, in-memory accounting and local checks. No paid requests,
hosted changes, deployment, commits or pushes were made.
