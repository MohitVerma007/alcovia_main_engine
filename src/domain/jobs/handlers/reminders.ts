import { z } from 'zod';
import type { Tx } from '../../../db/client.js';
import { dbNow } from '../../../lib/clock.js';
import { markAttention } from '../../attention.js';
import { loadConfig } from '../../config.js';
import { enqueueRound, loadStudentCtx } from '../../notifications/enqueue.js';
import { getOrIssueLink } from '../../tokens.js';
import { registerHandler, type Job } from '../engine.js';
import { scheduleJob } from '../schedule.js';

const stagesSchema = z.object({ stages: z.array(z.string().min(1)).min(1) });

async function handleParentFormReminder(tx: Tx, job: Job): Promise<'done' | 'cancelled'> {
  const context = await loadStudentCtx(tx, job.studentId, { lock: true });
  if (context.status !== 'PARENT_FORM_PENDING') return 'cancelled';

  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  const sequence = job.sequenceNo;
  if (sequence > config.maxReminders) {
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: 'CRO_ESCALATION',
      seq: 1,
      due: now,
      payload: { stages: ['PARENT_FORM_PENDING'] },
    });
    return 'done';
  }

  const link = await getOrIssueLink(tx, job.studentId, config, now);
  await enqueueRound(tx, context, config, {
    seq: sequence,
    jobId: job.id,
    parentTemplate: 'PARENT_FORM_REMINDER',
    croTemplate: 'CRO_FORM_REMINDER',
    vars: {
      link,
      reminder_no: sequence,
      max_reminders: config.maxReminders,
      ttl_hours: config.tokenTtlHours,
    },
  });

  const nextDue = new Date(now.getTime() + config.reminderIntervalMinutes * 60_000);
  if (sequence < config.maxReminders) {
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: 'PARENT_FORM_REMINDER',
      seq: sequence + 1,
      due: nextDue,
      payload: {},
    });
  } else {
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: 'CRO_ESCALATION',
      seq: 1,
      due: nextDue,
      payload: { stages: ['PARENT_FORM_PENDING'] },
    });
  }
  return 'done';
}

async function handleCroEscalation(tx: Tx, job: Job): Promise<'done' | 'cancelled'> {
  const context = await loadStudentCtx(tx, job.studentId, { lock: true });
  const parsedStages = stagesSchema.safeParse(job.payload);
  if (!parsedStages.success) throw new Error(`Invalid CRO escalation stages payload for job ${job.id}`);
  if (!parsedStages.data.stages.includes(context.status)) return 'cancelled';

  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  await markAttention(tx, job.studentId, 'REMINDERS_EXHAUSTED');
  if (config.escalation.notifyCro) {
    await enqueueRound(tx, context, config, {
      seq: job.sequenceNo,
      jobId: job.id,
      croTemplate: 'CRO_ESCALATION',
      vars: {
        escalation_no: job.sequenceNo,
        max_reminders: config.maxReminders,
      },
    });
  }

  if (job.sequenceNo < config.escalation.maxEscalations) {
    const nextDue = new Date(now.getTime() + config.escalation.repeatEveryHours * 60 * 60_000);
    await scheduleJob(tx, {
      studentId: job.studentId,
      jobType: 'CRO_ESCALATION',
      seq: job.sequenceNo + 1,
      due: nextDue,
      payload: parsedStages.data,
    });
  }
  return 'done';
}

let handlersRegistered = false;

/** Safe to call from both the HTTP and worker entry points. */
export function registerReminderHandlers(): void {
  if (handlersRegistered) return;
  registerHandler('PARENT_FORM_REMINDER', handleParentFormReminder);
  registerHandler('CRO_ESCALATION', handleCroEscalation);
  handlersRegistered = true;
}
