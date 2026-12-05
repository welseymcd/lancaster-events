import assert from "node:assert/strict";
import { test } from "node:test";
import { render, type CalData } from "../public/calendar.js";
import {
  defaultFilter, FILTER_KEY, hiddenCount, hideAll, loadFilter, parseFilter, safeStorage, saveFilter, serializeFilter, setVenue, showAll,
} from "../public/filter.js";

const base = { end: null, allDay: false, url: null, status: "scheduled" } as const;
const DATA: CalData = {
  generatedAt: "2026-12-05T11:06:00.000Z",
  venues: [
    { venueId: "american-music-theatre", venueName: "American Music Theatre" },
    { venueId: "bird-in-hand-stage", venueName: "Bird-in-Hand Stage" },
    { venueId: "spooky-nook-sports", venueName: "Spooky Nook Sports" },
    { venueId: "wyndham-lancaster", venueName: "Wyndham Lancaster Resort" },
  ],
  events: [
    { ...base, venueId: "american-music-theatre", title: "Christmas Show", date: "2026-12-02", start: "15:00" },
    { ...base, venueId: "american-music-theatre", title: "Christmas Show", date: "2026-12-05", start: "10:30" },
    { ...base, venueId: "bird-in-hand-stage", title: "Christmas Rush", date: "2026-12-05", start: "13:00" },
    { ...base, venueId: "spooky-nook-sports", title: "Snowball Slam", date: "2026-12-12", start: "08:00" },
    // Outside the December grid (Nov 29 .. Jan 2): never listed.
    { ...base, venueId: "wyndham-lancaster", title: "Expo", date: "2027-01-20", start: "09:00" },
  ],
};

/** Memory storage with an optional failure mode. */
function memory(fail: { get?: boolean; set?: boolean } = {}) {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => {
      if (fail.get) throw new DOMException("denied", "SecurityError");
      return map.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (fail.set) throw new DOMException("full", "QuotaExceededError");
      map.set(k, v);
    },
  };
}

test("render lists the month's venues for the filter, hidden or not, and leaves the server's page unfiltered", () => {
  const all = render(DATA, "2026-12", "2026-12-05");
  assert.deepEqual(all.venues.map((v) => [v.venueId, v.slot]), [
    ["american-music-theatre", 2], ["bird-in-hand-stage", 3], ["spooky-nook-sports", 1],
  ]);
  const some = render(DATA, "2026-12", "2026-12-05", { hidden: ["bird-in-hand-stage"] });
  assert.deepEqual(some.venues.map((v) => v.venueId), all.venues.map((v) => v.venueId), "a hidden venue stays in the list to turn back on");
});

test("a hidden venue's events leave the grid and the agenda; the rest stay", () => {
  const view = render(DATA, "2026-12", "2026-12-05", { hidden: ["bird-in-hand-stage", "spooky-nook-sports"] });
  for (const html of [view.grid, view.agenda]) {
    assert.match(html, /Christmas Show/);
    assert.doesNotMatch(html, /Christmas Rush|Snowball Slam|Bird-in-Hand|Spooky Nook/);
  }
  assert.equal(view.notice, "", "some listings are still showing");
});

test("a day emptied by the filter looks exactly like a day that never had listings", () => {
  const filtered = render(DATA, "2026-12", "2026-12-05", { hidden: ["spooky-nook-sports"] });
  const without = render({ ...DATA, events: DATA.events.filter((e) => e.venueId !== "spooky-nook-sports") }, "2026-12", "2026-12-05");
  assert.equal(filtered.grid, without.grid);
  assert.equal(filtered.agenda, without.agenda);
  // Today emptied by the filter reads "No listings today.", as a quiet today does.
  const today = render(DATA, "2026-12", "2026-12-05", { hidden: ["american-music-theatre", "bird-in-hand-stage"] });
  assert.match(today.agenda, /aria-current="date".*?No listings today\./s);
});

