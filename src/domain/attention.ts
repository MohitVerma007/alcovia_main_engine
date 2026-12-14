import type { Tx } from '../db/client.js';

export type AttentionReason = 'REMINDERS_EXHAUSTED' | 'DELIVERY_FAILED' | 'INVALID_CONTACT' | 'STUCK';

/** Preserve the first unresolved attention reason so later failures do not overwrite operator context. */
export async function markAttention(tx: Tx, studentId: string, reason: AttentionReason): Promise<void> {
  const [student] = await tx<{ id: string }[]>`
    UPDATE students
       SET needs_attention = TRUE,
           attention_reason = CASE WHEN needs_attention THEN attention_reason ELSE ${reason} END,
           attention_since = CASE WHEN needs_attention THEN attention_since ELSE virtual_now() END
     WHERE id = ${studentId}
     RETURNING id
  `;
  if (!student) throw new Error(`Cannot mark attention for missing student ${studentId}`);
}
