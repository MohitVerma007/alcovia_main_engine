import { evaluateCondition } from './conditions.js';
import type { Condition, ContentBlock, Facts } from './types.js';

export function visibleBlocks(question: { content_blocks?: ContentBlock[] }, facts: Facts): ContentBlock[] {
  return (question.content_blocks ?? []).filter((block) => evaluateCondition(block.show_if ?? {}, facts));
}

/** Reads the configured `onboarding_summary_blocks` list and applies its fact gates. */
export function summaryBlocks(config: Record<string, unknown>, facts: Facts): ContentBlock[] {
  const blocks = config.onboarding_summary_blocks;
  if (!Array.isArray(blocks)) return [];
  return blocks.filter((block): block is ContentBlock => {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return false;
    const candidate = block as Partial<ContentBlock>;
    return typeof candidate.id === 'string' && typeof candidate.text === 'string'
      && evaluateCondition((candidate.show_if ?? {}) as Condition, facts);
  });
}
