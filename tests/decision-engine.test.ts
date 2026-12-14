import { describe, expect, it } from 'vitest';
import {
  computeFacts, evaluateCondition, nextQuestion, personalizeText, summaryBlocks,
  validateAnswer, validateQuestionGraph, visibleBlocks,
} from '../src/domain/decision/index.js';
import type { Condition, ContentBlock, DecisionAnswer, DecisionQuestion } from '../src/domain/decision/types.js';

function chosen(result: ReturnType<typeof nextQuestion>): string | undefined {
  return result.done ? undefined : result.question.key;
}

describe('decision condition DSL', () => {
  it.each([
    [{ fact: 'n', op: 'eq', value: 5 }, true],
    [{ fact: 'n', op: 'neq', value: 6 }, true],
    [{ fact: 'n', op: 'in', value: [4, 5, 6] }, true],
    [{ fact: 'n', op: 'nin', value: [1, 2] }, true],
    [{ fact: 'n', op: 'gt', value: 4 }, true],
    [{ fact: 'n', op: 'lt', value: 6 }, true],
    [{ fact: 'n', op: 'exists' }, true],
    [{ fact: 'missing', op: 'exists' }, false],
    [{ fact: 'missing', op: 'eq', value: undefined }, false],
    [{ fact: 'missing', op: 'neq', value: undefined }, false],
    [{ fact: 'missing', op: 'in', value: [undefined] }, false],
    [{ fact: 'missing', op: 'nin', value: [] }, false],
    [{ fact: 'missing', op: 'gt', value: 0 }, false],
    [{ fact: 'missing', op: 'lt', value: 0 }, false],
  ] as const)('evaluates %j as %s', (condition, expected) => {
    expect(evaluateCondition(condition, { n: 5 })).toBe(expected);
  });

  it('supports nested all, any, not, and the empty always-true condition', () => {
    expect(evaluateCondition({ all: [
      { fact: 'name', op: 'exists' },
      { any: [{ fact: 'score', op: 'gt', value: 8 }, { not: { fact: 'exam_prep', op: 'eq', value: true } }] },
    ] }, { name: 'Ada', score: 9, exam_prep: true })).toBe(true);
    expect(evaluateCondition({}, {})).toBe(true);
    expect(evaluateCondition({ fact: 'x', op: 'unknown' }, { x: 1 })).toBe(false);
  });
});

