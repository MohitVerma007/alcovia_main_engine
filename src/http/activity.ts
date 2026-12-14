import { DateTime } from 'luxon';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx } from '../db/client.js';
import { activityDateTx } from '../domain/engagement.js';
import { loadConfig } from '../domain/config.js';
import { enqueueRound, loadStudentCtx } from '../domain/notifications/enqueue.js';
import { authorizeAppRequest } from './app.js';

const activitySchema = z.object({
  student_id: z.string().uuid(),
  kind: z.enum(['STUDY_LOG','APP_OPEN','CLASS_ATTENDED','CLASS_MISSED','MENTOR_SESSION_MISSED']),
  event_id: z.string().trim().min(1).max(200).optional(),
  log_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
}).strict().superRefine((value, ctx) => {
  if (value.log_date && !DateTime.fromISO(value.log_date,{zone:'Asia/Kolkata'}).isValid) {
    ctx.addIssue({code:'custom',path:['log_date'],message:'log_date must be a real calendar date'});
  }
  if ((value.kind === 'CLASS_MISSED' || value.kind === 'MENTOR_SESSION_MISSED') && !value.event_id) {
    ctx.addIssue({code:'custom',path:['event_id'],message:'event_id is required for missed sessions'});
  }
});

export function registerActivityRoutes(app: FastifyInstance): void {
  app.post('/api/app/activity', async (request, reply) => {
    if (!await authorizeAppRequest(request, reply)) return;
    const parsed = activitySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:'invalid activity',issues:parsed.error.issues});
    try {
      const result = await withTx(async (tx) => {
        const {student_id:studentId,kind,metadata,event_id:eventId} = parsed.data;
        // Serialize activity with inactivity checks so an event arriving during a check resets the decision window.
        const [student] = await tx<{id:string}[]>`SELECT id FROM students WHERE id=${studentId} FOR UPDATE`;
        if (!student) return {found:false,recorded:false};
        const missedSession = kind === 'CLASS_MISSED' || kind === 'MENTOR_SESSION_MISSED';
        const logDate = kind === 'STUDY_LOG' || missedSession ? await activityDateTx(tx,parsed.data.log_date) : parsed.data.log_date ?? null;
        const rows = kind === 'STUDY_LOG'
          ? await tx<{id:string}[]>`
              INSERT INTO activity_logs (student_id,kind,log_date,metadata)
              VALUES (${studentId},${kind},${logDate}::date,${tx.json(metadata as Parameters<typeof tx.json>[0])})
              ON CONFLICT (student_id,log_date) WHERE kind='STUDY_LOG' DO NOTHING RETURNING id
            `
          : missedSession
            ? await tx<{id:string}[]>`
                INSERT INTO activity_logs (student_id,kind,event_id,log_date,metadata)
                VALUES (${studentId},${kind},${eventId!},${logDate}::date,${tx.json(metadata as Parameters<typeof tx.json>[0])})
                ON CONFLICT (student_id,event_id) WHERE event_id IS NOT NULL DO NOTHING RETURNING id
              `
            : await tx<{id:string}[]>`
                INSERT INTO activity_logs (student_id,kind,log_date,metadata)
                VALUES (${studentId},${kind},${logDate}::date,${tx.json(metadata as Parameters<typeof tx.json>[0])}) RETURNING id
              `;
        const inserted = rows.length > 0;
        if (inserted && (kind === 'STUDY_LOG' || kind === 'APP_OPEN')) {
          await tx`UPDATE students SET last_activity_at=virtual_now(),updated_at=virtual_now(),
            needs_attention=CASE WHEN attention_reason='STUCK' AND status='ACTIVE' THEN FALSE ELSE needs_attention END,
            attention_reason=CASE WHEN attention_reason='STUCK' AND status='ACTIVE' THEN NULL ELSE attention_reason END,
            attention_since=CASE WHEN attention_reason='STUCK' AND status='ACTIVE' THEN NULL ELSE attention_since END
            WHERE id=${studentId}`;
        }
        if (inserted && missedSession) {
          const context = await loadStudentCtx(tx,studentId);
          const config = await loadConfig(tx);
          const sessionType = kind === 'CLASS_MISSED' ? 'class' : 'mentor';
          const sessionNameValue = metadata.session_name;
          const sessionName = typeof sessionNameValue === 'string' && sessionNameValue.trim() ? sessionNameValue.trim() : `${sessionType} session`;
          await enqueueRound(tx,context,config,{
            seq:`event-${eventId}`,
            studentTemplate:'SESSION_MISSED_STUDENT',parentTemplate:'SESSION_MISSED_PARENT',croTemplate:'SESSION_MISSED_CRO',
            vars:{event_id:eventId,session_type:sessionType,session_name:sessionName,session_date:logDate},
          });
        }
        return {found:true,recorded:inserted};
      });
      if (!result.found) return reply.code(404).send({error:'student not found'});
      return reply.code(200).send({recorded:result.recorded});
    } catch (error) {
      request.log.error({err:error},'Activity ingestion failed');
      return reply.code(500).send({error:'activity could not be recorded'});
    }
  });
}
