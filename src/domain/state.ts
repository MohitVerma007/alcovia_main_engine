import type { Tx } from '../db/client.js';

export const STATUSES = [
  'PARENT_FORM_PENDING',
  'APP_INSTALL_PENDING',
  'APP_INSTALLED',
  'QUESTIONS_IN_PROGRESS',
  'ONBOARDED',
  'ACTIVE',
] as const;
export type Status = typeof STATUSES[number];

export const TRANSITIONS = {
  FORM_SUBMITTED: {
    from: ['PARENT_FORM_PENDING'],
    to: 'APP_INSTALL_PENDING',
    cancelsJobs: ['PARENT_FORM_REMINDER', 'CRO_ESCALATION'],
  },
  APP_LAUNCHED: { from: ['APP_INSTALL_PENDING'], to: 'APP_INSTALLED', cancelsJobs: [] },
  FIRST_LOGIN: {
    from: ['APP_INSTALL_PENDING', 'APP_INSTALLED'],
    to: 'QUESTIONS_IN_PROGRESS',
    cancelsJobs: ['APP_INSTALL_REMINDER', 'CRO_ESCALATION'],
  },
  QUESTIONS_COMPLETED: { from: ['QUESTIONS_IN_PROGRESS'], to: 'ONBOARDED', cancelsJobs: [] },
  MONITORING_STARTED: { from: ['ONBOARDED'], to: 'ACTIVE', cancelsJobs: [] },
} as const satisfies Record<string, { from: readonly Status[]; to: Status; cancelsJobs: readonly string[] }>;

export type TransitionEvent = keyof typeof TRANSITIONS;
export type TransitionResult = { applied: false } | { applied: true; from: Status; to: Status };

/**
 * The row lock serializes competing transitions; the guarded UPDATE keeps the allowed-from
 * condition in the write itself, while the event and job cancellations share the caller's tx.
 */
export async function applyTransition(
  tx: Tx,
  studentId: string,
  event: TransitionEvent,
  actor: string,
  metadata: Record<string, unknown> = {},
): Promise<TransitionResult> {
  const transition = TRANSITIONS[event];
  const [locked] = await tx<{ status: string }[]>`SELECT status FROM students WHERE id = ${studentId} FOR UPDATE`;
  if (!locked || !transition.from.some((allowed) => allowed === locked.status)) return { applied: false };

  const [updated] = await tx<{ id: string }[]>`
    UPDATE students
       SET status = ${transition.to},
           status_changed_at = virtual_now(),
           updated_at = virtual_now(),
           needs_attention = CASE WHEN attention_reason IN ('REMINDERS_EXHAUSTED', 'STUCK') THEN FALSE ELSE needs_attention END,
           attention_reason = CASE WHEN attention_reason IN ('REMINDERS_EXHAUSTED', 'STUCK') THEN NULL ELSE attention_reason END,
           attention_since = CASE WHEN attention_reason IN ('REMINDERS_EXHAUSTED', 'STUCK') THEN NULL ELSE attention_since END
     WHERE id = ${studentId} AND status = ${locked.status} AND status = ANY(${tx.array([...transition.from])}::text[])
     RETURNING id
  `;
  if (!updated) return { applied: false };

  await tx`
    INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
    VALUES (${studentId}, ${event}, ${locked.status}, ${transition.to}, ${actor}, ${JSON.stringify(metadata)}::jsonb)
  `;

  if (transition.cancelsJobs.length > 0) {
    await tx`
      UPDATE scheduled_jobs
         SET status = 'CANCELLED', locked_by = NULL, locked_until = NULL
       WHERE student_id = ${studentId}
         AND job_type = ANY(${tx.array([...transition.cancelsJobs])}::text[])
         AND status IN ('PENDING', 'PROCESSING')
    `;
  }

  return { applied: true, from: locked.status as Status, to: transition.to };
}
