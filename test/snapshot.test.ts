import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS, ValidationError, validateSnapshot } from "../src/snapshot.ts";
import { event, NOW, snapshot } from "./fixtures.ts";

const rejects = (input: unknown, pattern: RegExp) =>
  assert.throws(() => validateSnapshot(input, NOW), (e: unknown) => e instanceof ValidationError && pattern.test(e.message));

test("accepts a well-formed snapshot and returns a copy", () => {
  const input = snapshot();
  const out = validateSnapshot(input, NOW);
  assert.deepEqual(out, input);
  assert.notEqual(out.events, input.events);
});

test("rejects non-objects and wrong version", () => {
  rejects(null, /must be an object/);
  rejects([], /must be an object/);
  rejects({ ...snapshot(), version: 2 }, /version/);
});

test("rejects unknown and missing keys, so nothing beyond the listed fields can get in", () => {
  rejects({ ...snapshot(), extra: 1 }, /unknown key "extra"/);
  rejects({ ...snapshot(), events: [{ ...event(), capacity: 1600 }] }, /unknown key "capacity"/);
  rejects({ ...snapshot(), events: [{ ...event(), address: "1471 Lancaster Road" }] }, /unknown key "address"/);
  rejects({ ...snapshot(), venues: [{ venueId: "a", venueName: "A", address: "1 Main St" }] }, /unknown key "address"/);
  const { url: _url, ...noUrl } = event();
  rejects({ ...snapshot(), events: [noUrl] }, /missing key "url"/);
  const { soldSeats: _sold, ...noSold } = event();
  rejects({ ...snapshot(), events: [noSold] }, /missing key "soldSeats"/);
});

test("seat counts: null or whole numbers, sold never above total", () => {
  const ok = (seats: Partial<ReturnType<typeof event>>) => validateSnapshot(snapshot({ events: [event(seats)] }), NOW).events[0]!;
  assert.deepEqual(
    ok({ soldSeats: 1137, totalSeats: 1154, availableSeats: 17, capacityExact: true }),
    event({ soldSeats: 1137, totalSeats: 1154, availableSeats: 17, capacityExact: true }),
  );
  // Each field may be null on its own; estimates (sold + available != total) are accepted as given.
  ok({ soldSeats: null, totalSeats: 145, availableSeats: null, capacityExact: false });
  ok({ soldSeats: 40, totalSeats: null, availableSeats: null, capacityExact: null });
  ok({ soldSeats: 237, totalSeats: 260, availableSeats: 59, capacityExact: false });
  ok({ soldSeats: 0, totalSeats: 0, availableSeats: 0, capacityExact: true });
  ok({ soldSeats: 145, totalSeats: 145, availableSeats: 0, capacityExact: true });
  for (const field of ["soldSeats", "totalSeats", "availableSeats"] as const) {
    for (const bad of [-1, 1.5, "12", true, Number.NaN, Infinity, LIMITS.seats + 1]) {
      rejects(snapshot({ events: [event({ [field]: bad as number })] }), new RegExp(`events\\[0\\]\\.${field}: must be null or a whole number`));
    }
  }
  rejects(snapshot({ events: [event({ soldSeats: 146, totalSeats: 145 })] }), /events\[0\]\.soldSeats: is more than totalSeats/);
  rejects(snapshot({ events: [event({ capacityExact: 1 as unknown as boolean })] }), /capacityExact: must be null or a boolean/);
});

test("checks dates: real calendar days, Monday..Sunday range, events inside it", () => {
  rejects(snapshot({ rangeStart: "2026-11-03" }), /rangeStart: must be a Monday/);
  rejects(snapshot({ rangeEnd: "2027-11-27" }), /rangeEnd: must be a Sunday/);
  rejects(snapshot({ rangeStart: "2026-13-01" }), /rangeStart: must be a calendar date/);
  rejects(snapshot({ rangeEnd: "2026-10-25" }), /before rangeStart/);
  rejects(snapshot({ rangeEnd: "2028-01-02" }), /longer than 400 days/);
  rejects(snapshot({ events: [event({ eventDate: "2026-02-30" })] }), /eventDate: must be a calendar date/);
  rejects(snapshot({ events: [event({ eventDate: "2026-11-01" })] }), /outside rangeStart/);
  rejects(snapshot({ events: [event({ eventDate: "2027-11-29" })] }), /outside rangeStart/);
  rejects(snapshot({ generatedAt: "2026-12-05 14:00" }), /generatedAt: must be an ISO/);
  rejects(snapshot({ generatedAt: "2026-12-06T00:00:00.000Z" }), /in the future/);
});

test("checks times, all-day, status and URLs", () => {
  rejects(snapshot({ events: [event({ startTime: "24:00" })] }), /startTime: must be null or HH:MM/);
  rejects(snapshot({ events: [event({ endTime: "7pm" })] }), /endTime/);
  rejects(snapshot({ events: [event({ allDay: true })] }), /all-day event has no start/);
  rejects({ ...snapshot(), events: [{ ...event(), allDay: "yes" }] }, /allDay: must be a boolean/);
  rejects({ ...snapshot(), events: [{ ...event(), status: "postponed" }] }, /status: must be one of/);
  rejects(snapshot({ events: [event({ url: "javascript:alert(1)" })] }), /http or https/);
  rejects(snapshot({ events: [event({ url: "https://user:pw@example.com/" })] }), /credentials/);
  rejects(snapshot({ events: [event({ url: "not a url" })] }), /absolute URL/);
});

test("checks strings: types, lengths, slugs, whitespace, control characters", () => {
  rejects(snapshot({ events: [event({ title: "" })] }), /title: must be non-empty/);
  rejects(snapshot({ events: [event({ title: " padded" })] }), /no outer whitespace/);
  rejects(snapshot({ events: [event({ title: "a\nb" })] }), /control characters/);
  rejects(snapshot({ events: [event({ title: "x".repeat(LIMITS.title + 1) })] }), /longer than 300/);
  rejects({ ...snapshot(), events: [{ ...event(), title: 5 }] }, /title: must be a string/);
  rejects(snapshot({ venues: [{ venueId: "Bad Id", venueName: "Bad" }], events: [] }), /lowercase slug/);
});

test("checks references and duplicates", () => {
  rejects(snapshot({ events: [event({ venueId: "nowhere" })] }), /unknown venue nowhere/);
  const v = { venueId: "american-music-theatre", venueName: "AMT" };
  rejects(snapshot({ venues: [v, v], events: [] }), /duplicate venue/);
  rejects(snapshot({ events: [event(), event()] }), /duplicate event/);
  // The same external id on another date is a different event.
  validateSnapshot(snapshot({ events: [event(), event({ eventDate: "2026-12-06" })] }), NOW);
});

test("caps counts", () => {
  const venues = Array.from({ length: LIMITS.maxVenues + 1 }, (_, i) => ({ venueId: `v${i}`, venueName: `V${i}` }));
  rejects(snapshot({ venues, events: [] }), /more than 200 venues/);
  const events = Array.from({ length: LIMITS.maxEvents + 1 }, (_, i) => event({ externalId: `e${i}` }));
  rejects(snapshot({ events }), /more than 20000 events/);
});
