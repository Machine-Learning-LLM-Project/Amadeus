# Authenticated planning

`POST /functions/v1/plan-week` runs authentication, record loading, guarded
planning/correction, explanation and transactional proposal replacement. It is
intended for controlled synthetic testing. It is not deployed by this contribution.

```json
{ "requestId": "00000000-0000-4000-8000-000000000401" }
```

Send the current user's bearer token and `Content-Type: application/json`.
The UUID is a request identifier, not a user identifier. The strict request schema
accepts no other fields; the body is limited to 1,024 bytes. Callers cannot supply
records, identity, provider configuration, clocks, model names, retry/budget limits
or prompt content. CORS follows the existing morning-brief function. OPTIONS is
free of authentication, records and model operations.

## Authentication and records

The entry creates a user client with the bearer header and calls
`auth.getUser(token)`. Identity comes only from that verified response. Client
session persistence and refresh are disabled. `verify_jwt = false` follows the
morning-brief configuration: authentication is enforced inside the handler.

After authentication, only the exact trusted server value `PLANNING_ENABLED=true`
admits planning. Missing, empty, false, invalid or unreadable configuration returns
HTTP 503 with the existing `invalid_configuration` contract, null workflow and
explanation, `persistence: not_attempted`, and no automatic retry or required
reload. No planning records, usage clients, model calls or writes are accessed.
Request bodies, headers, query parameters and frontend settings cannot override
this check. Authentication still runs while disabled. The check applies to new
invocations; switching it off does not cancel already admitted work.

All tasks, classes, commitments, preferences and schedule blocks are loaded by
the user client under RLS. Accepted, rejected and previous proposed blocks are
included; closed tasks remain available for accepted block references. Ownership
is checked again where rows expose it. Existing shared row mappers validate data.
Missing preferences are an error; the endpoint does not invent a timezone or
write defaults.

The current bounds are 100 tasks, 200 classes, 500 commitments and 500 blocks.
Exact counts and explicit limits reject oversized or silently paginated reads
rather than planning from incomplete data. These bounds include old records;
production history retention/loading needs a separate policy.

The five reads produce an immutable in-memory collection, not a transactionally
consistent database snapshot. Records passed into planning are fresh copies, and
one captured planning instant is retained across every attempt. A second complete
read before persistence detects stable changes to relevant records, including
accepted/rejected blocks, task descriptions and preferences.

The service-role client is exposed to the handler only as a usage RPC adapter
that explicitly rejects names other than the two usage RPCs.
It invokes the existing reservation/settlement functions and never reads student
tables or replaces proposals. Proposal writes use the authenticated user client.
No credential, raw record collection, provider response or internal error message
is included in the response or logged by this endpoint.

## Workflow and configuration

`planAndExplainSchedule()` remains the composition entry point. Existing services,
scheduler, checker and accounting implementations are reused. The optional trusted
`explanationMode` override was added to the composition; direct existing callers
retain their previous mode behavior.

