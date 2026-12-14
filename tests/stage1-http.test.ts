import { afterAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { applyTransition } from '../src/domain/state.js';

const app = buildApp();
const db = getDb();
const baseNotes = {
  student_name: 'Aarav Student',
  student_phone: '9876500001',
  parent_name: 'Sunita Parent',
  parent_phone: '9876500002',
  parent_email: 'Sunita@Example.test',
};

type PaymentOptions = {
  event?: string;
  eventId?: string;
  paymentId?: string;
  notes?: Record<string, unknown>;
  sign?: boolean;
  body?: string;
};

async function paymentRequest(options: PaymentOptions = {}) {
  const body = options.body ?? JSON.stringify({
    event: options.event ?? 'payment.captured',
    payload: { payment: { entity: { id: options.paymentId ?? 'pay_123', notes: options.notes ?? baseNotes } } },
  });
  const signature = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
  return app.inject({
    method: 'POST',
    url: '/api/webhooks/payment',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': options.sign === false ? 'bad-signature' : signature,
      'x-razorpay-event-id': options.eventId ?? 'evt_123',
    },
    payload: body,
  });
}

async function trialRequest(
  notes: Record<string, unknown> = baseNotes,
  options: { key?: string; auth?: boolean; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options.auth === false ? {} : { authorization: `Bearer ${getEnv().ADMIN_API_KEY}` }),
    ...(options.key ? { 'idempotency-key': options.key } : {}),
    ...options.headers,
  };
  return app.inject({ method: 'POST', url: '/api/admin/trials', headers, payload: JSON.stringify(notes) });
}

async function count(table: 'students' | 'parents' | 'onboarding_events' | 'payment_events'): Promise<number> {
  const [row] = await db.unsafe<{ count: number }[]>(`SELECT count(*)::int AS count FROM ${table}`);
  if (!row) throw new Error(`Count query returned no row for ${table}`);
  return row.count;
}

