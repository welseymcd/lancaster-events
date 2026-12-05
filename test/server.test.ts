import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { CalendarData, CalendarSource, Health } from "../src/reader.ts";
import { createApp, parseListen, startServers, type Running } from "../src/server.ts";
import { NOW } from "./fixtures.ts";

const TOKEN = "test-sync-token-0123456789abcdef0123";

const NO_SEATS = { soldSeats: null, totalSeats: null, availableSeats: null, capacityExact: null };

const DATA: CalendarData = {
  generatedAt: "2026-12-05T14:00:00.000Z",
  venues: [
    { venueId: "american-music-theatre", venueName: "American Music Theatre" },
    { venueId: "classics-soccer-park", venueName: "Classics Soccer Park" },
  ],
  events: [
    { venueId: "classics-soccer-park", title: "PA Classics Winter College Showcase", date: "2026-12-05", start: null, end: null, allDay: true, status: "scheduled", url: null, ...NO_SEATS },
    { venueId: "american-music-theatre", title: "The 2026 Christmas Show", date: "2026-12-05", start: "15:00", end: null, allDay: false, status: "scheduled", url: "https://amtshows.com/x", soldSeats: 1144, totalSeats: 1154, availableSeats: 10, capacityExact: true },
  ],
};

const HEALTH: Health = { status: "ok", lastPullAt: "2026-12-05T14:55:00.000Z", lastPullError: null, schemaVersion: 1, generatedAt: DATA.generatedAt, eventCount: 2 };

const calls: [string, string][] = [];
const source: CalendarSource = {
  data: async (from, to) => {
    calls.push([from, to]);
    return { ...DATA, events: DATA.events.filter((e) => e.date >= from && e.date <= to) };
  },
  health: async () => HEALTH,
};

let running: Running;
let hub: Server;
const hubHits: string[] = [];
let pub: string;
let sync: string;

