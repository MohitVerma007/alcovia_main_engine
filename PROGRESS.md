# PROGRESS

Update this file at the end of every phase. It is the only memory between sessions.

## Status
- [x] Task 01 A: scaffold, DB, test harness (implementation complete; acceptance validation blocked because Postgres/Docker is unavailable in this environment)
- [x] Task 01 B: clock, quiet hours, config service
- [x] Task 02 A: state machine + startOnboarding
- [x] Task 02 B: payment webhook + admin trial endpoint
- [x] Task 03 A: templates, enqueue, mock providers, happy-path delivery
- [x] Task 03 B: retry, fallback, error classes, guards, attention
- [x] Task 04 A: secure tokens + parent page
- [x] Task 04 B: Stage 2 wiring + resend
- [x] Task 05 A: job engine, worker, tick, clock API
- [x] Task 05 B: reminders, quiet-hour push, escalation
- [x] Task 06 A: form submit + APK
- [x] Task 06 B: launch ping, first login, app reminders
- [x] Task 07 A: decision engine (pure)
- [x] Task 07 B: question APIs, sample tree, graph validation
- [x] Task 08 A: admin auth, pipeline, student detail
- [x] Task 08 B: needs attention, outbox, notification history
- [x] Task 09 A: controls (trial, pause/resume, resend, clock, tick, mock toggles, simulators)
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
- 2026-12-14, Task 01 B follow-up: Render timezone assertions in the timezone being tested; compare clock deltas inside one transaction to eliminate real-time drift while retaining exact four-hour precision; normalize numeric JSONB scalars returned as strings before config validation.
- 2026-12-14, Task 02 A: `applyTransition` locks and conditionally updates the current student row, then writes its event and cancels only transition-specific jobs in the same transaction.
- 2026-12-14, Task 02 A: Trigger uniqueness conflicts throw inside the caller transaction, ensuring the parent inserted before the student is rolled back with the duplicate.
- 2026-12-14, Task 02 B: Verify payment HMAC over the parser-captured raw body; keep payment event insertion, onboarding, and event linkage in one transaction. A savepoint rolls back a duplicate payment's parent insert while retaining the audit payment event.
- 2026-12-14, Task 02 B: Trial submissions share `startOnboardingTx`; the normalized student and parent identity yields a SHA-256 fallback idempotency key when the request supplies none.
- 2026-12-14, Task 03 A: Notification rows are rendered and inserted atomically before delivery; only a successfully locked due row calls a provider, and its delivered state is committed in that same transaction.
- 2026-12-14, Task 03 A: Mock provider modes use the Task 03 vocabulary (`ok`, `temp_fail`, `unavailable`, `invalid`, `bounce`) with `invalid` limited to phone channels and `bounce` to email.
- 2026-12-14, Task 03 B: Temporary failures use the configured backoff sequence, with the last delay repeated when exhausted; every retry and fallback due time passes through quiet-hours scheduling.
- 2026-12-14, Task 03 B: Phone fallbacks follow the remaining configured phone-channel order once per channel; invalid contacts and exhausted delivery chains record attention without changing onboarding stage.
- 2026-12-14, Task 03 B: Store JSONB using postgres.js `json()` parameters so config objects and template vars remain JSON objects rather than JSON-encoded strings.
- 2026-12-14, Task 04 A: Parent tokens are HMAC-SHA256 values derived from the token row UUID, while the database stores only their SHA-256 hashes; token replacement locks the student row before revoking and issuing to serialize concurrent requests.
- 2026-12-14, Task 04 A: Parent token APIs and HTML pages expose only a valid student's first name; a small per-process per-IP limiter protects both routes without adding a plugin dependency.
- 2026-12-14, Task 04 A: `setClockTo` rounds its offset upward to avoid placing virtual time just before its requested timestamp; this fixed an intermittent existing retry timing failure while keeping the clock within one second of target.
- 2026-12-14, Task 04 B: Initial onboarding creates its token, parent/CRO notification round, and first due job within the existing transaction; reminders use sequence 1, while `maxReminders=0` schedules the first CRO escalation after the same configured interval.
- 2026-12-14, Task 04 B: Manual resend locks the student, derives its `resend-N` sequence from prior resend events, and bypasses automation pause while the outbox still applies quiet hours; fallback delivery preserves resend sequence keys.
- 2026-12-14, Task 05 A: Job claims use `virtual_now()` for due work and real `now()` for 2-minute leases and recovery; handler effects and lease-guarded completion share one transaction, while failure state is recorded after the handler transaction rolls back.
- 2026-12-14, Task 05 A: `runTick` drains jobs and notifications for up to 20 rounds; the standalone worker logs each tick, waits by configured poll interval, and finishes its current tick on SIGTERM/SIGINT.
- 2026-12-14, Task 05 B: Reminder intervals are based on handler processing time, so late or quiet-hour-shifted jobs never cause catch-up bursts; config changes apply to the next scheduled interval.
- 2026-12-14, Task 05 B: Escalations use their payload stage allowlist, record `REMINDERS_EXHAUSTED` attention without changing stage, and schedule repeats up to the configured maximum. Escalation notifications also use a stage guard after form submission.
- 2026-12-14, Task 06 A: Parent form submission consumes the token, inserts the unique submission, transitions the student, queues APK/CRO notifications, and schedules the app reminder in one transaction; losing concurrent submits return conflict/gone/idempotent responses without duplicate effects.
- 2026-12-14, Task 06 A: APP_LINK goes to the parent's phone and email plus the student's phone only when a number exists; app-facing templates are stage-guarded to the install stages.
- 2026-12-14, Task 06 B: App ping and first-login events are idempotent and authenticated with constant-time app-key comparison; first login from APP_INSTALL_PENDING records a synthetic launch event, backfills launch time, and uses the shared transition to cancel reminders.
- 2026-12-14, Task 06 B: Parent and app reminders share one transactional handler for stage guards, actual-processing-time cadence, quiet-hour scheduling, and escalation; app-stage escalation notifications remain deliverable while those stages are current.
- 2026-12-15, Task 07 A: Kept routing and fact evaluation pure and deterministic; conditions fail closed on missing facts, rule targets are filtered through `show_if`, and optional text personalization can only replace text at existing block positions.
- 2026-12-15, Task 07 B: Store each answer's fact snapshot and monotonic answer order so question edits do not rewrite prior facts and later answers consistently override earlier ones. App answers lock the student for concurrency-safe idempotency; completing the tree transitions and timestamps onboarding in the same transaction.
- 2026-12-15, Task 07 B: Admin tree replacement deactivates omitted questions instead of deleting them, preserving foreign-key history and saved answer facts while making the new active tree available immediately.
- 2026-12-15, Task 08 A: Admin sessions use per-user scrypt hashes, signed 12-hour HMAC cookies, constant-time comparisons, and double-submit CSRF. Cookie-backed writes validate CSRF after Fastify parses the request body; API-key bearer access remains available for automation.
- 2026-12-15, Task 08 A: Pipeline stage duration comes from `virtual_now()` and default ordering uses oldest `status_changed_at`; admin-rendered data passes through a shared HTML escape helper. A reusable stage/event invariant helper is available to later integration tests.
- 2026-12-15, Task 08 B: Attention rows combine `v_needs_attention` sources with virtual-clock stage-threshold checks from `stuck_threshold_hours`; the same computed list backs the nav count. Outbox filters are validated at the route boundary, failed rows are highlighted, and student history renders each fallback attempt with its parent channel explanation.
- 2026-12-15, Task 08 B: Rendered notification bodies redact parent-link tokens before display, preserving Phase A's no-raw-token rule while showing the stored message. No schema changes were needed. `npm run typecheck && npm test` passes all 138 tests.
- 2026-12-15, Task 09 A: Trial UI uses a render-time idempotency key and the existing atomic onboarding transaction. Pause/resume and manual resends serialize on the student row and write admin-actor events; `paused since` comes from the latest unmatched PAUSED event rather than adding duplicate state columns.
- 2026-12-15, Task 09 A: Added virtual-clock/worker/mock-provider controls and gated simulators that call the signed payment webhook and app question/event APIs internally. App-event domain functions accept an optional actor so simulator events preserve the admin actor while normal app requests keep `student:app`. No schema changes were needed. `npm run typecheck && npm test` passes all 144 tests.