The managed runtime supplies `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
`SUPABASE_SERVICE_ROLE_KEY`. Keep service credentials in server secret bindings.
No environment file is loaded by this code.

| Setting | Default | Effect |
| --- | --- | --- |
| Server `PLANNING_ENABLED` | Disabled | Only exact `true` admits authenticated planning |
| Server `LLM_MODE` | `mock` when missing/empty | `live` opts into guarded paid estimation |
| Server `PLANNING_EXPLANATION_MODE` | `mock` when missing/empty | `live` separately opts into paid explanation |
| Server `OPENAI_MODEL` | Allowed model constant | If supplied, must equal `gpt-6-luna` |
| Server `OPENAI_API_KEY` | No credential supplied by this contribution | Existing server secret binding required for live calls |
| Frontend `planningEndpointEnabled` | `false` | Build switch displays/enables the button; **not a security boundary** |

Endpoint availability and provider mode are independent. Enabling the endpoint
does not enable live estimation or live explanation. The frontend has no authority
over any server setting. Viewing records, accepting/rejecting sessions and the
separate morning-brief endpoint do not use this availability gate.

- `LLM_MODE`: omitted or empty means mock estimation; `live` explicitly selects
  guarded live estimation. `OPENAI_API_KEY` and optional allowed `OPENAI_MODEL`
  follow the existing server provider configuration.
- `PLANNING_EXPLANATION_MODE`: omitted, empty or `mock` selects deterministic
  explanation. Only explicit server `live` enables the additional paid operation.
  Invalid values fail before planning/accounting. No request field can override it.

There are at most three total estimation attempts. Default deterministic
explanation adds no model call or usage row, even when estimation is live.
Explicit live explanation adds at most one separately accounted `explain` call
with attempt 1. The maximum is therefore three generations by default or four
with paid explanation enabled; each live generation may have one free counting
request. Existing model/token caps, the team-wide $8 reservation check and unknown
usage holds remain unchanged. Mock estimation still logs its existing zero-cost
usage rows. No automatic paid retries are added.

Correction feedback retains structured block references but removes copies of
validated whole UUID block references from checker prose before existing text checks.
This avoids interpreting UUID digits as a phone number. Other text is checked
unchanged; prefixes within longer identifiers and arbitrary synthetic identifiers
are not exempted from guardrails.

## Persistence

Before writing, `prepareProposalReplacement()` revalidates both result contracts,
their agreement, the selected candidate, ownership, fixed time, original accepted
blocks, expected proposal IDs and the canonical grounded explanation. Estimates
must pass the existing task-specific session semantics; JSON shape and consistent
totals alone do not establish those constraints. Output rationale text is checked
again. Only checked complete or partial workflows with nonblocking explanation/accounting results are
eligible. Failed or unresolved diagnostic candidates cannot be saved. An empty
candidate with outstanding work cannot erase existing proposals. Empty complete
workloads can remove obsolete proposals.

The user client calls existing `replace_proposals` once. It receives original
proposal IDs, mapped new blocks without temporary IDs or owner fields, and validated
accepted-session renumbering instructions. The RPC locks per user and atomically
checks/deletes previous proposals, inserts new proposals and updates accepted
numbering. Accepted times, statuses and provenance remain unchanged. Nothing is
accepted automatically.

The RPC generates persistent IDs and returns no rows. Reload the schedule after
saving; candidate block IDs in the response are temporary planning references.
Use the existing database mappers when displaying the reloaded records.

## Responses and failures

`PlanningRequestSchema`, `PlanningResultSchema` and `PlanningEndpointResponseSchema`
are exported from `shared/`. Responses contain:

- `status`: `saved`, `not_saved` or `error`.
- `requestId`: the validated UUID, or null if unavailable.
- `workflow` and `explanation`: validated results when available; no input task or
  calendar row collection is returned. These expose coverage, unplaced work,
  warnings, violations, provenance and sanitized failure classifications.
- `persistence`: `not_attempted`, `saved`, `conflict`, `rejected` or `unknown`.
- `savedProposalCount`: known only after acknowledged success; otherwise null.
- `reloadRequired`: true after saves, conflicts, uncertain/rejected writes,
  duplicate requests and concurrent-request rejection.
- `error`: a stable allowlisted code or null; `automaticRetryAllowed` is always false.

HTTP 401 indicates missing/invalid authentication; 400 rejects requests; 405 rejects
unsupported methods. HTTP 409 covers missing preferences, local duplicate/in-flight
requests and changed inputs/proposals. HTTP 422 covers invalid/oversized records,
unresolved plans or empty incomplete results. Budget rejection is 429. Configuration,
database, model/accounting and persistence availability failures generally use 503.
Planning failures retain their structured reason when safely available.

`schedule_changed` is a definitive RPC conflict. Recognized permission/constraint
errors are rejected writes. A thrown request, ambiguous RPC error or unexpected
acknowledgement is `persistence_unknown`: it may already have committed. A response
construction failure after the RPC is also uncertain. Reload and
reconcile; do not rerun the paid workflow automatically. Explanation blocking
failures also prevent writes without discarding the independently valid schedule.
An ordinary safely settled explanation fallback remains eligible.

A saved response means proposals were stored, not that the user accepted them or
that every scheduling requirement is proven. The integrated frontend validates
these states, reloads persistent IDs and never automatically repeats planning.
Its existing unavailable message handles the reused `invalid_configuration` code.

## Coordination limits

Each handler instance rejects overlapping planning for the same verified user.
Active markers cannot expire or be evicted. Completed requests retain only
user/request-ID markers for ten minutes after completion, including failed and
uncertain outcomes. If the completion clock fails, that marker remains blocked
until worker reset. User locks are still released. Replaying an ID returns a conflict and
reload guidance. The map holds at most 1,000 unexpired markers and fails closed
when full. It does not cache task data or response bodies.

This is not distributed idempotency or a global rate limit. Other workers, worker
restarts, expired markers and fresh request IDs can trigger additional paid work.
Tests deliberately show two workers charging before a stale save is rejected.
The morning-brief rate check is also a non-atomic ledger count; it is not a durable
planning coordinator. Budget reservations prevent overspending, not duplicate work.

The existing RPC checks proposal IDs, not whole-record revisions. Inputs can change
between the final read and its transaction, and multiple reads do not lock tasks,
classes or accepted blocks. Durable request ownership/idempotency, distributed rate
limits and input-version guards need an owner-reviewed database design. No migration
or accounting change is introduced to claim those guarantees.

## Verification and readiness

Run `npm run test:planning-endpoint`, all existing offline suites and `npm run check`.
Run `usage_budget.sql`, `usage_privacy.sql` and `replace_proposals.sql` only against
an isolated synthetic local database. Local verification applies all migrations to
a fresh PostgreSQL 17 cluster, then runs those three suites and stops the cluster.

The function dependency map follows morning-brief. Deno checks the actual entry.
Local bundling follows the literal deferred checker import into `eval/` and includes
it in the artifact. Restricted execution of that bundle exercises the real Supabase
SDK with synthetic secret bindings and simulated HTTP; network, environment and
file-read permissions are denied. This is packaging/runtime evidence, not a hosted
deployment or live OpenAI verification. Supabase's hosted gateway and actual RLS
transport behavior still need authorized local-stack/hosted verification.

## Fernando handoff

The following are proposed owner-run steps, not commands executed by this
contribution. Confirm the target project before any hosted action. Do not copy,
print or transfer credentials; use existing approved server secret bindings.

1. Confirm the existing migrations are installed: `20261113013343_init_schema.sql`,
   `20261113013502_lock_down_rls_auto_enable.sql`,
   `20261123000100_usage_guardrails.sql`, and `20261202015716_replace_proposals.sql`.
   Verify `replace_proposals(uuid[],jsonb,jsonb)` is executable by authenticated
   users only, and `reserve_llm_usage(jsonb,numeric)` / `finish_llm_usage(jsonb,boolean)`
   by service_role only. Confirm table grants/RLS, preferences and synthetic data.
   Follow the existing owner-reviewed migration process if anything is missing;
   no migration is introduced here.
2. Keep the frontend switch false. Configure the server disabled and mock first:

   ```bash
   npm exec --offline supabase -- secrets set PLANNING_ENABLED=false LLM_MODE=mock PLANNING_EXPLANATION_MODE=mock --remote=wtbzbjxxjnwxvsmnqakt
   npm exec --offline supabase -- functions deploy plan-week --remote=wtbzbjxxjnwxvsmnqakt --no-verify-jwt
   ```

   Syntax was checked against the installed CLI help. Deploy only `plan-week`;
   the handler verifies bearer tokens via Auth. Confirm the packaged checker is
   included. Managed URL/anon/service-role bindings must already be available.
3. In the approved synthetic environment, first verify missing/invalid tokens
   produce 401, then a valid authenticated request produces the structured disabled
   503 without usage or proposal changes. Request body: a fresh UUID `requestId`
   only; retain the existing Supabase session and public client configuration.
4. Enable controlled backend testing without paid calls:

   ```bash
   npm exec --offline supabase -- secrets set PLANNING_ENABLED=true LLM_MODE=mock PLANNING_EXPLANATION_MODE=mock --remote=wtbzbjxxjnwxvsmnqakt
   ```

   Verify complete/partial responses, zero-cost mock usage rows, user-scoped
   proposal replacement and preserved accepted sessions. Use two synthetic users
   to verify each cannot read or change the other's records. Confirm service-role
   access is confined to usage RPCs. Do not infer hosted RLS from local simulations.
5. After approval of that endpoint, set the frontend build switch true and rebuild
   against the approved endpoint. Keep both server provider modes mock. PR #12
   replaces the old local planner: releasing its disabled frontend before a
   replacement endpoint is approved temporarily removes Plan my week. Saved
   schedule viewing and accept/reject remain usable; there is no silent fallback.
6. Only after Fernando/Bayasaa review of configuration, prices/reservations,
   persistent accounting and unknown-usage handling, explicitly authorize a small
   synthetic live smoke test. Existing server credentials must be provisioned
   through the approved secret-management process, not retrieved for this handoff.
   `PLANNING_ENABLED=true LLM_MODE=live PLANNING_EXPLANATION_MODE=mock` permits live
   estimates. `PLANNING_EXPLANATION_MODE=live` is a separate paid opt-in requiring
   approval and its own settlement verification. The frontend can stay false for
   direct backend smoke tests. These steps have not been run here.
7. To stop new planning admissions, set `PLANNING_ENABLED=false` again with the
   same secrets command. Keep/reset the frontend switch false for subsequent
   builds. Do not assume a frontend release disables direct requests, or that
   changing configuration cancels an invocation already running.
   Verify a fresh authenticated request returns the disabled 503 after the server
   configuration propagates; hosted propagation timing has not been verified.

Before production, Fernando/Kadin must resolve the documented scheduler/checker
calendar, session-limit, heuristic and planning-window dependencies in
`../_shared/scheduling-service.md`. The existing usage and replacement migrations
and RPC grants must be installed by the owner. The team must review durable
coordination, snapshot/version guards, authentication exposure, shared contracts,
configuration and record limits. Keep this endpoint restricted to controlled
synthetic accounts and mock mode until those checks are complete.

AI-use disclosure: Codex assisted with the endpoint, contracts, persistence gate,
tests and documentation. Verification used synthetic records, injected clients,
simulated HTTP, in-memory accounting, isolated PostgreSQL and restricted Deno.
No paid requests, hosted changes, deployment, commits or pushes were made.
