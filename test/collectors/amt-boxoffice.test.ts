import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import { amtSeatScript, countAmtSeatMap, fetchAmtSeatCounts } from "../../src/collectors/amt-boxoffice.ts";
import type { FetchLike } from "../../src/collectors/venues.ts";

// Mirrors the live page: first section as SVG circles, the rest as inline seats.push calls.
const SEAT_MAP = `
<h3>Reed Timmer</h3>
<circle role="button" r="5" class="seatA" id="C-1" data-status="A" cx="1" data-seat-section="ORCHESTRA - LEFT"></circle>
<circle role="button" r="2" class="seatS" id="C-2" stroke="#15C988" data-status="S" cx="2"></circle>
<circle role="button" r="2" class="seatu" id="C-3" data-status="U" cx="3"></circle>
<circle r="40" class="legend"></circle>
<script>
sectionSeatData["X"].seats.push({id:"J-1",r:2,statusText:"S",status:"S",interactive:false,tsDesc:"ORCHESTRA - RIGHT P 315",seatRow:"P"});
sectionSeatData["X"].seats.push({id:"J-2",r:5,statusText:"A",status:"A",interactive:true,stroke:null,tsDesc:"ORCHESTRA - RIGHT P 314"});
sectionSeatData["X"].seats.push({id:"J-3",r:5,statusText:"A",status:"A",interactive:true,tsDesc:"MEZZANINE P 1"});
sectionSeatData["X"].seats.push({id:"C-1",r:5,statusText:"A",status:"A"});
</script>`;

describe("AMT box office seat maps", () => {
  it("counts circle and inline seats, deduped by id", () => {
    assert.deepEqual(countAmtSeatMap(SEAT_MAP), { totalSeats: 6, availableSeats: 3, soldSeats: 2, heldSeats: 1 });
    assert.equal(countAmtSeatMap("<h1>Just a moment...</h1>"), null);
  });

  it("builds a self-contained browser script that counts each fetched map", async () => {
    const requested: string[] = [];
    const sandbox = {
      fetch: async (url: string) => {
        requested.push(url);
        return url.endsWith("=BAD") ? new Response("no", { status: 500 }) : new Response(SEAT_MAP);
      },
      JSON,
      Map,
      Promise,
    };
    const result = await vm.runInNewContext(amtSeatScript(["P-1", "P-2", "BAD"]), sandbox);
    assert.deepEqual(JSON.parse(result as string), {
      "P-1": { totalSeats: 6, availableSeats: 3, soldSeats: 2, heldSeats: 1 },
      "P-2": { totalSeats: 6, availableSeats: 3, soldSeats: 2, heldSeats: 1 },
      BAD: null,
    });
    assert.ok(requested.every((u) => u.startsWith("https://boxoffice.amtshows.com/online/mapSelect.asp?")));
  });

  it("posts chunks to the crawl service with its key, retries a failed session once, and drops unread maps", async () => {
    const bodies: Array<{ url: string; actions: Array<{ type: string; script?: string }> }> = [];
    let calls = 0;
    const fetchFn: FetchLike = async (url, init) => {
      assert.equal(url, "https://crawl.test/v2/scrape");
      assert.equal((init?.headers as Record<string, string>).authorization, "Bearer test-key");
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ success: false, code: "SCRAPE_ALL_ENGINES_FAILED" }), { status: 500 });
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const value = JSON.stringify({ "P-1": { totalSeats: 1154, availableSeats: 601, soldSeats: 491, heldSeats: 62 }, "P-2": null });
      return new Response(JSON.stringify({ success: true, data: { actions: { javascriptReturns: [{ type: "string", value }] } } }));
    };
    const logs: string[] = [];
    const seats = await fetchAmtSeatCounts(["P-1", "P-2", "P-1"], { fetchFn, crawlUrl: "https://crawl.test/", apiKey: "test-key", log: (m) => logs.push(m) });
    assert.equal(calls, 2);
    assert.equal(logs.length, 1);
    assert.deepEqual([...seats.keys()], ["P-1"]);
    assert.equal(seats.get("P-1")!.soldSeats, 491);
    assert.match(bodies[0]!.url, /performance_ids=P-1$/);
    assert.match(bodies[0]!.actions[1]!.script!, /\["P-1","P-2"\]/);
  });
});
