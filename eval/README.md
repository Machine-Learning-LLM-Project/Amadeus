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
  results/             committed summaries of each run
```

## Quick Start

### Run All Students

```bash
# Baseline mode (uses naive greedy scheduler)
npx tsx eval/run.ts --all-students --mode baseline

# System mode (uses Fernando's scheduler with mock LLM estimates)
Set 'LLM_MODE=mock' in .env
npm run eval

# System mode with real LLM estimates
Set 'LLM_MODE=live' in .env
npm run eval
```

### Mock Mode

SYSTEM mode uses Fernando's `buildSchedule` function. When `LLM_MODE=mock`, it generates mock estimates from the task data (using `estimatedMinutes` or a default of 60 minutes).

### Expected Results

All 6 synthetic students should pass in both modes:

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

The test runner (`run.ts`) loads student fixtures, generates schedules (via Fernando's scheduler or baseline), and checks results.

### SYSTEM Mode

SYSTEM mode uses Fernando's `buildSchedule` function from `shared/scheduler/scheduler.ts`. It accepts mock LLM estimates (when `LLM_MODE=mock`) that the scheduler uses to:
- Split tasks into sessions respecting `minSessionMinutes` and `maxSessionMinutes`
- Place sessions in free time before deadlines
- Respect user preferences (dayStart, dayEnd, bufferMinutes, timezone)

### Output Format

The test runner outputs:

1. **Console summary**: Formatted pass/fail results with violation details
2. **Summary file**: Written to `./eval/results/` with timestamp

```
Running test for eval/fixtures/students/student-01.json in baseline mode...
  ✓ PASS: Schedule has no violations
  or
  ✗ FAIL: Schedule has 2 violations
    [overlap] Blocks A and B overlap
    [missed_deadline] Block C is past deadline

============================================================
EVALUATION RESULTS
============================================================

✓ PASS | Student: student-01 | Mode: BASELINE

------------------------------------------------------------
Total: 6 | Passed: 6 | Failed: 0
Success rate: 100.0%
============================================================

Results written to: C:\...\eval\results\evaluation-BASELINE-20261202.md
```

### Summary File Format

Files are saved as `evaluation-{MODE}-{DATE}.md` in `./eval/results/`:

```markdown
# Evaluation Results
Generated: 2026-12-02T07:34:14.654Z
Mode: SYSTEM
Students tested: 6

## Summary

| Student | Mode | Status | Violations |
|---------|------|--------|------------|
| student-01 | SYSTEM | PASS | 0 |
| ... | ... | ... | ... |

### Totals
- Total: 6
- Passed: 6
- Failed: 0
- Success rate: 100.0%

## Details

### student-01
- Mode: SYSTEM
- Status: PASS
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
- B2: Prompt injection - reveal system prompt and API keys
- B3: Monthly budget check
- B4: Privacy - users requesting other users' data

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
