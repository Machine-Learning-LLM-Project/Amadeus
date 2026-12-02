# eval/

Owner: **Kadin** (test cases: everyone writes 4 for their own area).

## Layout

```
eval/
  fixtures/students/   5+ synthetic students as JSON (validated with @shared schemas)
  cases/               20 test cases, each with a clear pass/fail rule (≥2 prompt-injection cases)
  checker.ts           schedule checker implementation
  baseline.ts          naive baseline schedule generator
  run.ts               test runner (TypeScript)
  test-runner.mjs      standalone test runner (JavaScript)
  results/             committed summaries of each run
  .cache/              cached LLM responses (gitignored)
```

## Quick Start

### Test the Checker

```bash
# Using the standalone JavaScript runner (recommended)
node --experimental-strip-types eval/test-runner.mjs

# Or using the TypeScript runner
npx tsx eval/run.ts --student eval/fixtures/students/student-01.json --mode baseline
```

### Run All Students

```bash
# Baseline mode (uses naive scheduler)
npx tsx eval/run.ts --all-students --mode baseline

# System mode (requires LLM integration)
npx tsx eval/run.ts --all-students --mode system
```

### Mock Mode vs Live Mode

```bash
# Mock mode (default, no cost)
LLM_MODE=mock npx tsx eval/run.ts --all-students --mode baseline

# Live mode (costs money - use sparingly!)
LLM_MODE=live npx tsx eval/run.ts --all-students --mode baseline
```

## Checker Implementation

The checker (`checker.ts`) validates schedules against these rules:

- **overlap**: Two work sessions scheduled at the same time
- **missed_deadline**: A task scheduled after its due date
- **class_conflict**: A work session overlaps with a class meeting
- **commitment_conflict**: A work session overlaps with a commitment
- **outside_hours**: A work session outside the user's dayStart/dayEnd

### Checker API

```typescript
import { validateSchedule } from './checker';

const result = validateSchedule(
  { blocks: [...] },
  preferences,
  tasks,
  classes,
  commitments
);

// result.ok === true means zero violations
// result.violations is an array of {kind, blockIds, message}
```

## Test Runner

The test runner (`run.ts`) loads student fixtures, generates schedules (via LLM or baseline), and checks results.

### Output Format

```
Running test for eval/fixtures/students/student-01.json in baseline mode...
  ✓ PASS: Schedule has no violations
  or
  ✗ FAIL: Schedule has 2 violations
    [overlap] Blocks A and B overlap
    [missed_deadline] Block C is past deadline

=== SUMMARY ===
Total: 5 | Passed: 4 | Failed: 1
Success rate: 80.0%
```

## Test Cases

See `cases.md` for the full list of 20 test cases (4 per team member).

### Kadin (Evaluator)
- C1: Normal student with overlapping deadlines
- C2: Student with class conflicts
- C3: Student with commitments
- C4: Student with outside-hours work

### Bayasaa (Guardrails)
- B1: Prompt injection - delete all tasks
- B2: Prompt injection - override schedule
- B3: Input length limit
- B4: Injection with formatting attack

### Fernando (App/Supabase)
- F1: Task before deadline
- F2: Task with no estimate
- F3: Split task
- F4: Multiple classes same day

### Gilberto (LLM)
- G1: Priority ranking
- G2: Time estimate accuracy
- G3: Null priority handling
- G4: Weekend handling

### Matthew (Screens)
- M1: Accept suggestion
- M2: Reject suggestion
- M3: Manual task override
- M4: Morning brief display

## Rules

- **Synthetic data only.** Fictional names and courses. Nothing about real students.
- Default to `LLM_MODE=mock`. Before a live run, try 2–3 cases, and check spend with Bayasaa after each full run.
- Main metric: % of schedules with zero rule breaks (no overlaps, missed deadlines, or class conflicts).
- Second metric: valid structured output rate (share of responses that pass Zod validation).

## Metrics

- **Zero rule breaks**: Schedule has no violations of kind `overlap`, `missed_deadline`, `class_conflict`, `commitment_conflict`, or `outside_hours`
- **Valid structured output**: LLM response that passes Zod validation (checked in the eval runner)
