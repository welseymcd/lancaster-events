import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "@tursodatabase/sync";
import { migrate, readableSchema, SCHEMA_VERSION, SchemaError, schemaVersion, type SqlDb } from "../src/schema.ts";
import { validateSnapshot } from "../src/snapshot.ts";
import { eventsBetween, meta, replaceVenues, storedVenueEvents, venues } from "../src/store.ts";
import { event, NOW, snapshot, tempDir } from "./fixtures.ts";

// A local-only database (no url) has the same API as a sync replica.
async function withDb(fn: (db: SqlDb) => Promise<void>): Promise<void> {
  const { dir, cleanup } = tempDir();
  const db = await connect({ path: join(dir, "test.db") });
  try {
    await fn(db);
  } finally {
    await db.close();
    cleanup();
  }
}

const count = async (db: SqlDb, table: string) => ((await db.all(`SELECT count(*) AS n FROM ${table}`)) as { n: number }[])[0]!.n;

test("schema: empty database reads as version 0, migrate is idempotent, newer schemas are refused", async () => {
  await withDb(async (db) => {
    assert.equal(await schemaVersion(db), 0);
    assert.equal(await readableSchema(db), 0);
    assert.equal(await migrate(db), SCHEMA_VERSION);
    assert.equal(await migrate(db), SCHEMA_VERSION);
    assert.equal(await readableSchema(db), SCHEMA_VERSION);
    await db.run("UPDATE schema_info SET version = ?", [SCHEMA_VERSION + 1]);
    await assert.rejects(readableSchema(db), SchemaError);
    await assert.rejects(migrate(db), SchemaError);
  });
});

test("replaceVenues stores venues, events and meta", async () => {
  await withDb(async (db) => {
    await migrate(db);
    assert.equal(await meta(db), null);
    const r = await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    assert.deepEqual(r, { venueCount: 2, eventCount: 4, inserted: 6, updated: 0, deleted: 0 });
    assert.deepEqual((await venues(db)).map((v) => v.venueId), ["american-music-theatre", "classics-soccer-park"]);
    assert.deepEqual(await meta(db), { generatedAt: "2026-12-05T14:00:00.000Z", rangeStart: "2026-11-02", rangeEnd: "2027-11-28", eventCount: 4 });
  });
});

test("the same snapshot twice changes nothing and never duplicates rows", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    const again = await replaceVenues(db, validateSnapshot(snapshot({ generatedAt: "2026-12-05T14:30:00.000Z" }), NOW));
    assert.deepEqual([again.inserted, again.updated, again.deleted], [0, 0, 0]);
    assert.equal(await count(db, "events"), 4);
    assert.equal(await count(db, "venues"), 2);
    assert.equal((await meta(db))?.generatedAt, "2026-12-05T14:30:00.000Z");
  });
});

test("replaceVenues applies a diff to the snapshot's venues and leaves the others alone", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    // Classics Soccer Park is missing from this run (say its fetch failed): its rows must survive.
    const next = snapshot({
      generatedAt: "2026-12-05T14:30:00.000Z",
      venues: [
        { venueId: "american-music-theatre", venueName: "AMT" },
        { venueId: "spooky-nook-sports", venueName: "Spooky Nook Sports" },
      ],
      events: [
        event({ status: "cancelled" }),
        event({ externalId: "show-2", startTime: "19:30" }),
        event({ venueId: "spooky-nook-sports", externalId: "nawe", title: "NAWE Battle of the Nook", startTime: "08:00" }),
      ],
    });
    const r = await replaceVenues(db, validateSnapshot(next, NOW));
    // inserted: spooky venue + nawe; updated: AMT renamed + show-1 cancelled; deleted: show-3.
    assert.deepEqual([r.inserted, r.updated, r.deleted], [2, 2, 1]);
    assert.deepEqual(await venues(db), [
      { venueId: "american-music-theatre", venueName: "AMT" },
      { venueId: "classics-soccer-park", venueName: "Classics Soccer Park" },
      { venueId: "spooky-nook-sports", venueName: "Spooky Nook Sports" },
    ]);
    const all = await eventsBetween(db, "2026-01-01", "2027-12-31");
    assert.deepEqual(all.map((e) => [e.title, e.start, e.status]), [
      ["PA Classics Winter College Showcase", null, "scheduled"],
      ["NAWE Battle of the Nook", "08:00", "scheduled"],
      ["The 2026 Christmas Show", "15:00", "cancelled"],
      ["The 2026 Christmas Show", "19:30", "scheduled"],
    ]);
    assert.equal((await meta(db))?.eventCount, 4, "meta counts every stored event, not just this run's");
  });
});

test("replaceVenues only touches days inside the snapshot's range", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    // A later run for AMT covering 2026-12-14..2026-12-27 with no events: only show-3 (12-20) goes.
    const later = snapshot({
      generatedAt: "2026-12-05T14:30:00.000Z",
      rangeStart: "2026-12-14",
      rangeEnd: "2026-12-27",
      venues: [{ venueId: "american-music-theatre", venueName: "American Music Theatre" }],
      events: [],
    });
    const r = await replaceVenues(db, validateSnapshot(later, NOW));
    assert.deepEqual([r.inserted, r.updated, r.deleted], [0, 0, 1]);
    assert.equal(await count(db, "events"), 3);
  });
});

test("storedVenueEvents reads one venue's rows back in collector shape", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    const stored = await storedVenueEvents(db, "american-music-theatre", "2026-12-01", "2026-12-10");
    assert.deepEqual(stored.map((e) => [e.externalId, e.startTime, e.category]), [
      ["show-1", "15:00", "stage-show"],
      ["show-2", "19:30", "stage-show"],
    ]);
    assert.deepEqual(stored[0], event({ soldSeats: 1137, totalSeats: 1154, availableSeats: 17, capacityExact: true }));
  });
});

