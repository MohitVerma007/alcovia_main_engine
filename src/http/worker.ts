import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { getDb } from '../db/client.js';
import { getClockInfo, advanceClock, resetClock, setClockTo } from '../lib/clock.js';
import { runTick } from '../worker/tick.js';

const clockChangeSchema = z.union([
  z.object({ advance_minutes: z.number().int().safe() }).strict(),
  z.object({ set_to: z.string().datetime({ offset: true }) }).strict(),
  z.object({ reset: z.literal(true) }).strict(),
]);

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  if (request.adminUser || request.adminAuthType === 'api_key') return true;
  const authorization = request.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (match && constantTimeEqual(match[1]!, getEnv().ADMIN_API_KEY)) return true;
  await reply.code(401).send({ error: 'unauthorized' });
  return false;
}

export function registerWorkerRoutes(app: FastifyInstance): void {
  app.post('/api/worker/tick', async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    try {
      return reply.send(await runTick(getDb(), { workerId: `manual:${request.ip}` }));
    } catch (error) {
      request.log.error({ err: error }, 'Manual worker tick failed');
      return reply.code(500).send({ error: 'worker tick failed' });
    }
  });

  app.get('/api/admin/clock', async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return reply.send(await getClockInfo(getDb()));
  });

  app.post('/api/admin/clock', async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const parsed = clockChangeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid clock request', issues: parsed.error.issues });
    const db = getDb();
    if ('advance_minutes' in parsed.data) await advanceClock(db, parsed.data.advance_minutes);
    else if ('set_to' in parsed.data) await setClockTo(db, new Date(parsed.data.set_to));
    else await resetClock(db);
    return reply.send(await getClockInfo(db));
  });
}
