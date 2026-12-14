# Task 05: Job engine and Stage 3 follow-ups

Goal: the durable scheduler that survives restarts, and the Stage 3 behaviour: reminders to parent and CRO every 4 hours inside 08:00-20:00 IST, escalation after the maximum.

## Phase A: job engine, worker, tick, clock API

Deliver:
1. `src/domain/jobs/engine.ts`:
   - `claimJobs(sql, workerId, limit)`: single `UPDATE scheduled_jobs SET status='PROCESSING', locked_by=$1, locked_until=now()+interval '2 minutes', attempts=attempts+1 WHERE id IN (SELECT j.id FROM scheduled_jobs j JOIN students s ON s.id=j.student_id WHERE NOT s.automation_paused AND ((j.status='PENDING' AND j.run_at <= virtual_now()) OR (j.status='PROCESSING' AND j.locked_until < now())) ORDER BY j.run_at LIMIT $2 FOR UPDATE OF j SKIP LOCKED) RETURNING ...`. Lease uses **real** `now()`; due-ness uses `virtual_now()`.
   - Handler registry `registerHandler(jobType, fn(tx, job, ctx) => 'done' | 'cancelled')`.
   - `processJob(sql, job, workerId)`: one transaction = handler effects + final `UPDATE ... SET status=<DONE|CANCELLED>, completed_at, locked_until=NULL WHERE id=$ AND status='PROCESSING' AND locked_by=$worker`; 0 rows => throw `LeaseLost` (rolls the whole tx back, no failure recorded).
   - On exception: record `last_error`; if `attempts < max_attempts` back to `PENDING` with `run_at = virtual_now() + 2^attempts minutes`; else `FAILED` and `markAttention(STUCK)`.
2. `src/worker/tick.ts`: `runTick(sql, {workerId})` = loop { process due jobs; `deliverDue`; } until a round does nothing (cap 20 rounds). Returns counts.
3. `src/worker/index.ts`: separate process, polls `runTick` every `WORKER_POLL_SECONDS`, graceful SIGTERM (finish current tick), logs each tick summary, never crashes on a tick error (log, continue).
4. HTTP (bearer `ADMIN_API_KEY` for now): `POST /api/worker/tick`; `GET /api/admin/clock`, `POST /api/admin/clock` with `{advance_minutes}` | `{set_to: ISO}` | `{reset:true}` returning clock info.

Required tests (A): job due only when `run_at <= virtual_now`; claim marks PROCESSING with lease; two concurrent claimers never get the same job; expired lease is reclaimed (set `locked_until` in the past by SQL) and processed once; stale worker that lost its lease cannot commit effects (simulate by changing `locked_by` mid-handler => LeaseLost, effects rolled back); handler exception => retry with backoff then FAILED + attention STUCK; paused student's job is not claimed and runs after resume; tick endpoint requires auth; clock endpoints work and `advance_minutes` is cumulative.

## Phase B: reminder and escalation handlers

Deliver `src/domain/jobs/handlers/reminders.ts`, registered at startup:

**`PARENT_FORM_REMINDER` (seq k)**, inside one transaction:
1. Load student ctx `FOR SHARE`. If status != `PARENT_FORM_PENDING` return `'cancelled'`.
2. If `k > maxReminders` (config lowered mid-flight) schedule the escalation now and return done.
3. Link = `getOrIssueLink`. `enqueueRound(seq=k, jobId, parentTemplate='PARENT_FORM_REMINDER', croTemplate='CRO_FORM_REMINDER', vars incl. reminder_no=k, max_reminders)`.
4. `due = now + reminderIntervalMinutes` (from the **actual** processing time). If `k < maxReminders` schedule reminder k+1 at `due`; else schedule `CRO_ESCALATION` seq 1 at `due` with payload `{stages:["PARENT_FORM_PENDING"]}`. `scheduleJob` applies the quiet-hours shift and stores `original_due_at`.

**`CRO_ESCALATION` (seq e)**: student must still be in one of `payload.stages` (else cancelled). `markAttention(REMINDERS_EXHAUSTED)`; if `escalation.notifyCro`, enqueue CRO messages with template `CRO_ESCALATION` (vars `escalation_no=e`, `max_reminders`); if `e < maxEscalations` schedule `CRO_ESCALATION` seq e+1 at `now + repeatEveryHours`. Parent reminders stop simply because no more are scheduled. Stage is **not** changed.

Required tests (B), in `tests/stage3.test.ts`:
- **Demo scenario (must pass, also used for the Loom):** clock at 14 Dec 2026 10:00 IST; payment; tick => 4 notifications delivered. Advance to 14:01, tick => reminder 1 delivered (4 rows). Advance to 18:02, tick => reminder 2 delivered; reminder 3's job has `original_due_at` = 22:02 and `run_at` = 15 Dec 08:00 IST. Set clock to 15 Dec 07:59, tick => nothing sent. Set clock to 08:00:30, tick => reminder 3 delivered, and reminder 4 `run_at` = 12:00:30 (from actual send time, no burst).
- A 2-day clock jump sends only one reminder (no catch-up burst).
- `maxReminders=2`: after reminder 2 and one more interval, escalation runs: CRO escalation delivered, `needs_attention=true/REMINDERS_EXHAUSTED`, status still `PARENT_FORM_PENDING`, no parent reminder 3 ever; escalation repeats every 24h up to `maxEscalations` then stops.
- Parent submits the form (call `applyTransition FORM_SUBMITTED`): pending reminder job cancelled; a reminder notification already enqueued but undelivered is `CANCELLED` by the stage guard; attention `REMINDERS_EXHAUSTED` is cleared.
- Config change (`reminder_interval_minutes=60`) takes effect for the next scheduled job.
- Two workers ticking concurrently (`Promise.all(runTick x3)`) produce no duplicate notifications for any reminder (count by dedupe key).
- Restart safety: process killed after claim (simulate: claim, never finish, expire lease) => exactly one effect set after recovery.

Out of scope: app-install reminders (task 06), admin UI.
