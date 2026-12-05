# lancaster-events

A month calendar of public events at venues around Lincoln Highway East in Lancaster, PA: theatre
shows, dinner shows, concerts, conventions and sports tournaments, with sold seat counts where the
venue publishes them.

Live: **https://events.rmcd.cc**

This repository is the whole pipeline, end to end: the collectors that read each venue, the writer
that stores one normalized snapshot per venue, a Turso sync hub, and the read-only server that
renders the page from its own replica.

```
 collectors (one writer host)                              hub host
 ───────────────────────────                               ────────────────────────────────────────────
 venue calendar APIs ─┐
  AMT seat maps via   │ normalized   writer replica         :8791 sync proxy        :8792 Turso sync hub
  a crawl service     ├─ VenueEvent ─> pull, replace, push ─> (bearer check, ──────> tursodb --sync-server
 agy agent + crawl    │  per venue    (one transaction)       2 paths only)          hub.db (events only)
  MCP (weekly)  ──────┘                                                                   │ pull every 5 min
                                                                                          v
                                          browser <── :8790 calendar page <── calendar replica (read-only)
```

1. **Collectors** fetch each venue and return the same shape: a `VenueEvent` per event per day,
   with seat counts or null.
2. **Snapshot**: each venue's events are cleaned and validated on their own (`src/snapshot.ts`).
   A venue that fails to fetch or validate is left out; the rest go on.
3. **Writer** (`src/writer.ts`, `src/store.ts`): pull, then replace exactly those venues' rows on the
   run's date range in one local transaction, writing only the differences, then push.
4. **Hub**: the Turso CLI's built-in sync server owns the events-only database, behind an
   authenticating proxy.
5. **Calendar server** (`src/server.ts`, `src/reader.ts`): pulls its own replica from the hub and
   serves every request from that local file.
6. **Page** (`public/`): a month grid on desktop and a day-by-day agenda on phones, rendered on the
   server and in the browser by the same module.

## The page

- A month grid at 960px and up; below that, the same month as an agenda. Light and dark follow
  `prefers-color-scheme`.
- Each event links to the venue's own page. Seats show on a small muted line: "1,137 of 1,154 sold",
  or "40 sold" when the venue gives no capacity, or "Sold out". When several showings share one
  entry, each showing gets its own line, led by its time.
- A Filter button opens a popover (a bottom sheet on phones) with a checkbox per venue, All and
  None, and "Show earlier days this month" for the agenda. Choices stay in `localStorage`; the URL
  never changes. Without JavaScript every listing shows and the button is absent.
- No framework and no bundler: plain ES modules, with every relative import pinned to a content hash
  (`./calendar.js?v=…`) by the server so a new page never pairs with a stale cached module. A strict
  CSP (`default-src 'none'`) covers the page.

## Collectors

All collectors live in `src/collectors/` and share `VenueEvent` (`src/collectors/venues.ts`).
`collect` runs the calendar-API venues one at a time over the next 12 weeks; a venue that throws is
logged and skipped, and its stored rows stay as they were.

### Calendar-API venues

| Venue | Source | Seats |
|---|---|---|
| American Music Theatre | Tribe Events REST (`/wp-json/tribe/events/v1/events`), plus each show page for its performances | exact, from the box-office seat map (below) |
| Magic & Wonder Dinner Theater | FareHarbor public API: items, then each item's calendar and availabilities | from bookable capacity against a 260-seat house (an estimate) |
| Bird-in-Hand Stage | CSSTix: the show list, each show's performance rows, and each performance's seat chart (`wtSvgChartData.seats`) | exact, from the seat chart |
| Calvin and Janet High Fine Arts Center | WordPress REST (`/wp-json/wp/v2/event`) | none |

A show that runs several times a day (AMT lists its Christmas show as one all-day listing with
showtimes inside the page) becomes one event per showing, each with a stable id such as
`13450:AAA-111` (listing id and performance id), so re-runs update rows instead of adding them.

### The AMT seat-map trick

AMT's box office (`boxoffice.amtshows.com`) sits behind a Cloudflare challenge, so a plain `fetch`
gets a 403. A headless browser passes it, and once one page has loaded, that browser session can
fetch every other seat map same-origin. So `src/collectors/amt-boxoffice.ts`:

1. posts one request per 12 performances to a Firecrawl-compatible service
   (`POST {CRAWL_URL}/v2/scrape`), loading the first performance's seat map;
