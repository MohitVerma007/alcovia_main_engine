import type { Sql, Tx } from '../db/client.js';

export type ClockQuery = Sql | Tx;

export interface ClockInfo {
  virtualNow: Date;
  realNow: Date;
  offsetSeconds: number;
}

export async function dbNow(q: ClockQuery): Promise<Date> {
  const [row] = await q<{ now: Date }[]>`SELECT virtual_now() AS now`;
  if (!row) throw new Error('Database virtual clock is unavailable');
  return row.now;
}

export async function advanceClock(q: ClockQuery, minutes: number): Promise<void> {
  if (!Number.isSafeInteger(minutes)) throw new TypeError('Clock advance must be a safe integer number of minutes');
  await q`UPDATE system_clock SET offset_seconds = offset_seconds + ${minutes * 60}, updated_at = now() WHERE id = 1`;
}

export async function setClockTo(q: ClockQuery, date: Date): Promise<void> {
  if (!Number.isFinite(date.getTime())) throw new TypeError('Clock target must be a valid Date');
  await q`UPDATE system_clock
          SET offset_seconds = round(extract(epoch FROM (${date}::timestamptz - now())))::bigint,
              updated_at = now()
          WHERE id = 1`;
}

export async function resetClock(q: ClockQuery): Promise<void> {
  await q`UPDATE system_clock SET offset_seconds = 0, updated_at = now() WHERE id = 1`;
}

export async function getClockInfo(q: ClockQuery): Promise<ClockInfo> {
  const [row] = await q<{ virtualNow: Date; realNow: Date; offsetSeconds: number }[]>`
    SELECT virtual_now() AS "virtualNow", now() AS "realNow", offset_seconds::float8 AS "offsetSeconds"
    FROM system_clock WHERE id = 1
  `;
  if (!row) throw new Error('Database virtual clock is unavailable');
  return row;
}
