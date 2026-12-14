import type { Tx } from '../../../db/client.js';
import { dbNow } from '../../../lib/clock.js';
import { loadConfig } from '../../config.js';
import { enqueueRound, loadStudentCtx } from '../../notifications/enqueue.js';
import type { Job } from '../engine.js';
import { scheduleJob } from '../schedule.js';

export interface ReminderHandlerSpec {
  stages: readonly string[];
  parentTemplate?: string;
  studentTemplate?: string;
  croTemplate?: string;
  variables: (tx: Tx, job: Job, student: Awaited<ReturnType<typeof loadStudentCtx>>, config: Awaited<ReturnType<typeof loadConfig>>, now: Date) => Promise<Record<string, unknown>>;
}

/** Shared reminder transaction keeps parent and app follow-ups on the same scheduling rules. */
export async function processReminderTx(
  tx: Tx,
  job: Job,
  spec: ReminderHandlerSpec,
): Promise<'done' | 'cancelled'> {
  const student = await loadStudentCtx(tx, job.studentId, { lock: true });
  if (!spec.stages.includes(student.status)) return 'cancelled';

  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  if (job.sequenceNo > config.maxReminders) {
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: 'CRO_ESCALATION',
      seq: 1,
      due: now,
      payload: { stages: [...spec.stages] },
    });
    return 'done';
  }

  const vars = await spec.variables(tx, job, student, config, now);
  await enqueueRound(tx, student, config, {
    seq: job.sequenceNo,
    jobId: job.id,
    parentTemplate: spec.parentTemplate,
    studentTemplate: spec.studentTemplate,
    croTemplate: spec.croTemplate,
    vars: {
      reminder_no: job.sequenceNo,
      max_reminders: config.maxReminders,
      ...vars,
    },
  });

  const nextDue = new Date(now.getTime() + config.reminderIntervalMinutes * 60_000);
  if (job.sequenceNo < config.maxReminders) {
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: job.jobType,
      seq: job.sequenceNo + 1,
      due: nextDue,
      payload: {},
    });
  } else {
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: 'CRO_ESCALATION',
      seq: 1,
      due: nextDue,
      payload: { stages: [...spec.stages] },
    });
  }
  return 'done';
}
