import type { Tx } from '../db/client.js';
import { getEnv } from '../config/env.js';
import { dbNow } from '../lib/clock.js';
import { loadConfig } from './config.js';
import { enqueueOne, enqueueRound, loadStudentCtx, type RecipientRole } from './notifications/enqueue.js';
import type { TemplateChannel } from './notifications/render.js';

export async function setAutomationPausedTx(tx: Tx, studentId: string, paused: boolean, actor: string): Promise<boolean> {
  const [student] = await tx<{ status: string; automationPaused: boolean }[]>`
    SELECT status, automation_paused AS "automationPaused" FROM students WHERE id = ${studentId} FOR UPDATE
  `;
  if (!student) throw new Error(`Student not found: ${studentId}`);
  if (student.automationPaused === paused) return false;
  await tx`UPDATE students SET automation_paused = ${paused}, updated_at = virtual_now() WHERE id = ${studentId}`;
  await tx`
    INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
    VALUES (${studentId}, ${paused ? 'PAUSED' : 'RESUMED'}, ${student.status}, ${student.status}, ${actor}, ${tx.json({ automationPaused: paused })})
  `;
  return true;
}

async function nextResendSequence(tx: Tx, studentId: string): Promise<string> {
  const [previous] = await tx<{ count: number }[]>`
    SELECT count(*)::int AS count FROM onboarding_events WHERE student_id = ${studentId} AND event_type = 'MANUAL_RESEND'
  `;
  return `resend-${previous?.count ?? 0}`;
}

async function recordManualResend(tx: Tx, studentId: string, status: string, actor: string, sequence: string, kind: string): Promise<void> {
  await tx`
    INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
    VALUES (${studentId}, 'MANUAL_RESEND', ${status}, ${status}, ${actor}, ${tx.json({ sequence, kind })})
  `;
}

/** Sends the install link to parent and student during either app-install stage. */
export async function resendApkLinkTx(tx: Tx, studentId: string, actor: string): Promise<string> {
  const [student] = await tx<{ status: string }[]>`SELECT status FROM students WHERE id = ${studentId} FOR UPDATE`;
  if (!student) throw new Error(`Student not found: ${studentId}`);
  if (student.status !== 'APP_INSTALL_PENDING' && student.status !== 'APP_INSTALLED') {
    throw new Error(`APK link can only be resent during app-install stages (current: ${student.status})`);
  }
  const sequence = await nextResendSequence(tx, studentId);
  const config = await loadConfig(tx);
  const context = await loadStudentCtx(tx, studentId);
  await enqueueRound(tx, context, config, {
    seq: sequence,
    parentTemplate: 'APP_LINK',
    studentTemplate: context.studentPhone ? 'APP_LINK' : undefined,
    vars: { apk_url: getEnv().APK_URL },
  });
  await recordManualResend(tx, studentId, student.status, actor, sequence, 'APK_LINK');
  return sequence;
}

/** Re-enqueues a single failed message as a fresh operator override, never as a fallback. */
export async function resendFailedNotificationTx(tx: Tx, notificationId: string, actor: string): Promise<{ studentId: string; sequence: string }> {
  const [failed] = await tx<{
    id: string; studentId: string; role: RecipientRole; channel: TemplateChannel; recipient: string;
    templateKey: string; vars: unknown; status: string; studentStatus: string;
  }[]>`
    SELECT n.id, n.student_id AS "studentId", n.recipient_role AS role, n.channel,
           n.recipient, n.template_key AS "templateKey", n.vars, n.status, s.status AS "studentStatus"
      FROM notifications n JOIN students s ON s.id = n.student_id
     WHERE n.id = ${notificationId} FOR UPDATE OF s, n
  `;
  if (!failed) throw new Error(`Notification not found: ${notificationId}`);
  if (failed.status !== 'FAILED') throw new Error('Only FAILED notifications can be resent');
  const sequence = await nextResendSequence(tx, failed.studentId);
  const due = await dbNow(tx);
  await enqueueOne(tx, {
    studentId: failed.studentId,
    role: failed.role,
    channel: failed.channel,
    recipient: failed.recipient,
    templateKey: failed.templateKey,
    vars: (failed.vars && typeof failed.vars === 'object' ? failed.vars : {}) as Record<string, unknown>,
    seq: sequence,
    due,
  });
  await recordManualResend(tx, failed.studentId, failed.studentStatus, actor, sequence, `FAILED_NOTIFICATION:${failed.id}`);
  return { studentId: failed.studentId, sequence };
}
