# Task 04: Secure tokens, parent page, Stage 2 wiring

Goal: when a student enters the pipeline the parent gets a unique, expiring, non-guessable link by WhatsApp and email, the CRO is told, and the first reminder is scheduled, all inside the same transaction as student creation.

## Phase A: tokens + parent page

Deliver:
1. `src/domain/tokens.ts`:
   - `issueToken(tx, studentId, cfg, now, {reason})`: insert a row first to get `id`, derive `token = base64url(HMAC_SHA256(TOKEN_SECRET, id))`, store `sha256(token)` hex in `token_hash`, `expires_at = now + tokenTtlHours`. Revoke any live token of that student first (`revoked_at = now`) in the same tx; the partial unique index `uq_one_live_token` must never be violated.
   - `deriveLink(tokenId)` => `${APP_BASE_URL}/parent/${token}` (plaintext is never stored, only recomputed).
   - `getOrIssueLink(tx, studentId, cfg, now)`: reuse the live, unexpired token's link; otherwise issue a new one. This is what reminders call, so reminders carry a working link and the old messages keep working until expiry.
   - `lookupToken(sql, token)` => `{state: 'valid'|'expired'|'used'|'revoked'|'unknown', tokenId?, studentId?}` looked up by hash with constant-time safety (hash compare happens in SQL equality on the hash, which is fine).
   - `consumeToken(tx, tokenId)` sets `used_at` only if still unused/unrevoked/unexpired (returns boolean).
2. `GET /api/parent/:token` => `{state, studentFirstName?}`; 404 body for unknown token, nothing else leaks (no parent contact data, no other students). `GET /parent/:token` => server-rendered page: valid => greeting with the student's first name and the form (fields: parent confirms parent name/phone/email, student phone optional, a few free fields; the POST target is `/api/parent/:token/submit` and is implemented in task 06); expired/used/revoked/unknown => clear message with no data. Add a per-IP rate limit (`@fastify/rate-limit`, e.g. 30/min) to both routes.

Required tests (A): DB never contains the plaintext token (scan all text columns of `onboarding_tokens`); derived link equals the one in the message; second `issueToken` revokes the first; two concurrent `issueToken` calls leave exactly one live token; expiry via clock advance => `expired`; `getOrIssueLink` reuses within TTL and re-issues after; unknown token => `unknown`; page for another student's token never shows foreign data; rate limit returns 429 after the limit.

## Phase B: Stage 2 wiring and admin resend (domain only)

Deliver:
1. `src/domain/jobs/schedule.ts`: `scheduleJob(tx, {studentId, jobType, seq, due, payload})` inserting with `run_at = nextAllowedSend(due)`, `original_due_at = due`, `dedupe_key = <TYPE>:<studentId>:<seq>`, `ON CONFLICT DO NOTHING`. (The engine that runs them is task 05.)
2. Complete the extension point in `startOnboardingTx`: inside the same transaction, issue the token, `enqueueRound` with `seq = 0` using templates `PARENT_FORM_LINK` (parent) and `CRO_NEW_STUDENT` (CRO), and schedule reminder #1 (`PARENT_FORM_REMINDER`, seq 1) at `now + reminderIntervalMinutes`. If `maxReminders = 0`, schedule the `CRO_ESCALATION` job instead (payload `{stages:["PARENT_FORM_PENDING"]}`).
3. `resendParentLink(tx, studentId, actor)` (admin override): student must be `PARENT_FORM_PENDING`; issue a fresh token (revokes the old), enqueue a round with `PARENT_FORM_LINK` using seq `resend-<n>` where n = count of previous resend events, log an `onboarding_events` row `MANUAL_RESEND`. It bypasses automation_paused (override) but still follows quiet hours.

Required tests (B): payment webhook => exactly 1 token, 4 notification rows (parent WHATSAPP+EMAIL, CRO WHATSAPP+EMAIL), 1 reminder job at +4h; payment at 22:00 IST => notifications due 08:00 next day while the job `original_due_at` = 02:00 and `run_at` = 08:00; duplicate webhook creates no extra rows (all counts unchanged); rollback test: force an exception after `startOnboardingTx` inside the webhook transaction => no student, no token, no notifications, no payment_event; resend revokes old link and old link page says `revoked`; resend twice produces two distinct sends; `maxReminders=0` schedules the escalation job.