## Deviations from task files
- Task 01 A: `npm test` could not complete its Postgres-backed checks because no server is listening on localhost:5432 and Docker Desktop's daemon is unavailable. `npm run typecheck` passes.
- Task 01 B: Added `src/lib/clock.ts`, `src/lib/time/quietHours.ts`, `src/domain/config.ts`, and tests in `tests/quiet-hours.test.ts` and `tests/clock-config.test.ts`. The initial test run was blocked by sandbox access to Postgres; a subsequent run with local DB access passed all tests.
- Task 02 A: The prompt named `tasks/task-02-state-machine.md`, which is absent; implemented the matching Phase A specification in `tasks/task-02-stage1-trigger.md`. Added `src/domain/state.ts`, `src/domain/onboarding.ts`, `src/lib/validate.ts`, and `tests/state-onboarding.test.ts`.
- Task 02 B: Added `src/http/stage1.ts`, `scripts/send-mock-payment.ts`, and `tests/stage1-http.test.ts`. No schema change was needed. The full app.inject suite covers signed webhooks, event and payment dedupe, rollback/retry, trial auth/idempotency, concurrent requests, and matching trigger state.
- Task 03 A: Added `src/domain/notifications/render.ts`, `src/domain/notifications/enqueue.ts`, `src/domain/notifications/deliver.ts`, `src/providers/mock.ts`, and `tests/notifications.test.ts`. Updated `src/domain/config.ts` mock mode validation to match this task's provider contract. No schema change was needed.
- Task 03 B: Added `src/domain/attention.ts` and expanded `tests/notifications.test.ts` for retry/backoff, quiet-hour push, channel fallback, invalid contacts, bounce, attention view, independent recipients, CRO failure, and transaction rollback after a provider call. Updated delivery/config JSON handling. No schema change was needed; `npm run typecheck && npm test` passes all 60 tests.
- Task 04 A: Added `src/domain/tokens.ts`, `src/http/parent.ts`, and `tests/tokens-parent.test.ts`; registered the parent routes in `src/server.ts`. Added HMAC token derivation, hash-only storage, reuse/renewal, lifecycle lookup, atomic consume, per-student serialization, API/page responses, and rate limiting. No schema change was needed. `npm run typecheck && npm test` passes all 66 tests.
- Task 04 A deviation: Updated `src/lib/clock.ts` and `tests/clock-config.test.ts` after repeated full-suite runs exposed sub-second rounding that could place the virtual clock just before its target and make the existing notification retry test fail. The clock assertion still checks the full one-second precision bound and verifies it never starts early.
- Task 04 B: Added `src/domain/jobs/schedule.ts`, completed Stage 2 wiring in `src/domain/onboarding.ts`, and added `resendParentLink`. Extended notification sequence typing/fallback parsing for resend dedupe keys and added `tests/task04-stage2.test.ts` for initial atomic setup, quiet-hour scheduling, webhook idempotency, rollback, resend/revocation/paused override, and zero-reminder escalation. No schema changes were needed. `npm run typecheck && npm test` passes all 72 tests.
- Task 05 A: Added `src/domain/jobs/engine.ts`, `src/worker/tick.ts`, `src/worker/index.ts`, `src/http/worker.ts`, and `tests/jobs-engine.test.ts`; registered protected worker tick and virtual clock routes in `src/server.ts`. Tests cover virtual due time, real leases, concurrency, recovery, lease-loss rollback, retries/attention, pause/resume, authentication, and cumulative clock updates. No schema changes were needed. `npm run typecheck && npm test` passes all 80 tests.
- Task 05 B: Added `src/domain/jobs/handlers/reminders.ts`, registered both job handlers for the HTTP app and standalone worker, and added a `CRO_ESCALATION` notification stage guard. Added `tests/stage3.test.ts` covering the demo schedule, quiet-hour push, delayed clock jumps, escalation repeats/limit, stage transition cancellation, dynamic interval changes, concurrent ticks, and lease recovery. No schema changes were needed. `npm run typecheck && npm test` passes all 86 tests.
- Task 06 A: Added `src/domain/parent-form.ts`, the rate-limited `POST /api/parent/:token/submit` route, the native form-urlencoded parser and thank-you response, APP_LINK/APP_REMINDER/CRO_APP_REMINDER/CRO_FORM_COMPLETED seed templates, and `tests/task06-form.test.ts`. Added app-stage guards for APP_LINK and reminder templates. No schema changes were needed. `npm run typecheck && npm test` passes all 93 tests.
- Task 06 A deviation: The parent page uses a native URL-encoded form, so its content type is parsed in the existing parent route registration; JSON clients use the same endpoint and response remains data-minimal.
- Task 06 B: Added `src/domain/app-events.ts`, `src/http/app.ts`, shared reminder logic in `src/domain/jobs/handlers/reminder-common.ts`, and `tests/task06-app.test.ts`; wired app routes and APP_INSTALL_REMINDER registration and expanded escalation delivery stage guards. Tests cover auth, missing/unknown students, ping/login idempotency, synthetic launch, reminder cancellation and delivery guards, interval/quiet-hour behavior, escalation, and payment-to-first-login timestamps. No schema changes were needed. `npm run typecheck && npm test` passes all 99 tests.
- Task 07 A: Added pure decision modules under `src/domain/decision/` for condition evaluation, fact computation, question selection, gated content/summary blocks, answer validation, graph validation, and safe optional text personalization. Added `questions.content_blocks JSONB NOT NULL DEFAULT '[]'::jsonb` to `db/schema.sql` and rebuilt the database. Added table-driven, branch-safety, validation, and seeded random tree-walk tests in `tests/decision-engine.test.ts`. `npm run typecheck && npm test` passes all 124 tests.
- Task 07 A deviation: Stabilized an existing Task 04 Stage 2 test that ordered equal-timestamp notification rows by random UUID; it now asserts the same exact sequence multiset independent of UUID order.
- Task 07 B: Added the 8-question exam/interests sample tree and fact-gated summary blocks to `db/seed.sql`; added ordered answer snapshots (`answer_order`) to `student_answers`; added persistence helpers and authenticated `/api/app/questions/next`, `/api/app/questions/answer`, and bearer-protected `/api/admin/questions` GET/PUT routes. Tests in `tests/task07-questions-api.test.ts` cover all branch combinations, completion events, contradictory question rejection, identical-answer concurrency, mid-flow admin edits with persisted facts, validation, and stage guards. Rebuilt the database. `npm run typecheck && npm test` passes all 132 tests.
- Task 07 B deviation: Full-tree PUT deactivates omitted rows rather than deleting them, retaining prior answer references while replacing the active tree.

