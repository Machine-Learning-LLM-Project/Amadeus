# Scheduling orchestration

`planSchedulingAttempt(options, dependencies?)` connects `estimateTasks()`,
`buildSchedule()`, and `validateSchedule()` for one planning attempt. It is a
server/eval helper, with no endpoint, retry, explanation, proposal persistence,
or frontend integration.

For bounded correction across attempts, use
[`planSchedulingWorkflow()`](scheduling-workflow.md). This helper still performs
one attempt and retains its existing result shape.

## Calling the service

```ts
const result = await planSchedulingAttempt({
  authenticatedUserId: verifiedUser.id,
  tasks,
  classes,
  commitments,
  preferences,
  existingBlocks,
  now: new Date(),
  store,
});
```

The caller must authenticate first and load all records under that user's RLS
session. Blocks have no owner field, so their ownership cannot be independently
verified from the shared block objects. Include tasks referenced by accepted
blocks, including completed or dropped tasks. Pass all existing blocks: the
scheduler needs accepted sessions and rejected intervals; old proposals are
replaced conceptually, without being deleted here.

The service parses and copies the records before awaiting estimation. It checks
ownership where available, task guardrails, time-zone validity, interval ordering,
references, duplicate block IDs, and session numbers. `now` is required and must
be a valid Date or an ISO timestamp with offset. It is captured once; all
scheduling uses that instant. The scheduler reports `generatedAt` at second
precision, while `planningTime` preserves the supplied milliseconds.

Only todo/scheduled tasks are estimated. The estimation call receives the saved
maximum session length and `attempt` (default 1, validated within 1-3). Its result is checked again for task
coverage, ranks, session totals/limits, and consistent mock/live provenance before
reaching the scheduler. Existing server-only estimation options (`mode`,
`provider`, `getEnv`, `fetch`, `timeoutMs`) are forwarded; no ambient environment
or secret files are read. Default mode remains mock. Even an empty active-task
list currently passes through estimation once.

`dependencies` can replace `estimateTasks`, `buildSchedule`, and
`validateSchedule`, with synchronous or asynchronous scheduler/checker adapters.
These are trusted code dependencies, never request-body settings. Their outputs
are validated before use. The existing checker is loaded only when no checker
dependency is supplied.

## Returned result

The discriminated result is defined by `SchedulingAttemptResultSchema` in
`shared/schemas/planning.ts`. This adds shared schemas without changing existing
estimation, scheduler, or checker interfaces.

- `status: 'checked'` means the components returned usable data, not that every
  scheduling requirement has been verified.
- `planningTime` is the fixed planning instant.
- `estimation` contains mode, source, AI provenance, and validated estimates.
- `schedule` contains new proposed blocks and the scheduler's warnings.
- `acceptedBlocks` contains unchanged accepted blocks, including their original
  provenance and session numbers. Apply nothing automatically.
- `renumbered` contains the scheduler's separate instructions for accepted-session
  numbering. Those instructions have not been applied to any record.
- `expectedProposalIds` preserves exactly the old proposal IDs from the input
  snapshot, for a future `replace_proposals` call. New block IDs are temporary;
  future persistence must omit them and use the existing row mapper, as the app
  planner does. No RPC is called by this service.
- `unplaced` preserves the scheduler's task/minutes/reason reports.
- `checkResult` contains `ok` and structured `{ kind, blockIds, message }`
  violations for accepted blocks together with new proposals. Accepted numbering
  is projected onto copies first, so the checker sees the intended final session
  metadata. Instructions must target accepted IDs and produce consecutive,
  chronological session numbers and matching counts within each task. Rejected
  blocks and superseded proposals are excluded. The checker receives copies of tasks
  populated with current estimated durations, without changing stored tasks.
- `coverage` contains `complete` and per-active-task `requiredMinutes`,
  `acceptedMinutes`, `proposedMinutes`, `missingMinutes`, `excessMinutes`, and
  `reportedUnplacedMinutes`. `unplacedConsistent` compares the reported missing
  work with the independently calculated missing effort.

Coverage unions intervals separately for each task, so overlapping blocks cannot
cover the same task twice. Accepted intervals get credit first; proposed minutes
are additional time outside those accepted intervals. Overlap between different
tasks remains a constraint violation, independently of their individual coverage.
Missing and excess minutes are calculated against the current estimates. Excess
effort stays visible when the scheduler rounds a small remainder up to a minimum
session. Coverage is
complete only when no task is short and the scheduler reports no unplaced work.
It measures allocated duration, not estimate accuracy, deadline
compliance, or optimal placement. Closed tasks are excluded. An empty active
workload is complete; an empty plan with outstanding work is incomplete.

Both underreported and overreported unplaced work remain visible. A disagreement
does not discard the candidate: minimum-session padding can legitimately leave
30 reported unscheduled minutes for ten missing minutes of actual effort. Neither
number is silently replaced. `unplacedConsistent` allows a small floating-point
tolerance; `complete` still requires exactly zero missing work.