describe('facts, question flow, and gated blocks', () => {
  it('merges facts in answer order and merges every selected multi-choice mapping', () => {
    const questions: DecisionQuestion[] = [
      { key: 'first', text: 'First', answer_type: 'SINGLE_CHOICE', sets_facts: { yes: { goal: 'early', exam_prep: true } } },
      { key: 'multi', text: 'Multi', answer_type: 'MULTI_CHOICE', sets_facts: { art: { interest: 'art', hobby: 'drawing' }, tech: { interest: 'tech' } } },
      { key: 'last', text: 'Last', answer_type: 'SINGLE_CHOICE', sets_facts: { no: { goal: 'later' } } },
    ];
    expect(computeFacts([
      { question_key: 'first', answer: 'yes' }, { question_key: 'multi', answer: ['art', 'tech'] },
      { question_key: 'last', answer: 'no' },
    ], new Map(questions.map((question) => [question.key, question])))).toEqual({
      goal: 'later', exam_prep: true, interest: 'tech', hobby: 'drawing',
    });
  });

  it('never exposes exam questions or blocks after a not-preparing answer, even if a rule points there', () => {
    const start: DecisionQuestion = {
      key: 'preparing_for_exam', text: 'Preparing?', answer_type: 'SINGLE_CHOICE', is_start: true,
      options: [{ value: 'yes' }, { value: 'no' }],
      sets_facts: { yes: { exam_prep: true }, no: { exam_prep: false } },
      next_rules: [
        { when: { fact: 'exam_prep', op: 'eq', value: false }, next: 'exam_name' },
        { default: 'interest_area' },
      ],
    };
    const questions: DecisionQuestion[] = [
      start,
      { key: 'exam_name', text: 'Exam name', answer_type: 'TEXT', show_if: { fact: 'exam_prep', op: 'eq', value: true }, content_blocks: [
        { id: 'exam-tips', text: 'Exam tips', show_if: { fact: 'exam_prep', op: 'eq', value: true } },
      ] },
      { key: 'interest_area', text: 'Interest?', answer_type: 'SINGLE_CHOICE', priority: 2, show_if: {}, content_blocks: [
        { id: 'no-pressure', text: 'No exam pressure', show_if: { fact: 'exam_prep', op: 'eq', value: false } },
      ] },
    ];
    const initial = nextQuestion({ questions, answers: [] });
    expect(initial).toMatchObject({ done: false, question: { key: 'preparing_for_exam' } });
    const answers: DecisionAnswer[] = [{ question_key: 'preparing_for_exam', answer: 'no' }];
    const next = nextQuestion({ questions, answers, justAnswered: start });
    expect(next).toMatchObject({ done: false, question: { key: 'interest_area' } });
    const facts = computeFacts(answers, new Map(questions.map((question) => [question.key, question])));
    expect(visibleBlocks(questions[1]!, facts)).toEqual([]);
    expect(visibleBlocks(questions[2]!, facts).map(({ id }) => id)).toEqual(['no-pressure']);
    expect(summaryBlocks({ onboarding_summary_blocks: [
      { id: 'exam', text: 'Exam summary', show_if: { fact: 'exam_prep', op: 'eq', value: true } },
      { id: 'general', text: 'General summary' },
    ] }, facts).map(({ id }) => id)).toEqual(['general']);
    expect(nextQuestion({ questions, answers: [...answers, { question_key: 'interest_area', answer: 'art' }], justAnswered: 'interest_area' }))
      .toEqual({ done: true });
  });

  it('skips filtered rule targets and uses the next eligible matching rule before priority fallback', () => {
    const questions: DecisionQuestion[] = [
      { key: 'start', text: 'Start', answer_type: 'BOOLEAN', is_start: true, sets_facts: { false: { safe: false } }, next_rules: [
        { when: { fact: 'safe', op: 'eq', value: false }, next: 'hidden' },
        { when: { fact: 'safe', op: 'eq', value: false }, next: 'eligible' },
      ] },
      { key: 'hidden', text: 'Hidden', answer_type: 'TEXT', show_if: { fact: 'safe', op: 'eq', value: true }, priority: 1 },
      { key: 'eligible', text: 'Eligible', answer_type: 'TEXT', priority: 9 },
      { key: 'fallback', text: 'Fallback', answer_type: 'TEXT', priority: 2 },
    ];
    expect(chosen(nextQuestion({ questions, answers: [] }))).toBe('start');
    expect(chosen(nextQuestion({ questions, answers: [{ question_key: 'start', answer: false }], justAnswered: 'start' })))
      .toBe('eligible');
    expect(chosen(nextQuestion({ questions, answers: [{ question_key: 'start', answer: true }] }))).toBe('fallback');
  });

  it('selects lowest priority then key and reports done for an empty eligible pool', () => {
    const questions: DecisionQuestion[] = [
      { key: 'z', text: 'Z', answer_type: 'TEXT', priority: 4 },
      { key: 'b', text: 'B', answer_type: 'TEXT', priority: 2 },
      { key: 'a', text: 'A', answer_type: 'TEXT', priority: 2 },
    ];
    expect(chosen(nextQuestion({ questions, answers: [] }))).toBe('a');
    expect(nextQuestion({ questions, answers: questions.map(({ key }) => ({ question_key: key, answer: '' })) })).toEqual({ done: true });
  });

  it('validates each answer type against available options and finite values', () => {
    const choice: DecisionQuestion = { key: 'one', text: 'One', answer_type: 'SINGLE_CHOICE', options: [{ value: 'a' }, { value: 'b' }] };
    const multi: DecisionQuestion = { ...choice, answer_type: 'MULTI_CHOICE' };
    expect(validateAnswer(choice, 'a').valid).toBe(true);
    expect(validateAnswer(choice, 'other').valid).toBe(false);
    expect(validateAnswer(multi, ['a', 'b']).valid).toBe(true);
    expect(validateAnswer(multi, ['a', 'bad']).valid).toBe(false);
    expect(validateAnswer({ ...choice, answer_type: 'TEXT' }, 'words').valid).toBe(true);
    expect(validateAnswer({ ...choice, answer_type: 'NUMBER' }, Number.NaN).valid).toBe(false);
    expect(validateAnswer({ ...choice, answer_type: 'NUMBER' }, 3).valid).toBe(true);
    expect(validateAnswer({ ...choice, answer_type: 'BOOLEAN' }, false).valid).toBe(true);
  });
});

