# AGENTS.md: Alcovia Zero-Touch Onboarding Engine

You are building a take-home project end to end, **one task phase per session**. Read this whole file, then `PROGRESS.md`, then the task file the human names. You have no memory between sessions: `PROGRESS.md` is your memory.

## 1. What we are building
An engine that takes a student from "paid" (or "trial granted") to "active user", with no manual chasing: parent onboarding link, reminders with IST quiet hours, APK link, install/first-login detection, adaptive in-app questions, ongoing nudges, and an admin panel to watch and control everything. The assignment text is the source of truth for scope; this file records the design decisions already made.

**Deadline: 15 Dec 2026, 8:00 PM IST.** Evaluation weights: Reliability & correctness 30%, System design 20%, Product judgment 20%, Admin panel & operability 15%, Decision model/AI use 10%, Code quality 5%. When in doubt, spend effort on reliability and correctness, not on UI polish.

## 2. Fixed stack (do not change)
- Node.js 22, TypeScript (strict), ESM. Run everything with `tsx` (no build step required). `npm run typecheck` uses `tsc --noEmit`.
- **Fastify 5** for HTTP. **postgres** (postgres.js) with hand-written SQL. No ORM.
- **zod** for validation at every boundary. **luxon** for time zones. **vitest** for tests.
- PostgreSQL 14+ (16 recommended). Needs real Postgres: tests rely on `FOR UPDATE SKIP LOCKED`, partial unique indexes, concurrency.
- Admin panel: **server-rendered HTML** from the same Fastify app (template strings or `eta`/`ejs`, plain forms, tiny vanilla JS only where needed). No React/Next, no frontend build.
- Workers: a separate Node process in the same repo (`src/worker/index.ts`) plus `POST /api/worker/tick` for fast-forward demos.
- Providers (SMS, WhatsApp, email, payments): **mocked**. Outbox = the `notifications` table.

## 3. How you work each session
1. Read `AGENTS.md`, `PROGRESS.md`, the named task file. Do **only the phase requested** (A or B).
2. Reuse what exists. Check `reference/` (proven Stage 1 logic from an earlier Next.js attempt: port the logic, drop the Next-specific parts).
3. Write tests with the code, not after. Tests must hit a **real Postgres**.
4. Before finishing: `npm run typecheck && npm test` must be green. Fix, do not skip or delete tests.
5. Commit: `task-XX phase-Y: <summary>`.
6. Update `PROGRESS.md`: tick the phase, list files added, decisions taken, deviations from the task, known gaps. Be honest about anything not done.
7. Never leave silent TODOs. Anything unfinished goes into PROGRESS.md "Known gaps".

If a task file and this file conflict, this file wins; log the conflict in PROGRESS.md.

## 4. Environment setup
- `.env.example` documents all variables. Tests use `DATABASE_URL=postgres://alcovia:alcovia@localhost:5432/alcovia_test`.
- Quickest DB: `docker compose up -d db` (task 01 creates the compose file). If Docker is unavailable: `apt-get update && apt-get install -y postgresql`, start it (`service postgresql start`), create role/db `alcovia` and `alcovia_test`.
- The DB is rebuilt from `db/schema.sql` + `db/seed.sql` (no migration history in v1). Schema changes are allowed **only as edits to those files**, additive where possible, and must be logged in PROGRESS.md. Re-run `npm run db:reset` after changing them.

## 5. Architecture contract (non-negotiable; this is what graders look for)
**State machine** (see `docs/state_machine.pdf`): `PARENT_FORM_PENDING -> APP_INSTALL_PENDING -> APP_INSTALLED -> QUESTIONS_IN_PROGRESS -> ONBOARDED -> ACTIVE`. Both triggers (payment, trial) go straight to `PARENT_FORM_PENDING`. Transitions are forward-only and use one helper, `applyTransition`: a conditional `UPDATE ... WHERE status IN (allowed from)` with the row locked, plus the `onboarding_events` row, in the caller's transaction. `FIRST_LOGIN` is allowed from `APP_INSTALL_PENDING` too (lost launch ping).

