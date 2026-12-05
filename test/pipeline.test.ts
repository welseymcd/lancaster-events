import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "@tursodatabase/sync";
import type { AgentEvent, AgentVenue } from "../src/collectors/agent-venues.ts";
import type { CollectedVenue, VenueEvent } from "../src/collectors/venues.ts";
import { buildSnapshot, runAgentVenues, runCollect, weekRange } from "../src/pipeline.ts";
import { migrate, type SqlDb } from "../src/schema.ts";
import { eventsBetween, replaceVenues, storedVenueEvents, venues } from "../src/store.ts";
import type { Writer } from "../src/writer.ts";
import { NOW, tempDir } from "./fixtures.ts";

function show(over: Partial<VenueEvent> = {}): VenueEvent {
  return {
    externalId: "show-1",
    title: "The 2026 Christmas Show",
    eventDate: "2026-12-05",
    startTime: "15:00",
    endTime: null,
    allDay: false,
    category: "stage-show",
    status: "scheduled",
    url: "https://amtshows.com/show/christmas/",
    totalSeats: 1154,
    availableSeats: 17,
    soldSeats: 1137,
    capacityExact: true,
    ...over,
  };
}

const AMT = (events: VenueEvent[]): CollectedVenue => ({ venueId: "american-music-theatre", venueName: "American Music Theatre", events });
const MW = (events: VenueEvent[]): CollectedVenue => ({ venueId: "magic-and-wonder", venueName: "Magic & Wonder Dinner Theater", events });

/** A Writer over a local database: pull and push are counted, not sent anywhere. */
function localWriter(db: SqlDb): Writer & { pulls: number; pushes: number } {
  const w = {
    pulls: 0,
    pushes: 0,
    pull: async () => void w.pulls++,
    push: async () => void w.pushes++,
    replace: async (s: Parameters<Writer["replace"]>[0]) => {
      await migrate(db);
      return replaceVenues(db, s);
    },
    stored: async (venueId: string, from: string, to: string) => {
      await migrate(db);
      return storedVenueEvents(db, venueId, from, to);
    },
  };
  return w;
}

async function withDb(fn: (db: SqlDb) => Promise<void>): Promise<void> {
  const { dir, cleanup } = tempDir();
  const db = await connect({ path: join(dir, "writer.db") });
  try {
    await fn(db);
  } finally {
    await db.close();
    cleanup();
  }
}

test("weekRange covers whole weeks from this week's Monday", () => {
  assert.deepEqual(weekRange("2026-12-05", 1), { startDate: "2026-11-30", endDate: "2026-12-06" });
  assert.deepEqual(weekRange("2026-11-30", 12), { startDate: "2026-11-30", endDate: "2027-02-21" });
  assert.throws(() => weekRange("2026-12-05", 0), RangeError);
});

test("buildSnapshot cleans text, clips to the range, dedupes, and drops only the venue that fails validation", () => {
  const range = weekRange("2026-12-05", 1);
  const logs: string[] = [];
  const { snapshot, failed } = buildSnapshot(
    [
      AMT([
        show({ title: "  The 2026\n Christmas   Show " }),
        show({ title: "Duplicate keeps the last" }),
        show({ externalId: "later", eventDate: "2027-01-10" }),
      ]),
      MW([show({ externalId: "bad", title: "x".repeat(400) })]),
    ],
    range,
    NOW,
    (l) => logs.push(l),
  );
  assert.deepEqual(failed, ["magic-and-wonder"]);
  assert.match(logs.join("\n"), /magic-and-wonder: snapshot rejected \(stored events kept\): .*longer than 300/);
  assert.deepEqual(snapshot!.venues.map((v) => v.venueId), ["american-music-theatre"]);
  assert.deepEqual(snapshot!.events.map((e) => e.title), ["Duplicate keeps the last"]);
  assert.equal(snapshot!.events[0]!.capacityExact, true);
});

