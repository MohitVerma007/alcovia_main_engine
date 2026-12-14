# Task 08: Admin panel I, auth, pipeline, student detail, needs attention

Goal: an ops person can see the whole system without asking an engineer. Server-rendered pages from the same Fastify app under `/admin`. Plain, fast, readable; no front-end framework. Layout with a nav: Pipeline, Needs attention, Outbox, Config, Questions, Controls (the last three come in task 09, link them as "coming soon" until then).

## Phase A: auth, pipeline, student detail

Deliver:
1. Auth: `admin_users` table. `scripts/create-admin.ts <email> <password>` (scrypt via `node:crypto`, per-user salt, `scrypt$salt$hash` format). `POST /admin/login`, `POST /admin/logout`. Session = signed cookie (HMAC with `SESSION_SECRET`, payload adminId + expiry, `HttpOnly`, `SameSite=Lax`, `Secure` in production), 12h. A `requireAdmin` hook protects all `/admin/*` and `/api/admin/*` and `/api/worker/*`; the old bearer `ADMIN_API_KEY` keeps working for API calls (scripts/tests). Login rate limited. CSRF: all state-changing admin forms carry a per-session CSRF token checked server-side (double submit).
2. `GET /admin` pipeline: one row per student: name, parent, CRO, **stage**, **time in stage** (human readable from `status_changed_at` using the virtual clock), automation (running/paused), attention badge + reason, last notification status, trigger (payment/trial). Filters by stage, attention, paused, trigger; text search by name/phone/email; pagination (50/page); counts per stage at the top (funnel). Sort by "stuck longest" by default.
3. `GET /admin/students/:id`: header with all fields, stage timeline built from `onboarding_events` (event, from->to, actor, time), pending/done jobs list (type, seq, run_at, original_due_at, status, attempts, last_error), parent form submission summary (read-only), answers given so far. No raw tokens ever shown.

Required tests (A): unauthenticated => redirect to login / 401 for API; wrong password rejected, timing-safe; cookie tamper => rejected; CSRF failure => 403; pipeline shows correct stage and "stuck for" after clock advance; stage shown equals `students.status` and equals the last `onboarding_events.to_status` for every student after a full scripted journey (data-correctness invariant: write this as a reusable helper `assertStageMatchesEvents()` used by later tests too); filters and pagination; HTML-escape test (student name containing `<script>` renders escaped).

## Phase B: needs attention, outbox, timeline polish

Deliver:
1. `GET /admin/attention`: from `v_needs_attention` plus computed rows: failed sends (FAILED), bounced emails, invalid numbers, students flagged by reason (`REMINDERS_EXHAUSTED`, `DELIVERY_FAILED`, `INVALID_CONTACT`, `STUCK`), and **stuck students** (time in stage over `stuck_threshold_hours[stage]` even if not flagged). Each row: why, since when, suggested action text, link to the student. Count badge in the nav.
2. `GET /admin/outbox` and the per-student notification tab: every notification with time, student, recipient role, channel, recipient, template, status, attempts, error, `fallback_of` chain indicator, and the **rendered body** (this is the "show what would have been sent" view). Filters by status/channel/role/date; failed rows highlighted.
3. In the student page, show attempts per notification and a clear explanation for fallback chains ("WhatsApp failed after 3 attempts, SMS sent").

Required tests (B): each attention reason appears with the right message after provoking it (use mock provider modes and clock jumps); stuck-student rows appear only past the threshold; a bounced email shows as BOUNCED not as a generic failure; outbox filters; the nav count equals the list length; fallback chain displayed in order.

Out of scope: any mutation (task 09).
