# Task 09: Admin panel II, controls, editors, simulators

Goal: the admin can operate and configure everything from the UI: grant trials, pause/resume, manual resend, change rules, and run the demo (fast-forward) without touching the database. All mutations are CSRF-protected, validated, and recorded in `onboarding_events` (actor `admin:<id>`).

## Phase A: controls and simulators

Deliver:
1. **Grant trial** page/form: contacts + optional CRO select; the form embeds a one-time `idempotency_key` generated at render, so a double click cannot create two students. Shows the result ("created" / "already exists" with link).
2. **Pause / resume automation** buttons on the student page (and bulk on the pipeline list). Pause sets the flag and logs an event; jobs and notifications are deferred (not deleted) and resume re-evaluates by simply becoming claimable again. Show clearly "paused since ...".
3. **Manual resend** (override, labelled as such): resend parent form link (task 04 `resendParentLink`), resend APK link (new `resendApkLink` domain fn mirroring it, seq `resend-<n>`, only in app stages), re-send a specific FAILED notification (creates a new row via `enqueueOne` with `fallbackOf` unset and seq `resend-<n>`). Overrides ignore `automation_paused` but still follow quiet hours. All logged.
4. **Controls page** (`/admin/controls`): virtual clock widget (current virtual time in IST, buttons +1h, +4h, +1 day, set to datetime, reset), "Run worker now" (calls `runTick`, shows counts), mock provider toggles per channel (ok/temp_fail/unavailable/invalid/bounce) writing config key `mock_provider`.
5. **Simulators page** (`/admin/simulators`, hidden unless `NODE_ENV!=production` or `ENABLE_SIMULATORS=true`): send a signed mock payment webhook (calls the real endpoint internally, including a "send duplicate" button), open the parent form link of a student, "App: launch" and "App: first login" buttons for a student, answer-next-question helper. This is what the Loom demo uses.

Required tests (A): trial double submit => one student; pause blocks reminders and delivery, resume sends them; resend produces a new token and message and invalidates the old link; resend of a FAILED row; override still respects quiet hours; every mutation without CSRF => 403; every mutation writes an event with the admin as actor; simulators disabled in production mode; clock widget moves the clock and "Run worker now" fires due reminders.

## Phase B: config, template and question editors

Deliver:
1. **Config page** (`/admin/config`): editable form for `reminder_interval_minutes`, `max_reminders`, `quiet_hours` (timezone select + from/until), `token_ttl_hours`, `channel_order` (ordered), `retry`, `escalation`, `stuck_threshold_hours`. Server-side validation with the same zod used by `saveConfigKey` (task 01); show inline errors; show "last updated by/at". Explain each field with one-line help text including the default and why (e.g. "6 reminders ≈ 2 days of 8-20h windows; more than that is spam").
2. **Templates page** (`/admin/templates`): list by key and channel, edit subject/body with a variable cheat-sheet and a **live preview** rendered with sample data; reject unknown variables and missing required ones (`{{link}}` is required for `PARENT_FORM_LINK`).
3. **Question tree editor** (`/admin/questions`): list questions in flow order, edit text, type, options, `is_start`, `priority`, `show_if`, `sets_facts`, `next_rules`, `content_blocks` (JSON editors with validation messages are acceptable, but offer a form for the simple parts), activate/deactivate, "Validate tree" button showing `validateQuestionGraph` errors/warnings, a read-only preview of the path for a chosen set of sample answers ("if answer X then next is Y"). Saves bump `version`; rejected if graph has errors.
4. Every config/template/question change logged to a simple `admin_audit` log table (add to schema: id, admin_id, action, target, before, after, at) and shown on a `/admin/audit` page.

Required tests (B): invalid config rejected with message and unchanged; changing the interval changes the next scheduled reminder (end-to-end with the clock); changing quiet hours to 09:00-17:00 pushes a 18:00 reminder to 09:00 next day; template with unknown variable rejected; template edit changes the next rendered message; a cycle introduced in the question editor is rejected; editing a branch rule changes what a student sees next; audit rows written with before/after.