describe('question graph validation', () => {
  it('detects cycles and unknown targets and warns on facts no question can set', () => {
    const questions: DecisionQuestion[] = [
      { key: 'start', text: 'Start', answer_type: 'BOOLEAN', is_start: true, next_rules: [{ default: 'loop' }] },
      { key: 'loop', text: 'Loop', answer_type: 'BOOLEAN', show_if: { fact: 'never_set', op: 'eq', value: true }, next_rules: [
        { when: {}, next: 'start' }, { default: 'missing' },
      ] },
    ];
    const result = validateQuestionGraph(questions);
    expect(result.errors.some((error) => error.includes('Cycle detected'))).toBe(true);
    expect(result.errors.some((error) => error.includes("unknown next target 'missing'"))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("fact 'never_set'"))).toBe(true);
  });

  it('accepts a reachable acyclic graph with a unique start', () => {
    const questions: DecisionQuestion[] = [
      { key: 'start', text: 'Start', answer_type: 'BOOLEAN', is_start: true, sets_facts: { true: { ready: true } }, next_rules: [{ default: 'finish' }] },
      { key: 'finish', text: 'Finish', answer_type: 'TEXT' },
    ];
    expect(validateQuestionGraph(questions)).toEqual({ errors: [], warnings: [] });
  });
});

describe('deterministic property walk', () => {
  it('keeps seeded random question trees safe, non-repeating, and bounded', () => {
    let state = 0x5eed1234;
    const random = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };
    for (let sample = 0; sample < 80; sample += 1) {
      const depth = 2 + Math.floor(random() * 4);
      const width = 2 ** (depth + 1) - 1;
      const questions: DecisionQuestion[] = Array.from({ length: width }, (_, offset) => {
        const index = offset + 1;
        const left = index * 2;
        const right = left + 1;
        const hasChildren = left <= width;
        const options = [{ value: 'left' }, { value: 'right' }];
        const next_rules = hasChildren ? [
          { when: { fact: `choice_${index}`, op: 'eq' as const, value: 'left' }, next: `q${left}` },
          { when: { fact: `choice_${index}`, op: 'eq' as const, value: 'right' }, next: `q${right}` },
        ] : [];
        return {
          key: `q${index}`, text: `Question ${index}`, answer_type: 'SINGLE_CHOICE' as const, options,
          is_start: index === 1, priority: Math.floor(random() * 20),
          show_if: (index === 1 ? {} : {
            fact: `choice_${Math.floor(index / 2)}`, op: 'eq' as const, value: index % 2 === 0 ? 'left' : 'right',
          }) as Condition,
          sets_facts: { left: { [`choice_${index}`]: 'left' }, right: { [`choice_${index}`]: 'right' } },
          next_rules,
        };
      });
      const answers: DecisionAnswer[] = [];
      const presented = new Set<string>();
      for (let step = 0; step <= width; step += 1) {
        const result = nextQuestion({ questions, answers, justAnswered: answers.at(-1)?.question_key });
        if (result.done) break;
        expect(evaluateCondition(result.question.show_if ?? {}, computeFacts(answers, new Map(questions.map((q) => [q.key, q]))))).toBe(true);
        expect(presented.has(result.question.key)).toBe(false);
        presented.add(result.question.key);
        const selected = random() < 0.5 ? 'left' : 'right';
        answers.push({ question_key: result.question.key, answer: selected });
      }
      expect(presented.size).toBeLessThanOrEqual(width);
      expect(nextQuestion({ questions, answers, justAnswered: answers.at(-1)?.question_key })).toEqual({ done: true });
    }
  });
});

describe('optional text personalization', () => {
  const blocks: ContentBlock[] = [
    { id: 'one', text: 'Original one', show_if: {} },
    { id: 'two', text: 'Original two', show_if: { fact: 'ready', op: 'eq' as const, value: true } },
  ];

  it('is a deterministic passthrough when disabled and only rewrites text at the same indexes', async () => {
    const disabled = await personalizeText(blocks, { ready: true }, { client: async () => ['changed'] });
    expect(disabled).toEqual(blocks);
    const rewritten = await personalizeText(blocks, { ready: true }, { enabled: true, client: async () => ['New one', 'New two'] });
    expect(rewritten).toEqual([
      { ...blocks[0], text: 'New one' }, { ...blocks[1], text: 'New two' },
    ]);
  });

  it('falls back to originals when the client fails or attempts to change block count', async () => {
    await expect(personalizeText(blocks, {}, { enabled: true, client: async () => { throw new Error('offline'); } })).resolves.toEqual(blocks);
    await expect(personalizeText(blocks, {}, { enabled: true, client: async () => ['only one'] })).resolves.toEqual(blocks);
  });
});