**Four independent dimensions, never mixed:** stage (`students.status`), automation (`automation_paused`), attention (`needs_attention` + `attention_reason`), notification status (`notifications.status`). A failed message never changes the stage. Exhausted reminders set `needs_attention`, they do not change the stage.

**Idempotency keys (all enforced by UNIQUE constraints, never by "check then insert"):**
- `payment_events(provider, event_id)` and `students.trigger_key` = `payment:razorpay:<payment_id>` or `trial:<idempotency key>`.
- `notifications.dedupe_key` = `<studentId>:<templateKey>:<seq>:<role>:<channel>`; `scheduled_jobs.dedupe_key` = `<JOB_TYPE>:<studentId>:<seq>`.
- Use `INSERT ... ON CONFLICT DO NOTHING RETURNING` and treat "no row returned" as "already done".

**Atomicity:** the trigger record (payment event) and the student are created in one transaction. Student creation, token, first notifications and first reminder job are one transaction. A job's effects and its `DONE` mark are one transaction.

**Time:** store UTC `timestamptz`. All business logic reads time from the DB virtual clock (`virtual_now()` via `src/lib/clock.ts`), never `new Date()`/`now()`, so fast-forward works. **Exception:** worker lease timestamps (`locked_until`) use real `now()`, because they describe real process liveness. IST is applied only inside `quietHours.ts`; behaviour must be identical whatever `TZ` the server runs in.

**Quiet hours:** send window is `[08:00, 20:00)` IST (configurable). It applies to **every** notification (initial link, reminders, retries, fallbacks, escalations), enforced twice: at enqueue (`next_attempt_at = nextAllowedSend(now)`) and again at delivery. Out-of-window times are pushed to the next 08:00 IST, never skipped, never sent at night.

**Reminder schedule:** next due = `actual send time + interval` (not original due time), so a pushed reminder does not cause a burst. The job stores `run_at` (after quiet-hours shift) and `original_due_at`. Defaults: interval 240 min, max 6 reminders, then wait one more interval, then escalate. **Escalation** = student gets `needs_attention=true, reason=REMINDERS_EXHAUSTED`, CRO gets a "call the parent" message, repeating every 24h up to 3 times. Stage unchanged. All configurable.

**Job engine:** jobs live in `scheduled_jobs`. Claim with `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING`, set a lease (`locked_until = now() + 2 min`, real time), reclaim expired leases. Students with `automation_paused` are excluded from claiming (jobs are deferred, not deleted). The handler runs inside one transaction and finishes with `UPDATE ... SET status='DONE' WHERE id AND status='PROCESSING' AND locked_by=$worker`; zero rows means the lease was lost, so throw and roll back. Failures: retry with backoff, then `FAILED` + attention. No `setTimeout`/in-memory timers for business timing.

**Notifications (outbox pattern):** rows are created `PENDING` with `next_attempt_at`; a separate delivery step sends each row in its own transaction (`FOR UPDATE SKIP LOCKED`, limit 1). Pass the notification id to the provider as idempotency key. Retry with backoff (config `retry`), then fall back along the phone chain WHATSAPP -> SMS (the email leg is independent). `INVALID_NUMBER` and `BOUNCED` are never retried and go straight to Needs Attention. Before sending, re-check: student not paused, still in a stage for which that template makes sense (stage guard), inside the send window.

**Secure links:** token = HMAC-SHA256(`TOKEN_SECRET`, tokenRowId) base64url. Only `sha256(token)` is stored, so a DB leak exposes no live link and reminders can re-derive the same link. TTL default 72h, single use, at most one live token per student (partial unique index), re-issued automatically when expired, revoked on admin resend. The parent page shows only that student's first name and the form.

**Install detection:** APK download is not installation. `APP_LAUNCHED` ping = installed. First successful login = activation (authoritative), which cancels all reminders.

