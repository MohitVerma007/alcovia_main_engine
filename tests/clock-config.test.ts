import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { getDb, withTx } from '../src/db/client.js';
import { advanceClock, dbNow, getClockInfo, resetClock, setClockTo } from '../src/lib/clock.js';
import { loadConfig, saveConfigKey } from '../src/domain/config.js';

describe('virtual clock', () => {
  it('sets, advances, reports, and resets virtual time', async () => {
    const target = DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate();
    await withTx(async (tx) => {
      await setClockTo(tx, target);
      const setTime = (await dbNow(tx)).getTime();
      expect(setTime).toBeGreaterThanOrEqual(target.getTime());
      expect(setTime - target.getTime()).toBeLessThan(1000);
      const start = await dbNow(tx);
      await advanceClock(tx, 240);
      expect((await dbNow(tx)).getTime() - start.getTime()).toBe(4 * 60 * 60 * 1000);
      const info = await getClockInfo(tx);
      expect(info.virtualNow).toBeInstanceOf(Date);
      expect(info.realNow).toBeInstanceOf(Date);
      expect(info.offsetSeconds).not.toBe(0);
      await resetClock(tx);
      const reset = await getClockInfo(tx);
      expect(Math.abs(reset.virtualNow.getTime() - reset.realNow.getTime())).toBeLessThanOrEqual(1000);
    });
  });
});

describe('automation config', () => {
  it('loads code defaults when the table is empty and merges stored overrides', async () => {
    const db = getDb();
    await db`DELETE FROM automation_configs`;
    const defaults = await loadConfig(db);
    expect(defaults.reminderIntervalMinutes).toBe(240);
    expect(defaults.quietHours).toEqual({ timezone: 'Asia/Kolkata', sendFrom: '08:00', sendUntil: '20:00' });
    await saveConfigKey(db, 'reminder_interval_minutes', 90);
    const changed = await loadConfig(db);
    expect(changed.reminderIntervalMinutes).toBe(90);
    expect(changed.maxReminders).toBe(6);
  });

  it('rejects invalid values and unknown keys before writing', async () => {
    await expect(saveConfigKey(getDb(), 'reminder_interval_minutes', -1)).rejects.toThrow();
    await expect(saveConfigKey(getDb(), 'quiet_hours', { timezone: 'Asia/Kolkata', send_from: '20:00', send_until: '08:00' })).rejects.toThrow();
    await expect(saveConfigKey(getDb(), 'not_a_config', true)).rejects.toThrow('Unknown configuration key');
  });
});
