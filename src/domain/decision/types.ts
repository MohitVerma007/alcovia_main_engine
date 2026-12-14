export type FactValue = unknown;
export type Facts = Record<string, FactValue>;

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { fact: string; op: 'eq' | 'neq' | 'in' | 'nin' | 'exists' | 'gt' | 'lt'; value?: unknown }
  | Record<string, never>;

export interface ContentBlock {
  id: string;
  text: string;
  show_if?: Condition;
  [key: string]: unknown;
}

export type AnswerType = 'SINGLE_CHOICE' | 'MULTI_CHOICE' | 'TEXT' | 'NUMBER' | 'BOOLEAN';

export interface QuestionOption {
  value: unknown;
  label?: string;
}

export type NextRule = { when: Condition; next: string } | { default: string };

export interface DecisionQuestion {
  key: string;
  text: string;
  answer_type: AnswerType;
  options?: QuestionOption[];
  is_start?: boolean;
  priority?: number;
  show_if?: Condition;
  sets_facts?: Record<string, Record<string, unknown>>;
  next_rules?: NextRule[];
  content_blocks?: ContentBlock[];
  active?: boolean;
}

export interface DecisionAnswer {
  question_key: string;
  answer: unknown;
  facts_set?: Facts;
}

export type QuestionLookup = ReadonlyMap<string, DecisionQuestion> | Readonly<Record<string, DecisionQuestion>>;

export function getQuestion(questions: QuestionLookup, key: string): DecisionQuestion | undefined {
  return questions instanceof Map ? questions.get(key) : (questions as Readonly<Record<string, DecisionQuestion>>)[key];
}

export function asQuestionMap(questions: readonly DecisionQuestion[]): Map<string, DecisionQuestion> {
  return new Map(questions.map((question) => [question.key, question]));
}
