import { pathToFileURL } from 'node:url';
import { closeDb, getDb } from '../src/db/client.js';
import { initDatabase } from './db-init.js';

export async function initDatabaseIfEmpty(): Promise<'initialized' | 'already_initialized'> {
  const db = getDb();
  const [tables] = await db<{
    clock: string | null;
    students: string | null;
    configs: string | null;
    templates: string | null;
    questions: string | null;
    cros: string | null;
  }[]>`
    SELECT to_regclass('public.system_clock')::text AS clock,
           to_regclass('public.students')::text AS students,
           to_regclass('public.automation_configs')::text AS configs,
           to_regclass('public.message_templates')::text AS templates,
           to_regclass('public.questions')::text AS questions,
           to_regclass('public.cros')::text AS cros
  `;
  const present = Object.values(tables ?? {}).filter(Boolean).length;
  if (present === 0) {
    await closeDb();
    await initDatabase();
    return 'initialized';
  }
  if (present !== 6) {
    throw new Error('Database has a partial Alcovia schema; inspect it and initialize or restore it manually.');
  }

  const [seed] = await db<{ configs: number; templates: number; questions: number; cros: number }[]>`
    SELECT (SELECT count(*)::int FROM automation_configs WHERE key='quiet_hours') AS configs,
           (SELECT count(*)::int FROM message_templates) AS templates,
           (SELECT count(*)::int FROM questions) AS questions,
           (SELECT count(*)::int FROM cros WHERE active=TRUE) AS cros
  `;
  if (!seed || seed.configs < 1 || seed.templates < 1 || seed.questions < 1 || seed.cros < 1) {
    throw new Error('Alcovia schema exists but required seed data is missing; refusing to change the database automatically.');
  }
  return 'already_initialized';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  initDatabaseIfEmpty().then(async (result) => {
    console.info(result === 'initialized' ? 'Initialized the fresh Alcovia database.' : 'Alcovia database is already initialized.');
    await closeDb();
  }).catch(async (error: unknown) => {
    console.error('Conditional database initialization failed:', error);
    await closeDb();
    process.exitCode = 1;
  });
}
