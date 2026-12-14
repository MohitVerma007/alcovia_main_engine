import { closeDb, getDb } from '../src/db/client.js';
import { initDatabase } from './db-init.js';

async function run(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to reset the database when NODE_ENV=production');
  }
  const db = getDb();
  try {
    await db`DROP SCHEMA public CASCADE`;
    await db`CREATE SCHEMA public`;
  } finally {
    await closeDb();
  }
  await initDatabase();
}

run().catch((error: unknown) => {
  console.error('Database reset failed:', error);
  process.exitCode = 1;
});
