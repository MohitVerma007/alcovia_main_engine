import Fastify, { type FastifyInstance } from 'fastify';
import { pathToFileURL } from 'node:url';
import { getDb } from './db/client.js';
import { getEnv } from './config/env.js';
import { registerStage1Routes } from './http/stage1.js';
import { registerParentRoutes } from './http/parent.js';
import { registerWorkerRoutes } from './http/worker.js';
import { registerReminderHandlers } from './domain/jobs/handlers/reminders.js';
import { registerAppRoutes } from './http/app.js';
import { registerQuestionRoutes } from './http/questions.js';
import { installAdminAuth, registerAdminAuthRoutes } from './http/admin-auth.js';
import { registerAdminPageRoutes } from './http/admin.js';
import { registerAdminControlRoutes } from './http/admin-controls.js';
import { registerAdminEditorRoutes } from './http/admin-editors.js';
import { registerActivityRoutes } from './http/activity.js';
import { registerStudyLogHandler } from './domain/jobs/handlers/study-log.js';
import { registerInactivityHandler } from './domain/jobs/handlers/inactivity.js';
import { registerAdminMetricsRoutes } from './http/admin-metrics.js';

export function buildApp(): FastifyInstance {
  registerReminderHandlers();
  registerStudyLogHandler();
  registerInactivityHandler();
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });
  installAdminAuth(app);
  app.get('/healthz', async (_request, reply) => {
    try {
      await getDb()`SELECT 1`;
      return reply.code(200).send({ status: 'ok' });
    } catch (error) {
      app.log.error({ err: error }, 'Health check database query failed');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  registerStage1Routes(app);
  registerParentRoutes(app);
  registerWorkerRoutes(app);
  registerAppRoutes(app);
  registerActivityRoutes(app);
  registerQuestionRoutes(app);
  registerAdminAuthRoutes(app);
  registerAdminPageRoutes(app);
  registerAdminControlRoutes(app);
  registerAdminEditorRoutes(app);
  registerAdminMetricsRoutes(app);
  return app;
}

async function main(): Promise<void> {
  const app = buildApp();
  const env = getEnv();
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error('Failed to start Alcovia server:', error);
    process.exitCode = 1;
  });
}
