import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { hashPassword } from '../src/admin/auth.js';
import { startOnboardingTx } from '../src/domain/onboarding.js';
import { markAttention } from '../src/domain/attention.js';
import { loadConfig, saveConfigKey } from '../src/domain/config.js';
import { deliverOne } from '../src/domain/notifications/deliver.js';
import { advanceClock, setClockTo } from '../src/lib/clock.js';

const app = buildApp();
const db = getDb();
const email = 'phase-b-operator@example.test';
const password = 'Admin-Password-Phase-B-22';

async function login(): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/admin/login', payload: { email, password } });
  expect(response.statusCode).toBe(303);
  const setCookie = response.headers['set-cookie'];
  const cookies = (Array.isArray(setCookie) ? setCookie : [setCookie]).filter((value): value is string => typeof value === 'string');
  const session = cookies.find((value) => value.startsWith('alcovia_admin_session='))?.split(';')[0];
  const csrf = cookies.find((value) => value.startsWith('alcovia_admin_csrf='))?.split(';')[0];
  if (!session || !csrf) throw new Error('Admin session cookies missing');
  return `${session}; ${csrf}`;
}

async function student(name: string): Promise<string> {
  const result = await withTx((tx) => startOnboardingTx(tx, {
    trigger: { type: 'TRIAL', key: `trial:admin-b-${crypto.randomUUID()}` },
    contacts: { student_name: name, student_phone: '+919877711001', parent_name: `${name} Parent`, parent_phone: '+919877711002', parent_email: `${crypto.randomUUID()}@example.test` },
    actor: 'test:admin-phase-b',
  }));
  return result.studentId;
}

async function setClock(): Promise<void> {
  await setClockTo(db, DateTime.fromISO('2026-12-15T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
}

beforeEach(async () => {
  await db`INSERT INTO admin_users (email, password_hash) VALUES (${email}, ${await hashPassword(password)})`;
  await setClock();
});

describe('Task 08 admin Phase B', () => {
  it('shows flagged attention reasons with operator guidance and adds a stuck row only after its threshold', async () => {
    const exhausted = await student('Exhausted');
    const failed = await student('Delivery failed');
    const invalid = await student('Invalid contact');
    const flaggedStuck = await student('Flagged stuck');
    const stuck = await student('Threshold student');
    await withTx(async (tx) => {
      await markAttention(tx, exhausted, 'REMINDERS_EXHAUSTED');
      await markAttention(tx, failed, 'DELIVERY_FAILED');
      await markAttention(tx, invalid, 'INVALID_CONTACT');
      await markAttention(tx, flaggedStuck, 'STUCK');
    });
    const cookie = await login();
    const before = await app.inject({ method: 'GET', url: '/admin/attention', headers: { cookie } });
    expect(before.body).toContain('Parent reminders exhausted');
    expect(before.body).toContain('Call the parent and confirm they received the onboarding link.');
    expect(before.body).toContain('All delivery channels failed');
    expect(before.body).toContain('Contact details need verification');
    expect(before.body).toContain('Student flagged as stuck');
    expect(before.body).not.toContain('Threshold student');
    await advanceClock(db, 24 * 60 + 1);
    const after = await app.inject({ method: 'GET', url: '/admin/attention', headers: { cookie } });
    expect(after.body).toContain('Threshold student');
    expect(after.body).toContain('Stuck in PARENT FORM PENDING');
    const badge = after.body.match(/data-attention-count>(\d+)</)?.[1];
    const listed = after.body.match(/(\d+) open items/)?.[1];
    expect(badge).toBeTruthy();
    expect(badge).toBe(listed);
    expect(stuck).toBeTruthy();
  });

  it('shows bounced email as BOUNCED, supports outbox filters, and explains fallback attempts in order', async () => {
    const studentId = await student('Outbox student');
    const [root] = await db<{ id: string }[]>`SELECT id FROM notifications WHERE student_id = ${studentId} AND channel='WHATSAPP' ORDER BY created_at, id LIMIT 1`;
    if (!root) throw new Error('Expected initial WhatsApp notification');
    const [emailNotification] = await db<{ id: string }[]>`SELECT id FROM notifications WHERE student_id=${studentId} AND channel='EMAIL' AND recipient_role='PARENT' ORDER BY id LIMIT 1`;
    if (!emailNotification) throw new Error('Expected parent email notification');
    await db`UPDATE notifications SET status='CANCELLED' WHERE student_id=${studentId} AND id <> ${emailNotification.id}`;
    await saveConfigKey(db, 'mock_provider', { ...(await loadConfig(db)).mockProvider, EMAIL: 'bounce' });
    expect(await deliverOne(db)).toBe('processed');
    await db`UPDATE notifications SET status='FAILED', attempts=3, error_code='MOCK_UNAVAILABLE', failed_at=virtual_now() WHERE id=${root.id}`;
    const [fallback] = await db<{ id: string }[]>`
      INSERT INTO notifications (student_id, recipient_role, channel, recipient, template_key, body, status, attempts, fallback_of, dedupe_key)
      SELECT student_id, recipient_role, 'SMS', recipient, template_key, 'SMS fallback rendered body', 'DELIVERED', 1, id,
             student_id || ':admin-phase-b-fallback:991:PARENT:SMS'
        FROM notifications WHERE id=${root.id} RETURNING id
    `;
    if (!fallback) throw new Error('Expected fallback row');
    const cookie = await login();
    const filtered = await app.inject({ method: 'GET', url: '/admin/outbox?status=BOUNCED&channel=EMAIL&role=PARENT&from=2026-12-15&to=2026-12-15', headers: { cookie } });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.body).toContain('BOUNCED');
    expect(filtered.body).toContain('Outbox student');
    expect(filtered.body).not.toContain('SMS fallback rendered body');
    const detail = await app.inject({ method: 'GET', url: `/admin/students/${studentId}`, headers: { cookie } });
    expect(detail.body).toContain('WhatsApp failed after 3 attempts; SMS sent.');
    expect(detail.body.indexOf('WhatsApp failed after 3 attempts')).toBeLessThan(detail.body.indexOf('SMS fallback rendered body'));
    const attention = await app.inject({ method: 'GET', url: '/admin/attention', headers: { cookie } });
    expect(attention.body).toContain('Email bounced');
    expect(attention.body).toContain('BOUNCED');
  });
});

afterAll(async () => { await app.close(); });