There is deliberately no overall success flag. A plan can be fully covered and
have constraint violations, or have zero checker violations and remain incomplete.
Neither `checkResult.ok` nor `coverage.complete`, separately or together, proves
all requirements are satisfied while the dependencies have known limitations.

New proposals take `aiGenerated` from the validated estimation result, correcting
the scheduler's current assumption that any estimates imply AI generation. Mock
estimates produce false; live estimates produce true. Accepted blocks keep their
original flag. The mode/source fields remain available for a future visible mock
label; the existing block schema has no field to persist that additional label.

## Failures and accounting

Failures return `{ status: 'failed', planningTime, error, reason }`, with no candidate
schedule or raw diagnostics. `planningTime` is null if the supplied clock is invalid.
Error codes are `invalid_input`, `estimation_failed`, `invalid_estimates`,
`scheduler_failed`, `invalid_schedule`, and `checker_failed`. Malformed or
contradictory checker results are failures; ordinary checker violations are
returned as checked results. `reason` preserves only allowlisted GuardrailError
codes; unknown errors return null. It distinguishes budget, guardrail, provider,
configuration, storage, unknown-usage and output failures without exposing raw
messages or causes. A null reason is not permission to retry. A future correction
loop can distinguish checked constraint violations from terminal dependency
failures; provider/network errors, accounting uncertainty, budget and guardrail
rejections must not trigger an automatic paid retry. Known billable output
failures still settle through the existing estimation wrapper.

The shared result schema also checks projection, estimate coverage/ranks, checker
consistency, provenance, proposal snapshot IDs, and computed coverage. Failure
results reject attached candidate schedules. Base object schemas remain composable;
the cross-field validation is attached to the final discriminated result union.

The service calls estimation at most once and does not add model calls or retry
failed dependencies. It never accepts blocks, calls a persistence RPC, creates a
database client, or changes task/schedule state. Estimation retains its required
usage reservation/settlement through the supplied store. A production usage store
therefore still writes accounting rows; this helper does not bypass logging or
undo charges if scheduling/checking subsequently fails. All tests use in-memory
accounting and simulated providers; no database is accessed.

## Correctness dependencies

Kadin's checker and Fernando's scheduler are unchanged. The checker currently has
hardcoded November class dates, invalid IANA-zone timestamp construction, and
hours checks that do not handle time-zone conversion or overnight windows
correctly. It does not verify buffers or session limits. Supplying current task
estimates avoids its null-estimate deadline-check skip for active tasks, but does
not fix the remaining checker behavior.

The scheduler still has maximum-session exceptions, heuristic splits that can
leave feasible work unplaced, a planning-window end that is not clipped exactly,
and nonexistent DST wall-clock handling. The service checks structural boundaries
but does not duplicate either owner's scheduling rules. Correcting those
dependencies and checking their runtime behavior remain prerequisites for relying
on this helper as a complete correctness gate.

The current checker imports a type without `import type`. Native Node type
stripping cannot load it unchanged; an injected checker can run without loading
that module. The default checker runs through tsx in the automated tests. Local
Deno 2.9.6 type-checking and mock invocation also passed with the existing
function dependency map; default and injected checker paths both worked with
network, environment and file-read permissions denied. Deno handles this unused
type import, so the native Node issue is not evidence of an Edge runtime failure.
The authenticated `plan-week` entry now has its own dependency configuration and
has passed Deno checks and local bundling with this checker included. Restricted
local execution uses simulated HTTP; hosted Supabase execution remains unverified.
Each endpoint needs its own dependency configuration, as required
by [Supabase's dependency guidance](https://supabase.com/docs/guides/functions/dependencies).
The literal deferred import currently crosses into `eval/`; coordinate any move
with Kadin and include that file in future packaging.

The bounded workflow passes the actual `attempt` and structured `correctionFeedback`
to this helper and the existing estimation service. Direct callers can still omit
both for a single initial attempt. The helper does not retry on its own.

## Verification and review

Run `npm run test:scheduling-service` and `npm run check`. The focused suite uses
synthetic records, blocks unexpected fetch calls, and checks both real mock
composition and injected failures. No environment-file loading is used. Existing
offline tests remain applicable; SQL suites are unaffected because no database
code or migration changed.

Review the new shared result contract, distinct-time coverage semantics, preserved
accepted blocks versus projected checker copies, and allowlisted failure reasons
before committing. The helper keeps the existing usage-accounting requirement;
it does not promise that a production estimation call is database-write-free.

AI-use disclosure: Codex assisted with the service, shared schemas, tests, and this
handoff. Verification uses synthetic mock/simulated-provider tests and repository
checks, without paid requests, hosted changes, deployment, commits, or pushes.
