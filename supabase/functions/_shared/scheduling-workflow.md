# Bounded scheduling corrections

`planSchedulingWorkflow(options, dependencies?)` runs rank, build, check and
correction using `planSchedulingAttempt()` and its existing component dependencies.
It has no endpoint, explanation, task/schedule persistence, or acceptance authority.

For optional explanations after selection, use
[`planAndExplainSchedule()`](explanation-service.md). It composes this workflow
with a separately guarded explanation operation without adding planning attempts.

```ts
const result = await planSchedulingWorkflow({
  authenticatedUserId: verifiedUser.id,
  tasks, classes, commitments, preferences, existingBlocks,
  now: new Date(), store,
});
```

Inputs have the single-attempt service's authentication and RLS requirements.
The workflow copies records and captures time before its first await, then gives
each attempt fresh copies of that snapshot. Accepted blocks and old proposal IDs
remain fixed. Server-only provider, transport and usage-store dependencies retain
their identity across calls. The effective mock/live mode is fixed after the first
checked attempt. No environment file is loaded.

## Results and history

`SchedulingWorkflowResultSchema` defines four outcomes:

- `complete`: a selected candidate passed the current checker and covers all
  protected effort, with no reported unplaced work. The workflow stops immediately.
- `partial`: a selected candidate passed the checker but leaves protected effort
  or reported work outstanding. No component failure occurred.
- `unresolved`: checked attempts exist, but none is eligible for selection. `candidate`,
  `selectedAttempt` and `coverage` are null. Invalid blocks remain unavailable as
  a selected plan.
- `failed`: a component or input failure occurred. It contains the sanitized
  single-attempt `failure`. An earlier valid partial candidate may be retained for
  inspection, with its selected attempt and coverage. This does not authorize
  persistence or another provider call; accounting uncertainty needs reconciliation.

All results carry `planningTime`, `termination`, `requiredWork`, and `history`.
A selected candidate is the full single-attempt result, retaining its warnings,
provenance, unchanged accepted blocks, renumbering instructions and old proposal
snapshot. No RPC is invoked. Top-level `coverage` uses protected duration floors;
`candidate.coverage` describes that candidate's own estimates. Use top-level
coverage when deciding whether this workflow completed its workload.

History contains at most three numbered entries. Checked entries retain estimates
without rationales, duration floors, all duration changes, checker results,
protected coverage, mode and proposal count. Failed entries retain only the
component error and allowlisted reason. History contains no raw provider errors,
credentials or HTTP diagnostics. Checker messages remain untrusted text.
An attempt can fail before generation or reservation; history length is not a
model-call count. Only the existing usage ledger accounts for attempted generations.

The final schema checks numbering, fixed requirements, estimate changes,
coverage, termination, candidate selection and correspondence with history.

## Correction feedback

`CorrectionFeedbackSchema` and `validateCorrectionFeedback()` define and validate:

- Previous attempt number and estimates, excluding rationales.
- Protected required effort for every active task and affected task IDs.
- Up to twenty relevant checker violations, with messages limited to 500 characters,
  plus the count omitted from this bounded context.
- Up to forty relevant block references, times and statuses. Violation references
  take precedence; remaining space includes blocks for affected incomplete tasks.
- Scheduler-reported unplaced work and independently calculated coverage.

The estimator verifies feedback references, prior estimate semantics, coverage,
duration floors, and attempt sequence before resolving live configuration. Existing
text guardrails inspect all checker messages before selecting this context.
Copies of validated whole UUID block references are replaced with `[block]` in that
prose, while structured references remain intact. This avoids UUID/phone-number
false positives without exempting prefixes in longer tokens, arbitrary IDs or
other message text.
Oversized messages or missing referenced blocks stop correction rather than
silently truncating essential feedback. The prompt builder
validates feedback again and places it only in the JSON user message. System
instructions stay constant. The full serialized task-plus-feedback input retains
the existing 32,000-character limit; an oversized context stops before reservation.
Corrections omit unchanged titles, descriptions and courses, retaining task IDs,
deadlines, priorities, duration and session constraints. The first request keeps
the existing task prose allowlist. Original task text is still guardrail-checked
on every estimation call.

The same estimation response schema, semantic checks and OpenAI provider remain
in use. Corrections may revise session splits or ranks while preserving all task
and session constraints. Calendar times are contextual evidence, never authority
for the model to output placements or change accepted work. The system prompt
explicitly treats all feedback text as untrusted data.

## Retry and termination policy

