import postgres, { type Sql as PostgresSql, type TransactionSql } from 'postgres';
import { getEnv } from '../config/env.js';

export type Sql = PostgresSql;
export type Tx = TransactionSql<{}>;

let client: Sql | undefined;

export function getDb(): Sql {
  if (!client) {
    client = postgres(getEnv().DATABASE_URL, {
      max: 10,
      transform: {
        undefined: null,
      },
      types: {
        // Keep timestamptz values as Dates so domain code never parses driver strings.
        timestamptz: {
          to: 1184,
          from: [1184],
          serialize: (value: Date) => value.toISOString(),
          parse: (value: string) => new Date(value),
        },
      },
    });
  }
  return client;
}

export async function withTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return await getDb().begin(async (tx) => fn(tx)) as T;
}

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

export async function closeDb(): Promise<void> {
  if (client) {
    const current = client;
    client = undefined;
    await current.end({ timeout: 5 });
  }
}