before(async () => {
  hub = createServer((req, res) => {
    hubHits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => res.end("hub"));
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  const app = createApp({ source, syncToken: TOKEN, hubUrl, now: () => NOW, log: () => {} });
  running = await startServers(app, { host: "127.0.0.1", port: 0 }, { host: "127.0.0.1", port: 0 });
  pub = `http://127.0.0.1:${(running.publicServer.address() as AddressInfo).port}`;
  sync = `http://127.0.0.1:${(running.syncServer.address() as AddressInfo).port}`;
});

after(async () => {
  await running.close();
  await new Promise((r) => hub.close(r));
});

test("the public listener has no sync or ingest route, with or without the token", async () => {
  for (const path of ["/v2/pipeline", "/pull-updates", "/api/ingest", "/db/events/v2/pipeline"]) {
    for (const method of ["POST", "GET"]) {
      const res = await fetch(`${pub}${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
  }
  assert.equal(hubHits.length, 0, "nothing reached the hub through the public listener");
  assert.equal((await fetch(`${pub}/api/events?from=2026-12-01&to=2026-12-02`, { method: "POST" })).status, 405);
});

test("the sync listener serves only the proxied sync paths", async () => {
  for (const path of ["/", "/healthz", "/api/events?from=2026-12-01&to=2026-12-02", "/assets/app.css", "/api/ingest"]) {
    assert.equal((await fetch(`${sync}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404, path);
  }
  assert.equal((await fetch(`${sync}/pull-updates`, { method: "POST", body: "x" })).status, 401);
  const ok = await fetch(`${sync}/pull-updates`, { method: "POST", body: "x", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "hub");
  assert.deepEqual(hubHits, ["POST /pull-updates"]);
});

test("healthz reports the replica's last successful pull", async () => {
  assert.deepEqual(await (await fetch(`${pub}/healthz`)).json(), HEALTH);
});

test("the page renders the month from the replica, with today marked", async () => {
  const page = await fetch(`${pub}/?month=2026-12`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const html = await page.text();
  assert.match(html, /<h1[^>]*>December 2026<\/h1>/);
  assert.match(html, /PA Classics Winter College Showcase/);
  assert.match(html, /aria-current="date"/);
  assert.doesNotMatch(html, /\{\{\w+\}\}/);
  assert.match(html, /\/assets\/app\.css\?v=[0-9a-f]{12}/);
  // No legend or earlier-days toggle in the header; the filter button and its panel, and a no-JS
  // stylesheet that hides the filter and shows every day.
  assert.doesNotMatch(html, /data-legend|agenda__earlier|Earlier in/);
  assert.match(html, /<button[^>]*aria-expanded="false" aria-controls="filter-panel"/);
  assert.match(html, /id="filter-panel" role="dialog"[^>]*hidden/);
  assert.match(html, /<noscript><link rel="stylesheet" href="\/assets\/nojs\.css\?v=[0-9a-f]{12}"><\/noscript>/);
  assert.match(html, /<a class="btn btn--secondary btn--icon" href="\/\?month=2026-11"/);
  assert.deepEqual(calls.at(-1), ["2026-11-29", "2027-01-02"]);
});

test("the date-range endpoint validates its parameters", async () => {
  for (const q of ["", "from=2026-12-01", "from=2026-12-01&to=2026-02-30", "from=2026-12-10&to=2026-12-01", "from=2026-01-01&to=2026-03-04"]) {
    assert.equal((await fetch(`${pub}/api/events?${q}`)).status, 400, q);
  }
  const res = await fetch(`${pub}/api/events?from=2026-12-05&to=2026-12-05`);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as CalendarData).events.length, 2);
});

test("static assets: known files only, cached by version, gzip on request", async () => {
  const css = await fetch(`${pub}/assets/app.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /text\/css/);
  assert.equal(css.headers.get("cache-control"), "public, max-age=300");
  const etag = css.headers.get("etag")!;
  assert.equal((await fetch(`${pub}/assets/app.css`, { headers: { "if-none-match": etag } })).status, 304);
  assert.equal((await fetch(`${pub}/assets/app.css?v=${etag.slice(1, -1)}`)).headers.get("cache-control"), "public, max-age=31536000, immutable");
  for (const path of ["/assets/../src/server.ts", "/assets/%2e%2e/package.json", "/assets/index.html", "/assets/nope.js", "/package.json"]) {
    assert.equal((await fetch(`${pub}${path}`)).status, 404, path);
  }
});

test("module imports are pinned to the same versions the page preloads", async () => {
  const html = await (await fetch(`${pub}/`)).text();
  const appUrl = /<script type="module" src="(\/assets\/app\.js\?v=\w+)"/.exec(html)?.[1];
  assert.ok(appUrl, "the page loads a versioned app.js");
  const app = await fetch(`${pub}${appUrl}`);
  assert.equal(app.headers.get("cache-control"), "public, max-age=31536000, immutable");
  const source = await app.text();
  for (const dep of ["calendar.js", "filter.js"]) {
    const preload = new RegExp(`<link rel="modulepreload" href="/assets/${dep.replace(".", "\\.")}\\?v=(\\w+)"`).exec(html)?.[1];
    assert.ok(preload, `${dep} is preloaded with a version`);
    assert.ok(source.includes(`from "./${dep}?v=${preload}"`), `app.js imports ${dep} at the preloaded version`);
    assert.equal((await fetch(`${pub}/assets/${dep}?v=${preload}`)).headers.get("cache-control"), "public, max-age=31536000, immutable");
  }
  assert.ok(!/from "\.\/\w+\.js"/.test(source), "no unversioned relative import is left");
});

test("parseListen", () => {
  assert.deepEqual(parseListen("127.0.0.1:8790", "X"), { host: "127.0.0.1", port: 8790 });
  assert.deepEqual(parseListen("[2001:db8::1]:8791", "X"), { host: "2001:db8::1", port: 8791 });
  assert.throws(() => parseListen("8790", "X"), /host:port/);
  assert.throws(() => parseListen("a:99999", "X"), /host:port/);
});
