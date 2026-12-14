import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Tx } from '../../../db/client.js';
import { dbNow } from '../../../lib/clock.js';
import { loadStage6Context } from '../../engagement.js';
import { markAttention } from '../../attention.js';
import { loadConfig } from '../../config.js';
import { enqueueRound, loadStudentCtx } from '../../notifications/enqueue.js';
import { registerHandler, type Job } from '../engine.js';
import { scheduleJob } from '../schedule.js';

const payloadSchema = z.object({
  escalation_count: z.number().int().nonnegative().default(0),
  last_escalated_at: z.string().datetime({offset:true}).nullable().default(null),
}).strict();
const DAY_MS = 24 * 60 * 60_000;

async function handleInactivityCheck(tx: Tx, job: Job): Promise<'done' | 'cancelled'> {
  const payload = payloadSchema.safeParse(job.payload);
  if (!payload.success) throw new Error(`Invalid inactivity check payload for ${job.id}`);
  const [student] = await tx<{status:string;automationPaused:boolean}[]>`
    SELECT status,automation_paused AS "automationPaused" FROM students WHERE id=${job.studentId} FOR UPDATE
  `;
  if (!student || student.status !== 'ACTIVE' || student.automationPaused) return 'cancelled';

  const now = await dbNow(tx);
  const config = await loadConfig(tx);
  const context = await loadStage6Context(tx,job.studentId,now);
  const inactive = context.daysInactive >= config.stage6.inactivity_days;
  let escalationCount = payload.data.escalation_count;
  let lastEscalatedAt = payload.data.last_escalated_at;

  if (!inactive) {
    // A new study log or app open starts a fresh inactivity window and escalation allowance.
    escalationCount = 0;
    lastEscalatedAt = null;
  } else if (config.escalation.notifyCro && escalationCount < config.escalation.maxEscalations) {
    const [pending] = await tx<{exists:boolean}[]>`
      SELECT EXISTS(SELECT 1 FROM notifications
        WHERE student_id=${job.studentId} AND template_key='INACTIVITY_ESCALATION'
          AND recipient_role='CRO' AND status='PENDING') AS exists
    `;
    const repeatDue = !lastEscalatedAt || now.getTime() >= DateTime.fromISO(lastEscalatedAt,{setZone:true}).toMillis() + config.escalation.repeatEveryHours * 60 * 60_000;
    if (!pending?.exists && repeatDue) {
      escalationCount += 1;
      lastEscalatedAt = now.toISOString();
      await markAttention(tx,job.studentId,'STUCK');
      const studentContext = await loadStudentCtx(tx,job.studentId);
      const recentNotifications = context.recentParentNotifications.length
        ? context.recentParentNotifications.map((item) => `${item.templateKey} ${item.channel}: ${item.status}`).join('; ')
        : 'none';
      await enqueueRound(tx,studentContext,config,{
        seq:`inactivity-check-${job.sequenceNo}`,
        croTemplate:'INACTIVITY_ESCALATION',
        vars:{
          days_inactive:context.daysInactive,
          last_activity_at:context.lastActivityLabel,
          missed_study_logs:context.missedStudyLogs,
          missed_sessions:context.missedSessions,
          parent_notification_history:recentNotifications,
          escalation_no:escalationCount,
          max_escalations:config.escalation.maxEscalations,
        },
      });
    }
  }

  await scheduleJob(tx,{
    studentId:job.studentId,jobType:'INACTIVITY_CHECK',seq:job.sequenceNo+1,
    due:new Date(now.getTime()+DAY_MS),
    payload:{escalation_count:escalationCount,last_escalated_at:lastEscalatedAt},
  });
  return 'done';
}

let registered = false;
export function registerInactivityHandler(): void {
  if (registered) return;
  registerHandler('INACTIVITY_CHECK',handleInactivityCheck);
  registered = true;
}
