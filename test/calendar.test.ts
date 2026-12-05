import assert from "node:assert/strict";
import { test } from "node:test";
import { clock, gridRange, parseMonth, render, shiftMonth, soldText, todayISO, venueSlots } from "../public/calendar.js";

test("month helpers", () => {
  assert.deepEqual(gridRange("2026-12"), { from: "2026-11-29", to: "2027-01-02" });
  assert.deepEqual(gridRange("2026-02"), { from: "2026-02-01", to: "2026-02-28" });
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
  assert.equal(parseMonth("2026-12"), "2026-12");
  assert.equal(parseMonth("2026-13"), null);
  assert.equal(parseMonth("<script>"), null);
  assert.equal(todayISO(new Date("2026-12-06T04:30:00Z")), "2026-12-05");
  assert.equal(clock("00:00"), "12am");
  assert.equal(clock("12:30"), "12:30pm");
  assert.equal(clock("19:00"), "7pm");
});

test("venue colours are fixed per venue and never reuse a slot", () => {
  const slots = venueSlots([
    { venueId: "zeta-hall", venueName: "Zeta" },
    { venueId: "american-music-theatre", venueName: "AMT" },
    { venueId: "alpha-hall", venueName: "Alpha" },
  ]);
  assert.equal(slots.get("american-music-theatre"), 2);
  assert.equal(slots.get("alpha-hall"), 1);
  assert.equal(slots.get("zeta-hall"), 3);
});

test("render groups repeat showings, marks today, escapes text, hides nothing sensitive", () => {
  const view = render(
    {
      generatedAt: "2026-12-05T11:06:00.000Z",
      venues: [{ venueId: "american-music-theatre", venueName: "American Music Theatre" }],
      events: [
        { venueId: "american-music-theatre", title: "Show <b>", date: "2026-12-05", start: "10:30", end: null, allDay: false, status: "scheduled", url: "https://a.example/x" },
        { venueId: "american-music-theatre", title: "Show <b>", date: "2026-12-05", start: "15:00", end: null, allDay: false, status: "scheduled", url: "https://a.example/x" },
        { venueId: "american-music-theatre", title: "Gone", date: "2026-12-06", start: "14:00", end: "16:00", allDay: false, status: "cancelled", url: null },
      ],
    },
    "2026-12",
    "2026-12-05",
  );
  assert.equal(view.title, "December 2026");
  assert.equal(view.prev, "2026-11");
  assert.match(view.grid, /10:30am, 3pm/);
  assert.match(view.grid, /Show &lt;b&gt;/);
  assert.doesNotMatch(view.grid, /<b>/);
  assert.match(view.grid, /class="day is-today"[^>]*>.*?aria-current="date"/);
  assert.match(view.grid, /is-cancelled/);
  assert.match(view.agenda, /2–4pm/);
  assert.match(view.agenda, /Cancelled/);
  assert.deepEqual(view.venues, [{ venueId: "american-music-theatre", venueName: "American Music Theatre", slot: 2 }]);
  assert.equal(view.notice, "");
  assert.doesNotMatch(view.agenda + view.grid, /legend|Earlier in/);
  assert.match(view.updated, /updated Dec 5 at 6:06am/);
  assert.equal((view.grid.match(/<tr>/g) ?? []).length, 6); // header + 5 weeks
});

/** One rendered entry (the <li>) whose text contains `needle`. */
const entryWith = (html: string, needle: string) => html.split("<li>").find((li) => li.includes(needle)) ?? "";

test('soldText words seat counts as "X of Y sold" or "X sold"', () => {
  assert.equal(soldText(1137, 1154), "1,137 of 1,154 sold");
  assert.equal(soldText(40, null), "40 sold");
  assert.equal(soldText(0, 145), "0 of 145 sold");
  assert.equal(soldText(null, 145), "");
  assert.equal(soldText(null, null), "");
});

