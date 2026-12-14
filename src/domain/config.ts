import { z } from 'zod';
import { IANAZone } from 'luxon';
import type { Sql, Tx } from '../db/client.js';

export type ConfigQuery = Sql | Tx;

const channelSchema = z.enum(['WHATSAPP', 'SMS', 'EMAIL']);
const quietHoursSchema = z.object({
  timezone: z.string().min(1).refine(IANAZone.isValidZone, 'timezone must be a valid IANA zone'),
  sendFrom: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  sendUntil: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
}).refine((value) => value.sendFrom < value.sendUntil, 'sendFrom must be earlier than sendUntil');

const configSchema = z.object({
  reminderIntervalMinutes: z.number().int().positive(),
  maxReminders: z.number().int().nonnegative(),
  quietHours: quietHoursSchema,
  tokenTtlHours: z.number().positive(),
  channelOrder: z.array(channelSchema).min(1),
  retry: z.object({ maxAttempts: z.number().int().positive(), backoffMinutes: z.array(z.number().nonnegative()) }),
  escalation: z.object({ notifyCro: z.boolean(), repeatEveryHours: z.number().positive(), maxEscalations: z.number().int().nonnegative() }),
  stuckThresholdHours: z.record(z.number().positive()),
  mockProvider: z.object({
    WHATSAPP: z.enum(['ok', 'temp_fail', 'unavailable', 'invalid']),
    SMS: z.enum(['ok', 'temp_fail', 'unavailable', 'invalid']),
    EMAIL: z.enum(['ok', 'temp_fail', 'unavailable', 'bounce']),
  }).strict(),
  stage6: z.object({ study_log_nudge_student_at: z.string(), study_log_nudge_parent_after_hours: z.number().positive(), inactivity_days: z.number().positive() }),
});

export type Config = z.infer<typeof configSchema>;

const configKeyNames = [
  'reminder_interval_minutes', 'max_reminders', 'quiet_hours', 'token_ttl_hours',
  'channel_order', 'retry', 'escalation', 'stuck_threshold_hours', 'mock_provider', 'stage6',
] as const;
export type ConfigKey = typeof configKeyNames[number];

const defaults: Config = {
  reminderIntervalMinutes: 240,
  maxReminders: 6,
  quietHours: { timezone: 'Asia/Kolkata', sendFrom: '08:00', sendUntil: '20:00' },
  tokenTtlHours: 72,
  channelOrder: ['WHATSAPP', 'SMS', 'EMAIL'],
  retry: { maxAttempts: 3, backoffMinutes: [1, 5, 30] },
  escalation: { notifyCro: true, repeatEveryHours: 24, maxEscalations: 3 },
  stuckThresholdHours: { PARENT_FORM_PENDING: 24, APP_INSTALL_PENDING: 24, APP_INSTALLED: 12, QUESTIONS_IN_PROGRESS: 24 },
  mockProvider: { WHATSAPP: 'ok', SMS: 'ok', EMAIL: 'ok' },
  stage6: { study_log_nudge_student_at: '18:00', study_log_nudge_parent_after_hours: 4, inactivity_days: 3 },
};

const keyToConfigField: Record<ConfigKey, keyof Config> = {
  reminder_interval_minutes: 'reminderIntervalMinutes',
  max_reminders: 'maxReminders',
  quiet_hours: 'quietHours',
  token_ttl_hours: 'tokenTtlHours',
  channel_order: 'channelOrder',
  retry: 'retry',
  escalation: 'escalation',
  stuck_threshold_hours: 'stuckThresholdHours',
  mock_provider: 'mockProvider',
  stage6: 'stage6',
};

const dbValueSchemas: Record<ConfigKey, z.ZodTypeAny> = {
  reminder_interval_minutes: z.number().int().positive(),
  max_reminders: z.number().int().nonnegative(),
  quiet_hours: z.object({ timezone: z.string().min(1), send_from: z.string(), send_until: z.string() })
    .transform(({ timezone, send_from, send_until }) => ({ timezone, sendFrom: send_from, sendUntil: send_until }))
    .pipe(quietHoursSchema),
  token_ttl_hours: z.number().positive(),
  channel_order: z.array(channelSchema).min(1),
  retry: z.object({ max_attempts: z.number().int().positive(), backoff_minutes: z.array(z.number().nonnegative()) })
    .transform(({ max_attempts, backoff_minutes }) => ({ maxAttempts: max_attempts, backoffMinutes: backoff_minutes }))
    .pipe(configSchema.shape.retry),
  escalation: z.object({ notify_cro: z.boolean(), repeat_every_hours: z.number().positive(), max_escalations: z.number().int().nonnegative() })
    .transform(({ notify_cro, repeat_every_hours, max_escalations }) => ({ notifyCro: notify_cro, repeatEveryHours: repeat_every_hours, maxEscalations: max_escalations }))
    .pipe(configSchema.shape.escalation),
  stuck_threshold_hours: configSchema.shape.stuckThresholdHours,
  mock_provider: configSchema.shape.mockProvider,
  stage6: configSchema.shape.stage6,
};

function mapStoredValue(key: ConfigKey, value: unknown): unknown {
  value = parseJsonNumericStrings(value);
  if (key === 'quiet_hours' || key === 'retry' || key === 'escalation') {
    return dbValueSchemas[key].parse(value);
  }
  return value;
}

function parseJsonNumericStrings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(parseJsonNumericStrings);
  if (typeof value === 'string') {
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
    try {
      return parseJsonNumericStrings(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, parseJsonNumericStrings(item)]));
  }
  return value;
}

function toDbValue(key: ConfigKey, value: unknown): unknown {
  if (key === 'quiet_hours') {
    const v = value as Config['quietHours'];
    return { timezone: v.timezone, send_from: v.sendFrom, send_until: v.sendUntil };
  }
  if (key === 'retry') {
    const v = value as Config['retry'];
    return { max_attempts: v.maxAttempts, backoff_minutes: v.backoffMinutes };
  }
  if (key === 'escalation') {
    const v = value as Config['escalation'];
    return { notify_cro: v.notifyCro, repeat_every_hours: v.repeatEveryHours, max_escalations: v.maxEscalations };
  }
  return value;
}

export async function loadConfig(q: ConfigQuery): Promise<Config> {
  const values = await q<{ key: string; value: unknown }[]>`SELECT key, value FROM automation_configs`;
  const merged: Config = { ...defaults };
  const knownKeys = new Set<string>(configKeyNames);
  for (const { key, value } of values) {
    if (!knownKeys.has(key)) continue;
    const configKey = key as ConfigKey;
    const parsedValue = mapStoredValue(configKey, value);
    Object.assign(merged, { [keyToConfigField[configKey]]: parsedValue });
  }
  return configSchema.parse(merged);
}

export async function saveConfigKey(q: ConfigQuery, key: string, value: unknown, adminId?: string): Promise<void> {
  if (!configKeyNames.includes(key as ConfigKey)) throw new Error(`Unknown configuration key: ${key}`);
  const configKey = key as ConfigKey;
  const parsedValue = dbValueSchemas[configKey].parse(value);
  const dbValue = toDbValue(configKey, parsedValue);
  await q`INSERT INTO automation_configs (key, value, updated_by)
          VALUES (${configKey}, ${q.json(dbValue as Parameters<Tx['json']>[0])}, ${adminId ?? null})
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
}
