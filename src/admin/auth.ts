import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { getEnv } from '../config/env.js';

const scrypt = promisify(scryptCallback);
const KEY_BYTES = 64;
export const SESSION_COOKIE = 'alcovia_admin_session';
export const CSRF_COOKIE = 'alcovia_admin_csrf';
const sessionClaimsSchema = z.object({ adminId: z.string().uuid(), expiresAt: z.number().int(), csrfToken: z.string().min(32) }).strict();

export interface AdminSession {
  adminId: string;
  expiresAt: number;
  csrfToken: string;
}

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, KEY_BYTES) as Buffer;
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, saltText, hashText] = encoded.split('$');
  const validShape = algorithm === 'scrypt' && Boolean(saltText) && Boolean(hashText);
  const salt = validShape ? Buffer.from(saltText!, 'base64url') : Buffer.alloc(16);
  const expected = validShape ? Buffer.from(hashText!, 'base64url') : Buffer.alloc(KEY_BYTES);
  if (salt.length < 8 || expected.length !== KEY_BYTES) return false;
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  return validShape && timingSafeEqual(actual, expected);
}

function sessionSignature(payload: string): string {
  return createHmac('sha256', getEnv().SESSION_SECRET).update(payload).digest('base64url');
}

export function createAdminSession(adminId: string, now = Date.now()): AdminSession {
  return { adminId, expiresAt: now + 12 * 60 * 60 * 1000, csrfToken: randomBytes(32).toString('base64url') };
}

export function signAdminSession(session: AdminSession): string {
  const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
  return `${payload}.${sessionSignature(payload)}`;
}

export function verifyAdminSession(token: string, now = Date.now()): AdminSession | null {
  const separator = token.lastIndexOf('.');
  if (separator <= 0) return null;
  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!safeEqual(sessionSignature(payload), signature)) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const parsed = sessionClaimsSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.expiresAt <= now) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function cookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const segment of cookieHeader.split(';')) {
    const separator = segment.indexOf('=');
    if (separator < 0 || segment.slice(0, separator).trim() !== name) continue;
    const value = segment.slice(separator + 1).trim();
    try { return decodeURIComponent(value); } catch { return null; }
  }
  return null;
}

export function safeCookie(name: string, value: string, maxAgeSeconds: number, options: { httpOnly: boolean }): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const httpOnly = options.httpOnly ? '; HttpOnly' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${httpOnly}${secure}`;
}
