import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server.js';
import { closeDb, getDb } from '../src/db/client.js';
import { resetDb } from './helpers/db.js';

describe('foundation', () => {
  it('serves health only when the database is reachable', async () => {
    const app = buildApp();
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('resets data tables and reapplies seed rows', async () => {
    const db = getDb();
    await db`INSERT INTO cros (name, email) VALUES ('Temporary CRO', 'temporary@alcovia.test')`;
    await db`INSERT INTO automation_configs (key, value) VALUES ('temporary', 'true')`;
    await resetDb();
    const before = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM message_templates`;
    expect(before[0]?.count).toBeGreaterThan(0);
    const cro = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM cros`;
    expect(cro[0]?.count).toBe(1);
    const students = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM students`;
    expect(students[0]?.count).toBe(0);
    const configs = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM automation_configs`;
    expect(configs[0]?.count).toBeGreaterThan(0);
  });
});

afterAll(async () => {
  await closeDb();
});
