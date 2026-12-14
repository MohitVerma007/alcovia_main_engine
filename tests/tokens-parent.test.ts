import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { dbNow, advanceClock } from '../src/lib/clock.js';
import { loadConfig } from '../src/domain/config.js';
import { consumeToken, deriveLink, getOrIssueLink, issueToken, lookupToken } from '../src/domain/tokens.js';

const app = buildApp();
const db = getDb();

async function createStudent(name: string): Promise<string> {
  return withTx(async (tx) => {
    const [cro] = await tx<{ id: string }[]>`SELECT id FROM cros WHERE active = TRUE LIMIT 1`;
    if (!cro) throw new Error('Expected seeded CRO');
    const [parent] = await tx<{ id: string }[]>`
      INSERT INTO parents (name, phone, email) VALUES ('Private Parent', '+919876500001', 'private@example.test') RETURNING id
    `;
    if (!parent) throw new Error('Parent insert returned no row');
    const [student] = await tx<{ id: string }[]>`
      INSERT INTO students (name, parent_id, cro_id, trigger_type, trigger_key)
      VALUES (${name}, ${parent.id}, ${cro.id}, 'TRIAL', ${`test:${crypto.randomUUID()}`}) RETURNING id
    `;
    if (!student) throw new Error('Student insert returned no row');
    return student.id;
  });
}

async function makeToken(studentId: string) {
  return withTx(async (tx) => issueToken(tx, studentId, await loadConfig(tx), await dbNow(tx), { reason: 'test' }));
}

describe('secure parent tokens', () => {
  it('stores only a hash and derives the same link format used by messages', async () => {
    const studentId = await createStudent('First Student');
    const token = await makeToken(studentId);
    const [row] = await db<{ token_hash: string; expires_at: Date; id: string; serialized: string }[]>`
      SELECT token_hash, expires_at, id, to_jsonb(onboarding_tokens)::text AS serialized
        FROM onboarding_tokens WHERE id = ${token.tokenId}
    `;
    expect(row?.token_hash).not.toBe(token.token);
    expect(token.link).toBe(`${getEnv().APP_BASE_URL}/parent/${token.token}`);
    expect(token.link).toBe(deriveLink(token.tokenId));
    expect(token.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(row?.serialized).not.toContain(token.token);
    expect((await lookupToken(db, token.token)).state).toBe('valid');
  });

  it('revokes the previous live token and serializes concurrent issuers', async () => {
    const studentId = await createStudent('Concurrency Student');
    const first = await makeToken(studentId);
    const second = await makeToken(studentId);
    expect((await lookupToken(db, first.token)).state).toBe('revoked');
    expect((await lookupToken(db, second.token)).state).toBe('valid');

    const concurrentStudent = await createStudent('Concurrent Student');
    const results = await Promise.all([makeToken(concurrentStudent), makeToken(concurrentStudent)]);
    const [count] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM onboarding_tokens
       WHERE student_id = ${concurrentStudent} AND used_at IS NULL AND revoked_at IS NULL
    `;
    expect(count?.count).toBe(1);
    expect(new Set(results.map(({ token }) => token)).size).toBe(2);
    expect((await lookupToken(db, results[0]!.token)).state === 'valid'
      || (await lookupToken(db, results[1]!.token)).state === 'valid').toBe(true);
  });

  it('reuses an unexpired link, renews after expiry, and distinguishes expired, used, revoked, and unknown', async () => {
    const studentId = await createStudent('Lifecycle Student');
    const first = await makeToken(studentId);
    const reused = await withTx(async (tx) => getOrIssueLink(tx, studentId, await loadConfig(tx), await dbNow(tx)));
    expect(reused).toBe(first.link);
    await advanceClock(db, 73 * 60);
    expect((await lookupToken(db, first.token)).state).toBe('expired');
    const renewed = await withTx(async (tx) => getOrIssueLink(tx, studentId, await loadConfig(tx), await dbNow(tx)));
    expect(renewed).not.toBe(first.link);
    expect((await lookupToken(db, renewed.split('/').at(-1)!)).state).toBe('valid');
    expect((await lookupToken(db, 'unknown-token')).state).toBe('unknown');
    const secondId = (await lookupToken(db, renewed.split('/').at(-1)!)).tokenId!;
    expect(await withTx((tx) => consumeToken(tx, secondId))).toBe(true);
    expect((await lookupToken(db, renewed.split('/').at(-1)!)).state).toBe('used');
    expect(await withTx((tx) => consumeToken(tx, secondId))).toBe(false);
  });
});

describe('parent token routes', () => {
  it('shows only the token owner first name, form fields and submit target', async () => {
    const owner = await createStudent('Naina Owner');
    await createStudent('Foreign SecretName');
    const token = await makeToken(owner);
    const api = await app.inject({ method: 'GET', url: `/api/parent/${token.token}` });
    expect(api.statusCode).toBe(200);
    expect(api.json()).toEqual({ state: 'valid', studentFirstName: 'Naina' });
    const page = await app.inject({ method: 'GET', url: `/parent/${token.token}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Welcome to Alcovia, Naina');
    expect(page.body).toContain('/api/parent/');
    expect(page.body).toContain('/submit');
    expect(page.body).not.toContain('Foreign');
    expect(page.body).not.toContain('Private Parent');
  });

  it('returns unavailable responses without exposing student data for invalid lifecycle states', async () => {
    const studentId = await createStudent('Hidden Name');
    const token = await makeToken(studentId);
    await makeToken(studentId);
    const revoked = await app.inject({ method: 'GET', url: `/parent/${token.token}` });
    expect(revoked.statusCode).toBe(404);
    expect(revoked.body).toContain('no longer active');
    expect(revoked.body).not.toContain('Hidden');
    const unknown = await app.inject({ method: 'GET', url: `/api/parent/${'a'.repeat(43)}` });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ state: 'unknown' });
  });

  it('rate limits each token route by IP', async () => {
    const studentId = await createStudent('Rate Limited');
    const token = await makeToken(studentId);
    const apiResponses = await Promise.all(Array.from({ length: 31 }, () =>
      app.inject({ method: 'GET', url: `/api/parent/${token.token}` })));
    expect(apiResponses.some(({ statusCode }) => statusCode === 429)).toBe(true);

    const pageResponses = await Promise.all(Array.from({ length: 31 }, () =>
      app.inject({ method: 'GET', url: `/parent/${token.token}` })));
    expect(pageResponses.some(({ statusCode }) => statusCode === 429)).toBe(true);
  });
});

afterAll(async () => {
  await app.close();
});