test("a failure inside the replace transaction leaves the previous snapshot intact", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    // Bypass validation to force a primary-key violation part way through the writes.
    const broken = snapshot({ generatedAt: "2026-12-05T14:30:00.000Z", events: [event({ externalId: "new" }), event({ externalId: "new" })] });
    await assert.rejects(replaceVenues(db, broken), /UNIQUE/);
    assert.equal(await count(db, "events"), 4);
    assert.equal(await count(db, "venues"), 2);
    assert.equal((await meta(db))?.generatedAt, "2026-12-05T14:00:00.000Z");
  });
});

test("eventsBetween is inclusive, ordered, and carries only what the page needs", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    const sat = await eventsBetween(db, "2026-12-05", "2026-12-05");
    assert.deepEqual(
      sat.map((e) => [e.allDay, e.start, e.title]),
      [
        [true, null, "PA Classics Winter College Showcase"],
        [false, "15:00", "The 2026 Christmas Show"],
        [false, "19:30", "The 2026 Christmas Show"],
      ],
    );
    assert.deepEqual(Object.keys(sat[1]!).sort(), [
      "allDay", "availableSeats", "capacityExact", "date", "end", "soldSeats", "start", "status", "title", "totalSeats", "url", "venueId",
    ]);
    assert.deepEqual(
      [sat[1]!.soldSeats, sat[1]!.totalSeats, sat[1]!.availableSeats, sat[1]!.capacityExact],
      [1137, 1154, 17, true],
    );
    assert.deepEqual([sat[0]!.soldSeats, sat[0]!.totalSeats, sat[0]!.availableSeats, sat[0]!.capacityExact], [null, null, null, null]);
    assert.equal((await eventsBetween(db, "2026-12-06", "2026-12-19")).length, 0);
    assert.equal((await eventsBetween(db, "2026-12-06", "2026-12-20")).length, 1);
    assert.equal((await eventsBetween(db, "2026-12-05", "2026-12-20")).length, 4);
  });
});

test("migration 1 -> 2 keeps every v1 row, adds null seat columns, and the next replace fills them", async () => {
  await withDb(async (db) => {
    // A real v1 database: the v1 tables and v1-shaped rows, written without the seat columns.
    assert.equal(await migrate(db, 1), 1);
    await db.run(
      `INSERT INTO venues (venue_id, venue_name) VALUES ('american-music-theatre', 'American Music Theatre')`,
    );
    for (const [id, time] of [["show-1", "15:00"], ["show-2", "19:30"]]) {
      await db.run(
        `INSERT INTO events (venue_id, event_date, external_id, title, start_time, end_time, all_day, category, status, url)
         VALUES ('american-music-theatre', '2026-12-05', ?, 'The 2026 Christmas Show', ?, NULL, 0, 'stage-show', 'scheduled', NULL)`,
        [id, time],
      );
    }
    // A reader on a v1 replica (new code, hub not migrated yet) reads null seats, not an error.
    const v1 = await eventsBetween(db, "2026-12-05", "2026-12-05", 1);
    assert.deepEqual(v1.map((e) => [e.start, e.soldSeats, e.capacityExact]), [["15:00", null, null], ["19:30", null, null]]);
    await assert.rejects(eventsBetween(db, "2026-12-05", "2026-12-05"), /sold_seats/);

    assert.equal(await migrate(db), 2);
    assert.equal(await schemaVersion(db), 2);
    assert.equal(await count(db, "events"), 2, "no row lost or duplicated by the migration");
    const migrated = await eventsBetween(db, "2026-12-05", "2026-12-05");
    assert.deepEqual(migrated.map((e) => [e.start, e.soldSeats, e.totalSeats]), [["15:00", null, null], ["19:30", null, null]]);

    // The writer's next replace fills seats on the old rows and touches only what changed.
    const r = await replaceVenues(db, validateSnapshot(snapshot({
      venues: [{ venueId: "american-music-theatre", venueName: "American Music Theatre" }],
      events: [
        event({ url: null, soldSeats: 1137, totalSeats: 1154, availableSeats: 17, capacityExact: true }),
        event({ externalId: "show-2", startTime: "19:30", url: null }),
      ],
    }), NOW));
    assert.deepEqual([r.inserted, r.updated, r.deleted], [0, 1, 0]);
    const filled = await eventsBetween(db, "2026-12-05", "2026-12-05");
    assert.deepEqual(filled.map((e) => [e.start, e.soldSeats, e.totalSeats, e.availableSeats, e.capacityExact]), [
      ["15:00", 1137, 1154, 17, true],
      ["19:30", null, null, null, null],
    ]);
    assert.equal(await migrate(db), 2, "idempotent");
  });
});

test("replaceVenues updates an event whose only change is its seat counts", async () => {
  await withDb(async (db) => {
    await migrate(db);
    await replaceVenues(db, validateSnapshot(snapshot(), NOW));
    const base = snapshot();
    const next = { ...base, events: base.events.map((e, i) => (i === 0 ? { ...e, soldSeats: 1140, availableSeats: 14 } : e)) };
    const r = await replaceVenues(db, validateSnapshot(next, NOW));
    assert.deepEqual([r.inserted, r.updated, r.deleted], [0, 1, 0]);
    assert.equal((await eventsBetween(db, "2026-12-05", "2026-12-05"))[1]!.soldSeats, 1140);
  });
});
