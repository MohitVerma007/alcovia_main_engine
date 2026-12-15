# Alcovia onboarding engine

Alcovia moves a paid or trial student through parent onboarding, app install, first login, adaptive questions and engagement monitoring. Admins can inspect the pipeline, outbox, attention queue and metrics.

## Run and demo

Copy `.env.example` to `.env` and set local secrets. Run `docker compose up --build`, or run `npm i`, `npm run db:reset`, `npm run dev` and `npm run worker` in separate terminals. Create an admin with `node --env-file=.env --import tsx scripts/create-admin.ts <email> <password>`. With the server running, `ALLOW_DEMO_RESET=true npm run demo` exercises the full flow and resets the configured database; use only a disposable local database. The same story is available in Admin → Controls and Simulators.

## Assumptions

- Payment details arrive in payment notes; WhatsApp is tried before SMS and email is independent.
- Quiet hours apply to every message in one configured timezone. Reminder intervals start at actual send time.
- Six reminders are followed by CRO escalation every 24 hours, at most three times. Parent links expire after 72 hours.
- App authentication uses a shared key in v1. Mock delivery is immediate.
- Pending-session reminders are out of scope; the engine reacts to recorded missed sessions.
- Routing stays rule-based and auditable. An optional LLM could rewrite selected summary text or suggest CRO labels for free-text goals, but it must not choose questions or override branch rules.

See [deployment notes](docs/DEPLOY.md), the [requirements trace](docs/REQUIREMENTS_TRACE.md), and the [12-minute Loom outline](docs/LOOM_OUTLINE.md).
