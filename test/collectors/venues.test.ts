import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decodeHtmlEntities,
  fetchAmtEvents,
  fetchBirdInHandEvents,
  fetchHighFineArtsEvents,
  fetchMagicAndWonderEvents,
  monthsInRange,
  parseAmtShowtimes,
  parseBirdInHandPerformances,
  parseBirdInHandSeatCounts,
  parseBirdInHandShowList,
  parseTimeToHhMm,
  collectCalendarVenues,
} from "../../src/collectors/venues.ts";
import type { FetchLike, VenueEvent } from "../../src/collectors/venues.ts";

function mockResponse(body: unknown, status = 200): Response {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(payload, { status, headers: { "content-type": typeof body === "string" ? "text/html" : "application/json" } });
}

describe("venue helpers", () => {
  it("parses 12-hour and 24-hour times into HH:MM", () => {
    assert.equal(parseTimeToHhMm("10:30AM"), "10:30");
    assert.equal(parseTimeToHhMm("1:00 pm"), "13:00");
    assert.equal(parseTimeToHhMm("12:00AM"), "00:00");
    assert.equal(parseTimeToHhMm("12:30PM"), "12:30");
    assert.equal(parseTimeToHhMm("19:30:00"), "19:30");
    assert.equal(parseTimeToHhMm("25:00"), null);
    assert.equal(parseTimeToHhMm(""), null);
  });

  it("decodes HTML entities and enumerates month ranges", () => {
    assert.equal(decodeHtmlEntities("KC &#038; The Sunshine Band &#8217;27"), "KC & The Sunshine Band ’27");
    assert.deepEqual(monthsInRange("2026-11-30", "2027-01-10"), [
      { year: 2026, month: 11 },
      { year: 2026, month: 12 },
      { year: 2027, month: 1 },
    ]);
  });
});

