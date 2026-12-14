import type { Sql, Tx } from '../../db/client.js';
import { markAttention } from '../attention.js';

export type JobType =
  | 'PARENT_FORM_REMINDER'
  | 'APP_INSTALL_REMINDER'
  | 'CRO_ESCALATION'
  | 'STUDY_LOG_NUDGE'
  | 'SESSION_NOTIFY'
  | 'INACTIVITY_CHECK'
  | 'STUCK_CHECK';

export interface Job {
  id: string;
  studentId: string;
  jobType: JobType;
  sequenceNo: number;
  runAt: Date;
  originalDueAt: Date;
  status: 'PROCESSING';
  attempts: number;
  maxAttempts: number;
  lockedUntil: Date | null;
  lockedBy: string | null;
  payload: Record<string, unknown>;
  dedupeKey: string;
}

export interface HandlerContext {
  workerId: string;
}

export type JobHandler = (tx: Tx, job: Job, ctx: HandlerContext) => Promise<'done' | 'cancelled'>;

const handlers = new Map<JobType, JobHandler>();

export class LeaseLost extends Error {
  constructor(jobId: string) {
    super(`Job lease was lost before completion: ${jobId}`);
    this.name = 'LeaseLost';
  }
}

export function registerHandler(jobType: JobType, handler: JobHandler): void {
  if (handlers.has(jobType)) throw new Error(`A handler is already registered for ${jobType}`);
  handlers.set(jobType, handler);
}

export async function claimJobs(sql: Sql, workerId: string, limit = 20): Promise<Job[]> {
  if (!workerId.trim()) throw new TypeError('Worker id is required');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('Claim limit must be an integer from 1 to 500');
  return sql<Job[]>`
    UPDATE scheduled_jobs AS claimed
       SET status = 'PROCESSING',
           locked_by = ${workerId},
           locked_until = now() + interval '2 minutes',
           attempts = claimed.attempts + 1
     WHERE claimed.id IN (
       SELECT candidate.id
         FROM scheduled_jobs AS candidate
         JOIN students AS student ON student.id = candidate.student_id
        WHERE student.automation_paused = FALSE
          AND ((candidate.status = 'PENDING' AND candidate.run_at <= virtual_now())
            OR (candidate.status = 'PROCESSING' AND candidate.locked_until < now()))
        ORDER BY candidate.run_at, candidate.created_at, candidate.id
        LIMIT ${limit}
        FOR UPDATE OF candidate SKIP LOCKED
     )
     RETURNING claimed.id,
               claimed.student_id AS "studentId",
               claimed.job_type AS "jobType",
               claimed.sequence_no AS "sequenceNo",
               claimed.run_at AS "runAt",
               claimed.original_due_at AS "originalDueAt",
               claimed.status,
               claimed.attempts,
               claimed.max_attempts AS "maxAttempts",
               claimed.locked_until AS "lockedUntil",
               claimed.locked_by AS "lockedBy",
               claimed.payload,
               claimed.dedupe_key AS "dedupeKey"
  `;
}

/** The handler and lease-guarded completion share one transaction, so lost leases roll back effects. */
export async function processJob(sql: Sql, job: Job, workerId: string): Promise<'done' | 'cancelled' | 'retry' | 'failed'> {
  const handler = handlers.get(job.jobType);
  if (!handler) {
    const recorded = await recordFailure(sql, job, workerId, new Error(`No handler registered for ${job.jobType}`));
    if (!recorded) throw new LeaseLost(job.id);
    return job.attempts < job.maxAttempts ? 'retry' : 'failed';
  }

  try {
    return await sql.begin(async (tx) => {
      const outcome = await handler(tx, job, { workerId });
      const targetStatus = outcome === 'cancelled' ? 'CANCELLED' : 'DONE';
      const [completed] = await tx<{ id: string }[]>`
        UPDATE scheduled_jobs
           SET status = ${targetStatus}, completed_at = virtual_now(), locked_until = NULL, locked_by = NULL
         WHERE id = ${job.id} AND status = 'PROCESSING' AND locked_by = ${workerId}
         RETURNING id
      `;
      if (!completed) throw new LeaseLost(job.id);
      return outcome;
    });
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    const recorded = await recordFailure(sql, job, workerId, error);
    if (!recorded) throw new LeaseLost(job.id);
    return job.attempts < job.maxAttempts ? 'retry' : 'failed';
  }
}

async function recordFailure(sql: Sql, job: Job, workerId: string, error: unknown): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  const canRetry = job.attempts < job.maxAttempts;
  const backoffMinutes = 2 ** job.attempts;
  return sql.begin(async (tx) => {
    const [updated] = canRetry
      ? await tx<{ id: string }[]>`
          UPDATE scheduled_jobs
             SET status = 'PENDING',
                 run_at = virtual_now() + make_interval(mins => ${backoffMinutes}),
                 locked_until = NULL, locked_by = NULL, last_error = ${message}
           WHERE id = ${job.id} AND status = 'PROCESSING' AND locked_by = ${workerId}
           RETURNING id
        `
      : await tx<{ id: string }[]>`
          UPDATE scheduled_jobs
             SET status = 'FAILED', completed_at = virtual_now(),
                 locked_until = NULL, locked_by = NULL, last_error = ${message}
           WHERE id = ${job.id} AND status = 'PROCESSING' AND locked_by = ${workerId}
           RETURNING id
        `;
    if (updated && !canRetry) await markAttention(tx, job.studentId, 'STUCK');
    return Boolean(updated);
  });
}
