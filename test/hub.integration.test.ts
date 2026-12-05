// Real Turso sync hub, real replicas, real proxy. Runs only when TURSODB names the pinned
// `tursodb` binary (just test-hub); skipped otherwise, so `just check` stays offline.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connect } from "@tursodatabase/sync";
import { createSyncProxy } from "../src/proxy.ts";
import { ReplicaReader } from "../src/reader.ts";
import { migrate, SCHEMA_VERSION } from "../src/schema.ts";
import { validateSnapshot } from "../src/snapshot.ts";
import { openWriter } from "../src/writer.ts";
import { event, NOW, snapshot, tempDir } from "./fixtures.ts";

const TURSODB = process.env.TURSODB;
const TOKEN = "hub-test-sync-token-0123456789abcdef01";
const skip = TURSODB ? false : "set TURSODB to the tursodb binary to run";

let hub: ChildProcess;
let proxy: Server;
let proxyUrl: string;
let hubUrl: string;
let dir: string;
let cleanup: () => void;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

async function startHub(dbPath: string): Promise<{ proc: ChildProcess; url: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(TURSODB!, [dbPath, "--sync-server", `127.0.0.1:${port}`], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    const up = await fetch(`${url}/pull-updates`, { method: "OPTIONS" }).then(() => true, () => false);
    if (up) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const stop = async () => {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r));
  };
  return { proc, url, stop };
}

let stopHub: () => Promise<void>;