test("a month with every listing filtered out says so once, with a reset", () => {
  const view = render(DATA, "2026-12", "2026-12-05", { hidden: ["american-music-theatre", "bird-in-hand-stage", "spooky-nook-sports"] });
  assert.match(view.notice, /All 4 listings in December 2026 are from venues you’ve hidden\./);
  assert.match(view.notice, /<button[^>]*data-filter-reset[^>]*>Show all venues<\/button>/);
  assert.doesNotMatch(view.grid, /class="ev /);
  // Another month, where nothing is hidden-only: the plain empty state, no notice.
  const feb = render(DATA, "2027-02", "2026-12-05", { hidden: ["american-music-theatre"] });
  assert.equal(feb.notice, "");
  assert.match(feb.agenda, /No listings in February 2027\./);
  // Hiding venues with no listings this month changes nothing.
  assert.equal(render(DATA, "2026-12", "2026-12-05", { hidden: ["wyndham-lancaster"] }).notice, "");
});

test("this month's earlier days are their own agenda list; other months have none", () => {
  const view = render(DATA, "2026-12", "2026-12-05");
  assert.match(view.agenda, /<ol class="agenda agenda--earlier" aria-label="Earlier this month">.*December 2.*<\/ol><ol class="agenda">.*December 5/s);
  assert.doesNotMatch(view.agenda, /<details/);
  assert.doesNotMatch(render(DATA, "2027-01", "2026-12-05").agenda, /agenda--earlier/);
});

test("filter state: venue toggles, All, None and the badge count", () => {
  let f = defaultFilter();
  const listed = ["american-music-theatre", "bird-in-hand-stage", "spooky-nook-sports"];
  assert.equal(hiddenCount(f, listed), 0);
  f = setVenue(f, "bird-in-hand-stage", false);
  f = setVenue(f, "bird-in-hand-stage", false);
  assert.deepEqual(f.hidden, ["bird-in-hand-stage"]);
  f = setVenue({ ...f, hidden: [...f.hidden, "wyndham-lancaster"] }, "spooky-nook-sports", false);
  assert.equal(hiddenCount(f, listed), 2, "a venue hidden in another month does not count here");
  f = setVenue(f, "spooky-nook-sports", true);
  assert.deepEqual(f.hidden.sort(), ["bird-in-hand-stage", "wyndham-lancaster"]);
  assert.equal(hiddenCount(hideAll(f, listed), listed), 3);
  assert.deepEqual(hideAll(f, listed).hidden.sort(), [...listed, "wyndham-lancaster"].sort());
  assert.deepEqual(showAll(f), { hidden: [], earlier: false });
});

test("stored state round-trips through localStorage", () => {
  const store = memory();
  const f = { hidden: ["spooky-nook-sports", "bird-in-hand-stage", "spooky-nook-sports"], earlier: true };
  assert.equal(saveFilter(store, f), true);
  assert.deepEqual(JSON.parse(store.map.get(FILTER_KEY)!), { v: 1, hidden: ["bird-in-hand-stage", "spooky-nook-sports"], earlier: true });
  assert.deepEqual(loadFilter(store), { hidden: ["bird-in-hand-stage", "spooky-nook-sports"], earlier: true });
  assert.deepEqual(parseFilter(serializeFilter(defaultFilter())), defaultFilter());
});

test("corrupt or foreign stored state is ignored", () => {
  for (const raw of [
    null, undefined, "", "{", "null", "[]", "42", '"x"', "{}",
    '{"v":2,"hidden":["a"],"earlier":true}', '{"hidden":["a"],"earlier":true}', "x".repeat(30_000),
  ]) {
    assert.deepEqual(parseFilter(raw), defaultFilter(), String(raw).slice(0, 40));
  }
  // Wrong types fall back field by field; junk ids are dropped, good ones kept.
  assert.deepEqual(parseFilter('{"v":1,"hidden":"spooky-nook-sports","earlier":"yes"}'), defaultFilter());
  assert.deepEqual(
    parseFilter(JSON.stringify({ v: 1, hidden: ["spooky-nook-sports", 7, null, "<script>", "Bird In Hand", "a".repeat(65), "spooky-nook-sports"], earlier: 1 })),
    { hidden: ["spooky-nook-sports"], earlier: false },
  );
});

test("blocked or full storage never breaks the page", () => {
  assert.deepEqual(loadFilter(memory({ get: true })), defaultFilter());
  assert.equal(saveFilter(memory({ set: true }), { hidden: ["a"], earlier: true }), false);
  assert.equal(saveFilter(null, defaultFilter()), false);
  assert.deepEqual(loadFilter(null), defaultFilter());
  assert.equal(safeStorage(() => { throw new DOMException("denied", "SecurityError"); }), null);
});
