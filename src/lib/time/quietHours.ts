import { DateTime, IANAZone } from 'luxon';

export interface QuietHours {
  timezone: string;
  sendFrom: string;
  sendUntil: string;
}

export class InvalidQuietHours extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQuietHours';
  }
}

function minutesOfDay(value: string, label: string): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new InvalidQuietHours(`${label} must use 24-hour HH:mm format`);
  }
  const [hours, minutes] = value.split(':').map(Number);
  return hours! * 60 + minutes!;
}

function validateQuietHours(q: QuietHours): { from: number; until: number } {
  if (!IANAZone.isValidZone(q.timezone)) throw new InvalidQuietHours(`Unknown timezone: ${q.timezone}`);
  const from = minutesOfDay(q.sendFrom, 'sendFrom');
  const until = minutesOfDay(q.sendUntil, 'sendUntil');
  if (from >= until) throw new InvalidQuietHours('sendFrom must be earlier than sendUntil');
  return { from, until };
}

function localTime(at: Date, q: QuietHours): DateTime {
  if (!Number.isFinite(at.getTime())) throw new InvalidQuietHours('Input time must be a valid Date');
  // Always convert the absolute instant into the configured business zone before calendar math.
  const local = DateTime.fromJSDate(at, { zone: 'utc' }).setZone(q.timezone);
  if (!local.isValid) throw new InvalidQuietHours(local.invalidExplanation ?? 'Could not convert input time');
  return local;
}

export function isWithinSendWindow(at: Date, q: QuietHours): boolean {
  const { from, until } = validateQuietHours(q);
  const local = localTime(at, q);
  const minute = local.hour * 60 + local.minute;
  return minute >= from && minute < until;
}

export function nextAllowedSend(at: Date, q: QuietHours): Date {
  const { from, until } = validateQuietHours(q);
  const local = localTime(at, q);
  const minute = local.hour * 60 + local.minute;
  if (minute >= from && minute < until) return new Date(at.getTime());

  const [hour, minutePart] = q.sendFrom.split(':').map(Number);
  const day = minute >= until ? local.plus({ days: 1 }) : local;
  const allowed = day.startOf('day').set({ hour: hour!, minute: minutePart!, second: 0, millisecond: 0 });
  if (!allowed.isValid) throw new InvalidQuietHours(allowed.invalidExplanation ?? 'Could not calculate next send time');
  return allowed.toJSDate();
}
