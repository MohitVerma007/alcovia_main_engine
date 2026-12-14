import type { ContentBlock, Facts } from './types.js';

export type PersonalizationClient = (texts: readonly string[], facts: Facts) => Promise<readonly string[]>;

export interface PersonalizeOptions {
  enabled?: boolean;
  client?: PersonalizationClient;
}

/** The client receives selected text only; returned text is mapped by position onto the same blocks. */
export async function personalizeText<T extends ContentBlock>(
  blocks: readonly T[],
  facts: Facts,
  options: PersonalizeOptions = {},
): Promise<T[]> {
  const original = blocks.map((block) => ({ ...block }));
  const enabled = options.enabled ?? process.env.LLM_ENABLED === 'true';
  if (!enabled || !options.client || blocks.length === 0) return original;
  try {
    const rewritten = await options.client(blocks.map(({ text }) => text), facts);
    if (rewritten.length !== blocks.length || rewritten.some((text) => typeof text !== 'string')) return original;
    return blocks.map((block, index) => ({ ...block, text: rewritten[index]! }));
  } catch {
    return original;
  }
}
