import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Sql, Tx } from '../db/client.js';
import type { Config } from './config.js';
import { getEnv } from '../config/env.js';

export type TokenState = 'valid' | 'expired' | 'used' | 'revoked' | 'unknown';
export interface TokenLookup {
  state: TokenState;
  tokenId?: string;
  studentId?: string;
}

function tokenForId(tokenId: string): string {
  return createHmac('sha256', getEnv().TOKEN_SECRET)
    .update(tokenId)
    .digest('base64url');
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function deriveLink(tokenId: string): string {
  const baseUrl = getEnv().APP_BASE_URL;
  return `${baseUrl.replace(/\/$/, '')}/parent/${tokenForId(tokenId)}`;
}

export async function issueToken(
  tx: Tx,
  studentId: string,
  cfg: Config,
  now: Date,
  _options: { reason: string },
): Promise<{ tokenId: string; token: string; link: string; expiresAt: Date }> {
  if (!Number.isFinite(now.getTime())) throw new TypeError('Token issue time must be a valid Date');
  if (!Number.isFinite(cfg.tokenTtlHours) || cfg.tokenTtlHours <= 0) throw new TypeError('Token TTL must be positive');

  // Serialize token replacement per student so concurrent issuers cannot race the partial unique index.
  await tx`SELECT id FROM students WHERE id = ${studentId} FOR UPDATE`;
  await tx`UPDATE onboarding_tokens SET revoked_at = ${now}
            WHERE student_id = ${studentId} AND used_at IS NULL AND revoked_at IS NULL`;
  const placeholderHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO onboarding_tokens (student_id, token_hash, expires_at)
    VALUES (${studentId}, ${placeholderHash}, ${new Date(now.getTime() + cfg.tokenTtlHours * 60 * 60_000)})
    RETURNING id
  `;
  if (!row) throw new Error('Token insert returned no row');
  const token = tokenForId(row.id);
  const expiresAt = new Date(now.getTime() + cfg.tokenTtlHours * 60 * 60_000);
  await tx`UPDATE onboarding_tokens SET token_hash = ${tokenHash(token)}, expires_at = ${expiresAt} WHERE id = ${row.id}`;
  return { tokenId: row.id, token, link: deriveLink(row.id), expiresAt };
}

export async function getOrIssueLink(tx: Tx, studentId: string, cfg: Config, now: Date): Promise<string> {
  const [live] = await tx<{ id: string }[]>`
    SELECT id FROM onboarding_tokens
     WHERE student_id = ${studentId} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${now}
     ORDER BY created_at DESC LIMIT 1
     FOR UPDATE
  `;
  if (live) return deriveLink(live.id);
  return (await issueToken(tx, studentId, cfg, now, { reason: 'reissue' })).link;
}

export async function lookupToken(sql: Sql | Tx, token: string): Promise<TokenLookup> {
  const [row] = await sql<{ id: string; student_id: string; state: TokenState }[]>`
    SELECT id, student_id,
      CASE
        WHEN revoked_at IS NOT NULL THEN 'revoked'
        WHEN used_at IS NOT NULL THEN 'used'
        WHEN expires_at <= virtual_now() THEN 'expired'
        ELSE 'valid'
      END AS state
    FROM onboarding_tokens WHERE token_hash = ${tokenHash(token)} LIMIT 1
  `;
  if (!row) return { state: 'unknown' };
  return { state: row.state, tokenId: row.id, studentId: row.student_id };
}

export async function consumeToken(tx: Tx, tokenId: string): Promise<boolean> {
  const [row] = await tx<{ id: string }[]>`
    UPDATE onboarding_tokens SET used_at = virtual_now()
     WHERE id = ${tokenId} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > virtual_now()
     RETURNING id
  `;
  return Boolean(row);
}
