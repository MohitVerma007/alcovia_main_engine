# reference/: proven Stage 1 logic (earlier Next.js + Drizzle attempt)

These files passed 18 tests against real Postgres and a live server (duplicate webhooks, 10-way concurrency, rollback on no CRO). The stack has since changed to **Node.js + Fastify + postgres.js (raw SQL)**, so do **not** copy files verbatim. Port the logic and keep the behaviour:

- `transition.ts`: `applyTransition` (row lock + conditional update + event row). Add `cancelsJobs` and attention-clearing as described in task 02.
- `onboarding.ts`: `startOnboardingTx`, `DuplicateTrigger`, CRO picking.
- `payment-webhook.route.ts`, `admin-trials.route.ts`: request handling, dedupe layers, status codes. Replace `Request/Response` with Fastify handlers; keep the raw-body HMAC check.
- `tests/`: the test list to reproduce (task 02 phase B).

Differences to remember: no Drizzle (write SQL with postgres.js), `timestamptz` come back as `Date`, Stage 2 wiring is added later (task 04), admin auth is replaced by sessions (task 08).
