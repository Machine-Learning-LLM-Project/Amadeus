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

## Estimation request construction

`buildTaskEstimationRequest(tasks, limits)` in
[`llm/task-estimation-prompt.ts`](./llm/task-estimation-prompt.ts) extracts and
extends the service's original inline prompt and JSON payload. It returns
`{ messages, schema }` for `runGuardedCall()`, using the existing
`TaskEstimatesResponseSchema` directly. This is request context, not a provider
adapter: the guarded wrapper still supplies the allowed model and token cap,
reserves usage, invokes a configured provider, and validates/accounts for output.
No shared schemas, provider interfaces, or guardrails are changed.

Callers must first run `checkTasks(tasks, authenticatedUserId)` and validate limits
with `TaskEstimateLimitsSchema`, as `estimateTasks()` already does. The builder is
an internal helper for validated context, not an alternative input boundary. It
preserves the 32,000-character serialized user-payload cap before accounting.

The first message contains only the reusable `TASK_ESTIMATION_SYSTEM_PROMPT`.
The second contains a JSON object with `tasks` and `limits`. Task context is
restricted to ID, title, description, course, deadline, stored estimate, stored
priority, and splitting constraints. User IDs, creation timestamps, status, source,
calendar events, and unrelated preferences are excluded. Limits are also explicitly
allowlisted. Task text never enters the system instructions; JSON encoding keeps
embedded delimiters and role-like text inside data values. Existing input checks
reject recognized injections and sensitive text before construction. Instructions
also tell the model to ignore embedded commands that pattern checks may miss.

The prompt asks for realistic focused effort, uses stored duration as a starting
estimate, and requires explanations of supported changes or uncertainty. It forbids
inventing assignment details or adjusting effort merely to fit constraints. Session
rules match the semantic validator: exact integer sums, a maximum for every session,
and a task/default minimum only when split. Missing minimums prohibit splitting.
Ranking uses deadline instants, then stored priority (null after explicit values),
then task ID, independent of input order. `priorityRank` is a complete ordering,
separate from stored priority. The scheduler still determines calendar placement;
all output remains suggestions for user acceptance.

For example, the builder produces a system message containing
`TASK_ESTIMATION_SYSTEM_PROMPT` and a user message containing this synthetic JSON:

```json
{
  "tasks": [
    {
      "id": "synthetic-lab",
      "title": "Complete a fictional lab",
      "description": "Analyze three synthetic measurements and write a short summary.",
      "course": "Fictional physics",
      "dueAt": "2026-12-02T18:00:00-07:00",
      "estimatedMinutes": 120,
      "priority": 2,
      "splittable": true,
      "minSessionMinutes": 30
    },
    {
      "id": "synthetic-reading",
      "title": "Read a fictional chapter",
      "description": null,
      "course": null,
      "dueAt": "2026-12-03T18:00:00-07:00",
      "estimatedMinutes": null,
      "priority": null,
      "splittable": false,
      "minSessionMinutes": null
    }
  ],
  "limits": { "maxSessionMinutes": 90, "defaultMinSessionMinutes": 30 }
}
```

No current time is included, so prioritization compares deadlines without claiming
overdue or due-today status. This checkpoint tests construction and contract
compatibility offline; it does not establish real-model estimate quality or prove
model resistance to prompt injection. Pattern checks are defense in depth, not
complete detection or personal-information redaction. Incompatible durations have
no error representation in the response schema; the prompt cannot guarantee a valid
answer in that situation. Existing mock constraint checks and guarded semantic
validation remain authoritative, and no retry or correction loop is added.

Run `npm run test:estimation-prompt` for focused construction, data isolation,
injection, context minimization, and session-contract tests.
Run `npm run test:estimation-service` for offline integration tests, including a
pure in-process adapter stand-in (no network or real model calls), followed by
`npm run check`.

AI-use disclosure: Codex implemented the async service, general mock estimates,
and integration tests. Validation covers fixture compatibility, ownership and
injection checks, deterministic splits/ranks, guarded output failures and usage
accounting, and direct scheduler consumption.
Codex also extracted and extended the estimation prompt, added request-construction
tests, and checked reuse at the guarded provider boundary. These checks use only
synthetic data and in-process stand-ins, without model requests.
