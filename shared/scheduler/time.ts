// Time zone helpers for the scheduler and checker. Built on Intl only (no date library),
// so they run the same in the app (Hermes), Deno edge functions, and Node.
// Instants are plain numbers: milliseconds since 1970-01-01T00:00:00Z.
import type { ClassMeeting } from '../schemas/class-meeting.ts';
import type { Weekday } from '../schemas/common.ts';

export const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** A time range [start, end) in epoch milliseconds. */
export type Interval = { start: number; end: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall-clock date and time an instant shows in a time zone. */
function wallClock(instant: number, timeZone: string) {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  // Some engines print midnight as hour 24; treat it as 0.
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour % 24,
    minute: parts.minute,
    second: parts.second,
  };
}

/** Minutes the time zone is ahead of UTC at this instant (Denver in winter: -420). */
function offsetMinutes(instant: number, timeZone: string): number {
  const wall = wallClock(instant, timeZone);
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  const wholeSeconds = Math.floor(instant / 1000) * 1000;
  return Math.round((wallAsUtc - wholeSeconds) / MINUTE_MS);
}

/** The instant when the clock in `timeZone` reads `date` (YYYY-MM-DD) at `time` (HH:MM). */
export function zonedTimeToInstant(date: string, time: string, timeZone: string): number {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  // Guess with the offset at the wall time, then correct once in case a DST change sits between.
  const guess = wallAsUtc - offsetMinutes(wallAsUtc, timeZone) * MINUTE_MS;
  return wallAsUtc - offsetMinutes(guess, timeZone) * MINUTE_MS;
}

/** The local calendar date (YYYY-MM-DD) of an instant. */
export function localDate(instant: number, timeZone: string): string {
  const { year, month, day } = wallClock(instant, timeZone);
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** ISO 8601 with the zone's offset, e.g. "2026-11-20T10:00:00-07:00". */
export function instantToIso(instant: number, timeZone: string): string {
  const wall = wallClock(instant, timeZone);
  const offset = offsetMinutes(instant, timeZone);
  const sign = offset < 0 ? '-' : '+';
  const absolute = Math.abs(offset);
  return (
    `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}` +
    `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
  );
}

/** Calendar date arithmetic on YYYY-MM-DD strings. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
}

/** Every date from `from` to `to`, inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) dates.push(date);
  return dates;
}

/** Each meeting of each class on the given dates, as instants. */
export function classOccurrences(
  classes: readonly ClassMeeting[],
  dates: readonly string[],
  timeZone: string,
): (Interval & { classId: string })[] {
  const occurrences: (Interval & { classId: string })[] = [];
  for (const date of dates) {
    const weekday = weekdayOf(date);
    for (const meeting of classes) {
      if (date < meeting.termStart || date > meeting.termEnd || !meeting.days.includes(weekday)) continue;
      occurrences.push({
        classId: meeting.id,
        start: zonedTimeToInstant(date, meeting.startTime, timeZone),
        end: zonedTimeToInstant(date, meeting.endTime, timeZone),
      });
    }
  }
  return occurrences;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
