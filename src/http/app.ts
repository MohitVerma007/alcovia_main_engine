import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { withTx } from '../db/client.js';
import { recordAppLaunchedTx, recordFirstLoginTx } from '../domain/app-events.js';

const appEventBody = z.object({ student_id: z.string().uuid() }).strict();

function appKeyMatches(request: FastifyRequest): boolean {
  const given = request.headers['x-app-key'];
  if (typeof given !== 'string') return false;
  const expectedBytes = Buffer.from(getEnv().APP_API_KEY);
  const givenBytes = Buffer.from(given);
  return expectedBytes.length === givenBytes.length && timingSafeEqual(expectedBytes, givenBytes);
}

export async function authorizeAppRequest(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  if (appKeyMatches(request)) return true;
  await reply.code(401).send({ error: 'unauthorized' });
  return false;
}

export function registerAppRoutes(app: FastifyInstance): void {
  app.post('/api/app/ping', async (request, reply) => {
    if (!await authorizeAppRequest(request, reply)) return;
    const parsed = appEventBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid app event', issues: parsed.error.issues });
    try {
      // An APK download is not an install; this authenticated launch ping is the install signal.
      const result = await withTx((tx) => recordAppLaunchedTx(tx, parsed.data.student_id));
      if (!result.studentExists) return reply.code(404).send({ error: 'student not found' });
      return reply.code(200).send({ applied: result.applied });
    } catch (error) {
      request.log.error({ err: error }, 'App launch ping failed');
      return reply.code(500).send({ error: 'app event failed' });
    }
  });

  app.post('/api/app/first-login', async (request, reply) => {
    if (!await authorizeAppRequest(request, reply)) return;
    const parsed = appEventBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid app event', issues: parsed.error.issues });
    try {
      // First login is authoritative activation; it backfills a lost launch ping and cancels app reminders.
      const result = await withTx((tx) => recordFirstLoginTx(tx, parsed.data.student_id));
      if (!result.studentExists) return reply.code(404).send({ error: 'student not found' });
      return reply.code(200).send({ applied: result.applied });
    } catch (error) {
      request.log.error({ err: error }, 'First login event failed');
      return reply.code(500).send({ error: 'app event failed' });
    }
  });
}
