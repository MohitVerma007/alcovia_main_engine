import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { isWithinSendWindow, nextAllowedSend, type QuietHours } from '../src/lib/time/quietHours.js';

const ist: QuietHours = { timezone: 'Asia/Kolkata', sendFrom: '08:00', sendUntil: '20:00' };
const at = (value: string, zone = 'Asia/Kolkata') => DateTime.fromISO(value, { zone }).toJSDate();
const show = (value: Date, zone = 'Asia/Kolkata') => DateTime.fromJSDate(value, { zone }).toFormat('yyyy-MM-dd HH:mm:ss ZZ');

describe('quiet hours', () => {
  it.each([
    ['2026-12-14T07:59:59', '2026-12-14 08:00:00 +05:30'],
    ['2026-12-14T08:00:00', '2026-12-14 08:00:00 +05:30'],
    ['2026-12-14T10:00:00', '2026-12-14 10:00:00 +05:30'],
    ['2026-12-14T19:59:59', '2026-12-14 19:59:59 +05:30'],
    ['2026-12-14T20:00:00', '2026-12-15 08:00:00 +05:30'],
    ['2026-12-14T22:00:00', '2026-12-15 08:00:00 +05:30'],
    ['2026-12-14T03:00:00', '2026-12-14 08:00:00 +05:30'],
    ['2026-12-31T23:00:00', '2027-01-01 08:00:00 +05:30'],
  ])('shifts %s IST to %s IST', (input, expected) => {
    expect(show(nextAllowedSend(at(input), ist))).toBe(expected);
  });

  it('treats the send window as [from, until)', () => {
    expect(isWithinSendWindow(at('2026-12-14T07:59:59'), ist)).toBe(false);
    expect(isWithinSendWindow(at('2026-12-14T08:00:00'), ist)).toBe(true);
    expect(isWithinSendWindow(at('2026-12-14T19:59:59'), ist)).toBe(true);
    expect(isWithinSendWindow(at('2026-12-14T20:00:00'), ist)).toBe(false);
  });

  it('does not depend on the server timezone and supports other zones and windows', () => {
    const input = at('2026-12-14T22:00:00');
    const expected = '2026-12-15 08:00:00 +05:30';
    const previous = process.env.TZ;
    try {
      for (const zone of ['UTC', 'America/Los_Angeles']) {
        process.env.TZ = zone;
        expect(show(nextAllowedSend(input, ist))).toBe(expected);
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
    const ny: QuietHours = { timezone: 'America/New_York', sendFrom: '09:00', sendUntil: '17:00' };
    expect(show(nextAllowedSend(at('2026-06-01T08:00:00', 'America/New_York'), ny), ny.timezone)).toBe('2026-06-01 09:00:00 -04:00');
    expect(isWithinSendWindow(at('2026-06-01T16:59:00', 'America/New_York'), ny)).toBe(true);
  });

  it('rejects invalid windows', () => {
    expect(() => nextAllowedSend(at('2026-12-14T10:00:00'), { ...ist, sendFrom: '20:00', sendUntil: '08:00' })).toThrow('sendFrom must be earlier than sendUntil');
  });
});
