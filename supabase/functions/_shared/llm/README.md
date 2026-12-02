# Mock task estimates

This server-side module returns predefined task estimates without a model, API key,
network access, or Supabase setup. It is not exported through `@shared` or used by
the app. The small provider fixtures are separate from the evaluation student data.

`getMockTaskScenarios()` returns fresh synthetic tasks and expected responses for
`two-deadlines` (reading plus a split lab) and `short-review` (one unsplit task).
Both tasks and responses are parsed with the existing shared schemas.

`getMockTaskEstimates(tasks)` selects a scenario by matching all schema-defined task
fields and the full task count. Input order does not matter. Changed, partial,
duplicate, combined, empty, or unknown task sets throw an unsupported-input error;
malformed tasks throw a Zod error. No task is updated, and `priorityRank` remains
separate from `Task.priority`.

Use `getTaskEstimates(tasks, mode)` for the synchronous fixture API. It delegates to
the existing mock provider and preserves its schema validation and input errors.
Pass the server's `LLM_MODE` value explicitly: `undefined`, an omitted argument,
or `''` defaults to mock; `'mock'` selects mock; `'live'` throws and directs callers
to the asynchronous, guarded `estimateTasks()` service. Other values, including whitespace or different
capitalization, throw an unsupported-mode error. Live never falls back to mock.

The module does not read environment variables itself. A future Supabase Edge
Function can call `getTaskEstimates(tasks, Deno.env.get('LLM_MODE'))`; a Node server
can call `getTaskEstimates(tasks, process.env.LLM_MODE)`. This keeps runtime-specific
environment access at the caller and requires no API key or new dependencies.
Omitting the argument always uses mock, regardless of the ambient environment.

From the repository root, run this offline example with an explicit mode:

```bash
node --experimental-strip-types --input-type=module -e "import { getMockTaskScenarios } from './supabase/functions/_shared/llm/mock-task-scenarios.ts'; import { getTaskEstimates } from './supabase/functions/_shared/llm/task-estimates.ts'; console.log(getTaskEstimates(getMockTaskScenarios()[0].tasks, 'mock'));"
```

Run `npm run test:llm-mock` for focused tests and `npm run check` for the repository
checks. The tests use Node's built-in runner with no additional dependencies.

## Application task mock estimates

`buildApplicationMockEstimates(tasks, limits)` in `application-mock-estimates.ts`
accepts already-validated tasks and session limits on the server. It generates
synthetic estimates without network requests, environment access, or usage writes.
The caller must validate tasks and ownership before invoking it, then validate the
response using `validateTaskEstimatesResponse()`. Guarded invocation and usage
accounting belong at the service boundary.

Exact fixture matches preserve their original estimates when session limits allow.
Other tasks use stored `estimatedMinutes` or the scheduler's `DEFAULT_TASK_MINUTES`.
Descriptions and titles do not determine mock duration. Ordinary tasks are ranked
by deadline instant, then stored priority, then task ID. `Task.priority` remains
unchanged. Input order does not change ranks, and no task is mutated.

Sessions conserve exact minutes and obey the supplied maximum. A task-specific
minimum takes precedence over the supplied default; minimums apply only when
split. Consumers can use the scheduler's `DEFAULT_MIN_SESSION_MINUTES` as that
default. Impossible constraints throw
`GuardrailError('incompatible_duration_constraints')` rather than shortening or
inflating the total.

The provider caps the entire response at `MAX_MOCK_SESSIONS` (1,000 sessions).
This bounds mock allocation, independently of scheduling rules. The count is
checked before allocating each task's sessions. Exceeding the cap throws
`GuardrailError('too_many_mock_sessions')`; no partial result is returned.
This resource bound does not replace the guarded model output-token cap.

When limits change a fixture's split, its rationale is replaced with a deterministic
mock explanation stating the actual total and session count. Unchanged fixtures
retain their exact rationales for compatibility. These outputs are simulated
estimates, not actual LLM predictions; consumers must label them accordingly.

Run `npm run test:application-mock`, `npm run test:llm-mock`,
`npm run test:task-estimates`, `npm run test:scheduler`, and `npm run check`.
Tests include unchanged fixtures, ordinary tasks, ranking, session constraints,
allocation boundaries, and adapted rationales, without a model or network.

AI-use disclosure: Codex implemented the application mock provider and fixture
lookup extraction, with tests for deterministic behavior, duration constraints,
resource bounds, and rationale accuracy.