before(async () => {
  if (!TURSODB) return;
  ({ dir, cleanup } = tempDir());
  const started = await startHub(join(dir, "hub.db"));
  hub = started.proc;
  hubUrl = started.url;
  stopHub = started.stop;
  proxy = createServer(createSyncProxy({ token: TOKEN, hubUrl, log: () => {} }));
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

after(async () => {
  if (!TURSODB) return;
  await new Promise((r) => proxy.close(r));
  await stopHub();
  cleanup();
});

test("writer pushes through the proxy, reader pulls from the hub, re-runs never duplicate", { skip }, async () => {
  const writer = await openWriter({ path: join(dir, "writer", "replica.db"), url: proxyUrl, authToken: TOKEN });
  const reader = new ReplicaReader({ path: join(dir, "reader.db"), hubUrl, pullIntervalMs: 3_600_000, log: () => {} });
  try {
    await reader.start();
    assert.equal((await reader.health()).schemaVersion, 0, "empty hub: no schema yet");
    assert.deepEqual((await reader.data("2026-01-01", "2027-12-31")).events, []);

    for (let run = 0; run < 2; run++) {
      await writer.pull();
      const r = await writer.replace(validateSnapshot(snapshot({ generatedAt: `2026-12-05T14:0${run}:00.000Z` }), NOW));
      assert.equal(r.inserted, run === 0 ? 6 : 0);
      await writer.push();
    }
    await reader.pull();
    const h = await reader.health();
    assert.equal(h.status, "ok");
    assert.equal(h.schemaVersion, SCHEMA_VERSION);
    assert.equal(h.eventCount, 4);
    assert.equal(h.generatedAt, "2026-12-05T14:01:00.000Z");
    assert.equal((await reader.data("2026-01-01", "2027-12-31")).events.length, 4);

    // A diff with a deletion and an update reaches the reader.
    await writer.pull();
    await writer.replace(validateSnapshot(snapshot({ generatedAt: "2026-12-05T14:02:00.000Z", events: [event({ status: "cancelled" })] }), NOW));
    await writer.push();
    await reader.pull();
    const after = (await reader.data("2026-01-01", "2027-12-31")).events;
    assert.deepEqual(after.map((e) => [e.title, e.status]), [["The 2026 Christmas Show", "cancelled"]]);
  } finally {
    await writer.close();
    await reader.stop();
  }

  // Restart with the hub unreachable: the replica still serves its last good data, marked stale.
  const offline = new ReplicaReader({ path: join(dir, "reader.db"), hubUrl: "http://127.0.0.1:1", pullIntervalMs: 3_600_000, log: () => {} });
  try {
    await offline.start();
    const h = await offline.health();
    assert.equal(h.status, "stale");
    assert.equal(h.schemaVersion, SCHEMA_VERSION);
    assert.equal(h.eventCount, 1);
    assert.match(h.lastPullError ?? "", /fetch/);
    assert.equal((await offline.data("2026-01-01", "2027-12-31")).events.length, 1);
  } finally {
    await offline.stop();
  }
});

test("a wrong token cannot pull or push through the proxy", { skip }, async () => {
  const bad = await openWriter({ path: join(dir, "bad", "replica.db"), url: proxyUrl, authToken: `${TOKEN}-wrong` }).catch((e: Error) => e);
  if (bad instanceof Error) {
    assert.match(bad.message, /401/);
    return;
  }
  await assert.rejects(bad.pull(), /401/);
  await bad.close();
});

test("an existing v1 hub, writer replica and reader replica move to v2 in place over sync", { skip }, async () => {
  const sub = join(dir, "migrate");
  const writerPath = join(sub, "writer", "replica.db");
  // 1. Build real v1 state: the writer replica runs only migration 1, writes v1-shaped rows, pushes.
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(sub, "writer"), { recursive: true });
  const hub2 = await startHub(join(sub, "hub.db"));
  const proxy2 = createServer(createSyncProxy({ token: TOKEN, hubUrl: hub2.url, log: () => {} }));
  await new Promise<void>((r) => proxy2.listen(0, "127.0.0.1", r));
  const proxy2Url = `http://127.0.0.1:${(proxy2.address() as AddressInfo).port}`;
  const reader = new ReplicaReader({ path: join(sub, "reader.db"), hubUrl: hub2.url, pullIntervalMs: 3_600_000, log: () => {} });
  try {
    const v1 = await connect({ path: writerPath, url: proxy2Url, authToken: TOKEN, clientName: "events-sync" });
    await v1.pull();
    assert.equal(await migrate(v1, 1), 1);
    await v1.run("INSERT INTO venues (venue_id, venue_name) VALUES ('american-music-theatre', 'American Music Theatre')");
    for (const [id, time] of [["show-1", "15:00"], ["show-2", "19:30"]]) {
      await v1.run(
        `INSERT INTO events (venue_id, event_date, external_id, title, start_time, end_time, all_day, category, status, url)
         VALUES ('american-music-theatre', '2026-12-05', ?, 'The 2026 Christmas Show', ?, NULL, 0, 'stage-show', 'scheduled', NULL)`,
        [id, time],
      );
    }
    await v1.run("INSERT INTO meta (id, generated_at, range_start, range_end, event_count) VALUES (1, '2026-12-05T13:00:00.000Z', '2026-11-02', '2027-11-28', 2)");
    await v1.push();
    await v1.close();

    // 2. The reader (new code) bootstraps from the v1 hub and serves it with null seats.
    await reader.start();
    let h = await reader.health();
    assert.deepEqual([h.status, h.schemaVersion, h.eventCount], ["ok", 1, 2]);
    let evs = (await reader.data("2026-12-05", "2026-12-05")).events;
    assert.deepEqual(evs.map((e) => [e.start, e.soldSeats]), [["15:00", null], ["19:30", null]]);

    // 3. The new writer opens the same v1 replica: pull, migrate to 2, replace with seats, push.
    const writer = await openWriter({ path: writerPath, url: proxy2Url, authToken: TOKEN });
    await writer.pull();
    const r = await writer.replace(validateSnapshot(snapshot({
      generatedAt: "2026-12-05T14:00:00.000Z",
      venues: [{ venueId: "american-music-theatre", venueName: "American Music Theatre" }],
      events: [
        event({ url: null, soldSeats: 1144, totalSeats: 1154, availableSeats: 10, capacityExact: true }),
        event({ externalId: "show-2", startTime: "19:30", url: null, soldSeats: 1092, totalSeats: 1154, availableSeats: 62, capacityExact: true }),
        event({ externalId: "show-new", startTime: "10:30", url: null, soldSeats: 40, totalSeats: null }),
      ],
    }), NOW));
    assert.deepEqual([r.inserted, r.updated, r.deleted], [1, 2, 0]);
    await writer.push();
    await writer.close();

    // 4. The same reader, still open, pulls the schema change and the rows: old rows filled, new row present.
    await reader.pull();
    h = await reader.health();
    assert.deepEqual([h.status, h.schemaVersion, h.eventCount, h.lastPullError], ["ok", 2, 3, null]);
    evs = (await reader.data("2026-12-05", "2026-12-05")).events;
    assert.deepEqual(evs.map((e) => [e.start, e.soldSeats, e.totalSeats, e.availableSeats, e.capacityExact]), [
      ["10:30", 40, null, null, null],
      ["15:00", 1144, 1154, 10, true],
      ["19:30", 1092, 1154, 62, true],
    ]);

    // 5. A brand-new reader bootstrapping from the v2 hub sees the same, and a reopened writer has nothing to change.
    const fresh = new ReplicaReader({ path: join(sub, "fresh.db"), hubUrl: hub2.url, pullIntervalMs: 3_600_000, log: () => {} });
    await fresh.start();
    assert.deepEqual((await fresh.data("2026-12-05", "2026-12-05")).events, evs);
    await fresh.stop();
    const again = await openWriter({ path: writerPath, url: proxy2Url, authToken: TOKEN });
    await again.pull();
    const r2 = await again.replace(validateSnapshot(snapshot({
      generatedAt: "2026-12-05T15:00:00.000Z",
      venues: [{ venueId: "american-music-theatre", venueName: "American Music Theatre" }],
      events: [
        event({ url: null, soldSeats: 1144, totalSeats: 1154, availableSeats: 10, capacityExact: true }),
        event({ externalId: "show-2", startTime: "19:30", url: null, soldSeats: 1092, totalSeats: 1154, availableSeats: 62, capacityExact: true }),
        event({ externalId: "show-new", startTime: "10:30", url: null, soldSeats: 40, totalSeats: null }),
      ],
    }), NOW));
    assert.deepEqual([r2.inserted, r2.updated, r2.deleted], [0, 0, 0]);
    await again.push();
    await again.close();
  } finally {
    await reader.stop();
    await new Promise((r) => proxy2.close(r));
    await hub2.stop();
  }
});
