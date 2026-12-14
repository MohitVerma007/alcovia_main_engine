# Task 11: Hardening, demo, README, Docker, requirements trace

Goal: prove the non-negotiables, make the demo effortless, and package the submission. The assignment deliverables are: working repo (+ hosted link if possible), README (half a page), Loom (demo + reasoning). Do Phase A as soon as task 06 is done (it can be repeated after later tasks), Phase B last.

## Phase A: chaos/e2e tests and demo script

Deliver `tests/e2e/` and `scripts/demo.ts`:
1. **Non-negotiables suite** (`tests/e2e/nonnegotiables.test.ts`), each as a named test mapped to the assignment's list:
   - *Nothing fails silently*: every failure mode (temp fail, unavailable, invalid, bounce, handler exception, missing template) ends in a visible state (`FAILED`/`BOUNCED`/`INVALID_NUMBER`/job `FAILED`) AND appears in `v_needs_attention`/attention list.
   - *Idempotent + restart-safe*: kill-and-resume at every step of the journey (abandon a worker mid-job, mid-delivery, mid-webhook transaction) and assert: no lost student, no duplicate notification (assert on `dedupe_key` uniqueness and on provider call counts), state correct. 5 workers ticking concurrently over a 10-student journey produce identical results to one worker.
   - *Correct timezones*: run the demo scenario under `TZ=UTC`, `TZ=Asia/Kolkata`, `TZ=America/Los_Angeles` (set per test) with identical outcomes.
   - *Secure links*: tokens not in DB in plaintext; expired/used/revoked links are refused; a link never returns another student's data; brute-force/rate limit.
   - *Data correctness*: after a randomised multi-student scenario run `assertStageMatchesEvents()` and "no student has pending reminder jobs outside the stages that allow them".
2. **Scale smoke test**: create 2,000 students with jobs and notifications, run ticks, assert completion time budget and that the claim query uses the index (`EXPLAIN` contains `idx_jobs_due`).
3. **`npm run demo`** (`scripts/demo.ts`): drives a running server through the Loom storyline using HTTP + the clock endpoints and prints narration: fresh payment -> link in outbox -> reminder -> a reminder due at 22:00 IST that is pushed to 08:00 next day -> mock failure on WhatsApp falling back to SMS -> duplicate webhook ignored -> form submit -> APK -> app ping -> first login -> questions (exam = no) -> onboarded. It resets the DB first (guarded by an env flag) and exits non-zero on any unexpected result. It doubles as an acceptance test.

Required: everything above green in `npm test`; `npm run demo` passes from a fresh `db:reset`.

## Phase B: README, Docker, metrics, trace, Loom outline

Deliver:
1. `README.md` (**half a page max**): what it is, how to run (`docker compose up`, or `npm i && npm run db:reset && npm run dev` + `npm run worker`), how to demo (`npm run demo`, or admin Controls + Simulators), and a short **Assumptions** list: payment details arrive in payment notes; WhatsApp-first then SMS, email always; quiet hours apply to all messages; reminders scheduled from actual send time; 6 reminders then CRO escalation (24h repeat, max 3); token TTL 72h; app auth is a shared key (v1); mock delivery marks delivered immediately; single timezone for quiet hours.
2. `Dockerfile` + compose services `web`, `worker`, `db` (healthchecks, `db:init` on start for a fresh DB). Instructions for Railway/Render (two services + Postgres) in `docs/DEPLOY.md`; do not require a deploy to pass.
3. `/admin/metrics`: payment-to-form-completion median/p90, form-to-first-login conversion, reminders per completed form, failed-send rate by channel, students stuck > threshold, escalation rate, trial vs paid conversion. Computed from existing tables by SQL, with the definition of each metric printed on the page (these answer "which metrics tell you it's working").
4. `docs/REQUIREMENTS_TRACE.md`: a table of every requirement in the assignment (stages 1-6, admin panel bullets, 5 non-negotiables, deliverables) -> where it is implemented -> which test proves it (file and test name). Mark honestly anything partial.
5. `docs/LOOM_OUTLINE.md`: a 12-minute script with timestamps. Part 1 (demo, ~6 min) following `npm run demo`. Part 2 (reasoning, ~6 min): architecture and why (modular monolith, Postgres as queue + outbox, why not Redis/Kafka at this size); duplicate prevention (unique keys list); silent failure prevention (retry, fallback, attention, stage guards); decision model (facts + rules; where an LLM helps and where not); what was left out of v1 (list from AGENTS.md section 10 plus honest gaps from PROGRESS.md); metrics; "what breaks first at 10,000 students" (single worker throughput -> scale workers with SKIP LOCKED; provider rate limits -> per-provider limiter; `notifications` growth -> partition/archive; admin list queries -> indexes/pagination) and how to fix each.
6. Final pass: run the complete checklist in `docs/REQUIREMENTS_TRACE.md`, fix or document gaps in PROGRESS.md, make sure `npm run typecheck && npm test && npm run demo` pass from a clean clone.