describe("venue backend parsers", () => {
  it("parses AMT Tribe Events + multi-showtime all-day pages", async () => {
    const showHtml = `
      <h3>Select showtime</h3>
      <a href="https://boxoffice.amtshows.com/online/mapSelect.asp?BOparam::WSmap::loadMap::performance_ids=AAA-111"><strong>10:30AM</strong></a>
      <a href="https://boxoffice.amtshows.com/online/mapSelect.asp?BOparam::WSmap::loadMap::performance_ids=BBB-222"><strong>3:00PM</strong></a>
    `;
    assert.deepEqual(parseAmtShowtimes(showHtml), [
      { perfId: "AAA-111", startTime: "10:30" },
      { perfId: "BBB-222", startTime: "15:00" },
    ]);

    const fetchFn: FetchLike = async (url) => {
      if (url.includes("/wp-json/tribe/events/v1/events")) {
        return mockResponse({
          total_pages: 1,
          events: [
            {
              id: 13450,
              title: "Winter Wonderland",
              url: "https://amtshows.com/show/winter-wonderland/",
              start_date: "2026-12-03 00:00:00",
              end_date: "2026-12-03 23:59:59",
              all_day: true,
              categories: [{ slug: "original-show" }],
            },
            {
              id: 15093,
              title: "Elvis &#038; Friends",
              url: "https://amtshows.com/show/elvis/",
              start_date: "2026-12-05 19:30:00",
              end_date: "2026-12-05 19:30:00",
              all_day: false,
              categories: [{ slug: "celebrity-concerts" }],
            },
          ],
        });
      }
      if (url === "https://amtshows.com/show/winter-wonderland/") return mockResponse(showHtml);
      if (url === "https://amtshows.com/show/elvis/") {
        return mockResponse(`<a href="https://boxoffice.amtshows.com/online/mapSelect.asp?BOparam::WSmap::loadMap::performance_ids=CCC-333"><strong>See Tickets</strong></a>`);
      }
      if (url.endsWith("/v2/scrape")) {
        const value = JSON.stringify({
          "AAA-111": { totalSeats: 1154, availableSeats: 0, soldSeats: 1100, heldSeats: 54 },
          "CCC-333": { totalSeats: 1154, availableSeats: 601, soldSeats: 491, heldSeats: 62 },
          "BBB-222": null,
        });
        return mockResponse({ success: true, data: { actions: { javascriptReturns: [{ type: "string", value }] } } });
      }
      return mockResponse("not found", 404);
    };

    const events = await fetchAmtEvents({ startDate: "2026-11-30", endDate: "2026-12-06" }, fetchFn, () => {}, "https://crawl.test");
    assert.equal(events.length, 3);
    assert.deepEqual(
      events.map((e) => [e.status, e.totalSeats, e.availableSeats, e.soldSeats, e.capacityExact]),
      [
        ["sold_out", 1154, 0, 1100, true],
        ["scheduled", 1600, null, null, false],
        ["scheduled", 1154, 601, 491, true],
      ],
    );
    assert.equal(events[0]!.externalId, "13450:AAA-111");
    assert.equal(events[0]!.startTime, "10:30");
    assert.equal(events[1]!.externalId, "13450:BBB-222");
    assert.equal(events[1]!.startTime, "15:00");
    assert.equal(events[2]!.title, "Elvis & Friends");
    assert.equal(events[2]!.startTime, "19:30");
    assert.equal(events[2]!.endTime, null);

    // Without a crawl service the same listings come back with no seat-map counts, and nothing is scraped.
    const logs: string[] = [];
    const plain = await fetchAmtEvents(
      { startDate: "2026-11-30", endDate: "2026-12-06" },
      async (url, init) => {
        assert.ok(!url.endsWith("/v2/scrape"), "no scrape without CRAWL_URL");
        return fetchFn(url, init);
      },
      (m) => logs.push(m),
      "",
    );
    assert.deepEqual(plain.map((e) => e.capacityExact), [false, false, false]);
    assert.deepEqual(plain.map((e) => e.soldSeats), [null, null, null]);
    assert.match(logs.join("\n"), /skipped \(CRAWL_URL is not set\)/);
  });

  it("parses Magic & Wonder FareHarbor items and calendar while deduplicating Dinner & Show", async () => {
    const requested: string[] = [];
    const fetchFn: FetchLike = async (url) => {
      requested.push(url);
      if (url.endsWith("/items/")) {
        return mockResponse({
          items: [
            { pk: 512444, name: "Gift Card" },
            { pk: 498287, name: "Magic | Dinner & Show | WINTER WONDERLAND" },
            { pk: 439412, name: "Magic | Show Only | WINTER WONDERLAND" },
          ],
        });
      }
      if (url.includes("/items/439412/calendar/2026/12/")) {
        return mockResponse({
          calendar: {
            weeks: [{
              days: [{
                at: "2026-12-04",
                availabilities: [
                  { pk: 1868922934, start_at: "2026-12-04T19:00:00", end_at: "2026-12-04T21:00:00", capacity: 12 },
                  { pk: 1868922935, start_at: "2026-12-05T14:00:00", end_at: "2026-12-05T16:00:00", is_full: true },
                ],
              }],
            }],
          },
        });
      }
      if (url.includes("/items/439412/availabilities/1868922934/")) {
        return mockResponse({ availability: { bookable_capacity: 23, is_sold_out: false, is_bookable: true } });
      }
      if (url.includes("/items/439412/availabilities/1868922935/")) {
        return mockResponse({ availability: { bookable_capacity: 0, is_sold_out: true, is_bookable: false } });
      }
      return mockResponse({ calendar: { weeks: [] } });
    };

    const events = await fetchMagicAndWonderEvents({ startDate: "2026-12-01", endDate: "2026-12-07" }, fetchFn);
    assert.equal(requested.some((u) => u.includes("/498287/")), false);
    assert.equal(requested.some((u) => u.includes("/512444/")), false);
    assert.equal(events.length, 2);
    assert.equal(events[0]!.startTime, "19:00");
    assert.equal(events[0]!.endTime, "21:00");
    assert.equal(events[0]!.status, "scheduled");
    assert.equal(events[0]!.availableSeats, 23);
    assert.equal(events[0]!.totalSeats, 260);
    assert.equal(events[0]!.soldSeats, 237);
    assert.equal(events[0]!.capacityExact, false);
    assert.equal(events[1]!.status, "sold_out");
    assert.equal(events[1]!.availableSeats, 0);
  });

  it("parses Bird-in-Hand CSSTix show list, performance rows, and exact seat map", async () => {
    const listHtml = `<h4><strong>2026 CHRISTMAS RUSH</strong></h4><a href="event-details.php?e=198">Purchase</a>`;
    const detailHtml = `
      <table><tbody>
        <tr class="performance_table_row">
          <td><span class="visible-xs">12/04/2026</span></td>
          <td>1:00PM</td>
          <td><a href="tickets.php?e=198&amp;d=23225">Buy</a></td>
        </tr>
        <tr class="performance_table_row">
          <td><span class="visible-xs">12/04/2026</span></td>
          <td>7:00 PM</td>
          <td><span>Sold Out</span></td>
        </tr>
      </tbody></table>
    `;
    const chartHtml = `var wtSvgChartData = { seats: [{"status":"sold"},{"status":"sold"},{"status":"available"}] };`;
    assert.deepEqual(parseBirdInHandSeatCounts(chartHtml), { totalSeats: 3, availableSeats: 1, soldSeats: 2 });
    assert.deepEqual(parseBirdInHandShowList(listHtml), [{ showId: "198", title: "2026 CHRISTMAS RUSH" }]);
    const perfs = parseBirdInHandPerformances("198", "2026 CHRISTMAS RUSH", detailHtml, { startDate: "2026-12-01", endDate: "2026-12-07" });
    assert.equal(perfs.length, 2);
    assert.equal(perfs[0]!.externalId, "198:23225");
    assert.equal(perfs[0]!.startTime, "13:00");
    assert.equal(perfs[0]!.status, "scheduled");
    assert.equal(perfs[1]!.startTime, "19:00");
    assert.equal(perfs[1]!.status, "sold_out");

    const fetchFn: FetchLike = async (url) => {
      if (url.endsWith("events.php")) return mockResponse(listHtml);
      if (url.includes("tickets.php")) return mockResponse(chartHtml);
      return mockResponse(detailHtml);
    };
    const fetched = await fetchBirdInHandEvents({ startDate: "2026-12-01", endDate: "2026-12-07" }, fetchFn);
    assert.equal(fetched.length, 2);
    assert.equal(fetched[0]!.totalSeats, 3);
    assert.equal(fetched[0]!.soldSeats, 2);
    assert.equal(fetched[0]!.availableSeats, 1);
    assert.equal(fetched[0]!.capacityExact, true);
    assert.equal(fetched[1]!.availableSeats, 0);
    assert.equal(fetched[1]!.capacityExact, true);
  });

  it("parses Lancaster Mennonite / High Fine Arts Center WP events", async () => {
    const fetchFn: FetchLike = async () => mockResponse([
      {
        id: 62513,
        link: "https://www.lancastermennonite.org/event/choir/",
        title: { rendered: "Winter Choir Concert" },
        event_meta: {
          event_date: ["20261205"],
          event_date_end: ["20261205"],
          event_time: ["19:00:00"],
          event_time_end: ["21:00:00"],
        },
      },
      {
        id: 63016,
        link: "https://www.lancastermennonite.org/event/fest/",
        title: { rendered: "Choir Festival" },
        event_meta: {
          event_date: ["20261204"],
          event_date_end: ["20261206"],
          event_time: [""],
          event_time_end: [""],
        },
      },
    ]);
    const events = await fetchHighFineArtsEvents({ startDate: "2026-11-30", endDate: "2026-12-06" }, fetchFn);
    assert.equal(events.length, 4);
    assert.equal(events[0]!.startTime, "19:00");
    assert.equal(events[0]!.endTime, "21:00");
    assert.equal(events[0]!.allDay, false);
    assert.equal(events[1]!.allDay, true);
    assert.equal(events[1]!.externalId, "63016:2026-12-04");
  });
});

