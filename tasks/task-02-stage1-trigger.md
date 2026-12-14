# Task 02: Stage 1, state machine and trigger

Goal: both triggers (payment webhook, admin trial) start onboarding through ONE service, exactly once, and every stage change goes through ONE guarded helper.

**Reference:** `reference/stage1-nextjs/` contains tested logic (state transition, onboarding service, webhook and trial handlers, 18 tests) from an earlier Next.js attempt. Port the logic to Fastify/postgres.js with raw SQL. Keep the behaviour and the test list; drop Next/Drizzle specifics.

## Phase A: state machine + onboarding service

Deliver:
1. `src/domain/state.ts`: `STATUSES`, `TRANSITIONS` (event -> from[] -> to, plus `cancelsJobs[]`), and `applyTransition(tx, studentId, event, actor, metadata)` returning `{applied:false}` or `{applied:true, from, to}`.
   - Locks the student row, conditional update on allowed `from`, sets `status_changed_at` and `updated_at` from `virtual_now()`.
   - Writes the `onboarding_events` row in the same tx.
   - Clears `needs_attention` only when its reason is `REMINDERS_EXHAUSTED` or `STUCK` (keep both attention columns consistent: the table has a CHECK).
   - Cancels pending/processing jobs of the types listed in `cancelsJobs` for that student (`FORM_SUBMITTED` cancels `PARENT_FORM_REMINDER`, `CRO_ESCALATION`; `FIRST_LOGIN` cancels `APP_INSTALL_REMINDER`, `CRO_ESCALATION`).
2. `src/domain/onboarding.ts`: `startOnboardingTx(tx, input)` where input = trigger `{type, key}`, contacts, optional `croId`, actor, metadata.
   - Picks the least-loaded active CRO (students not ACTIVE) unless `croId` given (must exist and be active, else `UnknownCro`).
   - Inserts parent, then student with `ON CONFLICT (trigger_key) DO NOTHING RETURNING`; no row => throw `DuplicateTrigger` (the surrounding tx rolls back).
   - Inserts the entry event: `PAYMENT_SUCCEEDED` or `TRIAL_GRANTED`, `from_status` NULL, `to_status` `PARENT_FORM_PENDING`.
   - Leaves a single, clearly named extension point at the end (`// Stage 2 wiring happens here (task 04)`); do not implement Stage 2 yet.
3. `src/lib/validate.ts`: phone normalisation to E.164, zod `contactsSchema` (student_name, optional student_phone, parent_name, parent_phone, parent_email).

Required tests (A): concurrent `applyTransition` x8 applies exactly once; illegal/backward transitions return `applied:false` and leave no event; `FIRST_LOGIN` allowed from `APP_INSTALL_PENDING`; attention clearing rule; jobs cancelled on transition (insert jobs by SQL for the test); `startOnboardingTx` twice with same key => second throws `DuplicateTrigger` and leaves no orphan parent row; no active CRO => `NoActiveCro`.

## Phase B: HTTP endpoints

Deliver:
1. `POST /api/webhooks/payment` (Razorpay-shaped): HMAC-SHA256 of the **raw body** with `PAYMENT_WEBHOOK_SECRET`, constant-time compare against `x-razorpay-signature` (401 on mismatch); require `x-razorpay-event-id` (400). Only `payment.captured` starts onboarding, other events return 200 `{status:"ignored"}`. Student/parent details come from `payload.payment.entity.notes`; invalid => 422 and store nothing.
   - One transaction: insert `payment_events ON CONFLICT (provider,event_id) DO NOTHING`; no row => `200 {status:"duplicate",reason:"event"}`. Else `startOnboardingTx` with `trigger_key = payment:razorpay:<payment id>`; `DuplicateTrigger` => record an audit `payment_events` row linked to the existing student and return `200 {status:"duplicate",reason:"payment"}`. Created => 201.
   - `NoActiveCro` => 503 with full rollback (so the gateway retries and the paid student is never lost).
   - Raw-body access: register a content-type parser for `application/json` that keeps the raw string.
2. `POST /api/admin/trials` (bearer `ADMIN_API_KEY` for now; sessions come in task 08): body = contacts + optional `cro_id`; idempotency from `Idempotency-Key` header, else body `idempotency_key`, else derived `sha256(lower(student_name)|parent_phone)`; 201 created / 200 duplicate with the same `studentId`; unknown CRO => 400.
3. `scripts/send-mock-payment.ts`: sends a correctly signed webhook (args: paymentId, eventId, baseUrl).

Required tests (B), via `app.inject`: all 18 behaviours of `reference/stage1-nextjs/tests/stage1.test.ts` (valid webhook; same webhook 3x sequentially; 10 concurrent identical webhooks => 1 student; new event id same payment => no 2nd student but audit row; two payments => two students; bad signature 401 and nothing stored; non-captured ignored; invalid notes 422; no CRO 503 then retry succeeds; trial auth 401; trial same key twice; 10 concurrent trial clicks; trial without key dedupes; unknown CRO 400; payment and trial end in identical state/history shape).
