# START_HERE (for the human, not for Codex)

1. Create an empty git repo and copy this whole folder into its root (`AGENTS.md`, `PROGRESS.md`, `tasks/`, `db/`, `docs/`, `reference/`). Commit it.
2. Make sure Postgres is reachable (see AGENTS.md section 4).
3. Run Codex in the repo root one phase at a time. Codex reads `AGENTS.md` automatically. Prompt for each session:
   `Read AGENTS.md and PROGRESS.md. Do tasks/task-01-foundation.md Phase A only.`
   then Phase B, then task 02, and so on, in the order of the table in AGENTS.md section 11.
4. After every session: run `npm run typecheck && npm test` yourself, look at the diff and at `PROGRESS.md`. Only start the next phase when it is green. If something is off, tell Codex in the next prompt, e.g. `Fix: <problem>. Do not start new work.`
5. If you are running out of time, follow AGENTS.md section 9 (cut task 10 first).

Suggested pace for the 15 Dec 8 PM IST deadline: tasks 01-03 first, then 04-06 (the core, 30%+20% of the score), then 08-09, then 07, then 11, and 10 only if time remains. Record the Loom with `docs/LOOM_OUTLINE.md` (created in task 11) after `npm run demo` passes.
