# Task 10: Stage 6, ongoing monitoring and nudges (working example)

Goal: after onboarding, the system watches engagement and acts on its own, using the same job engine, quiet hours and configuration. This is the lowest-priority task: only start it when tasks 01-09 and 11A are green. A small, correct example beats a big one.

## Phase A: stuck sweep, activity ingestion, study-log nudges

Deliver:
1. **Stuck sweep** inside `runTick`: one idempotent SQL statement flags students whose time in a stage exceeds `stuck_threshold_hours[stage]` (not paused, not already flagged) with attention `STUCK`. Clearing already happens in `applyTransition`.
2. **Monitoring start**: sweep in `runTick` that moves `ONBOARDED -> ACTIVE` via `applyTransition(MONITORING_STARTED)` and schedules the Stage 6 jobs for that student (`STUDY_LOG_NUDGE` for the next occurrence of `stage6.study_log_nudge_student_at` IST, `INACTIVITY_CHECK` daily). Idempotent through job dedupe keys.
3. **Activity ingestion** (header `x-app-key`): `POST /api/app/activity` `{student_id, kind: STUDY_LOG|APP_OPEN|CLASS_ATTENDED|CLASS_MISSED|MENTOR_SESSION_MISSED, log_date?, metadata?}` => `activity_logs` row; updates `students.last_activity_at` for STUDY_LOG/APP_OPEN. Idempotent for `STUDY_LOG` per student per IST date.
4. **`STUDY_LOG_NUDGE` handler** (seq = IST date as number yyyymmdd): ACTIVE student, not paused, no `STUDY_LOG` for that IST date => nudge the **student** (phone leg). Then schedule a follow-up job (`STUDY_LOG_NUDGE`, seq `<date>9` or a payload `{phase:"parent"}`) at `now + stage6.study_log_nudge_parent_after_hours`; if still missing => nudge the **parent** (and no one else). Always schedule the next day's job. All via `enqueueRound` / `scheduleJob` so quiet hours apply. Add templates `STUDY_LOG_NUDGE_STUDENT`, `STUDY_LOG_NUDGE_PARENT` to the seed.

Required tests (A): stuck sweep flags only past-threshold students, once; ONBOARDED student becomes ACTIVE with jobs scheduled exactly once even with concurrent ticks; log submitted before 18:00 => no nudge; missing log => student nudge at 18:00 IST, parent nudge 4h later but pushed to 08:00 next day if beyond 20:00 (use 18:00 + 4h = 22:00 => 08:00); log submitted between the nudges => parent never nudged; paused student gets nothing; idempotent activity ingestion.

## Phase B: missed sessions, inactivity escalation

Deliver:
1. **Missed class / mentor session**: ingesting `CLASS_MISSED` or `MENTOR_SESSION_MISSED` enqueues (in the same transaction) a round to student, parent and CRO (`SESSION_MISSED_*` templates, add to seed; dedupe by event id so replays do nothing). A "pending session" reminder is out of scope; mention in README.
2. **`INACTIVITY_CHECK` handler** (daily): if no `STUDY_LOG`/`APP_OPEN` for `stage6.inactivity_days` => CRO escalation with **context** in the message and on the student page: days inactive, last activity time, missed study logs count (last 7 days), missed sessions count, the last 3 notifications sent to the parent and their delivery status. Flag attention `STUCK` (reason text via a new `attention_reason='INACTIVE'` if you add it to the CHECK; log the schema change). Re-escalate at most every `escalation.repeat_every_hours`, up to `maxEscalations`, never repeat while a CRO message is still pending.
3. Show Stage 6 context on the admin student page (activity timeline).

Required tests (B): missed session => three recipients each get one message, replaying the same event is a no-op; inactivity of 3 days => exactly one CRO escalation with the context fields present in the body; activity resets the escalation state; repeat limits honoured; quiet hours and pause respected; context message lists accurate counts.
