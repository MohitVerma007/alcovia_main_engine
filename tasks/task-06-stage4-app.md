# Task 06: Stage 4, form submission, APK, install and first-login detection

Goal: when the parent submits, the system reacts immediately (no polling), sends the APK link to parent and student, and keeps following up under the same rules until first login.

## Phase A: form submit + APK delivery

Deliver:
1. `POST /api/parent/:token/submit` (rate limited): zod-validated body (parent confirmations, optional `student_phone` normalised to E.164, free-form `data`). One transaction:
   - `lookupToken` must be `valid`, else 410 (expired/used/revoked) or 404 (unknown).
   - `consumeToken` (false => 409, a concurrent submit won).
   - Insert `parent_form_submissions` (UNIQUE per student; conflict => treat as duplicate, 200 idempotent response); save `student_phone` on the student if provided.
   - `applyTransition(FORM_SUBMITTED)`; `applied:false` => idempotent 200.
   - Set `students.form_submitted_at`.
   - Enqueue APK messages: templates `APP_LINK` to the parent (phone leg + email) and to the **student phone leg only if a student number exists**; CRO gets `CRO_FORM_COMPLETED` (informational). APK link from `APK_URL` env.
   - Schedule `APP_INSTALL_REMINDER` seq 1 at `now + interval` (payload `{stages:["APP_INSTALL_PENDING","APP_INSTALLED"]}`).
2. Add seed templates (and keep `db/seed.sql` the source): `APP_LINK`, `APP_REMINDER`, `CRO_APP_REMINDER`, `CRO_FORM_COMPLETED` (all three channels each). Extend the stage guard: `APP_LINK`, `APP_REMINDER`, `CRO_APP_REMINDER` => `APP_INSTALL_PENDING` or `APP_INSTALLED`.
3. Wire the parent HTML form so a successful submit shows a "thank you" page.

Required tests (A): submit => status `APP_INSTALL_PENDING`, token used, event logged, form reminder job cancelled; APK sent to parent (WhatsApp+email) and student phone when given, not when absent; same token submitted twice or 10x concurrently => exactly one transition and one set of APK messages (count by dedupe key), later calls return an idempotent/410 response and never 500; expired token => 410 and no state change; revoked (resent) token => 410; submit for a student whose automation is paused still transitions (parent action is never blocked) but pending reminders defer; no data leaks across students.

## Phase B: launch ping, first login, app reminders

Deliver:
1. `POST /api/app/ping` (event `APP_LAUNCHED`) and `POST /api/app/first-login` (event `FIRST_LOGIN`), authenticated by header `x-app-key = APP_API_KEY` and body `{student_id}` (v1 simplification, noted in README: real app would use a signed session). Both idempotent: repeated calls return 200 with `{applied:false}`. `first-login` from `APP_INSTALL_PENDING` also logs a synthetic `APP_LAUNCHED` event (lost ping). Sets `first_launch_at` / `first_login_at` (launch time is backfilled if missing). `first-login` cancels app reminder jobs (via `cancelsJobs`).
2. Handler `APP_INSTALL_REMINDER` (seq k), same rules and shape as the Stage 3 handler: guard stages, `enqueueRound(seq=k, parentTemplate='APP_REMINDER', studentTemplate='APP_REMINDER' (student phone leg only), croTemplate='CRO_APP_REMINDER')`, next due from actual send time with quiet-hours shift, after `maxReminders` schedule `CRO_ESCALATION` (payload stages = both app stages), attention `REMINDERS_EXHAUSTED`. Reuse code from task 05, do not copy-paste.
3. Document the detection logic in a code comment on the endpoints: download is not install; ping = installed; first login = activation.

Required tests (B): ping moves `APP_INSTALL_PENDING -> APP_INSTALLED` once; ping twice no change; first login from `APP_INSTALLED` and directly from `APP_INSTALL_PENDING` (with synthetic launch event) lands in `QUESTIONS_IN_PROGRESS`; first login cancels reminders and a queued-but-unsent app reminder is `CANCELLED` by the guard; wrong/missing `x-app-key` => 401; unknown student => 404; app reminders keep coming (4h, quiet hours, 08:00 push) until first login; max reminders then escalation with attention; full chain test payment -> reminders -> submit -> APK -> app reminders -> ping -> first login using the clock helpers; `status_changed_at` equals the transition time (admin "stuck for" correctness).