2. adds an `executeJavascript` action whose script fetches each performance's seat map inside the
   page, three at a time, and counts it there with `countAmtSeatMap`;
3. gets back only a small JSON map of `{performanceId: {totalSeats, availableSeats, soldSeats,
   heldSeats}}` instead of about 750 KB of HTML per performance.

`countAmtSeatMap` is injected into the browser by its own source text (`fn.toString()`), so it must
stay self-contained: no imports, no closures over module state. It reads the first section's SVG
`<circle data-status>` elements and the rest of the house from inline
`sectionSeatData[…].seats.push({id, status})` calls, deduplicated by seat id. `A` is available,
`S` sold, anything else held. A failed browser session is retried once; performances whose map
could not be read just get no seat counts. Without `CRAWL_URL` the step is skipped and AMT listings
carry no seats.

### Agent venues

Three venues publish no usable calendar: the Wyndham Lancaster Resort & Convention Center (hosts
conventions, expos and competitions run by outside organizers), Spooky Nook Sports, and Classics
Soccer Park. For these, `agent-venues` runs a headless `agy` agent CLI
once a week per venue (`src/collectors/agent-venues.ts`):

- The prompt names the venue and its street address (so similarly named places are excluded), a
  52-week window, venue-specific search guidance, and the events already stored for that venue
  (read from the writer's own replica), which the agent must re-check rather than rediscover.
- The agent returns JSON that must match a schema (`--json-schema`): title, start and end dates,
  optional times, category, status, a source URL, and a short evidence quote naming the venue and
  dates.
- **Tool policy, checked from the run's own log**: the agent may reach the web only through one MCP
  server (`CRAWL_MCP_SERVER`, default `crawl`) with `web_search` and `scrape`. `parseAgyStream`
  reads every completed step in `--output-format stream-json` and counts calls to that server.
  Built-in web tools (`search_web`, `read_url_content`, any `browser_*`), any other MCP server, and
  any shell command that could reach the network (`curl`, `wget`, `python`, `node`, a `://`, …) are
  violations. A run with a violation, or with no crawl calls at all, is retried once and then fails
  the venue.
- **Validation**: real dates, end not before start, at most 14 days long, an `http(s)` source URL,
  no duplicates; unknown categories become `other`. Sports venues keep only `sports` events
  (tournaments). Multi-day events become one row per day with ids like `cold-wars-2027-2027-02-04:2027-02-05`.
- **Drop guard**: if at least 4 known events were scheduled and the run keeps fewer than half of
  them, the run is treated as a failed search, not mass cancellations, and nothing is written for
  that venue.

## Turso sync design

The calendar server and the collectors run on different hosts. Instead of an ingest API, they share
one small database through Turso's own sync protocol.

- **Events only.** The hub's database holds three tables: `venues` (id, name), `events` (one row
  per venue, date and external id, with seat columns) and `meta` (when the last run happened).
  Nothing else exists on the hub, so the public server can never read more than the page shows.
- **Single writer.** Only the collector process pushes. Each run pulls first, migrates if needed,
  replaces its venues' rows inside one transaction, then pushes. A failed push leaves the change in
  the local replica and the next run pulls, rewrites and pushes it. With one writer there are no
  conflicts to resolve. (`deploy/` serializes the two writer units with `flock`.)
- **Per-venue replace.** `replaceVenues` touches only the venues in this run's snapshot, and only
  their rows inside the run's date range. A venue that failed this run keeps every row; days
  before the current week stay on the calendar; an unchanged run writes nothing but `meta`.
- **Bearer proxy.** `tursodb --sync-server` has no authentication, so it listens on loopback only.
  The calendar server's second listener (`src/proxy.ts`) forwards only `POST /v2/pipeline` and
  `POST /pull-updates`, the two calls the sync client makes, after a constant-time bearer check.
  Anything else gets 404, 405, 401 or 413 (bodies over 16 MiB). Bodies are buffered and re-sent with
  a `Content-Length`, because the hub reads no chunked bodies. The token, cookies and hop-by-hop
  headers never reach the hub, and the public listener has no sync route at all.
- **Read-only replica.** The calendar server pulls from the hub on loopback at start and every 5
  minutes, and serves every request from its local file. If the hub is down it keeps serving its
  last good data, including after a restart, and `/healthz` reports `stale`.
