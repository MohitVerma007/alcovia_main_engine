import type { Tx } from '../db/client.js';
import type { Contacts } from '../lib/validate.js';
import { dbNow } from '../lib/clock.js';
import { loadConfig } from './config.js';
import { issueToken } from './tokens.js';
import { enqueueRound, loadStudentCtx } from './notifications/enqueue.js';
import { scheduleJob } from './jobs/schedule.js';

export type Trigger = { type: 'PAYMENT' | 'TRIAL'; key: string };

export type StartOnboardingInput = {
  trigger: Trigger;
  contacts: Contacts;
  croId?: string | null;
  actor: string;
  metadata?: Record<string, unknown>;
};

export class DuplicateTrigger extends Error {
  constructor(readonly triggerKey: string) {
    super(`Onboarding already started for ${triggerKey}`);
    this.name = 'DuplicateTrigger';
  }
}

export class NoActiveCro extends Error {
  constructor() {
    super('No active CRO is available');
    this.name = 'NoActiveCro';
  }
}

export class UnknownCro extends Error {
  constructor() {
    super('CRO does not exist or is inactive');
    this.name = 'UnknownCro';
  }
}

async function pickLeastLoadedCro(tx: Tx): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    SELECT c.id
      FROM cros c
      LEFT JOIN students s ON s.cro_id = c.id AND s.status <> 'ACTIVE'
     WHERE c.active = TRUE
     GROUP BY c.id
     ORDER BY count(s.id), min(c.created_at), c.id
     LIMIT 1
  `;
  if (!row) throw new NoActiveCro();
  return row.id;
}

async function resolveCro(tx: Tx, croId?: string | null): Promise<string> {
  if (!croId) return pickLeastLoadedCro(tx);
  const [row] = await tx<{ id: string }[]>`SELECT id FROM cros WHERE id = ${croId} AND active = TRUE`;
  if (!row) throw new UnknownCro();
  return row.id;
}

/** Starts onboarding from the payment and trial entry points in the caller's transaction. */
export async function startOnboardingTx(tx: Tx, input: StartOnboardingInput): Promise<{ studentId: string }> {
  const croId = await resolveCro(tx, input.croId);
  const [parent] = await tx<{ id: string }[]>`
    INSERT INTO parents (name, phone, email)
    VALUES (${input.contacts.parent_name}, ${input.contacts.parent_phone}, ${input.contacts.parent_email})
    RETURNING id
  `;
  if (!parent) throw new Error('Parent insert returned no row');

  const [student] = await tx<{ id: string }[]>`
    INSERT INTO students (name, phone, parent_id, cro_id, trigger_type, trigger_key)
    VALUES (${input.contacts.student_name}, ${input.contacts.student_phone ?? null}, ${parent.id}, ${croId}, ${input.trigger.type}, ${input.trigger.key})
    ON CONFLICT (trigger_key) DO NOTHING
    RETURNING id
  `;
  if (!student) throw new DuplicateTrigger(input.trigger.key);

  const eventType = input.trigger.type === 'PAYMENT' ? 'PAYMENT_SUCCEEDED' : 'TRIAL_GRANTED';
  const eventMetadata = { ...(input.metadata ?? {}), triggerKey: input.trigger.key };
  await tx`
    INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
    VALUES (${student.id}, ${eventType}, NULL, 'PARENT_FORM_PENDING', ${input.actor}, ${JSON.stringify(eventMetadata)}::jsonb)
  `;

  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  const token = await issueToken(tx, student.id, config, now, { reason: 'initial_onboarding' });
  const context = await loadStudentCtx(tx, student.id);
  await enqueueRound(tx, context, config, {
    seq: 0,
    parentTemplate: 'PARENT_FORM_LINK',
    croTemplate: 'CRO_NEW_STUDENT',
    vars: { link: token.link, ttl_hours: config.tokenTtlHours, trigger: input.trigger.type },
  });

  const due = new Date(now.getTime() + config.reminderIntervalMinutes * 60_000);
  if (config.maxReminders === 0) {
    await scheduleJob(tx, {
      studentId: student.id, jobType: 'CRO_ESCALATION', seq: 1, due,
      payload: { stages: ['PARENT_FORM_PENDING'] },
    });
  } else {
    await scheduleJob(tx, {
      studentId: student.id, jobType: 'PARENT_FORM_REMINDER', seq: 1, due,
      payload: {},
    });
  }
  return { studentId: student.id };
}

/** Reissues the parent link as an explicit admin override without changing the student's stage. */
export async function resendParentLink(tx: Tx, studentId: string, actor: string): Promise<{ link: string; sequence: string }> {
  const [student] = await tx<{ id: string; status: string }[]>`
    SELECT id, status FROM students WHERE id = ${studentId} FOR UPDATE
  `;
  if (!student) throw new Error(`Student not found: ${studentId}`);
  if (student.status !== 'PARENT_FORM_PENDING') {
    throw new Error(`Parent link can only be resent while PARENT_FORM_PENDING (current: ${student.status})`);
  }

  const [previous] = await tx<{ count: number }[]>`
    SELECT count(*)::int AS count FROM onboarding_events
     WHERE student_id = ${studentId} AND event_type = 'MANUAL_RESEND'
  `;
  const sequence = `resend-${previous?.count ?? 0}`;
  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  const token = await issueToken(tx, studentId, config, now, { reason: 'manual_resend' });
  const context = await loadStudentCtx(tx, studentId);
  await enqueueRound(tx, context, config, {
    seq: sequence,
    parentTemplate: 'PARENT_FORM_LINK',
    vars: { link: token.link, ttl_hours: config.tokenTtlHours },
  });
  await tx`
    INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
    VALUES (${studentId}, 'MANUAL_RESEND', ${student.status}, ${student.status}, ${actor}, ${tx.json({ sequence })})
  `;
  return { link: token.link, sequence };
}
