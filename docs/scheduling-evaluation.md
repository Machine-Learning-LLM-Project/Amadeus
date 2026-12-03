# Scheduling evidence and handoff

The frontend integration was committed as `d30c6e7` before this contribution.
The working tree was clean and fetching remote references revealed no new main
commits. This contribution adds Gilberto's four cases, two demonstration profiles,
and offline evidence, without changing other owners' implementations.

## Reproduce

```bash
npm run eval:gilberto -- eval/gilberto/results.json
npm run test:gilberto-evaluation
npm run check
```

The evaluation command deliberately exits **1** while any case fails. G2 mock
currently fails; do not interpret that exit as a broken runner or remove its
assertion. The regression suite verifies that this failure remains visible.
The checked-in JSON records metrics and estimates, not real usage receipts.
No environment file is loaded. Network access is rejected by the runner.

`eval/gilberto/fixtures.mjs` supplies fixed Denver times on December 3–6, 2026,
synthetic records and explicit acceptance criteria. The evaluator calls the real
guarded estimator, scheduler, checker, bounded workflow and explanation service.
Accounting is in memory. The scripted G2 provider goes through the real guards
and accounting interface; its known answer establishes integration behavior only.
Actual LLM quality has **not** been evaluated.

## Cases and measured outcomes

| Case/mode | Expected outcome | Measured result |
| --- | --- | --- |
| G1 mock | Equal deadlines; priorities 1–5 start in order; full coverage | Pass; 300/300 minutes |
| G2 mock | Independent 120-minute reference; relative error at most 30% | **Fail**; fallback 60, error 50%, despite valid complete schedule for its estimate |
| G2 scripted provider | Same reference and tolerance | Pass; scripted 120, error 0%; not actual model accuracy |
| G3 mock | Null priority receives valid rank after explicit priority; both placed | Pass; 120/120 minutes |
| G4 mock | Weekend classes and commitments respected; Sunday off | Pass; 120/120 minutes |
| Busy week mock | Independently checked complete workload, accepted work preserved | Pass; 1,140 required, 60 accepted, 1,080 proposed, 0 outstanding |
| Overloaded week mock | Valid partial plan with positive proposals and outstanding effort | Pass for partial-plan behavior; 1,140 required, 60 accepted, 120 proposed, 960 outstanding |

Every row has valid structured output, checker validity, and zero focused
independent calendar violations. The JSON includes checker messages, ranks,
durations, projected schedule blocks, per-task coverage, warnings, recorded
unplaced reasons, provenance, attempt histories and accounting totals. The assigned
cases and busy week finish on attempt one. The overloaded week stops after an
unchanged mock correction on attempt two; the first partial candidate remains
selected. Mock generations cost zero; mock estimation still records one usage
row per attempted estimate. Deterministic explanations add no rows. Scripted G2
has one simulated generation, one settled row, and no remaining reservation;
its price is synthetic, not a bill or a verified current model price.

The busy fixture has nine assignments: a programming project, lab report,
problem set, reading, exam preparation, prelab quiz, literature response,
statistics homework and presentation rehearsal. It includes three recurring
classes, campus work, a partner meeting, multi-session tasks, two unsplittable
tasks, one null priority, a previously accepted hour, 30-minute task minimums,
90-minute maximum sessions and an 08:00–20:00 planning window. Feasibility is
demonstrated by the actual generated full placement passing separate calendar
assertions, not assumed from the profile's name. Sunday off and Saturday morning
off are explicit commitments: there is no per-weekday preferences field.
The overloaded variation changes deadlines to Thursday 13:00. At most 300 wall
minutes exist before that deadline, even before subtracting class/buffer time;
1,140 minutes cannot all fit. Scheduler placement is still heuristic, not an
optimality proof for its 180-minute accepted-plus-proposed result.

## Metric definitions and limits

- Structured validity: the composed result passes `PlanningResultSchema`.
- Constraint validity: selected checker `ok`, separately from independent checks.
- Required effort: sum of the workflow's protected per-task requirements, fixed
  at max(stored effort, first estimate). This is not measured human effort.