- **Schema versions.** `src/schema.ts` has numbered migrations and a `schema_info` row. Only the
  writer runs migrations, inside a transaction, so the DDL reaches the hub with its push. Readers
  never run DDL; they check the version and refuse to serve a schema newer than they understand.
  Version 1: venues, events, meta. Version 2: four nullable seat columns on `events`.

Both ends of the protocol are pinned to **0.8.2** and must move together: `@tursodatabase/sync`
`0.8.2` (with `overrides` pinning its `-common` packages) and the Turso CLI `tursodb` `0.8.2` from the
GitHub release `tursodatabase/turso` `v0.8.2`, asset `turso_cli-x86_64-unknown-linux-gnu.tar.xz`,
sha256 `1a12393fdb1fc36ef4c0339609b2652d6a0f7bb4a5f6c08da4afe1d364422d18`. On its very first push the
hub logs one `no such table: turso_sync_last_change_id` error; it is harmless.

## Run it locally

Needs Node 22.18 or newer (it runs the TypeScript directly), [`just`](https://just.systems), and for
the hub the `tursodb` 0.8.2 binary above.

```sh
npm ci
just check                          # typecheck + unit tests, offline (the real-hub test skips)
just test-hub /path/to/tursodb      # the same plus a real hub, proxy, writer and reader
just collect-dry-run                # fetch the calendar-API venues and print them; writes nothing
```

The whole pipeline on one machine, in three terminals:

```sh
just token ./data/sync-token                  # once: a random 32-byte token (data/ is git-ignored)
just hub /path/to/tursodb ./data/hub          # 1: the sync hub on 127.0.0.1:8792
just serve ./data/server ./data/sync-token    # 2: page on http://127.0.0.1:8790, proxy on :8791
just collect ./data/sync-token                # 3: collect, write, push; the page has it within 5 minutes
```

Add `CRAWL_URL=https://<your-firecrawl>` (and `CRAWL_API_KEY` if it needs one) to the `collect`
environment for AMT seat counts. `node src/cli.ts agent-venues --dry-run wyndham-lancaster` runs one
agent venue without writing, if `agy` and a crawl MCP server are set up.

## Commands and configuration

```
node src/cli.ts collect [--dry-run]
node src/cli.ts agent-venues [--dry-run] [wyndham-lancaster|spooky-nook-sports|classics-soccer-park ...]
node src/cli.ts serve
```

`collect` and `agent-venues` exit 1 when any venue failed (after writing the others), so a timer
unit shows the failure. Tokens are read from files and never printed.

Writer (`collect`, `agent-venues`):

| Variable | Default | Meaning |
|---|---|---|
| `EVENTS_SYNC_URL` | required unless `--dry-run` | the sync proxy, `http://<HUB_HOST>:8791` |
| `EVENTS_SYNC_TOKEN_FILE` | `$CREDENTIALS_DIRECTORY/sync-token` | the sync bearer token (32+ characters) |
| `EVENTS_WRITER_REPLICA` | `$XDG_STATE_HOME/lancaster-events/writer.db` | the writer's replica |
| `COLLECT_WEEKS` | `12` | weeks `collect` covers, from this week's Monday |
| `CRAWL_URL` | unset (seat maps skipped) | Firecrawl-compatible scrape service for AMT seat maps |
| `CRAWL_API_KEY` | unset | bearer key for that service, if it needs one |
| `AGY_BIN` | `agy` on `PATH` | the agent CLI |
| `AGY_MODEL` | agy's default | model for agent runs |
| `CRAWL_MCP_SERVER` | `crawl` | the only MCP server the agent may use for the web |

Calendar server (`serve`):

| Variable | Default | Meaning |
|---|---|---|
| `EVENTS_PUBLIC_LISTEN` | `127.0.0.1:8790` | the page, `GET /api/events`, `/healthz` |
| `EVENTS_SYNC_LISTEN` | `127.0.0.1:8791` | the sync proxy; bind it to an address only the writer can reach |
| `EVENTS_HUB_URL` | `http://127.0.0.1:8792` | the hub (loopback) |
| `EVENTS_DATA_DIR` | `$STATE_DIRECTORY` or `$XDG_STATE_HOME/lancaster-events` | directory for `replica.db` |
| `EVENTS_SYNC_TOKEN_FILE` | `$CREDENTIALS_DIRECTORY/sync-token` | the token the proxy checks |
| `EVENTS_PULL_INTERVAL_MS` | `300000` | pull interval, at least 10000 |

API:

- `GET /api/events?from=YYYY-MM-DD&to=YYYY-MM-DD` (at most 62 days):
  `{generatedAt, venues:[{venueId, venueName}], events:[{venueId, title, date, start, end, allDay,
  status, url, soldSeats, totalSeats, availableSeats, capacityExact}]}`.
- `GET /healthz`: `{status, lastPullAt, lastPullError, schemaVersion, generatedAt, eventCount}`;
  `status` is `starting`, `stale` (no successful pull in 3 intervals) or `ok`.

## Deploy

`deploy/` has hardened systemd units with placeholders (`<HUB_HOST>`, `<PRIVATE_IP>`,
`<WRITER_CIDR>`, `<CRAWL_HOST>`). The hub and the calendar server share one host; the writer runs
anywhere that can reach the proxy.

Hub host:

```sh
# 1. code: Node with type stripping can run src/ directly; otherwise `just build` and run dist/
sudo useradd --system --home /opt/lancaster-events --shell /usr/sbin/nologin lancaster-events
sudo mkdir -p /opt/lancaster-events && sudo cp -r package.json package-lock.json public dist /opt/lancaster-events/
(cd /opt/lancaster-events && sudo npm ci --omit=dev)
# 2. the pinned tursodb 0.8.2 as /usr/local/bin/tursodb (check the sha256 above)
# 3. the sync token, root-only; systemd hands it to the service with LoadCredential
sudo install -d -m 700 /etc/lancaster-events
sudo sh -c 'umask 077; openssl rand -base64 32 > /etc/lancaster-events/sync-token'
# 4. units: fill in <PRIVATE_IP> and <WRITER_CIDR>, then
sudo cp deploy/lancaster-events-hub.service deploy/lancaster-events.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now lancaster-events-hub lancaster-events
curl -s http://127.0.0.1:8790/healthz
```

Put a reverse proxy or tunnel in front of `127.0.0.1:8790` only. Never expose `:8791` or `:8792`
publicly.

Writer host (user units, in a checkout at `~/lancaster-events` with `npm ci && just build`):

```sh
install -d -m 700 ~/.config/lancaster-events
# copy the same token into ~/.config/lancaster-events/sync-token (mode 600)
cp deploy/lancaster-events-{collect,agent-venues}.{service,timer} ~/.config/systemd/user/
# fill in <HUB_HOST> (and CRAWL_URL, AGY_* if used), then
systemctl --user daemon-reload
systemctl --user start lancaster-events-collect.service   # first run creates the schema on the hub
systemctl --user enable --now lancaster-events-collect.timer lancaster-events-agent-venues.timer
```

To rebuild everything from scratch (all data comes from the venues, so nothing is lost): stop the
writer timers, stop both hub-host services, delete `hub.db*`, `replica.db*` and `writer.db*`, start
the hub-host services, then run `collect` and `agent-venues` once.

To upgrade across a schema bump, upgrade the calendar server first (it reads older schemas), then
the writer: its next run migrates its own replica, and the DDL reaches the hub and every reader as
ordinary synced changes.

## Layout

```
src/
  cli.ts                 collect | agent-venues | serve
  pipeline.ts            collectors -> validated snapshot -> writer (per-venue isolation)
  collectors/
    venues.ts            calendar-API venues and their fetchers
    amt-boxoffice.ts     AMT seat maps through a headless-browser scrape service
    agent-venues.ts      agy runs, tool-policy checks, validation, drop guard
  snapshot.ts            the snapshot shape and its validator
  schema.ts              migrations and version checks
  store.ts               replaceVenues, storedVenueEvents, eventsBetween
  writer.ts              the writer replica (pull, replace, push)
  reader.ts              the calendar's read-only replica
  proxy.ts               the bearer-checking sync proxy
  server.ts              page, API, assets, CSP
public/                  calendar.js (shared render), app.js, filter.js, styles, font
deploy/                  systemd units with placeholders
test/                    node:test suites; hub.integration.test.ts needs TURSODB
```

## License

MIT, see `LICENSE`. The bundled Instrument Sans font is under the SIL Open Font License 1.1, see
`public/fonts/OFL.txt`.
