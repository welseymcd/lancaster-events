import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Snapshot, SnapshotEvent } from "../src/snapshot.ts";

export const NOW = new Date("2026-12-05T15:00:00.000Z");

export function event(overrides: Partial<SnapshotEvent> = {}): SnapshotEvent {
  return {
    venueId: "american-music-theatre",
    externalId: "show-1",
    title: "The 2026 Christmas Show",
    eventDate: "2026-12-05",
    startTime: "15:00",
    endTime: null,
    allDay: false,
    category: "stage-show",
    status: "scheduled",
    url: "https://amtshows.com/show/christmas/",
    soldSeats: null,
    totalSeats: null,
    availableSeats: null,
    capacityExact: null,
    ...overrides,
  };
}

export function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    version: 1,
    generatedAt: "2026-12-05T14:00:00.000Z",
    rangeStart: "2026-11-02",
    rangeEnd: "2027-11-28",
    venues: [
      { venueId: "american-music-theatre", venueName: "American Music Theatre" },
      { venueId: "classics-soccer-park", venueName: "Classics Soccer Park" },
    ],
    events: [
      event({ soldSeats: 1137, totalSeats: 1154, availableSeats: 17, capacityExact: true }),
      event({ externalId: "show-2", startTime: "19:30" }),
      event({
        venueId: "classics-soccer-park",
        externalId: "showcase-sat",
        title: "PA Classics Winter College Showcase",
        startTime: null,
        allDay: true,
        category: "sports",
        url: null,
      }),
      event({ externalId: "show-3", eventDate: "2026-12-20", startTime: "10:30" }),
    ],
    ...overrides,
  };
}

export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "events-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
