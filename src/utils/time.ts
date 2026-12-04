import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz';
import { addDays, startOfWeek } from 'date-fns';

export const IST_TZ = 'Asia/Kolkata';

/**
 * Converts an IST calendar date (YYYY-MM-DD) and optional HH:mm time to a UTC Date.
 */
export function istDateTimeToUtc(dateStr: string, timeStr = '00:00'): Date {
  return fromZonedTime(`${dateStr} ${timeStr}:00`, IST_TZ);
}

/**
 * Normalizes any Date or YYYY-MM-DD string to the start of that calendar day in IST (as UTC Date).
 */
export function normalizeToIstDayUtc(input: Date | string): Date {
  const dateStr =
    typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input)
      ? input
      : formatInTimeZone(typeof input === 'string' ? new Date(input) : input, IST_TZ, 'yyyy-MM-dd');
  return istDateTimeToUtc(dateStr, '00:00');
}

/**
 * Returns today's YYYY-MM-DD in IST.
 */
export function getTodayIstString(now = new Date()): string {
  return formatInTimeZone(now, IST_TZ, 'yyyy-MM-dd');
}

/**
 * Formats a UTC Date in IST using date-fns format pattern.
 */
export function formatIst(date: Date | string, pattern: string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return formatInTimeZone(d, IST_TZ, pattern);
}

/**
 * Returns the Monday..Sunday IST day bounds (as UTC Dates) for the week containing `now`.
 */
export function getCurrentIstWeekBounds(now = new Date()): {
  weekStartUtc: Date;
  weekEndUtc: Date;
  days: { dateStr: string; label: string; dayStartUtc: Date; dayEndUtc: Date }[];
} {
  const zonedNow = toZonedTime(now, IST_TZ);
  const mondayZoned = startOfWeek(zonedNow, { weekStartsOn: 1 });
  const days: { dateStr: string; label: string; dayStartUtc: Date; dayEndUtc: Date }[] = [];

  for (let i = 0; i < 7; i++) {
    const d = addDays(mondayZoned, i);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const dateStr = `${yyyy}-${mm}-${dd}`;
    const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const dayStartUtc = istDateTimeToUtc(dateStr, '00:00');
    const dayEndUtc = new Date(dayStartUtc.getTime() + 24 * 60 * 60 * 1000 - 1);
    days.push({ dateStr, label: labels[i], dayStartUtc, dayEndUtc });
  }

  return {
    weekStartUtc: days[0].dayStartUtc,
    weekEndUtc: days[6].dayEndUtc,
    days,
  };
}

/**
 * Returns dayOfWeek (0 = Sunday .. 6 = Saturday) in IST for a given Date.
 */
export function getIstDayOfWeek(now = new Date()): number {
  const isoDay = Number(formatInTimeZone(now, IST_TZ, 'i')); // 1 (Mon) .. 7 (Sun)
  return isoDay === 7 ? 0 : isoDay;
}

/**
 * Resolves an IST calendar date (YYYY-MM-DD) and start/end HH:mm strings into UTC Dates,
 * safely rolling endUtc into the next calendar day if endHHmm <= startHHmm (e.g. 23:00 -> 01:00 IST).
 */
export function resolveIstScheduleWindow(
  dateStr: string,
  startHHmm: string,
  endHHmm: string,
): { startUtc: Date; endUtc: Date } {
  const startUtc = istDateTimeToUtc(dateStr, startHHmm);
  let endUtc = istDateTimeToUtc(dateStr, endHHmm);
  if (endUtc.getTime() <= startUtc.getTime()) {
    endUtc = new Date(endUtc.getTime() + 24 * 60 * 60 * 1000);
  }
  return { startUtc, endUtc };
}