test("render shows sold seats on their own line under the venue, per showing, never marked as estimates", () => {
  const seats = (soldSeats: number | null, totalSeats: number | null, capacityExact: boolean | null) =>
    ({ soldSeats, totalSeats, availableSeats: totalSeats === null || soldSeats === null ? null : totalSeats - soldSeats, capacityExact });
  const base = { date: "2026-12-05", end: null, allDay: false, url: null } as const;
  const view = render(
    {
      generatedAt: "2026-12-05T11:06:00.000Z",
      venues: [
        { venueId: "american-music-theatre", venueName: "American Music Theatre" },
        { venueId: "bird-in-hand-stage", venueName: "Bird-in-Hand Stage" },
        { venueId: "magic-and-wonder", venueName: "Magic & Wonder Dinner Theater" },
        { venueId: "spooky-nook-sports", venueName: "Spooky Nook Sports" },
      ],
      events: [
        { ...base, venueId: "american-music-theatre", title: "Christmas Show", start: "10:30", status: "scheduled", ...seats(1137, 1154, true) },
        { ...base, venueId: "american-music-theatre", title: "Christmas Show", start: "15:00", status: "scheduled", ...seats(1144, 1154, true) },
        { ...base, venueId: "bird-in-hand-stage", title: "Christmas Rush", start: "13:00", status: "scheduled", ...seats(110, 145, true) },
        { ...base, venueId: "magic-and-wonder", title: "Winter Wonderland", start: "14:00", status: "sold_out", ...seats(237, 260, false) },
        { ...base, venueId: "magic-and-wonder", title: "Jukebox", start: "19:00", status: "cancelled", ...seats(201, 260, false) },
        { ...base, venueId: "magic-and-wonder", title: "Walk-in Night", start: "20:00", status: "scheduled", ...seats(40, null, null) },
        { ...base, venueId: "spooky-nook-sports", title: "Snowball Slam", start: "08:00", status: "scheduled", ...seats(null, null, false) },
        { ...base, venueId: "spooky-nook-sports", title: "Capacity Only", start: "09:00", status: "scheduled", ...seats(null, 500, false) },
        // An older API response (or a v1 replica) without the seat keys renders as no seat data.
        { ...base, venueId: "spooky-nook-sports", title: "Old Shape", start: "10:00", status: "scheduled" },
      ],
    },
    "2026-12",
    "2026-12-05",
  );
  for (const html of [view.grid, view.agenda]) {
    // A single showing: one line, after the venue line.
    const rush = entryWith(html, "Christmas Rush");
    assert.match(rush, /<span class="ev__venue">Bird-in-Hand Stage<\/span><span class="ev__seats">110 of 145 sold<\/span>/);
    // Grouped showings: one line each, led by its time.
    const amt = entryWith(html, "Christmas Show");
    assert.match(amt, /<span class="ev__seats"><span class="ev__seattime">10:30am<\/span> <span class="ev__sold">1,137 of 1,154 sold<\/span><\/span><span class="ev__seats"><span class="ev__seattime">3pm<\/span> <span class="ev__sold">1,144 of 1,154 sold<\/span><\/span>/);
    // Sold out keeps its tag; the estimate reads like any other count.
    const sold = entryWith(html, "Winter Wonderland");
    assert.match(sold, /<span class="ev__tag">Sold out<\/span> · Magic &amp; Wonder Dinner Theater<\/span><span class="ev__seats">237 of 260 sold<\/span>/);
    // Cancelled keeps its styling and tag.
    assert.match(entryWith(html, "Jukebox"), /is-cancelled.*Cancelled.*201 of 260 sold/s);
    assert.match(entryWith(html, "Walk-in Night"), /<span class="ev__seats">40 sold<\/span>/);
    for (const none of ["Snowball Slam", "Capacity Only", "Old Shape"]) assert.doesNotMatch(entryWith(html, none), /ev__seats/, none);
    assert.doesNotMatch(html, /~|estimate|approx/i);
  }
});
