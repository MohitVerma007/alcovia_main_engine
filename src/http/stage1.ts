import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { withTx } from '../db/client.js';
import { DuplicateTrigger, NoActiveCro, startOnboardingTx, UnknownCro } from '../domain/onboarding.js';
import { contactsSchema } from '../lib/validate.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody: string;
  }
}

const paymentBodySchema = z.object({
  event: z.string(),
  payload: z.object({
    payment: z.object({
      entity: z.object({
        id: z.string().min(1),
        notes: z.record(z.string(), z.unknown()).default({}),
      }),
    }),
  }),
});

const trialBodySchema = contactsSchema.extend({
  cro_id: z.string().uuid().nullish(),
  idempotency_key: z.string().min(8).max(100).optional(),
});
const idempotencyKeySchema = z.string().min(8).max(100);
const PROVIDER = 'razorpay';

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function signedRawBody(raw: string, secret: string): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

function getRawBody(request: FastifyRequest): string {
  return request.rawBody;
}

export function registerStage1Routes(app: FastifyInstance): void {
  // The webhook signature covers the original bytes; keep the string before parsing JSON.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const rawBody = typeof body === 'string' ? body : body.toString('utf8');
    request.rawBody = rawBody;
    try {
      done(null, JSON.parse(rawBody));
    } catch (error) {
      done(error as Error);
    }
  });

  app.post('/api/webhooks/payment', async (request, reply) => {
    const env = getEnv();
    const raw = getRawBody(request);
    const givenSignature = request.headers['x-razorpay-signature'];
    if (typeof givenSignature !== 'string' || !safeEqual(signedRawBody(raw, env.PAYMENT_WEBHOOK_SECRET), givenSignature)) {
      return reply.code(401).send({ error: 'invalid signature' });
    }

    const parsedEventId = z.string().trim().min(1).safeParse(request.headers['x-razorpay-event-id']);
    if (!parsedEventId.success) {
      return reply.code(400).send({ error: 'missing x-razorpay-event-id' });
    }
    const eventId = parsedEventId.data;

    const parsed = paymentBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'malformed payment payload' });
    if (parsed.data.event !== 'payment.captured') {
      return reply.code(200).send({ status: 'ignored', event: parsed.data.event });
    }

    const payment = parsed.data.payload.payment.entity;
    const parsedContacts = contactsSchema.safeParse(payment.notes);
    if (!parsedContacts.success) {
      return reply.code(422).send({ error: 'payment notes missing valid student and parent details', issues: parsedContacts.error.issues });
    }

    const triggerKey = `payment:${PROVIDER}:${payment.id}`;
    try {
      const result = await withTx(async (tx) => {
        const [paymentEvent] = await tx<{ id: string }[]>`
          INSERT INTO payment_events (provider, event_id, payload, signature_ok)
          VALUES (${PROVIDER}, ${eventId}, ${raw}::jsonb, TRUE)
          ON CONFLICT (provider, event_id) DO NOTHING
          RETURNING id
        `;
        if (!paymentEvent) return { status: 'duplicate' as const, reason: 'event' as const };

        try {
          const created = await tx.savepoint((savepoint) => startOnboardingTx(savepoint, {
            trigger: { type: 'PAYMENT', key: triggerKey },
            contacts: parsedContacts.data,
            actor: 'system:payment-webhook',
            metadata: { gatewayEventId: eventId, paymentId: payment.id },
          }));
          await tx`UPDATE payment_events SET student_id = ${created.studentId} WHERE id = ${paymentEvent.id}`;
          return { status: 'created' as const, studentId: created.studentId };
        } catch (error) {
          if (!(error instanceof DuplicateTrigger)) throw error;
          const [existing] = await tx<{ id: string }[]>`SELECT id FROM students WHERE trigger_key = ${triggerKey}`;
          if (!existing) throw error;
          await tx`UPDATE payment_events SET student_id = ${existing.id} WHERE id = ${paymentEvent.id}`;
          return { status: 'duplicate' as const, reason: 'payment' as const, studentId: existing.id };
        }
      });
      return reply.code(result.status === 'created' ? 201 : 200).send(result);
    } catch (error) {
      if (error instanceof NoActiveCro) return reply.code(503).send({ error: error.message });
      request.log.error({ err: error, eventId }, 'Payment webhook processing failed');
      return reply.code(500).send({ error: 'internal error' });
    }
  });

  app.post('/api/admin/trials', async (request, reply) => {
    if (!request.adminUser && request.adminAuthType !== 'api_key') {
      const env = getEnv();
      const authorization = request.headers.authorization ?? '';
      const match = /^Bearer\s+(.+)$/i.exec(authorization);
      if (!match || !safeEqual(match[1]!, env.ADMIN_API_KEY)) return reply.code(401).send({ error: 'unauthorized' });
    }

    const parsed = trialBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid request', issues: parsed.error.issues });

    const headerKey = request.headers['idempotency-key'];
    const selectedKey = typeof headerKey === 'string' && headerKey.trim() !== '' ? headerKey.trim() : parsed.data.idempotency_key;
    const keyResult = selectedKey === undefined
      ? undefined
      : idempotencyKeySchema.safeParse(selectedKey);
    if (selectedKey !== undefined && !keyResult?.success) {
      return reply.code(400).send({ error: 'idempotency key must contain 8 to 100 characters' });
    }
    const idempotencyKey = keyResult?.success
      ? keyResult.data
      : createHash('sha256').update(`${parsed.data.student_name.toLowerCase()}|${parsed.data.parent_phone}`).digest('hex');
    const triggerKey = `trial:${idempotencyKey}`;

    try {
      const result = await withTx(async (tx) => {
        try {
          const created = await tx.savepoint((savepoint) => startOnboardingTx(savepoint, {
            trigger: { type: 'TRIAL', key: triggerKey },
            contacts: parsed.data,
            croId: parsed.data.cro_id,
            actor: 'admin:api',
            metadata: { idempotencyKey },
          }));
          return { status: 'created' as const, studentId: created.studentId };
        } catch (error) {
          if (!(error instanceof DuplicateTrigger)) throw error;
          const [existing] = await tx<{ id: string }[]>`SELECT id FROM students WHERE trigger_key = ${triggerKey}`;
          if (!existing) throw error;
          return { status: 'duplicate' as const, studentId: existing.id };
        }
      });
      return reply.code(result.status === 'created' ? 201 : 200).send(result);
    } catch (error) {
      if (error instanceof UnknownCro) return reply.code(400).send({ error: error.message });
      if (error instanceof NoActiveCro) return reply.code(503).send({ error: error.message });
      request.log.error({ err: error }, 'Admin trial creation failed');
      return reply.code(500).send({ error: 'internal error' });
    }
  });
}

export { signedRawBody };
