// Reads and writes on an events replica (a @tursodatabase/sync database).
// The writer replaces each collected venue's events in ONE local transaction, changing only rows
// that differ, so an unchanged run pushes almost nothing and two runs never duplicate a row.

import type { EventStatus, Snapshot, SnapshotEvent } from "./snapshot.ts";
import { SCHEMA_VERSION, type SqlDb } from "./schema.ts";

export interface StoredVenue {
  venueId: string;
  venueName: string;
}

/** What the page needs about one event: no ids or categories. Seat counts are null when unknown. */
export interface CalendarEvent {
  venueId: string;
  title: string;
  date: string;
  start: string | null;
  end: string | null;
  allDay: boolean;
  status: EventStatus;
  url: string | null;
  soldSeats: number | null;
  totalSeats: number | null;
  availableSeats: number | null;
  capacityExact: boolean | null;
}

export interface SnapshotMeta {
  generatedAt: string;
  rangeStart: string;
  rangeEnd: string;
  eventCount: number;
}

export interface ReplaceResult {
  venueCount: number;
  eventCount: number;
  inserted: number;
  updated: number;
  deleted: number;
}

interface EventRow {
  venue_id: string;
  event_date: string;
  external_id: string;
  title: string;
  start_time: string | null;
  end_time: string | null;
  all_day: number;
  category: string | null;
  status: EventStatus;
  url: string | null;
  sold_seats: number | null;
  total_seats: number | null;
  available_seats: number | null;
  capacity_exact: number | null;
}

const bit = (b: boolean | null) => (b === null ? null : b ? 1 : 0);

const key = (venueId: string, date: string, externalId: string) => `${venueId}\u0000${date}\u0000${externalId}`;

function eventValues(e: SnapshotEvent): (string | number | null)[] {
  return [
    e.title, e.startTime, e.endTime, e.allDay ? 1 : 0, e.category, e.status, e.url,
    e.soldSeats, e.totalSeats, e.availableSeats, bit(e.capacityExact),
  ];
}

function rowValues(r: EventRow): (string | number | null)[] {
  return [
    r.title, r.start_time, r.end_time, r.all_day, r.category, r.status, r.url,
    r.sold_seats, r.total_seats, r.available_seats, r.capacity_exact,
  ];
}

const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Writer: make the replica hold exactly the snapshot's events for each of the snapshot's venues on
 * rangeStart..rangeEnd, in one transaction. Venues not in the snapshot (say, one whose fetch failed
 * this run) and days outside the range keep their rows, so a broken venue never empties itself and
 * past days stay on the calendar. Venues are upserted, never deleted. Takes a snapshot that already
 * passed validateSnapshot, on a replica already migrated to SCHEMA_VERSION. On any error the
 * transaction rolls back and nothing changes.
 */
