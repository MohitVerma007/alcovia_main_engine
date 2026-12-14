import { DateTime } from 'luxon';
import type { Sql, Tx } from '../db/client.js';
import { loadConfig } from './config.js';
import { applyTransition } from './state.js';
import { dbNow } from '../lib/clock.js';
import { scheduleJob } from './jobs/schedule.js';

const IST = 'Asia/Kolkata';

function nextStudyLogDue(now: Date, time: string): { due: Date; dateKey: number; date: string } {
  const local = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(IST);
  const [hour, minute] = time.split(':').map(Number);
  let due = local.startOf('day').set({ hour: hour!, minute: minute!, second: 0, millisecond: 0 });
  if (due.toMillis() <= local.toMillis()) due = due.plus({ days: 1 });
  return { due: due.toJSDate(), dateKey: Number(due.toFormat('yyyyLLdd')), date: due.toFormat('yyyy-LL-dd') };
}

/** One conditional update keeps the attention sweep idempotent across concurrent workers. */
export async function sweepStuckStudents(sql: Sql): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    UPDATE students AS student
       SET needs_attention = TRUE,
           attention_reason = 'STUCK',
           attention_since = virtual_now()
      FROM automation_configs AS config
     WHERE config.key = 'stuck_threshold_hours'
       AND config.value ? student.status
       AND student.status IN ('PARENT_FORM_PENDING','APP_INSTALL_PENDING','APP_INSTALLED','QUESTIONS_IN_PROGRESS')
       AND student.automation_paused = FALSE
       AND student.needs_attention = FALSE
       AND student.status_changed_at <= virtual_now()
             - ((config.value ->> student.status)::double precision * interval '1 hour')
     RETURNING student.id
  `;
  return rows.length;
}

/** Promote completed students and create their first durable monitoring jobs atomically. */
export async function startMonitoringSweep(sql: Sql): Promise<number> {
  return sql.begin(async (tx) => {
    const candidates = await tx<{ id: string }[]>`
      SELECT id FROM students
       WHERE status = 'ONBOARDED' AND automation_paused = FALSE
       ORDER BY status_changed_at, id
       LIMIT 100 FOR UPDATE SKIP LOCKED
    `;
    const config = await loadConfig(tx);
    let started = 0;
    for (const { id } of candidates) {
      const transition = await applyTransition(tx, id, 'MONITORING_STARTED', 'system');
      if (!transition.applied) continue;
      const now = await dbNow(tx);
      const study = nextStudyLogDue(now, config.stage6.study_log_nudge_student_at);
      await scheduleJob(tx, {
        studentId: id, jobType: 'STUDY_LOG_NUDGE', seq: study.dateKey, due: study.due,
        payload: { phase: 'student', target_date: study.date },
      });
      await scheduleJob(tx, {
        studentId: id, jobType: 'INACTIVITY_CHECK', seq: 1,
        due: new Date(now.getTime() + 24 * 60 * 60_000), payload: {},
      });
      started += 1;
    }
    return started;
  });
}

export async function activityDateTx(tx: Tx, suppliedDate?: string): Promise<string> {
  if (suppliedDate) return suppliedDate;
  const now = await dbNow(tx);
  return DateTime.fromJSDate(now, { zone: 'utc' }).setZone(IST).toFormat('yyyy-LL-dd');
}
