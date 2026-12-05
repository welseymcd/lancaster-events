// What one collector run hands the writer: the venues it fetched plus their events on rangeStart..
// rangeEnd (whole Monday-to-Sunday weeks), with seat counts when the venue publishes them. The writer
// validates it before touching the database; unknown keys are rejected, so nothing else (addresses,
// raw upstream payloads) can slip into the shared database.

import { dayNumber, dayOfWeek } from "./dates.ts";

export const EVENT_STATUSES = ["scheduled", "sold_out", "cancelled"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export interface SnapshotVenue {
  venueId: string;
  venueName: string;
}

export interface SnapshotEvent {
  venueId: string;
  externalId: string;
  title: string;
  eventDate: string;
  startTime: string | null;
  endTime: string | null;
  allDay: boolean;
  category: string | null;
  status: EventStatus;
  url: string | null;
  /** Seat counts as the collector reports them; each may be null. capacityExact: a box-office count, not an estimate. */
  soldSeats: number | null;
  totalSeats: number | null;
  availableSeats: number | null;
  capacityExact: boolean | null;
}

export interface Snapshot {
  version: 1;
  generatedAt: string;
  rangeStart: string;
  rangeEnd: string;
  venues: SnapshotVenue[];
  events: SnapshotEvent[];
}

export const LIMITS = {
  maxVenues: 200,
  maxEvents: 20_000,
  maxRangeDays: 400,
  maxFutureSkewMs: 10 * 60 * 1000,
  venueId: 64,
  venueName: 200,
  externalId: 200,
  title: 300,
  category: 100,
  url: 2048,
  seats: 1_000_000,
} as const;

export class ValidationError extends Error {
  override name = "ValidationError";
}

const SNAPSHOT_KEYS = ["version", "generatedAt", "rangeStart", "rangeEnd", "venues", "events"];
const VENUE_KEYS = ["venueId", "venueName"];
const EVENT_KEYS = [
  "venueId", "externalId", "title", "eventDate", "startTime", "endTime", "allDay", "category", "status", "url",
  "soldSeats", "totalSeats", "availableSeats", "capacityExact",
];
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function fail(path: string, message: string): never {
  throw new ValidationError(`${path}: ${message}`);
}

function record(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "must be an object");
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!keys.includes(key)) fail(path, `unknown key ${JSON.stringify(key)}`);
  for (const key of keys) if (!(key in obj)) fail(path, `missing key ${JSON.stringify(key)}`);
  return obj;
}

function text(value: unknown, path: string, max: number): string {
  if (typeof value !== "string") fail(path, "must be a string");
  if (value.trim() === "" || value !== value.trim()) fail(path, "must be non-empty with no outer whitespace");
  if (value.length > max) fail(path, `longer than ${max} characters`);
  if (CONTROL_RE.test(value)) fail(path, "contains control characters");
  return value;
}

function nullableText(value: unknown, path: string, max: number): string | null {
  return value === null ? null : text(value, path, max);
}

function date(value: unknown, path: string): string {
  if (dayNumber(value) === null) fail(path, "must be a calendar date YYYY-MM-DD");
  return value as string;
}

function time(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !TIME_RE.test(value)) fail(path, "must be null or HH:MM (24-hour)");
  return value;
}

function httpUrl(value: unknown, path: string): string | null {
  if (value === null) return null;
  const s = text(value, path, LIMITS.url);
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    fail(path, "must be an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail(path, "must be an http or https URL");
  if (parsed.username || parsed.password) fail(path, "must not carry credentials");
  return s;
}

function seats(value: unknown, path: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > LIMITS.seats) {
    fail(path, `must be null or a whole number from 0 to ${LIMITS.seats}`);
  }
  return value;
}

