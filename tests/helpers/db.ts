import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { closeDb, getDb } from '../../src/db/client.js';

export async function resetDb(): Promise<void> {
  const db = getDb();
  // Discover tables so newly added data tables are reset automatically while the virtual clock survives.
  const tables = await db<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> 'system_clock'
  `;
  if (tables.length > 0) {
    const names = tables.map(({ tablename }) => `public."${tablename.replaceAll('"', '""')}"`).join(', ');
    await db.unsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
  }
  await db`UPDATE system_clock SET offset_seconds = 0, updated_at = now() WHERE id = 1`;
  await db`DELETE FROM automation_configs`;
  await db`DELETE FROM message_templates`;
  await db.unsafe(await readFile(resolve('db/seed.sql'), 'utf8'));
}

export async function closeTestDb(): Promise<void> {
  await closeDb();
}
