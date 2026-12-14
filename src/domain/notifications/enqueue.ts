import type { Tx } from '../../db/client.js';
import { loadConfig, type Config } from '../config.js';
import { dbNow } from '../../lib/clock.js';
import { nextAllowedSend } from '../../lib/time/quietHours.js';
import { renderTemplate, type TemplateChannel, type TemplateVars } from './render.js';

export type RecipientRole = 'PARENT' | 'STUDENT' | 'CRO';

export interface StudentContext {
  studentId: string;
  studentName: string;
  studentPhone: string | null;
  status: string;
  automationPaused: boolean;
  parentName: string;
  parentPhone: string;
  parentEmail: string;
  croId: string;
  croName: string;
  croPhone: string | null;
  croEmail: string;
}

export class MissingStudentContext extends Error {
  constructor(studentId: string) {
    super(`Student context not found: ${studentId}`);
    this.name = 'MissingStudentContext';
  }
}

export interface EnqueueOneInput {
  studentId: string;
  jobId?: string;
  role: RecipientRole;
  channel: TemplateChannel;
  recipient: string;
  templateKey: string;
  vars: TemplateVars;
  seq: number | string;
  fallbackOf?: string;
  due: Date;
}

export interface EnqueueRoundInput {
  seq: number | string;
  jobId?: string;
  parentTemplate?: string;
  croTemplate?: string;
  studentTemplate?: string;
  vars: TemplateVars;
}

export async function loadStudentCtx(
  tx: Tx,
  studentId: string,
  options: { lock?: boolean } = {},
): Promise<StudentContext> {
  const lockClause = options.lock ? tx`FOR SHARE OF s` : tx``;
  const [context] = await tx<StudentContext[]>`
    SELECT s.id AS "studentId", s.name AS "studentName", s.phone AS "studentPhone",
           s.status, s.automation_paused AS "automationPaused",
           p.name AS "parentName", p.phone AS "parentPhone", p.email AS "parentEmail",
           c.id AS "croId", c.name AS "croName", c.phone AS "croPhone", c.email AS "croEmail"
      FROM students s
      JOIN parents p ON p.id = s.parent_id
      JOIN cros c ON c.id = s.cro_id
     WHERE s.id = ${studentId}
     ${lockClause}
  `;
  if (!context) throw new MissingStudentContext(studentId);
  return context;
}

export async function enqueueOne(tx: Tx, input: EnqueueOneInput): Promise<string | null> {
  const cfg = await loadConfig(tx);
  const now = await dbNow(tx);
  if (!Number.isFinite(input.due.getTime())) throw new TypeError('Notification due time must be a valid Date');
  const sendAt = nextAllowedSend(new Date(Math.max(input.due.getTime(), now.getTime())), cfg.quietHours);
  const rendered = await renderTemplate(tx, input.templateKey, input.channel, input.vars);
  const dedupeKey = `${input.studentId}:${input.templateKey}:${input.seq}:${input.role}:${input.channel}`;
  const [inserted] = await tx<{ id: string }[]>`
    INSERT INTO notifications (
      student_id, job_id, recipient_role, channel, recipient, template_key,
      subject, body, vars, status, max_attempts, next_attempt_at, fallback_of, dedupe_key
    ) VALUES (
      ${input.studentId}, ${input.jobId ?? null}, ${input.role}, ${input.channel}, ${input.recipient}, ${input.templateKey},
      ${rendered.subject}, ${rendered.body}, ${tx.json(input.vars as Parameters<Tx['json']>[0])}, 'PENDING',
      ${cfg.retry.maxAttempts}, ${sendAt}, ${input.fallbackOf ?? null}, ${dedupeKey}
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `;
  return inserted?.id ?? null;
}

export async function enqueueRound(
  tx: Tx,
  context: StudentContext,
  cfg: Config,
  input: EnqueueRoundInput,
): Promise<(string | null)[]> {
  const due = await dbNow(tx);
  const phoneChannel = cfg.channelOrder.find((channel) => channel !== 'EMAIL');
  const vars: TemplateVars = {
    student_name: context.studentName,
    student_phone: context.studentPhone ?? '',
    parent_name: context.parentName,
    parent_phone: context.parentPhone,
    parent_email: context.parentEmail,
    cro_name: context.croName,
    cro_phone: context.croPhone ?? '',
    cro_email: context.croEmail,
    ...input.vars,
  };
  const created: (string | null)[] = [];

  if (input.parentTemplate) {
    if (phoneChannel) created.push(await enqueueOne(tx, {
      studentId: context.studentId, jobId: input.jobId, role: 'PARENT', channel: phoneChannel,
      recipient: context.parentPhone, templateKey: input.parentTemplate, vars, seq: input.seq, due,
    }));
    created.push(await enqueueOne(tx, {
      studentId: context.studentId, jobId: input.jobId, role: 'PARENT', channel: 'EMAIL',
      recipient: context.parentEmail, templateKey: input.parentTemplate, vars, seq: input.seq, due,
    }));
  }

  if (input.croTemplate) {
    if (phoneChannel && context.croPhone) created.push(await enqueueOne(tx, {
      studentId: context.studentId, jobId: input.jobId, role: 'CRO', channel: phoneChannel,
      recipient: context.croPhone, templateKey: input.croTemplate, vars, seq: input.seq, due,
    }));
    created.push(await enqueueOne(tx, {
      studentId: context.studentId, jobId: input.jobId, role: 'CRO', channel: 'EMAIL',
      recipient: context.croEmail, templateKey: input.croTemplate, vars, seq: input.seq, due,
    }));
  }

  if (input.studentTemplate && phoneChannel && context.studentPhone) created.push(await enqueueOne(tx, {
    studentId: context.studentId, jobId: input.jobId, role: 'STUDENT', channel: phoneChannel,
    recipient: context.studentPhone, templateKey: input.studentTemplate, vars, seq: input.seq, due,
  }));

  return created;
}
