import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { getDb, withTx } from '../src/db/client.js';
import { loadConfig, saveConfigKey, type Config } from '../src/domain/config.js';
import { deliverDue, deliverOne } from '../src/domain/notifications/deliver.js';
import { enqueueOne, enqueueRound, loadStudentCtx } from '../src/domain/notifications/enqueue.js';
import { loadTemplate, MissingTemplate, MissingTemplateVariable, render, renderTemplate } from '../src/domain/notifications/render.js';
import { advanceClock, dbNow, setClockTo } from '../src/lib/clock.js';
import * as mockProvider from '../src/providers/mock.js';

const db = getDb();
const sampleVars = {
  link: 'https://example.test/onboard/abc',
  ttl_hours: 72,
  trigger: 'TRIAL',
};

async function studentFixture(): Promise<string> {
  const db = getDb();
  const [parent] = await db<{ id: string }[]>`
    INSERT INTO parents (name, phone, email)
    VALUES ('Notify Parent', '+919877700001', 'notify-parent@example.test') RETURNING id
  `;
  if (!parent) throw new Error('Parent fixture insert failed');
  const [student] = await db<{ id: string }[]>`
    INSERT INTO students (name, phone, parent_id, cro_id, trigger_type, trigger_key)
    SELECT 'Notify Student', '+919877700002', ${parent.id}, id, 'TRIAL', ${`notify:${randomUUID()}`}
      FROM cros WHERE active = TRUE ORDER BY created_at LIMIT 1
    RETURNING id
  `;
  if (!student) throw new Error('Student fixture insert failed');
  return student.id;
}

async function enqueueParentLink(studentId: string, seq = 1): Promise<string | null> {
  const db = getDb();
  return withTx(async (tx) => enqueueOne(tx, {
    studentId,
    role: 'PARENT',
    channel: 'WHATSAPP',
    recipient: '+919877700001',
    templateKey: 'PARENT_FORM_LINK',
    vars: { ...sampleVars, parent_name: 'Notify Parent', student_name: 'Notify Student' },
    seq,
    due: await dbNow(tx),
  }));
}

async function setMockModes(modes: Config['mockProvider']): Promise<void> {
  await saveConfigKey(getDb(), 'mock_provider', modes);
}

describe('notification templates', () => {
  it('renders placeholders and throws for a missing variable', async () => {
    expect(render('Hi {{ name }}: {{count}}', { name: 'Sam', count: 2 })).toBe('Hi Sam: 2');
    expect(() => render('Hello {{student_name}}', {})).toThrow(MissingTemplateVariable);
    const rendered = await renderTemplate(getDb(), 'PARENT_FORM_LINK', 'WHATSAPP', {
      ...sampleVars, parent_name: 'Mina', student_name: 'Arun',
    });
    expect(rendered.subject).toContain('Arun');
    expect(rendered.body).toContain('https://example.test/onboard/abc');
  });

  it('throws MissingTemplate for absent and inactive channel templates', async () => {
    await expect(loadTemplate(getDb(), 'DOES_NOT_EXIST', 'SMS')).rejects.toBeInstanceOf(MissingTemplate);
    await getDb()`UPDATE message_templates SET active = FALSE WHERE key = 'PARENT_FORM_LINK' AND channel = 'EMAIL'`;
    await expect(loadTemplate(getDb(), 'PARENT_FORM_LINK', 'EMAIL')).rejects.toBeInstanceOf(MissingTemplate);
  });
});

