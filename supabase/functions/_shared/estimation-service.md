## Guarded asynchronous service

Planning code on the server should use `estimateTasks()` from
`./estimation-service.ts`. The synchronous fixture APIs documented in
[`llm/README.md`](./llm/README.md) keep their original
behavior for existing callers and tests. No HTTP endpoint or live adapter is
implemented by this service.

```ts
const result = await estimateTasks({
  authenticatedUserId, // From verified authentication, never the request body.
  tasks,
  maxSessionMinutes: preferences.maxSessionMinutes,
  store, // Existing database-backed UsageStore in production.
  mode: Deno.env.get('LLM_MODE'), // Omitted or empty means mock.
});
const proposed = buildSchedule({
  tasks, classes, commitments, preferences, now, estimates: result.estimates,
});
```

The caller authenticates and loads tasks/preferences before invoking the service.
The service applies `checkTasks()` before building any provider input, validates
session limits, and sends task text only in a JSON user message. Ownership and
creation timestamps are omitted from model context. It does not read environment
files, write tasks or schedules, or implement the planning retry loop. `attempt`
defaults to 1 and is bounded by the existing guarded call infrastructure.

Mock results have `mode: 'mock'`, `source: 'deterministic_mock'`, and
`aiGenerated: false`. They are scheduling scaffolding, not LLM predictions.
The result envelope labels exact fixture responses too, preserving their original
rationales and values when limits permit them. Ordinary tasks use stored minutes
or the scheduler's `DEFAULT_TASK_MINUTES`; their descriptions do not change the
mock duration. Ranks use deadline instants, then stored priority, then task ID.
Stored `Task.priority` is never changed. Sessions are balanced integer pieces
with an exact sum; valid fixture splits are preserved. The scheduler's
`DEFAULT_MIN_SESSION_MINUTES` supplies the fallback minimum. As in the semantic
validator, the minimum applies only to split sessions, while the maximum always
applies. An unsplit task shorter than its minimum remains valid.

`incompatible_duration_constraints` rejects totals that cannot fit the maximum
without violating splitting/minimum rules; estimates are never shortened or
inflated to conceal a conflict. Invalid inputs, limits, and impossible mock
constraints fail before usage reservation because no provider attempt occurs.
The provider's response-wide 1,000-session allocation bound also fails before
reservation, with `too_many_mock_sessions`.
`runGuardedCall()` handles all attempted responses, accounting, model/token caps,
and error persistence. Both structural and semantic failures become
`GuardrailError('invalid_output')` and failed usage rows; rationale text also
passes the existing output guardrails. Mock attempts log zero tokens and cost.
No second logger is introduced.

Live mode without a configured adapter fails with `live_not_configured` and never
falls back to mock. A trusted server may later inject the existing `LiveProvider`
interface, which must supply verified pricing, token bounds and async invocation.
Actual live calls remain subject to all existing budget and usage checks. Such
results carry `source: 'llm'` and `aiGenerated: true`.

`result.estimates` is directly compatible with `buildSchedule()`. The scheduler
currently marks any supplied estimates as AI-generated, including mock estimates;
consumers should retain the service envelope to show that mock suggestions are
simulated. Schedule blocks remain proposals requiring acceptance.

Run `npm run test:estimation-service` for offline integration tests, including a
pure in-process adapter stand-in (no network or real model calls), followed by
`npm run check`.

AI-use disclosure: Codex implemented the async service, general mock estimates,
and integration tests. Validation covers fixture compatibility, ownership and
injection checks, deterministic splits/ranks, guarded output failures and usage
accounting, and direct scheduler consumption.
