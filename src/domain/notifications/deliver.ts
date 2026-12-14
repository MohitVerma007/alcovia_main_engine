import type { Sql, Tx } from '../../db/client.js';
import { loadConfig } from '../config.js';
import { dbNow } from '../../lib/clock.js';
import { isWithinSendWindow, nextAllowedSend } from '../../lib/time/quietHours.js';
import { sendViaProvider } from '../../providers/mock.js';
import { markAttention } from '../attention.js';
import { enqueueOne } from './enqueue.js';
import type { TemplateVars } from './render.js';

type DeliveryResult = 'none' | 'processed';

interface DueNotification {
  id: string;
  studentId: string;
  channel: 'SMS' | 'WHATSAPP' | 'EMAIL';
  recipient: string;
  templateKey: string;
  subject: string | null;
  body: string;
  vars: string;
  dedupeKey: string;
  jobId: string | null;
  recipientRole: 'PARENT' | 'STUDENT' | 'CRO';
  maxAttempts: number;
  attempts: number;
  studentStatus: string;
}

const stageGuard: Record<string, readonly string[]> = {
  PARENT_FORM_LINK: ['PARENT_FORM_PENDING'],
  PARENT_FORM_REMINDER: ['PARENT_FORM_PENDING'],
  CRO_FORM_REMINDER: ['PARENT_FORM_PENDING'],
  CRO_ESCALATION: ['PARENT_FORM_PENDING', 'APP_INSTALL_PENDING', 'APP_INSTALLED'],
  APP_LINK: ['APP_INSTALL_PENDING', 'APP_INSTALLED'],
  APP_REMINDER: ['APP_INSTALL_PENDING', 'APP_INSTALLED'],
  CRO_APP_REMINDER: ['APP_INSTALL_PENDING', 'APP_INSTALLED'],
};

export async function deliverOne(sql: Sql): Promise<DeliveryResult> {
  return sql.begin(async (tx) => {
    // Lock only the selected outbox row (plus its student guard) so other workers can claim other rows.
    const [notification] = await tx<DueNotification[]>`
      SELECT n.id, n.student_id AS "studentId", n.channel, n.recipient,
             n.template_key AS "templateKey", n.subject, n.body, n.vars::text AS vars,
             n.dedupe_key AS "dedupeKey", n.job_id AS "jobId", n.recipient_role AS "recipientRole",
             n.max_attempts AS "maxAttempts", n.attempts, s.status AS "studentStatus"
        FROM notifications n
        JOIN students s ON s.id = n.student_id
       WHERE n.status = 'PENDING'
         AND n.next_attempt_at <= virtual_now()
         AND s.automation_paused = FALSE
       ORDER BY n.next_attempt_at, n.created_at, n.id
       LIMIT 1
       FOR UPDATE OF n, s SKIP LOCKED
    `;
    if (!notification) return 'none';

    const now = await dbNow(tx);
    const cfg = await loadConfig(tx);
    const allowedStages = stageGuard[notification.templateKey];
    if (allowedStages && !allowedStages.includes(notification.studentStatus)) {
      await tx`
        UPDATE notifications SET status = 'CANCELLED', error_message = 'stage moved on'
        WHERE id = ${notification.id} AND status = 'PENDING'
      `;
      return 'processed';
    }

    if (!isWithinSendWindow(now, cfg.quietHours)) {
      const nextAttempt = nextAllowedSend(now, cfg.quietHours);
      await tx`
        UPDATE notifications SET next_attempt_at = ${nextAttempt}
        WHERE id = ${notification.id} AND status = 'PENDING'
      `;
      return 'processed';
    }

    const result = await sendViaProvider(notification.channel, {
      to: notification.recipient,
      subject: notification.subject,
      body: notification.body,
      idempotencyKey: notification.id,
    }, cfg.mockProvider);
    if (result.ok) {
      await tx`
        UPDATE notifications
           SET status = 'DELIVERED', attempts = attempts + 1,
               sent_at = virtual_now(), delivered_at = virtual_now(),
               provider_message_id = ${result.providerMessageId}, error_code = NULL, error_message = NULL
         WHERE id = ${notification.id} AND status = 'PENDING'
      `;
      return 'processed';
    }

    await handleProviderFailure(tx, notification, result, cfg, now);
    return 'processed';
  });
}