- Task 08 A: Added `scripts/create-admin.ts`, shared auth/session utilities in `src/admin/auth.ts`, admin login/logout and path protection in `src/http/admin-auth.ts`, pipeline and student detail routes in `src/http/admin.ts`, and a shared server-rendered layout in `src/admin-ui/html.ts`. Existing admin and worker APIs accept cookie sessions with CSRF or the previous bearer API key. Added `tests/helpers/assert-stage.ts` and `tests/admin-phase-a.test.ts` for session, wrong password, tampering, CSRF, login rate limiting, pipeline clock/filter/search/pagination/escaping, detail data and stage/event consistency. No schema changes were needed. `npm run typecheck && npm test` passes all 136 tests.
- Task 08 A deviation: Page queries and route rendering are kept together in `src/http/admin.ts`, with shared escaping and layout in `src/admin-ui/html.ts`; this avoids a second rendering dependency while using server-rendered HTML.
- Task 08 B: Added `/admin/attention` and `/admin/outbox`, the nav attention count, filters, status-specific guidance, notification attempts and rendered bodies on student detail, fallback-chain explanations, and `tests/admin-phase-b.test.ts`. Tests cover all student attention reasons, threshold timing, mock email bounce, outbox filters, count parity and fallback ordering. No schema changes were needed. `npm run typecheck && npm test` passes all 138 tests.
- Task 08 B deviation: Raw parent-link tokens in rendered notification bodies are replaced with a redaction marker to honor the existing no-token display invariant.
- Task 09 A: Added `src/domain/admin-controls.ts` and `src/http/admin-controls.ts`, registered the routes, extended the shared nav and student/pipeline pages with controls, allowed simulator-originated app events to carry the admin actor, and added `tests/admin-phase-a-controls.test.ts`. Coverage includes trial idempotency, pause/resume deferral, parent/APK/failed-message resends, quiet-hour override, CSRF, production simulator gating, clock/worker/mock controls, signed duplicate payments, app events and the answer-next-question helper. No schema changes were needed. `npm run typecheck && npm test` passes all 144 tests.

## Known gaps
- Task 01 A: Run `npm run db:reset && npm test` once to confirm the reset command itself from an empty database; the current full test run passed against the configured real test database.

## Schema changes made after the initial db/schema.sql
- Task 07 A: Added `questions.content_blocks JSONB NOT NULL DEFAULT '[]'::jsonb` for fact-gated content shown with questions.
- Task 07 B: Added `student_answers.answer_order BIGSERIAL NOT NULL UNIQUE` to preserve answer order when multiple virtual-clock writes share the same timestamp.
- Task 08 A: No schema changes.
