import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().url().or(z.string().startsWith('postgres://')).or(z.string().startsWith('postgresql://')),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  ADMIN_API_KEY: z.string().min(1),
  SESSION_SECRET: z.string().min(1),
  TOKEN_SECRET: z.string().min(1),
  APP_API_KEY: z.string().min(1),
  APP_BASE_URL: z.string().url(),
  APK_URL: z.string().url(),
  WORKER_POLL_SECONDS: z.coerce.number().int().positive().default(10),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'environment'}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

let cached: Env | undefined;
export function getEnv(): Env {
  cached ??= parseEnv();
  return cached;
}