describe("collectCalendarVenues", () => {
  it("isolates a failing venue: the others are still collected", async () => {
    const concert: VenueEvent = {
      externalId: "e1",
      title: "Concert",
      eventDate: "2026-12-04",
      startTime: "19:30",
      endTime: null,
      allDay: false,
      category: "concert",
      status: "scheduled",
      url: "https://good.example/1",
      totalSeats: 1600,
      availableSeats: null,
      soldSeats: null,
      capacityExact: false,
    };
    const venue = { address: "1 Example St", sourceUrl: "https://example.test/api", timeZone: "America/New_York" };
    const logs: string[] = [];
    const result = await collectCalendarVenues({
      range: { startDate: "2026-11-30", endDate: "2026-12-06" },
      sources: [
        { ...venue, venueId: "good-venue", venueName: "Good Venue", fetchEvents: async () => [concert] },
        { ...venue, venueId: "broken-venue", venueName: "Broken Venue", fetchEvents: async () => { throw new Error("HTTP 503"); } },
      ],
      log: (msg) => logs.push(msg),
    });
    assert.deepEqual(result.venues, [{ venueId: "good-venue", venueName: "Good Venue", events: [concert] }]);
    assert.deepEqual(result.failed, ["broken-venue"]);
    assert.match(logs.join("\n"), /Broken Venue failed \(stored events kept\): HTTP 503/);
  });
});