/** Validate an untrusted snapshot. Returns a fresh, normalized copy; throws ValidationError. */
export function validateSnapshot(input: unknown, now: Date = new Date()): Snapshot {
  const root = record(input, "snapshot", SNAPSHOT_KEYS);
  if (root.version !== 1) fail("version", "must be 1");

  if (typeof root.generatedAt !== "string" || !ISO_UTC_RE.test(root.generatedAt)) {
    fail("generatedAt", "must be an ISO 8601 UTC timestamp");
  }
  const generatedMs = Date.parse(root.generatedAt);
  if (!Number.isFinite(generatedMs)) fail("generatedAt", "is not a real time");
  if (generatedMs > now.getTime() + LIMITS.maxFutureSkewMs) fail("generatedAt", "is in the future");

  const rangeStart = date(root.rangeStart, "rangeStart");
  const rangeEnd = date(root.rangeEnd, "rangeEnd");
  if (dayOfWeek(rangeStart) !== 1) fail("rangeStart", "must be a Monday");
  if (dayOfWeek(rangeEnd) !== 0) fail("rangeEnd", "must be a Sunday");
  const startDay = dayNumber(rangeStart)!;
  const endDay = dayNumber(rangeEnd)!;
  if (endDay < startDay) fail("rangeEnd", "is before rangeStart");
  if (endDay - startDay + 1 > LIMITS.maxRangeDays) fail("rangeEnd", `range is longer than ${LIMITS.maxRangeDays} days`);

  if (!Array.isArray(root.venues)) fail("venues", "must be an array");
  if (root.venues.length > LIMITS.maxVenues) fail("venues", `more than ${LIMITS.maxVenues} venues`);
  const venues: SnapshotVenue[] = [];
  const venueIds = new Set<string>();
  root.venues.forEach((raw, i) => {
    const path = `venues[${i}]`;
    const v = record(raw, path, VENUE_KEYS);
    const venueId = text(v.venueId, `${path}.venueId`, LIMITS.venueId);
    if (!SLUG_RE.test(venueId)) fail(`${path}.venueId`, "must be a lowercase slug (a-z, 0-9, -)");
    if (venueIds.has(venueId)) fail(`${path}.venueId`, `duplicate venue ${venueId}`);
    venueIds.add(venueId);
    venues.push({ venueId, venueName: text(v.venueName, `${path}.venueName`, LIMITS.venueName) });
  });

  if (!Array.isArray(root.events)) fail("events", "must be an array");
  if (root.events.length > LIMITS.maxEvents) fail("events", `more than ${LIMITS.maxEvents} events`);
  const events: SnapshotEvent[] = [];
  const eventKeys = new Set<string>();
  root.events.forEach((raw, i) => {
    const path = `events[${i}]`;
    const e = record(raw, path, EVENT_KEYS);
    const venueId = text(e.venueId, `${path}.venueId`, LIMITS.venueId);
    if (!venueIds.has(venueId)) fail(`${path}.venueId`, `unknown venue ${venueId}`);
    const externalId = text(e.externalId, `${path}.externalId`, LIMITS.externalId);
    const eventDate = date(e.eventDate, `${path}.eventDate`);
    const day = dayNumber(eventDate)!;
    if (day < startDay || day > endDay) fail(`${path}.eventDate`, "is outside rangeStart..rangeEnd");
    const key = `${venueId}\u0000${eventDate}\u0000${externalId}`;
    if (eventKeys.has(key)) fail(`${path}.externalId`, "duplicate event for this venue and date");
    eventKeys.add(key);
    if (typeof e.allDay !== "boolean") fail(`${path}.allDay`, "must be a boolean");
    const startTime = time(e.startTime, `${path}.startTime`);
    const endTime = time(e.endTime, `${path}.endTime`);
    if (e.allDay && (startTime !== null || endTime !== null)) fail(path, "an all-day event has no start or end time");
    if (typeof e.status !== "string" || !(EVENT_STATUSES as readonly string[]).includes(e.status)) {
      fail(`${path}.status`, `must be one of ${EVENT_STATUSES.join(", ")}`);
    }
    const soldSeats = seats(e.soldSeats, `${path}.soldSeats`);
    const totalSeats = seats(e.totalSeats, `${path}.totalSeats`);
    const availableSeats = seats(e.availableSeats, `${path}.availableSeats`);
    if (soldSeats !== null && totalSeats !== null && soldSeats > totalSeats) fail(`${path}.soldSeats`, "is more than totalSeats");
    if (e.capacityExact !== null && typeof e.capacityExact !== "boolean") fail(`${path}.capacityExact`, "must be null or a boolean");
    events.push({
      venueId,
      externalId,
      title: text(e.title, `${path}.title`, LIMITS.title),
      eventDate,
      startTime,
      endTime,
      allDay: e.allDay,
      category: nullableText(e.category, `${path}.category`, LIMITS.category),
      status: e.status as EventStatus,
      url: httpUrl(e.url, `${path}.url`),
      soldSeats,
      totalSeats,
      availableSeats,
      capacityExact: e.capacityExact,
    });
  });

  return { version: 1, generatedAt: root.generatedAt, rangeStart, rangeEnd, venues, events };
}
