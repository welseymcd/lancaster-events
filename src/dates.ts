// Plain calendar dates ("YYYY-MM-DD") as whole days since 1970-01-01, with no time zone conversion.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

export const VENUE_TIME_ZONE = "America/New_York";

/** Day number of a valid calendar date, or null (rejects 2026-02-30 and the like). */
export function dayNumber(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1970 || y > 2999 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms / DAY_MS;
}

export function isDate(value: unknown): value is string {
  return dayNumber(value) !== null;
}

export function fromDayNumber(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function mustDay(date: string): number {
  const n = dayNumber(date);
  if (n === null) throw new RangeError(`not a calendar date: ${JSON.stringify(date)}`);
  return n;
}

export function addDays(date: string, days: number): string {
  return fromDayNumber(mustDay(date) + days);
}

export function daysBetween(from: string, to: string): number {
  return mustDay(to) - mustDay(from);
}

/** 0 = Sunday ... 6 = Saturday. */
export function dayOfWeek(date: string): number {
  return new Date(mustDay(date) * DAY_MS).getUTCDay();
}

export function mondayOf(date: string): string {
  return addDays(date, -((dayOfWeek(date) + 6) % 7));
}

/** Today's calendar date in a time zone (the venues' zone by default). */
export function todayIn(timeZone: string = VENUE_TIME_ZONE, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