describe('notification enqueue', () => {
  it('deduplicates a repeated enqueue using the documented dedupe key', async () => {
    const studentId = await studentFixture();
    const first = await enqueueParentLink(studentId, 4);
    const second = await enqueueParentLink(studentId, 4);
    expect(first).toBeTruthy();
    expect(second).toBeNull();
    const rows = await db<{ id: string; dedupe_key: string; max_attempts: number }[]>`
      SELECT id, dedupe_key, max_attempts FROM notifications WHERE student_id = ${studentId}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first,
      dedupe_key: `${studentId}:PARENT_FORM_LINK:4:PARENT:WHATSAPP`,
      max_attempts: 3,
    });
  });

  it('enqueues the parent and CRO phone and email legs, without a student message by default', async () => {
    const studentId = await studentFixture();
    const db = getDb();
    await withTx(async (tx) => {
      const context = await loadStudentCtx(tx, studentId, { lock: true });
      const config = await loadConfig(tx);
      await enqueueRound(tx, context, config, {
        seq: 1,
        parentTemplate: 'PARENT_FORM_LINK',
        croTemplate: 'CRO_NEW_STUDENT',
        vars: sampleVars,
      });
    });
    const rows = await db<{ recipient_role: string; channel: string; recipient: string; body: string }[]>`
      SELECT recipient_role, channel, recipient, body FROM notifications WHERE student_id = ${studentId}
      ORDER BY recipient_role, channel
    `;
    expect(rows).toHaveLength(4);
    expect(rows.map(({ recipient_role, channel }) => `${recipient_role}:${channel}`).sort()).toEqual([
      'CRO:EMAIL', 'CRO:WHATSAPP', 'PARENT:EMAIL', 'PARENT:WHATSAPP',
    ]);
    expect(rows.every((row) => row.body.includes('Notify Student'))).toBe(true);
  });

  it('pushes a 22:00 IST enqueue to the next day at 08:00 IST', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T22:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    const [row] = await db<{ next_attempt_at: Date }[]>`SELECT next_attempt_at FROM notifications WHERE id = ${id}`;
    expect(DateTime.fromJSDate(row!.next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-15 08:00');
  });

  it('makes an enqueue at 10:00 IST due immediately', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    const [row] = await db<{ due_now: boolean }[]>`
      SELECT next_attempt_at <= virtual_now() AS due_now FROM notifications WHERE id = ${id}
    `;
    expect(row?.due_now).toBe(true);
  });
});

describe('happy path delivery', () => {
  it('marks a delivered message once and records its provider id', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    expect(await deliverOne(getDb())).toBe('processed');
    expect(await deliverOne(getDb())).toBe('none');
    const [row] = await db<{ status: string; attempts: number; sent_at: Date; delivered_at: Date; provider_message_id: string }[]>`
      SELECT status, attempts, sent_at, delivered_at, provider_message_id FROM notifications WHERE id = ${id}
    `;
    expect(row).toMatchObject({ status: 'DELIVERED', attempts: 1 });
    expect(row?.sent_at).toBeInstanceOf(Date);
    expect(row?.delivered_at).toBeInstanceOf(Date);
    expect(row?.provider_message_id).toMatch(/^mock_/);
  });

  it('leaves a paused student pending and delivers after automation resumes', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    await getDb()`UPDATE students SET automation_paused = TRUE WHERE id = ${studentId}`;
    expect(await deliverOne(getDb())).toBe('none');
    const [pending] = await db<{ status: string; attempts: number }[]>`SELECT status, attempts FROM notifications WHERE id = ${id}`;
    expect(pending).toEqual({ status: 'PENDING', attempts: 0 });
    await getDb()`UPDATE students SET automation_paused = FALSE WHERE id = ${studentId}`;
    expect(await deliverOne(getDb())).toBe('processed');
    const [delivered] = await db<{ status: string; attempts: number }[]>`SELECT status, attempts FROM notifications WHERE id = ${id}`;
    expect(delivered).toEqual({ status: 'DELIVERED', attempts: 1 });
  });

  it('cancels a parent-form notification after the student moves on', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    await getDb()`UPDATE students SET status = 'APP_INSTALL_PENDING' WHERE id = ${studentId}`;
    expect(await deliverOne(getDb())).toBe('processed');
    const [row] = await db<{ status: string; error_message: string | null; attempts: number }[]>`
      SELECT status, error_message, attempts FROM notifications WHERE id = ${id}
    `;
    expect(row).toEqual({ status: 'CANCELLED', error_message: 'stage moved on', attempts: 0 });
  });

  it('pushes delivery attempted at 21:00 IST to the next 08:00 without sending', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T21:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    expect(await deliverOne(getDb())).toBe('processed');
    const [row] = await db<{ status: string; attempts: number; next_attempt_at: Date }[]>`
      SELECT status, attempts, next_attempt_at FROM notifications WHERE id = ${id}
    `;
    expect(row).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(DateTime.fromJSDate(row!.next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-15 08:00');
  });

  it('delivers every due row once across three concurrent drainers', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    await withTx(async (tx) => {
      const context = await loadStudentCtx(tx, studentId);
      const config = await loadConfig(tx);
      await enqueueRound(tx, context, config, {
        seq: 1,
        parentTemplate: 'PARENT_FORM_LINK',
        croTemplate: 'CRO_NEW_STUDENT',
        vars: sampleVars,
      });
    });
    const processed = await Promise.all(Array.from({ length: 3 }, () => deliverDue(getDb())));
    expect(processed.reduce((sum, value) => sum + value, 0)).toBe(4);
    const rows = await db<{ status: string; attempts: number }[]>`SELECT status, attempts FROM notifications WHERE student_id = ${studentId}`;
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.status === 'DELIVERED' && row.attempts === 1)).toBe(true);
  });
});

describe('delivery failures, retries, fallback, and attention', () => {
  it('retries temporary WhatsApp failures on the 1/5/30-minute schedule, then falls back to delivered SMS', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const modes = (await loadConfig(getDb())).mockProvider;
    await setMockModes({ ...modes, WHATSAPP: 'temp_fail', SMS: 'ok' });
    const originalId = await enqueueParentLink(studentId);

    for (const attempt of [
      { number: 1, advance: 0, next: '2026-12-14 10:01' },
      { number: 2, advance: 1, next: '2026-12-14 10:06' },
      { number: 3, advance: 5, next: '2026-12-14 10:36' },
    ]) {
      if (attempt.advance > 0) await advanceClock(getDb(), attempt.advance);
      expect(await deliverOne(getDb())).toBe('processed');
      const [row] = await db<{ status: string; attempts: number; next_attempt_at: Date; error_code: string }[]>`
        SELECT status, attempts, next_attempt_at, error_code FROM notifications WHERE id = ${originalId}
      `;
      expect(row).toMatchObject({ status: 'PENDING', attempts: attempt.number, error_code: 'MOCK_TEMPORARY_FAILURE' });
      expect(DateTime.fromJSDate(row!.next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm')).toBe(attempt.next);
    }

    await advanceClock(getDb(), 30);
    expect(await deliverOne(getDb())).toBe('processed');
    const [failed] = await db<{ status: string; attempts: number; failed_at: Date }[]>`
      SELECT status, attempts, failed_at FROM notifications WHERE id = ${originalId}
    `;
    expect(failed).toMatchObject({ status: 'FAILED', attempts: 4 });
    expect(failed?.failed_at).toBeInstanceOf(Date);
    const [fallback] = await db<{ id: string; channel: string; status: string; fallback_of: string; dedupe_key: string }[]>`
      SELECT id, channel, status, fallback_of, dedupe_key FROM notifications WHERE fallback_of = ${originalId}
    `;
    expect(fallback).toMatchObject({
      channel: 'SMS', status: 'PENDING', fallback_of: originalId,
      dedupe_key: `${studentId}:PARENT_FORM_LINK:1:PARENT:SMS`,
    });
    if (!fallback) throw new Error('Expected SMS fallback row');
    expect(await deliverOne(getDb())).toBe('processed');
    const [deliveredFallback] = await db<{ status: string; attempts: number }[]>`
      SELECT status, attempts FROM notifications WHERE id = ${fallback.id}
    `;
    expect(deliveredFallback).toEqual({ status: 'DELIVERED', attempts: 1 });
  });

  it('pushes a retry backoff that reaches 20:00 IST to the next 08:00', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T19:56:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const modes = (await loadConfig(getDb())).mockProvider;
    await setMockModes({ ...modes, WHATSAPP: 'temp_fail' });
    await saveConfigKey(getDb(), 'retry', { max_attempts: 3, backoff_minutes: [5, 5, 30] });
    const id = await enqueueParentLink(studentId);
    await advanceClock(getDb(), 1);
    await deliverOne(getDb());
    const [row] = await db<{ status: string; attempts: number; next_attempt_at: Date }[]>`
      SELECT status, attempts, next_attempt_at FROM notifications WHERE id = ${id}
    `;
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(DateTime.fromJSDate(row!.next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-15 08:00');
  });

  it('moves an unavailable WhatsApp delivery immediately to an SMS fallback', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const modes = (await loadConfig(getDb())).mockProvider;
    await setMockModes({ ...modes, WHATSAPP: 'unavailable', SMS: 'ok' });
    const originalId = await enqueueParentLink(studentId);
    expect(await deliverOne(getDb())).toBe('processed');
    const [original] = await db<{ status: string; attempts: number }[]>`SELECT status, attempts FROM notifications WHERE id = ${originalId}`;
    const [fallback] = await db<{ id: string; channel: string; status: string; fallback_of: string }[]>`
      SELECT id, channel, status, fallback_of FROM notifications WHERE fallback_of = ${originalId}
    `;
    expect(original).toEqual({ status: 'FAILED', attempts: 1 });
    expect(fallback).toMatchObject({ channel: 'SMS', status: 'PENDING', fallback_of: originalId });
    if (!fallback) throw new Error('Expected SMS fallback row');
    await deliverOne(getDb());
    const [delivered] = await db<{ status: string }[]>`SELECT status FROM notifications WHERE id = ${fallback.id}`;
    expect(delivered?.status).toBe('DELIVERED');
  });

  it('marks DELIVERY_FAILED after both phone channels fail and lists failures in the attention view', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const modes = (await loadConfig(getDb())).mockProvider;
    await setMockModes({ ...modes, WHATSAPP: 'unavailable', SMS: 'unavailable' });
    const firstId = await enqueueParentLink(studentId);
    await deliverOne(getDb());
    await deliverOne(getDb());
    const [student] = await db<{ needs_attention: boolean; attention_reason: string }[]>`
      SELECT needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(student).toEqual({ needs_attention: true, attention_reason: 'DELIVERY_FAILED' });
    const attentionRows = await db<{ source: string; reason: string; notification_id: string | null }[]>`
      SELECT source, reason, notification_id FROM v_needs_attention WHERE student_id = ${studentId}
    `;
    expect(attentionRows).toContainEqual({ source: 'NOTIFICATION', reason: 'FAILED', notification_id: firstId });
    expect(attentionRows).toContainEqual({ source: 'STUDENT_FLAG', reason: 'DELIVERY_FAILED', notification_id: null });
  });

  it('does not retry or fall back on an invalid phone number and marks INVALID_CONTACT', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const modes = (await loadConfig(getDb())).mockProvider;
    await setMockModes({ ...modes, WHATSAPP: 'invalid' });
    const id = await enqueueParentLink(studentId);
    await deliverOne(getDb());
    const [row] = await db<{ status: string; attempts: number; error_code: string }[]>`
      SELECT status, attempts, error_code FROM notifications WHERE id = ${id}
    `;
    const [student] = await db<{ needs_attention: boolean; attention_reason: string }[]>`
      SELECT needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    const fallbacks = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM notifications WHERE fallback_of = ${id}`;
    expect(row).toEqual({ status: 'INVALID_NUMBER', attempts: 1, error_code: 'MOCK_INVALID_NUMBER' });
    expect(student).toEqual({ needs_attention: true, attention_reason: 'INVALID_CONTACT' });
    expect(fallbacks[0]?.count).toBe(0);
  });

  it('marks email bounce INVALID_CONTACT while delivering WhatsApp copies and other recipients', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const modes = (await loadConfig(getDb())).mockProvider;
    await setMockModes({ ...modes, EMAIL: 'bounce', WHATSAPP: 'ok' });
    await withTx(async (tx) => {
      const context = await loadStudentCtx(tx, studentId);
      await enqueueRound(tx, context, await loadConfig(tx), {
        seq: 1, parentTemplate: 'PARENT_FORM_LINK', croTemplate: 'CRO_NEW_STUDENT', vars: sampleVars,
      });
    });
    await deliverDue(getDb());
    const rows = await db<{ recipient_role: string; channel: string; status: string }[]>`
      SELECT recipient_role, channel, status FROM notifications WHERE student_id = ${studentId}
    `;
    expect(rows.filter((row) => row.channel === 'EMAIL').every((row) => row.status === 'BOUNCED')).toBe(true);
    expect(rows.filter((row) => row.channel === 'WHATSAPP').every((row) => row.status === 'DELIVERED')).toBe(true);
    expect(rows.filter((row) => row.recipient_role === 'CRO' && row.channel === 'EMAIL')[0]?.status).toBe('BOUNCED');
    const [student] = await db<{ needs_attention: boolean; attention_reason: string }[]>`
      SELECT needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(student).toEqual({ needs_attention: true, attention_reason: 'INVALID_CONTACT' });
    const attentionRows = await db<{ source: string; reason: string }[]>`SELECT source, reason FROM v_needs_attention WHERE student_id = ${studentId}`;
    expect(attentionRows.filter((row) => row.source === 'NOTIFICATION' && row.reason === 'BOUNCED')).toHaveLength(2);
  });

  it('rolls back outbox state if the process stops after the provider call', async () => {
    const studentId = await studentFixture();
    await setClockTo(getDb(), DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const id = await enqueueParentLink(studentId);
    const originalSend = mockProvider.sendViaProvider;
    const spy = vi.spyOn(mockProvider, 'sendViaProvider').mockImplementationOnce(async (...args) => {
      await originalSend(...args);
      throw new Error('simulated process failure after provider call');
    });
    await expect(deliverOne(getDb())).rejects.toThrow('simulated process failure');
    spy.mockRestore();
    const [rolledBack] = await db<{ status: string; attempts: number; provider_message_id: string | null }[]>`
      SELECT status, attempts, provider_message_id FROM notifications WHERE id = ${id}
    `;
    expect(rolledBack).toEqual({ status: 'PENDING', attempts: 0, provider_message_id: null });
    expect(await deliverOne(getDb())).toBe('processed');
    const [delivered] = await db<{ status: string; attempts: number }[]>`SELECT status, attempts FROM notifications WHERE id = ${id}`;
    expect(delivered).toEqual({ status: 'DELIVERED', attempts: 1 });
  });
});