async function handleProviderFailure(
  tx: Tx,
  notification: DueNotification,
  result: Extract<Awaited<ReturnType<typeof sendViaProvider>>, { ok: false }>,
  cfg: Awaited<ReturnType<typeof loadConfig>>,
  now: Date,
): Promise<void> {
  const attemptNumber = notification.attempts + 1;

  if (result.kind === 'TEMPORARY' && notification.attempts < notification.maxAttempts) {
    const delays = cfg.retry.backoffMinutes;
    const delayMinutes = delays[Math.min(notification.attempts, Math.max(0, delays.length - 1))] ?? 0;
    const retryDue = new Date(now.getTime() + delayMinutes * 60_000);
    const nextAttempt = nextAllowedSend(retryDue, cfg.quietHours);
    await tx`
      UPDATE notifications
         SET attempts = ${attemptNumber}, next_attempt_at = ${nextAttempt},
             error_code = ${result.code}, error_message = ${result.message}
       WHERE id = ${notification.id} AND status = 'PENDING'
    `;
    return;
  }

  const terminalStatus = result.kind === 'INVALID_NUMBER' ? 'INVALID_NUMBER'
    : result.kind === 'BOUNCED' ? 'BOUNCED' : 'FAILED';
  await tx`
    UPDATE notifications
       SET status = ${terminalStatus}, attempts = ${attemptNumber}, failed_at = virtual_now(),
           error_code = ${result.code}, error_message = ${result.message}
     WHERE id = ${notification.id} AND status = 'PENDING'
  `;

  if (result.kind === 'INVALID_NUMBER' || result.kind === 'BOUNCED') {
    await markAttention(tx, notification.studentId, 'INVALID_CONTACT');
    return;
  }

  const fallbackChannel = nextPhoneChannel(notification.channel, cfg.channelOrder);
  if (!fallbackChannel) {
    await markAttention(tx, notification.studentId, 'DELIVERY_FAILED');
    return;
  }

  const seq = sequenceFromDedupeKey(notification.dedupeKey);
  await enqueueOne(tx, {
    studentId: notification.studentId,
    jobId: notification.jobId ?? undefined,
    role: notification.recipientRole,
    channel: fallbackChannel,
    recipient: notification.recipient,
    templateKey: notification.templateKey,
    vars: parseTemplateVars(notification.vars),
    seq,
    fallbackOf: notification.id,
    due: now,
  });
}

function nextPhoneChannel(current: DueNotification['channel'], order: readonly ('WHATSAPP' | 'SMS' | 'EMAIL')[]): 'WHATSAPP' | 'SMS' | null {
  if (current === 'EMAIL') return null;
  const phoneChain = order.filter((channel): channel is 'WHATSAPP' | 'SMS' => channel !== 'EMAIL');
  const currentIndex = phoneChain.indexOf(current);
  return currentIndex >= 0 ? phoneChain[currentIndex + 1] ?? null : null;
}

function sequenceFromDedupeKey(dedupeKey: string): number | string {
  const seq = dedupeKey.split(':')[2];
  if (seq && /^resend-\d+$/.test(seq)) return seq;
  const numericSeq = Number(seq);
  if (!Number.isSafeInteger(numericSeq) || numericSeq < 0) throw new Error(`Invalid notification dedupe sequence: ${dedupeKey}`);
  return numericSeq;
}

function parseTemplateVars(value: string): TemplateVars {
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Stored notification template variables are not an object');
  }
  return parsed as TemplateVars;
}

export async function deliverDue(sql: Sql, options: { max?: number } = {}): Promise<number> {
  const max = options.max ?? 500;
  if (!Number.isSafeInteger(max) || max < 0) throw new TypeError('Delivery max must be a non-negative integer');
  let processed = 0;
  while (processed < max) {
    const result = await deliverOne(sql);
    if (result === 'none') break;
    processed += 1;
  }
  return processed;
}