test("collect: a failed venue keeps its stored rows while the others update, then one push", async () => {
  await withDb(async (db) => {
    const writer = localWriter(db);
    // First run: both venues.
    await runCollect({ collect: async () => ({ venues: [AMT([show()]), MW([show({ externalId: "mw-1", title: "Magic & Wonder", soldSeats: null, availableSeats: 40, totalSeats: 260, capacityExact: false })])], failed: [] }), writer, now: NOW });
    // Second run: Magic & Wonder's fetch failed; AMT sold more seats.
    const result = await runCollect({
      collect: async () => ({ venues: [AMT([show({ soldSeats: 1150, availableSeats: 4 })])], failed: ["magic-and-wonder"] }),
      writer,
      now: NOW,
    });
    assert.deepEqual(result.written, ["american-music-theatre"]);
    assert.deepEqual(result.failed, ["magic-and-wonder"]);
    assert.deepEqual([result.changes!.inserted, result.changes!.updated, result.changes!.deleted], [0, 1, 0]);
    assert.deepEqual([writer.pulls, writer.pushes], [2, 2]);
    const all = await eventsBetween(db, "2026-11-30", "2026-12-06");
    assert.deepEqual(all.map((e) => [e.venueId, e.soldSeats]), [["magic-and-wonder", null], ["american-music-theatre", 1150]]);
    assert.equal((await venues(db)).length, 2);
  });
});

test("collect --dry-run writes nothing and prints the events", async () => {
  const logs: string[] = [];
  const result = await runCollect({ collect: async () => ({ venues: [AMT([show()])], failed: [] }), writer: null, now: NOW, log: (l) => logs.push(l) });
  assert.equal(result.changes, null);
  assert.equal(result.events, 1);
  assert.match(logs.join("\n"), /\[dry-run\] would replace 1 venue\(s\), 1 event\(s\)/);
  assert.match(logs.join("\n"), /\[american-music-theatre\] 2026-12-05 15:00  The 2026 Christmas Show  seats 17 left \/ 1137 sold \/ 1154/);
});

test("collect refuses to write when every venue failed", async () => {
  await withDb(async (db) => {
    const writer = localWriter(db);
    await assert.rejects(runCollect({ collect: async () => ({ venues: [], failed: ["a", "b"] }), writer, now: NOW }), /no venue produced a usable snapshot \(failed: a, b\)/);
    assert.deepEqual([writer.pulls, writer.pushes], [0, 0]);
  });
});

test("agent-venues: known events come from the writer replica; a failed venue is isolated", async () => {
  await withDb(async (db) => {
    const writer = localWriter(db);
    const venue = (venueId: string, venueName: string): AgentVenue => ({
      venueId,
      venueName,
      address: "1 Example St, Lancaster, PA",
      sourceUrl: "https://example.test/",
      timeZone: "America/New_York",
      guide: "Search organizers' sites.",
    });
    const hall = venue("example-hall", "Example Hall");
    const broken = venue("broken-hall", "Broken Hall");
    const expo = (title: string, startDate: string): AgentEvent => ({
      title, startDate, endDate: startDate, startTime: "", endTime: "", category: "expo", status: "scheduled",
      sourceUrl: "https://example.test/expo", evidence: "",
    });
    const prompts: string[] = [];
    const runAgent = async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.includes("Broken Hall")) return { events: [], crawlCalls: 0, violations: [] };
      return { events: [expo("Spring Expo", "2027-03-06")], crawlCalls: 3, violations: [] };
    };
    const first = await runAgentVenues({ venues: [hall], runAgent, writer, now: NOW });
    assert.equal(first.events, 1);
    const second = await runAgentVenues({ venues: [hall, broken], runAgent, writer, now: NOW, log: () => {} });
    assert.deepEqual(second.failed, ["broken-hall"]);
    assert.match(prompts[1]!, /Previously known events \(JSON\): \[\{"title":"Spring Expo","startDate":"2027-03-06"/);
    assert.deepEqual((await eventsBetween(db, "2027-03-01", "2027-03-31")).map((e) => [e.venueId, e.title, e.allDay]), [["example-hall", "Spring Expo", true]]);
    assert.equal(second.rangeStart, "2026-11-30");
    assert.equal(second.rangeEnd, "2027-11-28");
  });
});

test("agent-venues --dry-run reads known events but writes nothing", async () => {
  await withDb(async (db) => {
    const writer = localWriter(db);
    const hall: AgentVenue = {
      venueId: "example-hall", venueName: "Example Hall", address: "1 Example St", sourceUrl: "https://example.test/", timeZone: "America/New_York", guide: "",
    };
    const result = await runAgentVenues({
      venues: [hall],
      runAgent: async () => ({ events: [], crawlCalls: 1, violations: [] }),
      writer,
      dryRun: true,
      now: NOW,
    });
    assert.equal(result.changes, null);
    assert.deepEqual([writer.pulls, writer.pushes], [1, 0]);
  });
});
