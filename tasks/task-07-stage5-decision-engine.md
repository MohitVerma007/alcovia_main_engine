# Task 07: Stage 5, adaptive in-app onboarding (rule-based decision engine)

Goal: after first login the student answers questions chosen by editable rules. The student never sees a question or content block that contradicts an earlier answer. LLM is NOT used for routing.

## Phase A: pure decision engine

Schema (additive, log in PROGRESS.md): `questions.content_blocks JSONB NOT NULL DEFAULT '[]'` = list of `{id, text, show_if}` shown with that question when `show_if` holds.

Deliver `src/domain/decision/` (pure functions, no DB):
1. Condition DSL over **facts**: `{all:[...]}`, `{any:[...]}`, `{not: cond}`, leaf `{fact, op, value}` with ops `eq, neq, in, nin, exists, gt, lt`. Empty `{}` means always true. Missing fact: `eq/in/gt/lt` are false, `neq/nin` are **false too** (unknown is never treated as a match for a constraint) and `exists` is false.
2. `computeFacts(answers, questionsById)`: merge each answer's `sets_facts[answerValue]` in answered order (multi-choice merges all selected values; later answers override).
3. `nextQuestion({questions, answers, justAnswered?})`:
   a. Candidate pool = active questions not yet answered whose `show_if` holds for the current facts.
   b. If `justAnswered` has `next_rules` (ordered `[{when, next}, ..., {default}]`), the first rule whose `when` holds names the next key. If that question is in the pool, return it; if it is filtered out by `show_if`, skip it and continue with the next rule (never show it).
   c. No rule match: the pool question with the lowest `priority` (then key). Start of flow: the `is_start` question.
   d. Empty pool => `{done:true}`.
4. `visibleBlocks(question, facts)` and `summaryBlocks(config key 'onboarding_summary_blocks', facts)`: only blocks whose `show_if` holds.
5. `validateAnswer(question, value)` by `answer_type` and `options`.
6. `validateQuestionGraph(questions)` (used by admin editor in task 09): unique keys; every `next_rules[].next` exists; start question exists and exactly one; no cycles via `next_rules`; every active non-start question is reachable or reachable by priority fallback; `show_if` referencing a fact that no question can set => warning. Returns `{errors[], warnings[]}`.
7. Optional LLM hook `personalizeText(blocks, facts)` behind `LLM_ENABLED=false` default: interface plus a deterministic passthrough implementation and an injectable client for tests. It may only rephrase the **text of already selected blocks**; its output replaces text only, never adds/removes blocks. If the call fails or is disabled, return the original text.

Required tests (A, table-driven + property test): exam-prep example (answer "not preparing" => no exam question or block ever appears, even when a later rule points at one); `show_if` on facts with all ops; missing-fact semantics; default/fallback ordering; `done` when pool empty; cycle detected by graph validation; **property test**: generate random question trees and random answer walks (seeded), assert after every step that the presented question's `show_if` holds, no repeated question, termination within N steps; LLM hook cannot change block count/order and falls back on error.

## Phase B: persistence, APIs, sample tree

Deliver:
1. Seed (in `db/seed.sql`): a sample tree, 8-10 questions: `preparing_for_exam` (start; yes => `exam_name` -> `exam_target_year`; no => `interest_area`), `interest_area` (business/art/sports/tech; business => `business_stage`), `daily_study_hours`, `goals` (text, last). Facts: `exam_prep` true/false, `interest`. Content blocks: exam tips only if `exam_prep=true`, business tips only if `interest=business`, a "no exam pressure" note only if `exam_prep=false`. Summary blocks config `onboarding_summary_blocks` with fact-gated texts.
2. App endpoints (header `x-app-key`, body/query `student_id`; student must be `QUESTIONS_IN_PROGRESS`, else 409):
   - `GET /api/app/questions/next` => `{done:false, question:{key,text,answer_type,options}, blocks:[...]}` or `{done:true, summary:[...]}`.
   - `POST /api/app/questions/answer` `{question_key, answer}`: validates, rejects a question that is not currently eligible (must equal the engine's `nextQuestion`; 409 otherwise, so the client cannot skip ahead into contradiction), inserts `student_answers` (UNIQUE student+question; duplicate identical answer => idempotent 200, different answer => 409) storing `facts_set`, and returns the next step. When `done`: in the same transaction `applyTransition(QUESTIONS_COMPLETED)` => `ONBOARDED`, set `onboarded_at`.
3. Admin API (bearer for now; UI in task 09): `GET/PUT /api/admin/questions` (full tree replace or per-question upsert with `version` bump) that runs `validateQuestionGraph` and rejects with 422 on errors. Changes apply to the next student request without a deploy.

Required tests (B): complete walk for each branch ends `ONBOARDED`, with `onboarding_events` row; exam=no student can never fetch or answer an exam question (409) even by crafting requests; duplicate/concurrent identical answers are safe; changing a rule through the admin API changes the next question for a student mid-flow without breaking already-answered facts; invalid graph (cycle, unknown target) rejected with 422; answering when not in `QUESTIONS_IN_PROGRESS` => 409.

Document in the README (task 11) where an LLM would add value (personalised summary text, free-text `goals` classification suggestions for the CRO) and why routing stays rule-based (determinism, auditability, the contradiction guarantee must be provable).
