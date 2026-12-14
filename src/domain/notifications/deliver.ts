import type { Sql } from '../../db/client.js';
import { loadConfig } from '../config.js';
import { dbNow } from '../../lib/clock.js';
import { isWithinSendWindow, nextAllowedSend } from '../../lib/time/quietHours.js';
import { sendViaProvider } from '../../providers/mock.js';

type DeliveryResult = 'none' | 'processed';

interface DueNotification {
  id: string;
  studentId: string;
  channel: 'SMS' | 'WHATSAPP' | 'EMAIL';
  recipient: string;
  templateKey: string;
  subject: string | null;
  body: string;
  studentStatus: string;
}

const stageGuard: Record<string, readonly string[]> = {
  PARENT_FORM_LINK: ['PARENT_FORM_PENDING'],
  PARENT_FORM_REMINDER: ['PARENT_FORM_PENDING'],
  CRO_FORM_REMINDER: ['PARENT_FORM_PENDING'],
};

export async function deliverOne(sql: Sql): Promise<DeliveryResult> {
  return sql.begin(async (tx) => {
    // Lock only the selected outbox row (plus its student guard) so other workers can claim other rows.
    const [notification] = await tx<DueNotification[]>`
      SELECT n.id, n.student_id AS "studentId", n.channel, n.recipient,
             n.template_key AS "templateKey", n.subject, n.body, s.status AS "studentStatus"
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
    if (!result.ok) {
      // Phase B adds durable retry/fallback transitions; for now let the transaction roll back loudly.
      throw new Error(`Mock ${notification.channel} delivery failed (${result.kind} ${result.code}): ${result.message}`);
    }

    await tx`
      UPDATE notifications
         SET status = 'DELIVERED', attempts = attempts + 1,
             sent_at = virtual_now(), delivered_at = virtual_now(),
             provider_message_id = ${result.providerMessageId}
       WHERE id = ${notification.id} AND status = 'PENDING'
    `;
    return 'processed';
  });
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
