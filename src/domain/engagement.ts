import { DateTime } from 'luxon';
import type { Sql, Tx } from '../db/client.js';
import { loadConfig } from './config.js';
import { applyTransition } from './state.js';
import { dbNow } from '../lib/clock.js';
import { scheduleJob } from './jobs/schedule.js';

const IST = 'Asia/Kolkata';

export interface Stage6Context {
  daysInactive: number;
  lastActivityAt: Date | null;
  lastActivityLabel: string;
  missedStudyLogs: number;
  missedSessions: number;
  recentParentNotifications: { templateKey: string; channel: string; status: string; createdAt: Date }[];
}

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

/** Shared view of the rolling engagement window for escalation and the admin detail page. */
export async function loadStage6Context(q: Sql | Tx, studentId: string, now: Date): Promise<Stage6Context> {
  const [student] = await q<{ lastActivityAt: Date | null; baseline: Date }[]>`
    SELECT last_activity_at AS "lastActivityAt", status_changed_at AS baseline FROM students WHERE id=${studentId}
  `;
  if (!student) throw new Error(`Student not found while loading engagement context: ${studentId}`);
  const localNow = DateTime.fromJSDate(now,{zone:'utc'}).setZone(IST);
  const today = localNow.toISODate()!;
  const startDate = localNow.startOf('day').minus({days:6}).toISODate()!;
  const [missed] = await q<{ missedStudyLogs:number; missedSessions:number }[]>`
    SELECT
      (SELECT count(*)::int FROM generate_series(${startDate}::date,${today}::date,interval '1 day') AS day
        WHERE NOT EXISTS (SELECT 1 FROM activity_logs log WHERE log.student_id=${studentId} AND log.kind='STUDY_LOG' AND log.log_date=day::date)) AS "missedStudyLogs",
      (SELECT count(*)::int FROM activity_logs log WHERE log.student_id=${studentId}
        AND log.kind IN ('CLASS_MISSED','MENTOR_SESSION_MISSED')
        AND COALESCE(log.log_date,(log.created_at AT TIME ZONE 'Asia/Kolkata')::date) BETWEEN ${startDate}::date AND ${today}::date) AS "missedSessions"
  `;
  const recentParentNotifications = await q<{templateKey:string;channel:string;status:string;createdAt:Date}[]>`
    SELECT template_key AS "templateKey",channel,status,created_at AS "createdAt"
      FROM notifications WHERE student_id=${studentId} AND recipient_role='PARENT'
     ORDER BY created_at DESC,id DESC LIMIT 3
  `;
  const effectiveActivity = student.lastActivityAt ?? student.baseline;
  const daysInactive = Math.max(0,Math.floor((now.getTime()-effectiveActivity.getTime())/86_400_000));
  const lastActivityLabel = student.lastActivityAt
    ? DateTime.fromJSDate(student.lastActivityAt,{zone:'utc'}).setZone(IST).toFormat('yyyy-LL-dd HH:mm ZZZZ')
    : 'No logged activity';
  return {
    daysInactive,
    lastActivityAt: student.lastActivityAt,
    lastActivityLabel,
    missedStudyLogs: missed?.missedStudyLogs ?? 0,
    missedSessions: missed?.missedSessions ?? 0,
    recentParentNotifications,
  };
}
