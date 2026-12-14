import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Tx } from '../../../db/client.js';
import { dbNow } from '../../../lib/clock.js';
import { loadConfig } from '../../config.js';
import { loadStudentCtx, enqueueRound } from '../../notifications/enqueue.js';
import { scheduleJob } from '../schedule.js';
import { registerHandler, type Job } from '../engine.js';

const payloadSchema = z.object({ phase: z.enum(['student','parent']).default('student'), target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict();
const IST = 'Asia/Kolkata';

async function handleStudyLogNudge(tx: Tx, job: Job): Promise<'done' | 'cancelled'> {
  const parsed = payloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new Error(`Invalid study log nudge payload for job ${job.id}`);
  const [student] = await tx<{status:string;automationPaused:boolean}[]>`SELECT status,automation_paused AS "automationPaused" FROM students WHERE id=${job.studentId} FOR UPDATE`;
  if (!student || student.status !== 'ACTIVE' || student.automationPaused) return 'cancelled';

  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  const targetDate = parsed.data.target_date;
  const [logged] = await tx<{ exists:boolean }[]>`SELECT EXISTS(SELECT 1 FROM activity_logs WHERE student_id=${job.studentId} AND kind='STUDY_LOG' AND log_date=${targetDate}::date) AS exists`;

  if (!logged?.exists) {
    const context = await loadStudentCtx(tx, job.studentId);
    if (parsed.data.phase === 'student') {
      await enqueueRound(tx, context, config, { seq: job.sequenceNo, studentTemplate: 'STUDY_LOG_NUDGE_STUDENT', vars: { study_date: targetDate } });
      const parentDue = new Date(now.getTime() + config.stage6.study_log_nudge_parent_after_hours * 60 * 60_000);
      await scheduleJob(tx, {
        studentId: job.studentId, jobType: 'STUDY_LOG_NUDGE', seq: job.sequenceNo * 10 + 9, due: parentDue,
        payload: { phase: 'parent', target_date: targetDate },
      });
    } else {
      await enqueueRound(tx, context, config, { seq: job.sequenceNo, parentTemplate: 'STUDY_LOG_NUDGE_PARENT', vars: { study_date: targetDate } });
    }
  }
  if (parsed.data.phase === 'student') {
    // Schedule tomorrow even when today's log exists, preserving one daily check per active student.
    const nextDate = DateTime.fromISO(targetDate,{zone:IST}).plus({days:1});
    const [hour,minute] = config.stage6.study_log_nudge_student_at.split(':').map(Number);
    const nextDue = nextDate.startOf('day').set({hour:hour!,minute:minute!,second:0,millisecond:0});
    await scheduleJob(tx, {
      studentId: job.studentId, jobType: 'STUDY_LOG_NUDGE', seq: Number(nextDate.toFormat('yyyyLLdd')),
      due: nextDue.toJSDate(), payload: { phase: 'student', target_date: nextDate.toFormat('yyyy-LL-dd') },
    });
  }
  return 'done';
}

let registered = false;
export function registerStudyLogHandler(): void {
  if (registered) return;
  registerHandler('STUDY_LOG_NUDGE', handleStudyLogNudge);
  registered = true;
}
