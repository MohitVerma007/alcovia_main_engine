import type { Tx } from '../../db/client.js';
import { nextAllowedSend } from '../../lib/time/quietHours.js';
import { loadConfig } from '../config.js';

export type SchedulableJobType =
  | 'PARENT_FORM_REMINDER'
  | 'APP_INSTALL_REMINDER'
  | 'CRO_ESCALATION'
  | 'STUDY_LOG_NUDGE'
  | 'SESSION_NOTIFY'
  | 'INACTIVITY_CHECK'
  | 'STUCK_CHECK';

export interface ScheduleJobInput {
  studentId: string;
  jobType: SchedulableJobType;
  seq: number;
  due: Date;
  payload: Record<string, unknown>;
}

export async function scheduleJob(tx: Tx, input: ScheduleJobInput): Promise<string | null> {
  if (!Number.isSafeInteger(input.seq) || input.seq < 0) throw new TypeError('Job sequence must be a non-negative integer');
  if (!Number.isFinite(input.due.getTime())) throw new TypeError('Job due time must be a valid Date');
  const config = await loadConfig(tx);
  const runAt = nextAllowedSend(input.due, config.quietHours);
  const dedupeKey = `${input.jobType}:${input.studentId}:${input.seq}`;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO scheduled_jobs (student_id, job_type, sequence_no, run_at, original_due_at, payload, dedupe_key)
    VALUES (
      ${input.studentId}, ${input.jobType}, ${input.seq}, ${runAt}, ${input.due},
      ${tx.json(input.payload as Parameters<Tx['json']>[0])}, ${dedupeKey}
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `;
  return row?.id ?? null;
}
