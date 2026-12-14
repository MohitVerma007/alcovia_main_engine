import type { DecisionQuestion } from './types.js';

export type AnswerValidation = { valid: true } | { valid: false; reason: string };

function isOptionValue(question: DecisionQuestion, value: unknown): boolean {
  return (question.options ?? []).some((option) => Object.is(option.value, value));
}

export function validateAnswer(question: DecisionQuestion, value: unknown): AnswerValidation {
  switch (question.answer_type) {
    case 'SINGLE_CHOICE':
      return isOptionValue(question, value) ? { valid: true } : { valid: false, reason: 'Choose one available option.' };
    case 'MULTI_CHOICE':
      if (!Array.isArray(value) || value.some((choice) => !isOptionValue(question, choice))) {
        return { valid: false, reason: 'Choose only available options.' };
      }
      if (new Set(value.map((choice) => JSON.stringify(choice))).size !== value.length) {
        return { valid: false, reason: 'Duplicate options are not allowed.' };
      }
      return { valid: true };
    case 'TEXT':
      return typeof value === 'string' ? { valid: true } : { valid: false, reason: 'Answer must be text.' };
    case 'NUMBER':
      return typeof value === 'number' && Number.isFinite(value)
        ? { valid: true } : { valid: false, reason: 'Answer must be a finite number.' };
    case 'BOOLEAN':
      return typeof value === 'boolean' ? { valid: true } : { valid: false, reason: 'Answer must be true or false.' };
    default:
      return { valid: false, reason: 'Unsupported answer type.' };
  }
}
