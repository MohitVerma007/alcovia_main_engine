import { z } from 'zod';
import type { Tx } from '../../../db/client.js';
import { dbNow } from '../../../lib/clock.js';
import { getEnv } from '../../../config/env.js';
import { markAttention } from '../../attention.js';
import { loadConfig } from '../../config.js';
import { enqueueRound, loadStudentCtx } from '../../notifications/enqueue.js';
import { getOrIssueLink } from '../../tokens.js';
import { registerHandler, type Job } from '../engine.js';
import { scheduleJob } from '../schedule.js';
import { processReminderTx } from './reminder-common.js';

const stagesSchema = z.object({ stages: z.array(z.string().min(1)).min(1) });

async function handleParentFormReminder(tx: Tx, job: Job): Promise<'done' | 'cancelled'> {
  return processReminderTx(tx, job, {
    stages: ['PARENT_FORM_PENDING'],
    parentTemplate: 'PARENT_FORM_REMINDER',
    croTemplate: 'CRO_FORM_REMINDER',
    variables: async (tokenTx, reminderJob, _student, config, now) => ({
      link: await getOrIssueLink(tokenTx, reminderJob.studentId, config, now),
      ttl_hours: config.tokenTtlHours,
    }),
  });
}

async function handleAppInstallReminder(tx: Tx, job: Job): Promise<'done' | 'cancelled'> {
  return processReminderTx(tx, job, {
    stages: ['APP_INSTALL_PENDING', 'APP_INSTALLED'],
    parentTemplate: 'APP_REMINDER',
    studentTemplate: 'APP_REMINDER',
    croTemplate: 'CRO_APP_REMINDER',
    variables: async () => ({ apk_url: getEnv().APK_URL }),
  });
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
  registerHandler('APP_INSTALL_REMINDER', handleAppInstallReminder);
  registerHandler('CRO_ESCALATION', handleCroEscalation);
  handlersRegistered = true;
}
