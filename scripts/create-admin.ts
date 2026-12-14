import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { hashPassword } from '../src/admin/auth.js';
import { closeDb, getDb } from '../src/db/client.js';

const emailSchema = z.string().trim().email().max(254).transform((email) => email.toLowerCase());

export async function createAdmin(emailInput: string, password: string): Promise<void> {
  const email = emailSchema.parse(emailInput);
  if (password.length < 12 || password.length > 200) throw new Error('Password must be between 12 and 200 characters');
  const passwordHash = await hashPassword(password);
  const [admin] = await getDb()< { email: string }[]>`
    INSERT INTO admin_users (email, password_hash)
    VALUES (${email}, ${passwordHash})
    ON CONFLICT (email) DO NOTHING
    RETURNING email
  `;
  if (!admin) throw new Error(`An admin account already exists for ${email}`);
}

async function main(): Promise<void> {
  const [, , email, password, ...extra] = process.argv;
  if (!email || password === undefined || extra.length) {
    throw new Error('Usage: node --env-file=.env --import tsx scripts/create-admin.ts <email> <password>');
  }
  await createAdmin(email, password);
  console.log(`Created admin account for ${email.toLowerCase()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    await closeDb();
    process.exitCode = 1;
  }).finally(() => closeDb());
}
