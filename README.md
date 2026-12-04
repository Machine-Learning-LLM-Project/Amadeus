# Amadeus

An LLM-powered planner for college students. Add your tasks, classes, and commitments. Amadeus estimates how long each task takes, ranks them, builds a schedule around your classes that meets every deadline, checks it for conflicts, and explains the plan. You accept or reject each suggestion, and a morning brief sums up your day.

Built with Expo (React Native + TypeScript), Supabase, and the OpenAI API.

> **Working with an AI assistant?** Read [AGENTS.md](AGENTS.md) first. It has the rules every contributor and agent must follow.

## Team

| Name | Area |
| --- | --- |
| Fernando | App setup, Supabase, scheduler, web build, README |
| Gilberto | LLM connection, schemas, estimates and priorities, the loop, AI-use disclosure |
| Matthew | Screens, demo video |
| Kadin | Synthetic data, test runner, schedule checker, baseline, error analysis |
| Bayasaa | Usage log and monthly limit, guardrails, morning brief prompt, privacy test |

## Setup

Prerequisites: [Node.js](https://nodejs.org/) 22.13+ (24 LTS recommended; see `.nvmrc`), npm, and git.
To run on a device or emulator, also install one of: the Android emulator (Windows/macOS), the iOS simulator (macOS, via Xcode), or the Expo Go app on your phone. A web browser works everywhere.

```bash
git clone https://github.com/Machine-Learning-LLM-Project/Amadeus.git
cd Amadeus
npm install
cp .env.example .env        # Windows (PowerShell): Copy-Item .env.example .env
```

Fill in `.env`:

- `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`: from the Supabase dashboard (Project Settings → API keys), or ask Fernando.
- `OPENAI_API_KEY`: shared privately within the team. Only needed for live LLM runs.
- Keep `LLM_MODE=mock` unless you are testing LLM features.

**Never commit `.env`.**

## Run the app

```bash
npx expo start
```

Then press `w` for web, `a` for the Android emulator, or `i` for the iOS simulator (macOS), or scan the QR code with Expo Go. Use **Create account** on the sign-in screen the first time. Use a made-up email if you like, since email confirmation is off during development.

Weekly planning is disabled until the authenticated backend is approved for testing.
The server independently requires exact `PLANNING_ENABLED=true`; its default is
disabled. The frontend build switch is not a security boundary. PR #12 replaces
the old local planner, so shipping it disabled before approving a replacement
endpoint temporarily makes Plan my week unavailable; no local fallback remains.
Saved schedules and accept/reject controls remain available. See
[weekly planning integration](docs/planning-frontend.md) for configuration, result
handling and completely simulated local browser checks.
See the [server configuration table and owner handoff](supabase/functions/plan-week/README.md)
for mock testing, deployment proposals, authorized live estimation and optional
paid explanations. Endpoint availability does not change provider mode.
Local Deno type-checking/bundling, restricted simulated execution and synthetic
browser verification have passed. Hosted execution, auth transport, RLS,
persistence and actual OpenAI requests remain unverified.

## Checks

```bash
npm run check        # typecheck + lint + secret check (also runs in CI on every PR)
npm run check:rls    # privacy test: a second user can't read or change the first user's data
```

## Project layout

| Path | What's there |
| --- | --- |
| `src/app/` | Screens (Expo Router). Tabs: Tasks, Classes, Schedule, Brief |
| `src/components/` | Shared UI components |
| `shared/` | Zod schemas and types shared by the app, backend, and evaluation ([details](shared/README.md)) |
| `supabase/` | Database migrations (tables + Row Level Security) and edge functions |
| `eval/` | Synthetic students, test cases, and the test runner *(coming soon)* |
| `docs/` | [Course requirements](docs/course-requirements.md), [proposal](docs/proposal.md), [team plan](docs/team-plan.md), [API access](docs/api-access.md) |

## Reproduce the evaluation

Gilberto's four assigned cases and two synthetic weekly profiles are executable:

```bash
npm run eval:gilberto -- eval/gilberto/results.json
npm run test:gilberto-evaluation
```

The evaluation currently exits 1 because mock G2 estimates 60 minutes against an
independent 120-minute reference (50% error; tolerance 30%). Other mock cases
pass. The scripted G2 provider passes but is not actual model-quality evidence.
See [results, metric definitions, demonstration and handoff](docs/scheduling-evaluation.md).

*TODO (Kadin, Fernando):* how to run the 20 test cases for our system and the baseline, and where results are written.

## Models and usage

The fixed workflow is Rank → Build → Check → Retry → Explain. The LLM estimates
and ranks; deterministic code places sessions and an independent checker reports
violations. It is not an autonomous agent: code owns the order, allowed operations,
termination and a maximum of three **total** planning attempts. Corrections may
change ranks and session splits, while retaining initial estimated durations and
protected workload requirements; smaller estimates cannot manufacture coverage.

Server `LLM_MODE=mock` is the default. Live estimation uses the allowed
`gpt-6-luna` Responses provider with guarded input/output and token caps. Input
counting supports atomic budget reservations before each generation; settlement
logs actual usage, and uncertain usage retains its reservation. The application
budget is $8/month. No actual model verification is claimed here.

The authenticated endpoint defaults to a deterministic grounded explanation.
Trusted `PLANNING_EXPLANATION_MODE=live` permits one additional guarded generation;
the bound is three estimation generations by default, or four including that
optional explanation. Displayed essential explanation facts are rendered
deterministically and validated. Only eligible settled outcomes can reach the
user-scoped transactional proposal replacement; sessions still need acceptance.
The frontend invokes the endpoint, reloads persistent IDs, and never silently
falls back to local planning. Its availability switch remains disabled by
default. [Frontend setup](docs/planning-frontend.md) and the
[evaluation handoff](docs/scheduling-evaluation.md) document remaining limitations.

*TODO (Bayasaa, Fernando):* models used (`gpt-6-luna` via the course OpenAI project), usage and cost summary from the usage log.

## AI-use disclosure

ChatGPT assisted with planning, implementation decisions and review. Codex
assisted with implementation, automated testing, debugging, source inspection,
synthetic evaluations and documentation for estimation, guarded providers,
orchestration, bounded corrections, grounded explanations, endpoint persistence
and frontend integration. Verification used synthetic data, mock or scripted
providers, isolated SQL suites in the backend review, restricted Deno checks and
intercepted browser responses. No actual OpenAI verification, deployed endpoint
execution, hosted integration or comprehensive scheduling correctness is claimed.

- **Project scaffold** (Expo setup, `shared/` schemas, `.env.example`, `.gitignore`, CI, AGENTS.md, docs formatting): generated with Claude Code, then reviewed and run locally by Fernando.
