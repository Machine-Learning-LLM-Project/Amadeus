# Weekly planning in the app

The Schedule tab calls `plan-week` through the existing Supabase client. The only
body field is a freshly generated `requestId`. Expo Crypto supplies UUIDs on web,
Android and iOS. The current session supplies the bearer token. Task records,
identity, prompts and provider settings are loaded or selected by the server.
Shared endpoint schemas validate both successful replies and structured bodies
from the SDK's `FunctionsHttpError`. Unrecognized bodies and network errors have
an uncertain outcome; neither triggers another planning request.

## Availability

`src/lib/planning-config.ts` sets `planningEndpointEnabled = false`. This is a
public build switch, not a secret or a provider setting. The button and status
text explicitly show that planning is disabled. Existing records, calendar
navigation, refresh, acceptance and rejection remain available. The old local
scheduler and frontend `replace_proposals` path have been removed, including its
automatic retry. There is no local fallback when the endpoint is unavailable.

The frontend switch is not a security boundary. Independently, the handler requires
exact server `PLANNING_ENABLED=true` after token verification. Its default is
disabled, including missing/empty/invalid values. Direct authenticated requests
cannot bypass it. Disabled responses reuse HTTP 503 `invalid_configuration`, which
the app displays as planning not configured. No model/usage or persistence work runs.
PR #12 removes the prior local planner, so releasing this disabled frontend before
an approved replacement endpoint temporarily makes Plan my week unavailable.
Saved schedule viewing, acceptance/rejection and the separate brief remain usable.
See the [configuration table and Fernando handoff](../supabase/functions/plan-week/README.md#fernando-handoff).

Enable the switch only for a build approved for synthetic endpoint testing.
Changing it requires rebuilding/restarting the app. It does not enable server
live mode: Fernando must separately make the endpoint and migrations available,
verify authentication and grants, and retain server `LLM_MODE=mock` and the
default deterministic explanation until live testing is authorized. No new
public environment variables or frontend credentials are needed.

Local Deno type-checking, bundling with the deferred checker, restricted execution
against simulated HTTP, and synthetic frontend/browser verification have passed.
These do not verify hosted Supabase execution, authentication transport, RLS,
persistence or actual OpenAI requests. The intercepted browser adapter does not
exercise the deployed endpoint's availability gate; endpoint tests verify it
separately. The [server configuration table](../supabase/functions/plan-week/README.md#workflow-and-configuration)
distinguishes entirely disabled, backend mock, approved frontend mock, authorized
live estimation and separately enabled paid explanations.

## Results and decisions

A saved complete or partial response causes a fresh database read. The agenda
uses persistent database IDs, never temporary candidate IDs. Notes are shown
only when those records match the projected saved schedule and task/class/
commitment snapshots remain unchanged. Coverage lists estimated effort, work to
cover, accepted time, proposed time, independently calculated outstanding work,
scheduler-reported unplaced time/reasons and warnings. Partial plans show
outstanding work first. A scheduler's failure to place work is not a proof of
mathematical infeasibility. Accepted time is not completed work.

Estimation provenance and explanation provenance have separate labels. Live
estimates label new sessions as AI suggestions; mock estimates do not. Preserved
accepted sessions retain their original provenance. Deterministic explanations
and deterministic fallbacks are labeled separately from LLM explanations.

Failed/unresolved workflows and diagnostic candidates never populate planning
notes. Budget/accounting failures remain visible with plain messages. Conflicts,
uncertain saves, duplicate/in-progress responses and transport uncertainty cause
a refresh according to the endpoint guidance. Acknowledged persistence followed
by a refresh failure is explicitly reported as saved but not refreshed. The
student can use **Refresh schedule** without another planning operation. Loaded
records are retained on refresh failure; raw diagnostics are never displayed.

The existing conditional proposed-to-accepted/rejected update remains intact.
Either decision clears the notes and reloads records. Focus changes clear notes;
account-keyed views and request versions discard stale asynchronous results.
If the student returns while the same operation is still running, its eventual
outcome is handled and saved records are refreshed without another planning
request. Responses that finish while the view is absent do not publish records
or notes into another view.
Overlapping reads use the latest request. A synchronous action lock prevents
rapid clicks, and an account-scoped client lock spans screen remounts within the
app process. Mounting/focusing only reads data; it never plans automatically.
Every new explicit operation gets a new UUID, and no failure is automatically
retried. These controls do not provide distributed idempotency or survive a full
application restart. The backend coordination and snapshot limitations documented
in `supabase/functions/plan-week/README.md` still apply.

## Offline verification

Run `npm run test:planning-client`, all existing offline tests and
`npm run check`. Client tests use the actual Supabase SDK with injected HTTP and
real backend composition with synthetic mock/simulated providers. They perform
no hosted reads, writes or actual model requests.

For a completely simulated browser check, install the project dependencies and
Chrome. The commands below use PowerShell and intentionally disable dotenv
loading. They compile only a fictional public URL/key; no existing credentials
are used. First export with the committed switch still false:

```powershell
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_OFFLINE = '1'
$env:CI = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = 'https://synthetic.invalid'
$env:EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'synthetic-public-key'
npm.cmd exec --offline expo -- export --platform web --source-maps --output-dir dist/planning-disabled
npm.cmd exec --offline tsx -- scripts/planning-web-smoke.mjs dist/planning-disabled --disabled
```

Temporarily set `planningEndpointEnabled = true`, export to
`dist/planning-simulated` with the same synthetic bindings, then restore the
switch to false. Run:

```powershell
npm.cmd exec --offline tsx -- scripts/planning-web-smoke.mjs dist/planning-simulated
```

`CHROME_PATH` can point to an installed Chrome/Chromium executable. The script
serves the export on a loopback-only port and intercepts all page requests before
they leave the browser. Supabase HTTP is simulated, other external application
requests are blocked, and a temporary browser profile contains only synthetic
session data. It exercises the actual auth/navigation/schedule screen at mobile
width: complete/partial results, provenance, persistent IDs, accept/reject,
double clicks, structured HTTP errors, uncertain persistence, refresh/network
failures, navigation, account changes and sign-out while planning. Source maps are checked for
backend/evaluation imports. No service is deployed or invoked on a hosted system.
The browser clock is fixed to the fixture date, and layout checks run while
complete and partial notes are visible.

For interactive testing in an approved synthetic environment, configure only
the existing public Supabase URL/key using the team's normal setup, start the
app, sign in to a synthetic account with preferences, and explicitly click
**Plan my week** once. Confirm persisted proposed records and use accept/reject.
Inspect partial coverage and refresh behavior before another request. Do not
enable live providers as part of frontend verification. Native device/emulator
behavior and the actual hosted gateway still require authorized verification.

Matthew should review the focused Schedule tab changes and shared loading hook;
Fernando should review the new Expo dependency and availability switch. No
shared contracts, scheduler, checker, accounting, migrations or other screens
were changed.

AI-use disclosure: Codex assisted with the frontend integration, synthetic tests,
browser verification and documentation. Checks used simulated requests and
offline builds; no real credentials, paid model calls or hosted resources were used.