export async function replaceVenues(db: SqlDb, snapshot: Snapshot): Promise<ReplaceResult> {
  const result: ReplaceResult = { venueCount: snapshot.venues.length, eventCount: snapshot.events.length, inserted: 0, updated: 0, deleted: 0 };
  const venueIds = new Set(snapshot.venues.map((v) => v.venueId));
  await db.transactionAsync(async (tx) => {
    // Venues.
    const oldVenues = new Map(
      ((await tx.all("SELECT venue_id, venue_name FROM venues")) as { venue_id: string; venue_name: string }[]).map((r) => [r.venue_id, r.venue_name]),
    );
    for (const v of snapshot.venues) {
      const old = oldVenues.get(v.venueId);
      if (old === undefined) {
        await tx.run("INSERT INTO venues (venue_id, venue_name) VALUES (?, ?)", [v.venueId, v.venueName]);
        result.inserted++;
      } else if (old !== v.venueName) {
        await tx.run("UPDATE venues SET venue_name = ? WHERE venue_id = ?", [v.venueName, v.venueId]);
        result.updated++;
      }
    }

    // Events: only this snapshot's venues, only inside its range.
    const oldEvents = new Map(
      ((await tx.all(
        `SELECT venue_id, event_date, external_id, title, start_time, end_time, all_day, category, status, url,
                sold_seats, total_seats, available_seats, capacity_exact
           FROM events WHERE event_date >= ? AND event_date <= ?`,
        [snapshot.rangeStart, snapshot.rangeEnd],
      )) as EventRow[])
        .filter((r) => venueIds.has(r.venue_id))
        .map((r) => [key(r.venue_id, r.event_date, r.external_id), r]),
    );
    const seen = new Set<string>();
    for (const e of snapshot.events) {
      const k = key(e.venueId, e.eventDate, e.externalId);
      seen.add(k);
      const old = oldEvents.get(k);
      const values = eventValues(e);
      if (!old) {
        await tx.run(
          `INSERT INTO events (venue_id, event_date, external_id, title, start_time, end_time, all_day, category, status, url,
                              sold_seats, total_seats, available_seats, capacity_exact)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [e.venueId, e.eventDate, e.externalId, ...values],
        );
        result.inserted++;
      } else if (!same(rowValues(old), values)) {
        await tx.run(
          `UPDATE events SET title = ?, start_time = ?, end_time = ?, all_day = ?, category = ?, status = ?, url = ?,
                  sold_seats = ?, total_seats = ?, available_seats = ?, capacity_exact = ?
           WHERE venue_id = ? AND event_date = ? AND external_id = ?`,
          [...values, e.venueId, e.eventDate, e.externalId],
        );
        result.updated++;
      }
    }
    for (const [k, r] of oldEvents) {
      if (seen.has(k)) continue;
      await tx.run("DELETE FROM events WHERE venue_id = ? AND event_date = ? AND external_id = ?", [r.venue_id, r.event_date, r.external_id]);
      result.deleted++;
    }

    const total = ((await tx.all("SELECT COUNT(*) AS n FROM events")) as { n: number }[])[0]?.n ?? 0;
    await tx.run(
      `INSERT INTO meta (id, generated_at, range_start, range_end, event_count) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET generated_at = excluded.generated_at, range_start = excluded.range_start,
         range_end = excluded.range_end, event_count = excluded.event_count`,
      [snapshot.generatedAt, snapshot.rangeStart, snapshot.rangeEnd, total],
    );
  })();
  return result;
}

/** Writer: one venue's stored events on from..to, as the collectors report them (agent runs read these back). */
export async function storedVenueEvents(db: SqlDb, venueId: string, from: string, to: string): Promise<SnapshotEvent[]> {
  const rows = (await db.all(
    `SELECT venue_id, event_date, external_id, title, start_time, end_time, all_day, category, status, url,
            sold_seats, total_seats, available_seats, capacity_exact
       FROM events WHERE venue_id = ? AND event_date >= ? AND event_date <= ?
      ORDER BY event_date, start_time, external_id`,
    [venueId, from, to],
  )) as EventRow[];
  return rows.map((r) => ({
    venueId: r.venue_id,
    externalId: r.external_id,
    title: r.title,
    eventDate: r.event_date,
    startTime: r.start_time,
    endTime: r.end_time,
    allDay: r.all_day === 1,
    category: r.category,
    status: r.status,
    url: r.url,
    soldSeats: r.sold_seats,
    totalSeats: r.total_seats,
    availableSeats: r.available_seats,
    capacityExact: r.capacity_exact === null ? null : r.capacity_exact === 1,
  }));
}

/**
 * Events on from..to inclusive (both YYYY-MM-DD), in calendar order. `schema` is the replica's
 * version: a reader still on a v1 replica (the writer has not migrated the hub yet) gets null seats.
 */
export async function eventsBetween(db: SqlDb, from: string, to: string, schema: number = SCHEMA_VERSION): Promise<CalendarEvent[]> {
  const seatColumns = schema >= 2
    ? "sold_seats, total_seats, available_seats, capacity_exact"
    : "NULL AS sold_seats, NULL AS total_seats, NULL AS available_seats, NULL AS capacity_exact";
  const rows = (await db.all(
    `SELECT venue_id, event_date, title, start_time, end_time, all_day, status, url, ${seatColumns}
       FROM events
      WHERE event_date >= ? AND event_date <= ?
      ORDER BY event_date, all_day DESC, start_time, title, venue_id, external_id`,
    [from, to],
  )) as EventRow[];
  return rows.map((r) => ({
    venueId: r.venue_id,
    title: r.title,
    date: r.event_date,
    start: r.start_time,
    end: r.end_time,
    allDay: r.all_day === 1,
    status: r.status,
    url: r.url,
    soldSeats: r.sold_seats,
    totalSeats: r.total_seats,
    availableSeats: r.available_seats,
    capacityExact: r.capacity_exact === null ? null : r.capacity_exact === 1,
  }));
}

export async function venues(db: SqlDb): Promise<StoredVenue[]> {
  const rows = (await db.all("SELECT venue_id, venue_name FROM venues ORDER BY venue_name, venue_id")) as {
    venue_id: string;
    venue_name: string;
  }[];
  return rows.map((r) => ({ venueId: r.venue_id, venueName: r.venue_name }));
}

export async function meta(db: SqlDb): Promise<SnapshotMeta | null> {
  const rows = (await db.all("SELECT generated_at, range_start, range_end, event_count FROM meta WHERE id = 1")) as {
    generated_at: string;
    range_start: string;
    range_end: string;
    event_count: number;
  }[];
  const row = rows[0];
  return row
    ? { generatedAt: row.generated_at, rangeStart: row.range_start, rangeEnd: row.range_end, eventCount: row.event_count }
    : null;
}
