# PROGRESS

Update this file at the end of every phase. It is the only memory between sessions.

## Status
- [ ] Task 01 A: scaffold, DB, test harness (implementation complete; acceptance validation blocked because Postgres/Docker is unavailable in this environment)
- [ ] Task 01 B: clock, quiet hours, config service (implementation complete; database acceptance tests blocked because Postgres/Docker is unavailable)
- [ ] Task 02 A: state machine + startOnboarding
- [ ] Task 02 B: payment webhook + admin trial endpoint
- [ ] Task 03 A: templates, enqueue, mock providers, happy-path delivery
- [ ] Task 03 B: retry, fallback, error classes, guards, attention
- [ ] Task 04 A: secure tokens + parent page
- [ ] Task 04 B: Stage 2 wiring + resend
- [ ] Task 05 A: job engine, worker, tick, clock API
- [ ] Task 05 B: reminders, quiet-hour push, escalation
- [ ] Task 06 A: form submit + APK
- [ ] Task 06 B: launch ping, first login, app reminders
- [ ] Task 07 A: decision engine (pure)
- [ ] Task 07 B: question APIs, sample tree, graph validation
- [ ] Task 08 A: admin auth, pipeline, student detail
- [ ] Task 08 B: needs attention, outbox, timeline
- [ ] Task 09 A: controls (trial, pause/resume, resend, clock, tick, mock toggles, simulators)
- [ ] Task 09 B: config, template and question editors
- [ ] Task 10 A: stuck sweep, activity ingestion, study-log nudges
- [ ] Task 10 B: missed sessions, inactivity escalation
- [ ] Task 11 A: chaos/e2e tests, demo script
- [ ] Task 11 B: README, Docker, metrics, requirements trace, Loom outline

## Decisions log
(date, task, decision, why)
- 2026-12-14, Task 01 A: Vitest only collects `tests/**/*.test.ts`; the archived Next.js reference tests use framework-specific dependencies and are not part of this project test suite.
- 2026-12-14, Task 01 A: DB reset discovers public tables dynamically and truncates all except `system_clock`, so future data tables are included automatically.
- 2026-12-14, Task 01 B: Store config in the seed's snake_case keys and expose typed camelCase config fields; config load/save performs the mapping and validates both defaults and overrides.
- 2026-12-14, Task 01 B: Quiet-hours calculations use Luxon with the configured IANA zone, keeping server `TZ` out of business-time decisions and supporting daylight-saving transitions.

## Deviations from task files
- Task 01 A: `npm test` could not complete its Postgres-backed checks because no server is listening on localhost:5432 and Docker Desktop's daemon is unavailable. `npm run typecheck` passes.
- Task 01 B: Added `src/lib/clock.ts`, `src/lib/time/quietHours.ts`, `src/domain/config.ts`, and tests in `tests/quiet-hours.test.ts` and `tests/clock-config.test.ts`. Test execution is blocked by the same unavailable Postgres service; Vitest's required global reset also means pure quiet-hours cases cannot run in isolation under the current harness.

## Known gaps
- Task 01 A: start Postgres (for example with `docker compose up -d db`), then run `npm run db:reset && npm test`; no DB acceptance test result is available yet.
- Task 01 B: Re-run `npm run db:reset && npm test` after Postgres is available to validate the clock and config SQL against the real database. Pure quiet-hours cases were exercised with a direct TSX smoke check for morning, evening, and year rollover; the timezone table test remains unverified through Vitest.

## Schema changes made after the initial db/schema.sql
(none yet)
