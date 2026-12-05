// The write side of the pipeline: collectors -> snapshot -> writer replica -> hub.
//
// A run collects first (network, possibly minutes), then turns each venue's events into snapshot
// rows and validates them venue by venue, then pulls, replaces those venues' rows in one local
// transaction, and pushes. A venue whose fetch or validation fails is left out of the snapshot, so
// its stored rows stay exactly as they were while the other venues update.

import { addDays, mondayOf, todayIn } from "./dates.ts";
import { validateSnapshot, type Snapshot, type SnapshotEvent } from "./snapshot.ts";
import type { ReplaceResult } from "./store.ts";
import type { Writer } from "./writer.ts";
import type { CollectedVenue, CollectResult, DateRange, VenueEvent } from "./collectors/venues.ts";
import { AGENT_VENUE_WEEKS, collectAgentVenue, type AgentRunner, type AgentVenue } from "./collectors/agent-venues.ts";

export const DEFAULT_COLLECT_WEEKS = 12;

export interface RunResult {
  rangeStart: string;
  rangeEnd: string;
  /** Venue ids written this run. */
  written: string[];
  /** Venue ids that failed; their stored rows were not touched. */
  failed: string[];
  events: number;
  /** null on a dry run. */
  changes: ReplaceResult | null;
}

/** Whole Monday-to-Sunday weeks, starting with the current week. */
export function weekRange(today: string, weeks: number): DateRange {
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 56) throw new RangeError("weeks must be 1..56");
  const startDate = mondayOf(today);
  return { startDate, endDate: addDays(startDate, weeks * 7 - 1) };
}

/** Collapse runs of whitespace and control characters so upstream text passes the snapshot's text rule. */
function clean(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
}

function cleanNullable(value: string | null): string | null {
  if (value === null) return null;
  const v = clean(value);
  return v === "" ? null : v;
}

/** One venue's events as snapshot rows: inside the range, cleaned, deduped (last wins), in order. */
export function venueRows(venue: CollectedVenue, range: DateRange): SnapshotEvent[] {
  const rows = new Map<string, SnapshotEvent>();
  for (const e of venue.events) {
    if (e.eventDate < range.startDate || e.eventDate > range.endDate) continue;
    rows.set(`${e.eventDate}\u0000${e.externalId}`, {
      venueId: venue.venueId,
      externalId: e.externalId,
      title: clean(e.title),
      eventDate: e.eventDate,
      startTime: e.allDay ? null : e.startTime,
      endTime: e.allDay ? null : e.endTime,
      allDay: e.allDay,
      category: cleanNullable(e.category),
      status: e.status,
      url: cleanNullable(e.url),
      soldSeats: e.soldSeats,
      totalSeats: e.totalSeats,
      availableSeats: e.availableSeats,
      capacityExact: e.soldSeats === null && e.totalSeats === null && e.availableSeats === null ? null : e.capacityExact,
    });
  }
  return [...rows.values()].sort(
    (a, b) => a.eventDate.localeCompare(b.eventDate) || (a.startTime ?? "").localeCompare(b.startTime ?? "") || a.externalId.localeCompare(b.externalId),
  );
}

/**
 * Build one validated snapshot from the collected venues. Each venue is validated on its own first;
 * a venue that does not validate is dropped into `failed` instead of failing the whole run.
 */
export function buildSnapshot(
  collected: CollectedVenue[],
  range: DateRange,
  now: Date,
  log: (line: string) => void = () => {},
): { snapshot: Snapshot | null; failed: string[] } {
  const generatedAt = now.toISOString();
  const base = { version: 1 as const, generatedAt, rangeStart: range.startDate, rangeEnd: range.endDate };
  const good: Snapshot[] = [];
  const failed: string[] = [];
  for (const venue of collected) {
    try {
      good.push(validateSnapshot({ ...base, venues: [{ venueId: venue.venueId, venueName: clean(venue.venueName) }], events: venueRows(venue, range) }, now));
    } catch (error) {
      failed.push(venue.venueId);
      log(`${venue.venueId}: snapshot rejected (stored events kept): ${(error as Error).message}`);
    }
  }
  if (good.length === 0) return { snapshot: null, failed };
  const snapshot = validateSnapshot({ ...base, venues: good.flatMap((s) => s.venues), events: good.flatMap((s) => s.events) }, now);
  return { snapshot, failed };
}

