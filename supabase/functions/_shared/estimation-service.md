## Guarded asynchronous service

Planning code on the server should use `estimateTasks()` from
`./estimation-service.ts`. The synchronous fixture APIs documented in
[`llm/README.md`](./llm/README.md) keep their original
mock behavior for existing callers and tests. Explicit live mode selects the
existing OpenAI adapter. No HTTP endpoint is implemented by this service.

```ts
const result = await estimateTasks({
  authenticatedUserId, // From verified authentication, never the request body.
  tasks,
  maxSessionMinutes: preferences.maxSessionMinutes,
  store, // Existing database-backed UsageStore in production.
  getEnv: name => Deno.env.get(name), // Trusted server runtime; omitted/empty LLM_MODE means mock.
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

The bounded [scheduling workflow](scheduling-workflow.md) supplies validated
`correctionFeedback` and the actual `attempt` number on corrections. Feedback
contains previous estimates, protected workload requirements, relevant checker
violations/blocks, unplaced work and coverage. It is placed only in the JSON user
message, with constant system instructions and the existing serialized input cap.
References, prior session/rank semantics, coverage, attempt sequence and text
guardrails are checked before live configuration or accounting. Invalid feedback
fails with `invalid_correction_feedback`; unsafe messages retain the existing
guardrail reasons. The provider, response schema, semantic output validation and
usage-accounting implementation are unchanged. Mock estimation remains deterministic
and does not pretend that feedback has resolved a scheduling problem.
Correction requests omit unchanged task prose and reuse the previous durations;
the bounded workflow permits split and rank changes while protecting fixed effort.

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

The existing `mode` option overrides the runtime's `LLM_MODE` when supplied;
otherwise `getEnv('LLM_MODE')` supplies it. Undefined or empty values default to
mock. Mode values are case-sensitive and never trimmed. Without a `getEnv` callback,
the service does not inspect any ambient environment. In mock mode it never reads
credentials/model configuration or constructs an OpenAI provider.

In live mode, the service uses a trusted injected `provider` when present. Otherwise
it checks optional `getEnv('OPENAI_MODEL')` against `ALLOWED_MODEL` (absence uses the
constant), reads `getEnv('OPENAI_API_KEY')`, and calls `createOpenAIProvider()`.
`OPENAI_MODEL` is optional server configuration, not a new required environment
variable. A missing/invalid key fails with `live_not_configured`; an unsupported
model or throwing runtime reader fails with `invalid_live_configuration`. Invalid
mode values fail with `invalid_call_options`. There is no live-to-mock fallback.
Injected providers bypass OpenAI configuration resolution and retain their existing
model/pricing/usage obligations. Mock mode ignores injected providers.

All these options are trusted server dependencies, never client request fields.
Pass `getEnv: name => Deno.env.get(name)` in an Edge Function or an equivalent
server runtime reader in evaluation code. No environment files are loaded by the
service. `fetch` and `timeoutMs` can be passed as trusted OpenAI transport overrides
for offline tests. The single OpenAI selection path lives here; the synchronous
fixture API continues to reject live mode and directs callers to `estimateTasks()`.

The existing `runGuardedCall()` is unchanged. The OpenAI adapter counts
the exact request, then the existing store atomically reserves the budget before
generation. The guarded wrapper records actual usage, including known failures;
unknown usage retains its hold. Both structural and semantic validation, followed
by rationale guardrails, must pass before returning live estimates. Results carry
`source: 'llm'` and `aiGenerated: true`. No task, priority, or schedule is written.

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

## Demonstration and proposed live smoke test

Run `npm run example:estimation` (Windows PowerShell: `npm.cmd run example:estimation`).
The command prints default mock and explicitly configured live-mode reports using
simulated HTTP only. Both include synthetic input, model/mode, durations, sessions,
ranks, rationales, validation results, provenance, token usage, reserved/settled
costs, remaining hold, and separate count/generation attempt totals. The live-mode
report's `transport: 'simulated_http'` makes clear that these are saved synthetic
answers, despite exercising the actual OpenAI adapter and live provenance path.
Demo deadlines are one and two days after execution; they are synthetic instants.
The existing `npm run example:openai-reservation` command is preserved unchanged.

For a compact screenshot from the repository root, run this optional PowerShell
command. It calls the same simulation function and does not change either command's
default JSON output. All responses and token counts here are simulated:

```powershell
@'
import { runSimulatedEstimationDemo } from './eval/estimation-demo.mjs';
for (const report of await runSimulatedEstimationDemo()) {
  console.log('\nSIMULATED HTTP ONLY | ' + report.model + ' | mode=' + report.mode);
  console.table(report.result.estimates.map(e => ({
    task: e.taskId, minutes: e.estimatedMinutes,
    sessions: e.sessionMinutes.join(' + '), rank: e.priorityRank
  })));
  for (const e of report.result.estimates) console.log(e.taskId + ': ' + e.rationale);
  console.log('Validation:', JSON.stringify(report.validation));
  console.log('Provenance:', report.result.source, '| aiGenerated=' + report.result.aiGenerated);
  console.log('Accounting:', JSON.stringify(report.accounting));
}
'@ | node --experimental-strip-types --input-type=module
```

After separate explicit authorization, the proposed live command is:

```powershell
npm.cmd run smoke:estimation -- --allow-live --server-context C:/secure/estimation-context.mjs
```

The context path is a caller-provided, side-effect-free server-runtime module,
not a file supplied by this repository. It must export:

- `getEnv(name)`: resolves the same server settings described above, with
  `LLM_MODE` explicitly `live`. Credentials must come from the approved server
  secret runtime; never embed values or load an environment file in this module.
- `usageClient`: an existing trusted service-role client implementing `rpc()`,
  suitable for Bayasaa's `createUsageStore()`. The service-role key remains only
  in Supabase secrets. Never export it, copy it into a file, or use a client session.

The smoke runner refuses to import that module without the explicit approval flag.
It constructs the existing persistent usage adapter; it has no in-memory live
fallback and does not create a ledger or schema. Provisioning this trusted runtime
context is a prerequisite for live execution; the local OpenAI key alone is not
sufficient. No context module or secret configuration is created by this checkpoint.

The context is a thin adapter over an **already approved server bootstrap**, not
a second credential store. For example, its contract can be expressed as:

```js
// Contract example only: these exports must come from your existing server host.
import { readServerSetting, existingAdminClient } from './approved-server-bootstrap.mjs';
export const getEnv = name => name === 'LLM_MODE' ? 'live' : readServerSetting(name);
export const usageClient = existingAdminClient;
```

The import above is illustrative; no such bootstrap is supplied by this repository.
The per-run mode override avoids changing the rest of the application's mock
configuration. `readServerSetting` must forward to the host's existing secret
bindings, without literals, file reads, copied values, or credential output.
`existingAdminClient` should reuse the existing server-side service client, with
auth persistence/automatic refresh disabled and no user Authorization override.
An anonymous/publishable client or a signed-in student's session is insufficient.

Supabase Edge Function secret bindings do not automatically exist in a separate
local Node process, and a deployed function's in-memory client cannot be imported
across processes. This checkpoint supplies no new runtime bridge or deployment.
Consequently there is no supported standalone local setup using only the current
OpenAI `.env` configuration under AGENTS.md's service-role restrictions. Fernando
must supply an approved server/eval host with the existing secret-backed client
before the proposed live command can be used. Do not work around that prerequisite
by retrieving/exporting the role key, putting it in an environment file, or adding
it to the repository. The context file itself should contain only adapter code.

After that prerequisite is met, authorize **both** the single paid OpenAI attempt
and the hosted ledger writes described below. The approved host needs module-read
access to this repository and the context file, HTTPS access to `api.openai.com`
and the project's Supabase API, and access to its existing server secret bindings.
It needs `LLM_MODE=live` for this run, `OPENAI_API_KEY`, and optional `OPENAI_MODEL`
equal to `ALLOWED_MODEL`; the existing admin client already holds the project's
Supabase URL and service authorization. Never place these values on the command
line, print them, or include them in a screenshot. Existing ledger migrations and
RPC grants must already be installed; this command applies no migrations.

The runner makes at most one free counting request and one paid generation attempt,
reserves the full 1,500 output-token allowance, and caps the reservation at
**$0.002 (0.2 cents)** while retaining the team's existing $8 budget check.
A failed counter's $0.1856 fallback reservation exceeds the smoke cap, so generation
is refused. The cap assumes the documented pricing/count/cap contracts; unexpected
actual usage is still logged and rejected by the existing wrapper. There are no
retries. The report distinguishes unknown usage from zero usage and preserves a
hold if settlement fails. No key, header, raw error, or provider diagnostics are printed.

Synthetic evaluations record `userId: null` in the existing ledger via a forwarding
store wrapper, avoiding fictitious auth-user foreign keys. The service still checks
the synthetic task owner before building the request. Only evaluation reporting
maps the ledger owner; the app service and database schema are unchanged.
This evaluates genuine model output with both validation layers; failures stop the
run and remain billable when usage is known. Do not rerun a failure automatically.

The exact hosted database effects are confined to the existing accounting RPCs:

- `reserve_llm_usage(p_entry, p_reserved_usd)` takes the budget lock, reads current
  spend/holds, and inserts **one** `public.llm_usage_log` row on success. Its fields
  include a generated call ID, `user_id = null`, `feature = 'estimate'`, the allowed
  model, `mode = 'live'`, `attempt = 1`, and the reserved amount. There is no auth-user
  creation; the nullable foreign key accepts this evaluation owner.
- `finish_llm_usage(p_entry, p_usage_known)` updates **that same row** with tokens,
  latency, cost, success/error, completion status, and usage-known status. Known
  usage clears the reservation; unknown usage keeps it. It does not insert a
  second row or store prompts, responses, task descriptions, or credentials.
- Configuration/per-run-cap failure causes no database write. A team-budget
  rejection may call the reservation RPC but inserts no row and prevents generation.
  A lost reservation RPC acknowledgement can leave a pending row even though no
  generation occurs. A failed/lost completion acknowledgement can leave settlement
  uncertain. Reports describe observed state, not a fresh authoritative ledger
  query; an authorized operator must reconcile such cases before retrying.

Both RPCs require `service_role` execution permission (and schema access), which
the existing migration grants. Anonymous and authenticated-client execution is
revoked. Their `security definer` implementation performs the existing checks and
writes; no new table grants or policies are requested. Eval rows with null owners
are not visible through ordinary users' "read own usage" RLS policy. No writes to
`auth.users`, tasks, classes, commitments, preferences, schedules, or the legacy
`usage_log` table are required, and no cleanup/delete is performed afterward.

Run `npm run test:estimation-live` for integrated HTTP simulations, then the existing
offline suites and `npm run check`. Bayasaa should review credential resolution,
the forwarding demo store/per-run cap, and persistent evaluation usage. Fernando's
scheduler code is unchanged; tests consume live estimates directly as proposals.
Morning brief behavior is covered by the existing suites and is unchanged.

AI-use disclosure: Codex connected guarded provider selection, added synthetic HTTP
integration and scheduler-consumption tests, and prepared simulated and separately
authorized live demonstrations. No real API requests or deployment were used.
