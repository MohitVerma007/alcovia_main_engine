import { DateTime } from 'luxon';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx } from '../db/client.js';
import { activityDateTx } from '../domain/engagement.js';
import { authorizeAppRequest } from './app.js';

const activitySchema = z.object({
  student_id: z.string().uuid(),
  kind: z.enum(['STUDY_LOG','APP_OPEN','CLASS_ATTENDED','CLASS_MISSED','MENTOR_SESSION_MISSED']),
  log_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
}).strict().superRefine((value, ctx) => {
  if (value.log_date && !DateTime.fromISO(value.log_date,{zone:'Asia/Kolkata'}).isValid) {
    ctx.addIssue({code:'custom',path:['log_date'],message:'log_date must be a real calendar date'});
  }
});

export function registerActivityRoutes(app: FastifyInstance): void {
  app.post('/api/app/activity', async (request, reply) => {
    if (!await authorizeAppRequest(request, reply)) return;
    const parsed = activitySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:'invalid activity',issues:parsed.error.issues});
    try {
      const result = await withTx(async (tx) => {
        const {student_id:studentId,kind,metadata} = parsed.data;
        const [student] = await tx<{id:string}[]>`SELECT id FROM students WHERE id=${studentId}`;
        if (!student) return {found:false,recorded:false};
        const logDate = kind === 'STUDY_LOG' ? await activityDateTx(tx,parsed.data.log_date) : parsed.data.log_date ?? null;
        const rows = kind === 'STUDY_LOG'
          ? await tx<{id:string}[]>`
              INSERT INTO activity_logs (student_id,kind,log_date,metadata)
              VALUES (${studentId},${kind},${logDate}::date,${tx.json(metadata as Parameters<typeof tx.json>[0])})
              ON CONFLICT (student_id,log_date) WHERE kind='STUDY_LOG' DO NOTHING RETURNING id
            `
          : await tx<{id:string}[]>`
              INSERT INTO activity_logs (student_id,kind,log_date,metadata)
              VALUES (${studentId},${kind},${logDate}::date,${tx.json(metadata as Parameters<typeof tx.json>[0])}) RETURNING id
            `;
        const inserted = rows.length > 0;
        if (inserted && (kind === 'STUDY_LOG' || kind === 'APP_OPEN')) {
          await tx`UPDATE students SET last_activity_at=virtual_now(),updated_at=virtual_now() WHERE id=${studentId}`;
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
