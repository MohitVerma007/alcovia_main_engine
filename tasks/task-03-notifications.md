# Task 03: Notification system (outbox, mock providers, retry, fallback)

Goal: "nothing fails silently". Every message is a durable row first, sent later by a separate step that retries, falls back, respects quiet hours and pause, and surfaces failures in `needs_attention`.

## Phase A: templates, enqueue, mock providers, happy-path delivery

Deliver:
1. `src/domain/notifications/render.ts`: `render(template, vars)` replacing `{{name}}`; a missing variable **throws** (loud failure). Load templates from `message_templates` by `(key, channel)` where `active`; missing template throws `MissingTemplate`.
2. `src/providers/`: `sendViaProvider(channel, {to, subject, body, idempotencyKey}, modes)` returning
   `{ok:true, providerMessageId} | {ok:false, kind:'TEMPORARY'|'CHANNEL_UNAVAILABLE'|'INVALID_NUMBER'|'BOUNCED', code, message}`.
   The mock reads per-channel mode from config key `mock_provider`: `ok | temp_fail | unavailable | invalid | bounce` (`invalid` only for phone channels, `bounce` only for EMAIL). Mock success returns id `mock_<uuid>`. Every call is logged.
3. `src/domain/notifications/enqueue.ts`:
   - `enqueueOne(tx, {studentId, jobId?, role, channel, recipient, templateKey, vars, seq, fallbackOf?, due})` renders subject/body, inserts with `ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`. Dedupe key `<studentId>:<templateKey>:<seq>:<role>:<channel>`. `next_attempt_at = nextAllowedSend(max(due, now))`, `max_attempts` from config `retry`, `vars` stored.
   - `enqueueRound(tx, ctx, cfg, {seq, jobId?, parentTemplate?, croTemplate?, studentTemplate?, vars})` creating the standard recipients: **phone leg** = first non-EMAIL channel in `channel_order` (WHATSAPP) to the phone; **email leg** always for parent and CRO; CRO phone leg only if the CRO has a phone; student phone leg only if the student has a phone and a `studentTemplate` is given.
   - `loadStudentCtx(tx, studentId, {lock?: boolean})` joining student, parent, CRO (use `FOR SHARE OF s` when locking).
4. `src/domain/notifications/deliver.ts`: `deliverOne(sql): Promise<'none'|'processed'>` (one transaction: claim one due row with `FOR UPDATE OF n SKIP LOCKED`, joined to students with `NOT automation_paused`, `status='PENDING' AND next_attempt_at <= virtual_now()`, oldest first), `deliverDue(sql, {max=500})` looping until `'none'`.
   - Happy path: call provider, set `status='DELIVERED'`, `attempts+1`, `sent_at`, `delivered_at`, `provider_message_id` (mock delivers immediately).
   - Quiet-hours re-check at delivery: if `now` is outside the window, push `next_attempt_at` to `nextAllowedSend(now)` and do not send.
   - Stage guard map (message not sent, row set `CANCELLED` with `error_message='stage moved on'` if the student is no longer in the allowed stage): `PARENT_FORM_LINK`, `PARENT_FORM_REMINDER`, `CRO_FORM_REMINDER` => `PARENT_FORM_PENDING`. (Task 06 adds the app templates.)
   - `markAttention(tx, studentId, reason)` in `src/domain/attention.ts` (sets reason once, keeps first; `attention_since` set).

Required tests (A): render happy + missing variable throws; enqueue twice with same key => one row; dedupe key format; round creates exactly parent WHATSAPP+EMAIL and CRO WHATSAPP+EMAIL rows (CRO has a phone in seed), none for student unless asked; payment-time-of-day: enqueue at 22:00 IST => `next_attempt_at` is next day 08:00 IST; at 10:00 => immediately due; delivery marks DELIVERED once; paused student's rows are not delivered and are delivered after resume; stage guard cancels; delivery attempted at 21:00 (clock jump) is pushed to 08:00 and not sent; 3 concurrent `deliverDue` calls send each row exactly once (`attempts = 1` everywhere).

## Phase B: failures, retry, fallback, attention

Outcome table to implement in `deliverOne`:

| Provider outcome | Notification | Then |
|---|---|---|
| ok | `DELIVERED` | nothing |
| `TEMPORARY`, attempts < max | stays `PENDING`, `attempts+1`, `next_attempt_at = nextAllowedSend(now + backoff[attempts-1])` (last value repeats), error fields set | retry later |
| `TEMPORARY`, attempts >= max | `FAILED`, `failed_at` | fallback (below) |
| `CHANNEL_UNAVAILABLE` (e.g. not on WhatsApp) | `FAILED` immediately | fallback |
| `INVALID_NUMBER` | `INVALID_NUMBER` | no retry, no fallback, attention `INVALID_CONTACT` |
| `BOUNCED` | `BOUNCED` | no retry, no fallback, attention `INVALID_CONTACT` |

Fallback: next channel in the **phone chain** (`channel_order` without EMAIL, e.g. WHATSAPP -> SMS). Create a new row via `enqueueOne` with `fallbackOf = failed.id`, same template/vars (re-rendered for the new channel), dedupe key with the new channel, due now. If there is no next channel (SMS failed, or the failing row is EMAIL) => attention `DELIVERY_FAILED`. Never create a fallback loop.

Required tests (B): temp_fail WHATSAPP => attempts 1,2,3 with 1/5/30 min backoff then FAILED and an SMS fallback row linked via `fallback_of` that gets DELIVERED; backoff that lands after 20:00 is pushed to 08:00; unavailable WhatsApp => immediate SMS fallback; both phone channels failing => `needs_attention=true, DELIVERY_FAILED`; invalid number => status `INVALID_NUMBER`, no retry/fallback, `INVALID_CONTACT`; email bounce => `BOUNCED`, `INVALID_CONTACT`, WhatsApp copy still delivered; a failure of one recipient does not block others; the CRO row failing also flags the student; the `v_needs_attention` view lists these rows; restart safety: abandon a `deliverOne` transaction mid-way (throw after the provider call) => row is still `PENDING` and is delivered on the next call.

Out of scope: job/reminder scheduling (task 05), HTTP routes (admin tasks).