There are at most `MAX_LOOP_ATTEMPTS` (three) total attempts, including the first.
Each attempt forwards its actual number to estimation and accounting.

Only checked candidates can lead to a correction. Proposed-block overlaps or late
work can be retried when there are splitting or ranking choices. Valid incomplete
work can be retried when a different split or priority could help. The policy is
conservative: one task with no usable splitting choice is not retried.

The workflow stops for:

- Accepted-block violations, class/commitment conflicts, or outside-hours problems
  that require placement/checker changes rather than estimation corrections.
- No future missing work within the planning window, or no optimistic room to
  improve any such task. Available time unions allowed windows and removes classes,
  commitments and accepted time up to each affected deadline. Useful proposed work
  due within that prefix consumes capacity; later-deadline work may move out of
  the prefix. Excess allocation cannot conceal room for improvement.
  Buffers, slot rounding and indivisibility are ignored. A workload larger than
  capacity may still receive a better partial plan. Past-due or deferred tasks do
  not prevent useful corrections for other tasks.
- Unchanged duration/split/rank estimates, ignoring rationales and input order.
  Repeated placements alone do not prevent a third attempt with a different split
  or priority. A repeated placement at the third attempt is reported explicitly.
- An unresolved initial reduction below stored effort, or any corrective duration
  change. These changes are recorded but corrective duration changes are excluded
  from candidate selection. Use `estimate_reduction` or `estimate_increase` to
  distinguish the policy stop.
- The three-attempt bound.
- Any failed attempt, including known billable invalid output. No provider,
  guardrail, configuration, authentication, budget, reservation, storage,
  settlement, unknown-usage or unexpected component failure is retried automatically.
  Unknown reasons remain terminal rather than being guessed recoverable.

`termination` records the applicable reason. An `infeasible` result means no further
estimation correction is useful under this snapshot/window; it is not a general
proof that the student's work can never fit. The capacity calculation uses the
existing shared calendar helpers and inherits their documented time limitations.

## Coverage protection and candidate selection

For every active task, the effort requirement is fixed at the larger of its stored
duration and first estimate (or the first estimate when no duration was stored).
Every nonzero duration change is recorded; no threshold hides small changes.
Corrections may change splits and ranks, but must preserve the first estimates'
durations. Changed corrective durations stop the loop and cannot replace an earlier
candidate or inflate its missing work. Reduced estimates alone cannot produce a
complete result. Revising workload scope requires a separate invocation or explicit
product policy.

Candidates must pass the current checker and preserve initial estimated durations
to be selected. Eligible candidates are compared under the same fixed requirements
by: least missing effort, least reported unplaced work, least excess allocation, then
earliest attempt. Thus a later invalid or less useful candidate cannot erase a
better valid partial plan. Floors and coverage are per task; excess work cannot
pay off another task's missing effort. Distinct-time accounting comes from the
existing coverage helper.

## Accounting, mocks and dependencies

Every real estimation call still passes through `runGuardedCall()`: allowed model,
output cap, schema/semantic checks, team-wide atomic reservation and settlement.
Each live correction therefore needs its own budget authorization and usage row.
Failed settlement and unknown usage retain their existing holds. The workflow
does not refund or clear them. A terminal correction failure returns `failed` even
when it retains a partial candidate; that must not trigger persistence or an
automatic frontend retry.

Default mock estimation is unchanged and deterministic. It does not invent
corrections from feedback: an unchanged mock candidate stops after one correction
attempt. Tests use injected deterministic split sequences to exercise actual
scheduler improvements without a model, and simulated HTTP for live accounting.

Kadin's checker and Fernando's scheduler are unchanged. Their known class,
time-zone, session-limit, splitting and planning-window issues remain documented
in [the single-attempt handoff](scheduling-service.md). Passing the checker and
coverage checks is not proof that every scheduling constraint has been verified.
Local Deno type-checking, bundling of the plan-week entry including the checker,
and restricted execution with simulated HTTP have passed. Hosted Supabase
execution/authentication, RLS/persistence and actual OpenAI requests remain
unverified; no deployment was added.

Run `npm run test:scheduling-workflow`, the existing offline tests, and
`npm run check`. Review the conservative retry eligibility, fixed effort requirements,
candidate ordering, shared contracts and feedback-size limits before committing.

AI-use disclosure: Codex assisted with the bounded workflow, feedback contracts,
prompt/service extension, tests and documentation. Verification uses synthetic
records, in-memory accounting, simulated HTTP and restricted local Deno execution.
No paid model requests, hosted changes, deployment, commits or pushes were made.
