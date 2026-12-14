import type { Tx } from '../db/client.js';
import { getEnv } from '../config/env.js';
import { dbNow } from '../lib/clock.js';
import { loadConfig } from './config.js';
import { applyTransition } from './state.js';
import { consumeToken, lookupToken } from './tokens.js';
import { enqueueRound, loadStudentCtx } from './notifications/enqueue.js';
import { scheduleJob } from './jobs/schedule.js';

export interface ParentFormInput {
  parentName: string;
  parentPhone: string;
  parentEmail: string;
  studentPhone?: string;
  data: Record<string, unknown>;
}

export type ParentFormResult = 'submitted' | 'duplicate' | 'already_moved' | 'not_found' | 'gone' | 'conflict';

export async function submitParentFormTx(tx: Tx, token: string, input: ParentFormInput): Promise<ParentFormResult> {
  const lookup = await lookupToken(tx, token);
  if (lookup.state === 'unknown' || !lookup.studentId || !lookup.tokenId) return 'not_found';
  if (lookup.state !== 'valid') return 'gone';
  if (!await consumeToken(tx, lookup.tokenId)) return 'conflict';

  const storedData = {
    ...input.data,
    parent_name: input.parentName,
    parent_phone: input.parentPhone,
    parent_email: input.parentEmail,
  };
  const [submission] = await tx<{ id: string }[]>`
    INSERT INTO parent_form_submissions (student_id, token_id, student_phone, data)
    VALUES (
      ${lookup.studentId}, ${lookup.tokenId}, ${input.studentPhone ?? null},
      ${tx.json(storedData as Parameters<Tx['json']>[0])}
    )
    ON CONFLICT (student_id) DO NOTHING
    RETURNING id
  `;
  if (!submission) return 'duplicate';

  if (input.studentPhone) {
    await tx`UPDATE students SET phone = ${input.studentPhone}, updated_at = virtual_now() WHERE id = ${lookup.studentId}`;
  }

  const transition = await applyTransition(tx, lookup.studentId, 'FORM_SUBMITTED', 'parent');
  await tx`UPDATE students SET form_submitted_at = virtual_now(), updated_at = virtual_now() WHERE id = ${lookup.studentId}`;
  if (!transition.applied) return 'already_moved';

  const config = await loadConfig(tx);
  const now = await dbNow(tx);
  const context = await loadStudentCtx(tx, lookup.studentId);
  await enqueueRound(tx, context, config, {
    seq: 0,
    parentTemplate: 'APP_LINK',
    studentTemplate: context.studentPhone ? 'APP_LINK' : undefined,
    croTemplate: 'CRO_FORM_COMPLETED',
    vars: { apk_url: getEnv().APK_URL },
  });
  await scheduleJob(tx, {
    studentId: lookup.studentId,
    jobType: 'APP_INSTALL_REMINDER',
    seq: 1,
    due: new Date(now.getTime() + config.reminderIntervalMinutes * 60_000),
    payload: { stages: ['APP_INSTALL_PENDING', 'APP_INSTALLED'] },
  });
  return 'submitted';
}
