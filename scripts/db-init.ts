import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { closeDb, getDb } from '../src/db/client.js';

export async function initDatabase(): Promise<void> {
  const db = getDb();
  try {
    const schema = await readFile(resolve('db/schema.sql'), 'utf8');
    const seed = await readFile(resolve('db/seed.sql'), 'utf8');
    await db.unsafe(schema);
    await db.unsafe(seed);
  } finally {
    await closeDb();
  }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/scripts/db-init.ts')) {
  initDatabase().catch((error: unknown) => {
    console.error('Database initialization failed:', error);
    process.exitCode = 1;
  });
}
