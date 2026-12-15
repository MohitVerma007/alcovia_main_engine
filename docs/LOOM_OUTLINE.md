# Loom outline — 12 minutes

## Part 1 — product demo (00:00–06:00)

- **00:00–00:30 — Set context.** Introduce Alcovia: payment or trial enters the pipeline; the system coordinates parent onboarding, app install, first login, adaptive questions and engagement follow-up. Mention that the demo uses mock providers and a disposable local database.
- **00:30–01:10 — Start the flow.** Run `npm run demo` with `ALLOW_DEMO_RESET=true` against the local development database. Show the fresh signed payment and the student entering `PARENT_FORM_PENDING`.
- **01:10–02:00 — Outbox and quiet hours.** Show the parent link in the outbox, then the first reminder's original 22:00 IST due time and its scheduled 08:00 IST time on the next day.
- **02:00–02:50 — Failure and recovery.** Explain the mock WhatsApp outage, visible failed attempt, SMS fallback and idempotent duplicate webhook response. Show that email remains its own delivery leg.
- **02:50–03:40 — Parent setup and install.** Submit the parent form, show the delivered APK link and explain that downloading the APK does not prove installation.
- **03:40–04:25 — App signals.** Record app launch and first login; point out that first login is the authoritative move into questions and cancels install reminders.
- **04:25–05:25 — Adaptive questions.** Answer exam preparation “no”, walk the interest branch and finish onboarding. Show that exam questions and gated content are omitted on that path.
- **05:25–06:00 — Operator view.** Open Pipeline, Needs attention, Outbox and Metrics. Explain stage, automation, attention and message status as separate dimensions.

## Part 2 — design and reasoning (06:00–12:00)

- **06:00–06:55 — Architecture.** Explain the modular monolith: Fastify routes validate and call domain functions; PostgreSQL holds system state, scheduled jobs and the notification outbox. At this scale it avoids an extra Redis/Kafka deployment while SQL transactions and `SKIP LOCKED` give safe concurrent workers.
- **06:55–07:40 — Duplicate prevention.** Walk through unique keys for `(provider,event_id)`, `students.trigger_key`, notification `dedupe_key`, scheduled-job `dedupe_key`, study logs by student/day and missed-session event IDs. Cross-trigger identity merging is intentionally not promised: assignment idempotency covers duplicate events, while global identity resolution would need a product rule.
- **07:40–08:30 — Silent failures.** Explain bounded retries, WhatsApp-to-SMS fallback, independent email, durable error states, Needs attention, stage guards and atomic job effects/`DONE` writes. Leases use real time for process liveness; due work uses the database virtual clock.
- **08:30–09:15 — Decision model.** Facts are derived from answers; ordered rules choose questions; `show_if` prevents contradictory questions and content. An LLM could rewrite already-selected summary text or suggest a CRO label for free-text goals, but cannot route students or enforce constraints.
- **09:15–09:55 — Metrics.** Point out median/p90 payment-to-form time, form-to-login conversion, reminders per completed form, channel failure rates, stuck count, escalation rate and trial-vs-paid conversion. Each definition is printed next to its metric.
- **09:55–10:40 — Left out and known limits.** Name the v1 exclusions: real provider/payment integrations, per-parent quiet hours, multiple languages, role-based admin permissions, delivery callbacks, LLM-driven routing, multi-tenancy and i18n. Also note that pending-session reminders are excluded; recorded missed sessions trigger follow-up. No hosted deployment was performed. PostgreSQL is required for tests and runtime. Compose syntax is validated, but the Docker Engine was unavailable for a build or healthcheck run.
- **10:40–11:40 — What breaks first at 10,000 students.** First, a single worker's throughput: add worker replicas using the existing `SKIP LOCKED` queue. Provider quotas: add per-provider rate limiting. Notification-table growth: partition or archive old history. Admin list query load: preserve pagination and add indexes based on measured query plans. Re-run load checks before choosing capacity.
- **11:40–12:00 — Close.** Show the requirements trace and the green typecheck, full real-Postgres suite, 2,000-student smoke and demo. State any remaining gaps honestly from `PROGRESS.md` before recording the final delivery.