**Decision engine (Stage 5): rule-based.** Answers produce *facts*; questions and content blocks carry `show_if` conditions over facts; ordered `next_rules` pick the next question. A question or block whose `show_if` fails is never shown. An LLM may only (optionally, behind a flag, with deterministic fallback) rewrite the wording of text blocks the rules already selected. It never selects questions, never enforces constraints.

## 6. Repo layout (follow it; small deviations are fine if logged)
```
src/
  server.ts              buildApp() + listen
  config/env.ts
  db/client.ts
  lib/clock.ts, lib/time/quietHours.ts
  domain/                config, state (transition), onboarding, tokens, notifications, jobs, decision, engagement
  providers/             mock sms/whatsapp/email
  http/                  routes: webhooks, admin API, parent, app, worker (thin: validate -> call domain -> respond)
  admin-ui/              server-rendered pages
  worker/index.ts, worker/tick.ts
db/schema.sql  db/seed.sql
scripts/ (db-init, db-reset, create-admin, send-mock-payment, demo)
tests/  tests/helpers/
tasks/  reference/  docs/
```
Domain functions that must be atomic take a `Tx` and never open their own transaction (name them `...Tx`). Public entry points such as `runTick` and `deliverOne` open theirs. Routes stay thin.

## 7. Conventions
- Validate input with zod at routes; normalise phones to E.164 (bare 10 digits => +91) and lowercase emails.
- Errors are loud: log with fastify's pino logger, return proper status codes. Never swallow exceptions.
- Webhook/endpoints that are safe to retry return 2xx on duplicates and 5xx when nothing was stored.
- No secrets in the repo. Constant-time comparison for secrets and signatures.
- Keep functions small and named for the business action. Comment the *why* of concurrency-sensitive SQL.

## 8. Tests
- vitest, `fileParallelism: false`, real Postgres test DB, reset between tests via `tests/helpers/db.ts` (truncate data tables, reset clock offset, re-run seed).
- Concurrency tests use `Promise.all` over real DB connections.
- Clock helpers: `setClockTo("2026-12-14 10:00 IST")`, `advanceClock(minutes)`.
- Every task phase lists required tests. Add more if you find a gap.

## 9. Priorities if time runs short
Must have (in order): tasks 01-06 (Stages 1-4 reliable), 08-09 (admin panel basics), 07 (Stage 5 slice), 11 (README, demo, hardening). Nice to have: task 10 (Stage 6 working example). Cut UI polish first, never cut tests for reliability paths.

## 10. Out of scope for v1 (do not build; mention in README "left out")
Real SMS/WhatsApp/email/payment integrations, per-parent quiet hours, multi-language templates, role-based admin permissions, delivery webhooks from providers (mock marks delivered immediately), LLM-driven routing, multi-tenant, i18n.

## 11. Task index
| Task | Title | Phases | Depends on |
|---|---|---|---|
| 01 | Foundation: scaffold, DB, clock, quiet hours, config | A, B | none |
| 02 | Stage 1: state machine, trigger, webhook, trial | A, B | 01 |
| 03 | Notification system: outbox, mock providers, retry, fallback | A, B | 01 |
| 04 | Secure tokens, parent page, Stage 2 wiring | A, B | 02, 03 |
| 05 | Job engine + Stage 3 follow-ups and escalation | A, B | 04 |
| 06 | Stage 4: form submit, APK, install/first-login detection | A, B | 05 |
| 07 | Stage 5: adaptive onboarding decision engine | A, B | 06 |
| 08 | Admin panel I: auth, pipeline, student detail, needs attention | A, B | 06 |
| 09 | Admin panel II: controls, config/template/question editors, simulators | A, B | 07, 08 |
| 10 | Stage 6: monitoring and nudges (working example) | A, B | 09 |
| 11 | Hardening, demo script, README, Docker, requirements trace | A, B | all |

## 12. Prompts the human will use
- `Read AGENTS.md and PROGRESS.md. Do tasks/task-0X-....md Phase A only.`
- `Read AGENTS.md and PROGRESS.md. Do tasks/task-0X-....md Phase B only.`
