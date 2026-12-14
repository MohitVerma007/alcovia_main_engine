# Task 01: Foundation (scaffold, DB, clock, quiet hours, config)

Goal: a running Fastify + Postgres skeleton with a trustworthy test harness, the virtual clock, the IST quiet-hours function and typed config. Everything later builds on these, so correctness here matters more than speed.

## Phase A: scaffold, database, test harness

Deliver:
1. `package.json` (type: module) with scripts: `dev` (tsx watch src/server.ts), `start`, `worker`, `typecheck`, `test`, `db:init`, `db:reset`. Dependencies: fastify, postgres, zod, luxon; dev: typescript, tsx, vitest, @types/node, @types/luxon.
2. `tsconfig.json` strict, `noUncheckedIndexedAccess` optional.
3. `src/config/env.ts`: zod-parsed env: `DATABASE_URL`, `PORT` (3000), `PAYMENT_WEBHOOK_SECRET`, `ADMIN_API_KEY`, `SESSION_SECRET`, `TOKEN_SECRET`, `APP_API_KEY`, `APP_BASE_URL`, `APK_URL`, `WORKER_POLL_SECONDS` (10). Fail fast with a clear message. Provide `.env.example`.
4. `src/db/client.ts`: postgres.js pool (singleton), types `Sql`/`Tx`, `withTx(fn)`, `isUniqueViolation(e)` (code 23505). Parse `timestamptz` as JS `Date` (configure postgres.js types) so domain code never handles raw strings.
5. `scripts/db-init.ts` applies `db/schema.sql` then `db/seed.sql`; `scripts/db-reset.ts` drops/recreates schema `public` then init. Refuse to reset when `NODE_ENV=production`.
6. `docker-compose.yml` with `db` (postgres:16, user/password/db `alcovia`, plus init script creating `alcovia_test`).
7. `src/server.ts`: `buildApp()` returns a Fastify instance (logger on, off in tests) with `GET /healthz` (checks `SELECT 1`); `listen` only when run directly.
8. `tests/helpers/db.ts`: `resetDb()` truncates all data tables (everything except `system_clock`), resets `system_clock.offset_seconds = 0`, deletes `automation_configs` and `message_templates`, then re-applies `db/seed.sql`. Call it in a global `beforeEach`. `vitest.config.ts` sets `fileParallelism: false` and test env vars.

Acceptance A:
- `npm run db:reset && npm test` green from an empty database.
- Test: `buildApp()` + `app.inject('/healthz')` returns 200.
- Test: `resetDb()` really leaves seed data intact and tables empty.

## Phase B: virtual clock, quiet hours, config service

Deliver:
1. `src/lib/clock.ts`: `dbNow(q): Promise<Date>` (reads `virtual_now()`), `advanceClock(q, minutes)`, `setClockTo(q, date)`, `resetClock(q)`, `getClockInfo(q)` (`{virtualNow, realNow, offsetSeconds}`). Only these touch `system_clock`.
2. `src/lib/time/quietHours.ts` (pure, no DB): type `QuietHours {timezone, sendFrom: "HH:mm", sendUntil: "HH:mm"}`; `isWithinSendWindow(at: Date, q)` and `nextAllowedSend(at: Date, q): Date`. Window is `[from, until)`. Before `from` => same day `from`; at/after `until` => next day `from`; inside => unchanged. Validate `from < until` (throw `InvalidQuietHours` otherwise).
3. `src/domain/config.ts`: `loadConfig(q): Promise<Config>` reading `automation_configs`, merging with code defaults (same defaults as `db/seed.sql`), validating with zod. Typed fields: `reminderIntervalMinutes`, `maxReminders`, `quietHours`, `tokenTtlHours`, `channelOrder`, `retry {maxAttempts, backoffMinutes[]}`, `escalation {notifyCro, repeatEveryHours, maxEscalations}`, `stuckThresholdHours`, `mockProvider`, `stage6`. Also `saveConfigKey(q, key, value, adminId?)` that validates the value for that key (used later by the admin panel) and rejects unknown keys.

Required tests (B):
- Quiet hours table test: 07:59:59 -> 08:00 same day; 08:00:00 unchanged; 10:00 unchanged; 19:59:59 unchanged; 20:00:00 -> next day 08:00; 22:00 -> next day 08:00; 03:00 -> same day 08:00; month and year rollover (31 Dec 23:00 IST -> 1 Jan 08:00 IST). All expectations written in IST.
- Same results when `process.env.TZ` is `UTC` and `America/Los_Angeles` (server timezone must not matter).
- Custom window (09:00-17:00, other timezone) works; invalid window throws.
- Clock: `setClockTo` then `dbNow` returns within 1s of target; `advanceClock(240)` moves 4h; `resetClock` returns to real time.
- Config: defaults when table empty; override one key; invalid value (negative interval, window from>=until) rejected by `saveConfigKey`.

Out of scope: any HTTP route besides `/healthz`.
