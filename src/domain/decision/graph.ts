import { referencedFacts } from './conditions.js';
import type { DecisionQuestion } from './types.js';

export interface GraphValidation {
  errors: string[];
  warnings: string[];
}

export function validateQuestionGraph(questions: readonly DecisionQuestion[]): GraphValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byKey = new Map<string, DecisionQuestion>();
  for (const question of questions) {
    if (byKey.has(question.key)) errors.push(`Duplicate question key: ${question.key}`);
    else byKey.set(question.key, question);
  }

  const starts = questions.filter((question) => question.active !== false && question.is_start === true);
  if (starts.length !== 1) errors.push(`Expected exactly one active start question; found ${starts.length}`);
  const active = questions.filter((question) => question.active !== false);
  const settableFacts = new Set<string>();
  for (const question of questions) {
    for (const mapping of Object.values(question.sets_facts ?? {})) {
      for (const fact of Object.keys(mapping)) settableFacts.add(fact);
    }
  }
  for (const question of questions) {
    for (const fact of referencedFacts(question.show_if)) {
      if (!settableFacts.has(fact)) warnings.push(`${question.key} references fact '${fact}' that no question can set`);
    }
    for (const block of question.content_blocks ?? []) {
      for (const fact of referencedFacts(block.show_if)) {
        if (!settableFacts.has(fact)) warnings.push(`${question.key} content block '${block.id}' references fact '${fact}' that no question can set`);
      }
    }
    for (const rule of question.next_rules ?? []) {
      if ('default' in rule) {
        if (!byKey.has(rule.default)) errors.push(`${question.key} has unknown next target '${rule.default}'`);
      } else if (!byKey.has(rule.next)) {
        errors.push(`${question.key} has unknown next target '${rule.next}'`);
      }
    }
  }

  const activeKeys = new Set(active.map(({ key }) => key));
  // Cycles are forbidden in explicit next_rules; priority fallback is not a rule edge.
  const ruleEdges = new Map<string, Set<string>>();
  for (const question of active) {
    ruleEdges.set(question.key, new Set((question.next_rules ?? []).map((rule) => 'default' in rule ? rule.default : rule.next)
      .filter((target) => activeKeys.has(target))));
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visiting.has(key)) {
      errors.push(`Cycle detected through question '${key}'`);
      return;
    }
    if (visited.has(key)) return;
    visiting.add(key);
    for (const target of ruleEdges.get(key) ?? []) visit(target);
    visiting.delete(key);
    visited.add(key);
  };
  for (const question of active) visit(question.key);

  const reachable = new Set<string>();
  const startKey = starts[0]?.key;
  if (startKey) {
    const stack = [startKey];
    while (stack.length) {
      const key = stack.pop();
      if (!key || reachable.has(key)) continue;
      reachable.add(key);
      for (const target of ruleEdges.get(key) ?? []) stack.push(target);
    }
    // Any active non-start item can be selected by priority fallback after earlier items are answered.
    for (const question of active) if (!question.is_start) reachable.add(question.key);
  }
  for (const question of active) {
    if (!question.is_start && !reachable.has(question.key)) errors.push(`Question '${question.key}' is unreachable`);
  }

  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}
