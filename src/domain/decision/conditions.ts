import type { Condition, Facts } from './types.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isCondition(value: unknown): value is Condition {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length === 0) return true;
  if (Array.isArray(value.all)) return value.all.every(isCondition);
  if (Array.isArray(value.any)) return value.any.every(isCondition);
  if ('not' in value) return isCondition(value.not);
  return typeof value.fact === 'string'
    && ['eq', 'neq', 'in', 'nin', 'exists', 'gt', 'lt'].includes(String(value.op));
}

/** Invalid conditions and unknown facts fail closed so they cannot reveal a gated item. */
export function evaluateCondition(condition: Condition | unknown, facts: Facts): boolean {
  if (!isCondition(condition)) return false;
  if (Object.keys(condition).length === 0) return true;
  if ('all' in condition) return condition.all.every((item) => evaluateCondition(item, facts));
  if ('any' in condition) return condition.any.some((item) => evaluateCondition(item, facts));
  if ('not' in condition) return !evaluateCondition(condition.not, facts);

  if (!('fact' in condition) || !('op' in condition)) return false;
  if (condition.op === 'exists') return Object.hasOwn(facts, condition.fact);
  if (!Object.hasOwn(facts, condition.fact)) return false;
  const actual = facts[condition.fact];
  switch (condition.op) {
    case 'eq': return Object.is(actual, condition.value);
    case 'neq': return !Object.is(actual, condition.value);
    case 'in': return Array.isArray(condition.value) && condition.value.some((item) => Object.is(actual, item));
    case 'nin': return Array.isArray(condition.value) && !condition.value.some((item) => Object.is(actual, item));
    case 'gt': return typeof actual === 'number' && typeof condition.value === 'number' && actual > condition.value;
    case 'lt': return typeof actual === 'number' && typeof condition.value === 'number' && actual < condition.value;
    default: return false;
  }
}

export function referencedFacts(condition: unknown): Set<string> {
  const facts = new Set<string>();
  if (!isRecord(condition)) return facts;
  if (typeof condition.fact === 'string') facts.add(condition.fact);
  if (Array.isArray(condition.all)) condition.all.forEach((part) => referencedFacts(part).forEach((fact) => facts.add(fact)));
  if (Array.isArray(condition.any)) condition.any.forEach((part) => referencedFacts(part).forEach((fact) => facts.add(fact)));
  if ('not' in condition) referencedFacts(condition.not).forEach((fact) => facts.add(fact));
  return facts;
}