describe('payment webhook', () => {
  it('starts onboarding in PARENT_FORM_PENDING and stores normalized contacts and entry history', async () => {
    const response = await paymentRequest();
    expect(response.statusCode).toBe(201);
    const studentId = response.json<{ studentId: string }>().studentId;
    const [student] = await db<{ status: string; trigger_type: string; phone: string | null; cro_id: string }[]>`
      SELECT status, trigger_type, phone, cro_id FROM students WHERE id = ${studentId}
    `;
    expect(student).toMatchObject({ status: 'PARENT_FORM_PENDING', trigger_type: 'PAYMENT', phone: '+919876500001' });
    expect(student?.cro_id).toBeTruthy();
    const [parent] = await db<{ phone: string; email: string }[]>`
      SELECT p.phone, p.email FROM parents p JOIN students s ON s.parent_id = p.id WHERE s.id = ${studentId}
    `;
    expect(parent).toEqual({ phone: '+919876500002', email: 'sunita@example.test' });
    const [event] = await db<{ event_type: string; from_status: string | null; to_status: string }[]>`
      SELECT event_type, from_status, to_status FROM onboarding_events WHERE student_id = ${studentId}
    `;
    expect(event).toEqual({ event_type: 'PAYMENT_SUCCEEDED', from_status: null, to_status: 'PARENT_FORM_PENDING' });
  });

  it('deduplicates three sequential deliveries of the same webhook', async () => {
    const results = await Promise.all([paymentRequest(), paymentRequest(), paymentRequest()]);
    expect(results.map((response) => response.statusCode).sort()).toEqual([200, 200, 201]);
    expect(await count('students')).toBe(1);
    expect(await count('parents')).toBe(1);
    expect(await count('onboarding_events')).toBe(1);
    expect(await count('payment_events')).toBe(1);
  });

  it('handles ten concurrent identical webhooks exactly once', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => paymentRequest()));
    expect(responses.filter((response) => response.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(9);
    expect(await count('students')).toBe(1);
    expect(await count('parents')).toBe(1);
    expect(await count('onboarding_events')).toBe(1);
  });

  it('stores an audit event for a new event id referring to an existing payment', async () => {
    expect((await paymentRequest({ eventId: 'evt_A' })).statusCode).toBe(201);
    const second = await paymentRequest({ eventId: 'evt_B' });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: 'duplicate', reason: 'payment' });
    expect(await count('students')).toBe(1);
    expect(await count('payment_events')).toBe(2);
    const linked = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM payment_events WHERE student_id IS NOT NULL`;
    expect(linked[0]?.count).toBe(2);
  });

  it('creates separate students for separate payments', async () => {
    expect((await paymentRequest({ eventId: 'evt_1', paymentId: 'pay_1' })).statusCode).toBe(201);
    expect((await paymentRequest({ eventId: 'evt_2', paymentId: 'pay_2' })).statusCode).toBe(201);
    expect(await count('students')).toBe(2);
  });

  it('rejects a bad signature without storing an event or student', async () => {
    expect((await paymentRequest({ sign: false })).statusCode).toBe(401);
    expect(await count('students')).toBe(0);
    expect(await count('payment_events')).toBe(0);
  });

  it('requires the Razorpay event id', async () => {
    const body = JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { id: 'pay_x' } } } });
    const signature = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
    const response = await app.inject({
      method: 'POST', url: '/api/webhooks/payment', payload: body,
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature },
    });
    expect(response.statusCode).toBe(400);
    expect(await count('payment_events')).toBe(0);
  });

  it('acknowledges non-captured payment events without creating onboarding', async () => {
    const response = await paymentRequest({ event: 'payment.failed' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ignored', event: 'payment.failed' });
    expect(await count('students')).toBe(0);
    expect(await count('payment_events')).toBe(0);
  });

  it('returns 422 for invalid notes and stores nothing', async () => {
    const response = await paymentRequest({ notes: { ...baseNotes, parent_phone: '123' } });
    expect(response.statusCode).toBe(422);
    expect(await count('students')).toBe(0);
    expect(await count('payment_events')).toBe(0);
  });

  it('rolls back when no CRO is active and succeeds on a later gateway retry', async () => {
    await getDb()`UPDATE cros SET active = FALSE`;
    expect((await paymentRequest()).statusCode).toBe(503);
    expect(await count('payment_events')).toBe(0);
    expect(await count('students')).toBe(0);
    await getDb()`UPDATE cros SET active = TRUE`;
    expect((await paymentRequest()).statusCode).toBe(201);
    expect(await count('students')).toBe(1);
  });

  it('verifies the exact raw body bytes', async () => {
    const raw = ` {"event":"payment.failed","payload":{"payment":{"entity":{"id":"pay_raw"}}}}\n`;
    const response = await paymentRequest({ body: raw });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ignored' });
  });
});

describe('admin trial endpoint', () => {
  it('requires bearer admin authentication', async () => {
    expect((await trialRequest(baseNotes, { auth: false })).statusCode).toBe(401);
  });

  it('creates a student and returns the same student on an idempotent replay', async () => {
    const first = await trialRequest(baseNotes, { key: 'form-render-123456' });
    const second = await trialRequest(baseNotes, { key: 'form-render-123456' });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json<{ studentId: string }>().studentId).toBe(first.json<{ studentId: string }>().studentId);
    expect(await count('students')).toBe(1);
    expect(await count('parents')).toBe(1);
  });

  it('handles ten concurrent trial submissions with the same key exactly once', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => trialRequest(baseNotes, { key: 'form-render-abcdef' })));
    expect(responses.filter((response) => response.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(9);
    expect(await count('students')).toBe(1);
    expect(await count('parents')).toBe(1);
  });

  it('deduplicates trials without a supplied key using normalized identity', async () => {
    const first = await trialRequest();
    const second = await trialRequest({ ...baseNotes, parent_phone: '+91 98765 00002', parent_email: 'sunita@example.test' });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json<{ studentId: string }>().studentId).toBe(first.json<{ studentId: string }>().studentId);
    expect(await count('students')).toBe(1);
    expect(await count('parents')).toBe(1);
  });

  it('rejects an unknown or inactive CRO', async () => {
    const [cro] = await db<{ id: string }[]>`SELECT id FROM cros LIMIT 1`;
    await getDb()`UPDATE cros SET active = FALSE WHERE id = ${cro!.id}`;
    const response = await trialRequest({ ...baseNotes, cro_id: cro!.id }, { key: 'unknown-cro-key' });
    expect(response.statusCode).toBe(400);
    expect(await count('students')).toBe(0);
  });
});

describe('payment and trial entry shape', () => {
  it('starts both trigger types in the same initial stage and event shape', async () => {
    expect((await paymentRequest()).statusCode).toBe(201);
    expect((await trialRequest({ ...baseNotes, student_name: 'Trial Kid', parent_phone: '9999900003' }, { key: 'trial-key-0001' })).statusCode).toBe(201);
    const rows = await db<{ trigger_type: string; status: string; from_status: string | null; to_status: string }[]>`
      SELECT s.trigger_type, s.status, e.from_status, e.to_status
        FROM students s JOIN onboarding_events e ON e.student_id = s.id
       ORDER BY s.trigger_type
    `;
    expect(rows).toHaveLength(2);
    expect(rows).toEqual([
      { trigger_type: 'PAYMENT', status: 'PARENT_FORM_PENDING', from_status: null, to_status: 'PARENT_FORM_PENDING' },
      { trigger_type: 'TRIAL', status: 'PARENT_FORM_PENDING', from_status: null, to_status: 'PARENT_FORM_PENDING' },
    ]);
  });
});

describe('state transition route integration', () => {
  it('runs a payment-created student through the shared guarded transition', async () => {
    const created = await paymentRequest();
    const studentId = created.json<{ studentId: string }>().studentId;
    const first = await withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', 'parent'));
    const second = await withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', 'parent'));
    expect(first.applied).toBe(true);
    expect(second).toEqual({ applied: false });
    expect(await count('onboarding_events')).toBe(2);
  });
});

afterAll(async () => {
  await app.close();
});