function describe(e: SnapshotEvent): string {
  const when = e.allDay ? `${e.eventDate} (all day)` : `${e.eventDate} ${e.startTime ?? "TBA"}${e.endTime ? `-${e.endTime}` : ""}`;
  const seats =
    e.soldSeats !== null || e.availableSeats !== null
      ? `  seats ${e.availableSeats ?? "?"} left / ${e.soldSeats ?? "?"} sold / ${e.totalSeats ?? "?"}${e.capacityExact ? "" : " est"}`
      : "";
  return `  [${e.venueId}] ${when}  ${e.title}${e.status !== "scheduled" ? ` [${e.status}]` : ""}${seats}`;
}

async function step<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw new Error(`${what} failed: ${(error as Error).message}`);
  }
}

/** Validate, then (unless dry) pull, replace and push. Shared by both run kinds. */
async function write(args: {
  collected: CollectedVenue[];
  failed: string[];
  range: DateRange;
  writer: Writer | null;
  pulled: boolean;
  now: Date;
  log: (line: string) => void;
}): Promise<RunResult> {
  const { range, log } = args;
  const built = buildSnapshot(args.collected, range, args.now, log);
  const failed = [...args.failed, ...built.failed];
  const result: RunResult = { rangeStart: range.startDate, rangeEnd: range.endDate, written: [], failed, events: 0, changes: null };
  if (!built.snapshot) {
    throw new Error(`no venue produced a usable snapshot (failed: ${failed.join(", ") || "none collected"}); nothing written`);
  }
  const snapshot = built.snapshot;
  result.written = snapshot.venues.map((v) => v.venueId);
  result.events = snapshot.events.length;

  if (!args.writer) {
    log(`[dry-run] would replace ${snapshot.venues.length} venue(s), ${snapshot.events.length} event(s) on ${range.startDate}..${range.endDate} (no writes)`);
    for (const e of snapshot.events) log(describe(e));
    return result;
  }

  const writer = args.writer;
  if (!args.pulled) await step("pull from the sync hub", () => writer.pull());
  const changes = await step("local replace", () => writer.replace(snapshot));
  log(`replaced ${snapshot.venues.length} venue(s) locally: ${changes.inserted} inserted, ${changes.updated} updated, ${changes.deleted} deleted`);
  // A failed push leaves the change in the local replica; the next run pulls, rewrites and pushes it.
  await step("push to the sync hub", () => writer.push());
  log("pushed to the sync hub");
  result.changes = changes;
  return result;
}

/** `collect`: the calendar-API venues over the next `weeks` weeks. writer null = dry run. */
export async function runCollect(args: {
  collect: (range: DateRange) => Promise<CollectResult>;
  writer: Writer | null;
  weeks?: number;
  now?: Date;
  log?: (line: string) => void;
}): Promise<RunResult> {
  const now = args.now ?? new Date();
  const log = args.log ?? (() => {});
  const range = weekRange(todayIn(undefined, now), args.weeks ?? DEFAULT_COLLECT_WEEKS);
  const collected = await args.collect(range);
  return write({ collected: collected.venues, failed: collected.failed, range, writer: args.writer, pulled: false, now, log });
}

function toVenueEvent(e: SnapshotEvent): VenueEvent {
  return { ...e, capacityExact: e.capacityExact ?? false };
}

/**
 * `agent-venues`: one agent run per venue over the next AGENT_VENUE_WEEKS weeks. Each venue's known
 * events come from the writer's own replica (pulled first). dryRun writes nothing but still reads
 * known events when a writer is given; writer null = no known events.
 */
export async function runAgentVenues(args: {
  venues: readonly AgentVenue[];
  runAgent: AgentRunner;
  writer: Writer | null;
  crawlServer?: string;
  dryRun?: boolean;
  now?: Date;
  log?: (line: string) => void;
}): Promise<RunResult> {
  const now = args.now ?? new Date();
  const log = args.log ?? (() => {});
  const today = todayIn(undefined, now);
  const range = weekRange(today, AGENT_VENUE_WEEKS);
  const writer = args.writer;
  if (writer) await step("pull from the sync hub", () => writer.pull());

  const collected: CollectedVenue[] = [];
  const failed: string[] = [];
  for (const venue of args.venues) {
    try {
      const stored = writer ? (await writer.stored(venue.venueId, range.startDate, range.endDate)).map(toVenueEvent) : [];
      const run = await collectAgentVenue({
        venue,
        windowStart: range.startDate,
        windowEnd: range.endDate,
        today,
        stored,
        runAgent: args.runAgent,
        crawlServer: args.crawlServer,
        log,
      });
      collected.push({ venueId: venue.venueId, venueName: venue.venueName, events: run.events });
    } catch (error) {
      failed.push(venue.venueId);
      log(`${venue.venueId} failed (stored events kept): ${(error as Error).message}`);
    }
  }
  return write({ collected, failed, range, writer: args.dryRun ? null : writer, pulled: true, now, log });
}