- Accepted/proposed effort: per-task distinct-time accounting from the workflow.
  Accepted sessions are reserved work, not completed assignments.
- Outstanding: sum of per-task missing minutes; excess on one task cannot cover
  another. Coverage is `100 * (required - outstanding) / required`; zero required
  is conservatively reported as zero here, not evidence of a successful workload.
- Accuracy: `abs(estimate - syntheticReference) / syntheticReference <= 0.30`.
  G2's reference remains 120 even when mock protected effort is only 60.
- Overall success: structured output, checker validity, independent constraints,
  accepted preservation, case assertions and complete coverage. Only the
  explicitly overloaded profile instead requires a valid nonempty partial plan.

Independent assertions cover interval overlaps, actual-date recurring classes,
commitments/weekend exclusions, day hours, deadlines, past placement and session
length. They intentionally use fixed Denver dates outside DST transitions; they
are not a general calendar checker and do not exhaustively test buffers, DST or
global scheduling optimality. Existing checker issues include hardcoded November
class dates and invalid IANA-offset construction; scheduler session/window and
heuristic limitations remain. Checker success alone proves neither complete
coverage nor comprehensive scheduling correctness.

Kadin's existing runner loads `.env` and uses the current clock; it was inspected
but not executed here. Its validity-only success metric can label empty schedules
successful (previous review: six profiles, zero blocks, 24 tasks/2,760 minutes
unplaced). This evaluator avoids that metric rather than modifying his runner.
Kadin can import `assignedCases()` and `evaluateCase()` into the intended 20-case
system-versus-one-shot-LLM comparison. Retain G1–G4 identities, expected outcomes,
fixed times and separate validity/coverage/accuracy columns. These seven rows
are not a substitute for his twenty-case comparison or a live baseline run.

## Interactive demonstration

The local adapter reuses these fixtures while its controls remain outside the
repository under `C:/Users/deghi/AppData/Local/Temp/amadeus-manual-planning`.
Close its dedicated Chrome window before restarting. In Git Bash:

```bash
node /c/Users/deghi/AppData/Local/Temp/amadeus-manual-planning/launch.cjs
```

Use the opened dedicated window at `http://127.0.0.1:4173`. Synthetic sign-in is
supplied. Expand **Tests**, select **busy-week** or **overloaded-week**, and click
**Apply scenario**. Navigate through Tasks, Classes and Schedule, then click
**Plan my week**. The date is fixed to December 3. Read explanations and coverage
before accepting/rejecting; decisions clear stale notes. Brief → Get brief notes
provides a fictional contract-validated mock preview with the same task records.
The collapsed test control reserves a separate gutter. The original complete,
partial, failed, unknown, network and refresh_failure scenarios remain available.
New profile selections reset fictional records; failure selections preserve them.

Browser HTTP/auth/storage transport and persistent-ID assignment are simulated;
the adapter executes the actual mock planning workflow locally with in-memory
accounting. It does not execute the deployed Edge Function, SQL replacement RPC,
hosted RLS or an actual model. The temporary adapter is machine-local, not a
production deployment or a portable installer. The repository's smaller harness
and `docs/planning-frontend.md` remain the reproducible base for recreating it.

## Outstanding owners and verification

- Fernando: scheduler limitations, trusted server configuration, migration/grant
  installation, actual endpoint authentication/RLS and deployment verification.
- Kadin: checker correctness, comparative evaluation, baseline and error analysis.
- Bayasaa: review reservation/token-counting changes and persistent accounting;
  authorized actual OpenAI smoke tests and unknown-usage settlement verification.
- Matthew: focused frontend review, native-device checks and final demo capture.
- Team: durable distributed duplicate prevention and database input versions.
  The final snapshot re-read leaves a read-to-write race; client locks and
  worker-local request markers do not solve distributed idempotency.

Keep planning disabled by default. Actual LLM quality, hosted transport, persistent
usage accounting, native behavior and complete scheduling correctness remain
unverified. Existing guardrails and synthetic-only data rules remain in force.
