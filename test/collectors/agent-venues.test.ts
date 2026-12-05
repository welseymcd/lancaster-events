import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AGENT_VENUES,
  buildAgentPrompt,
  parseAgyStream,
  SPOOKY_NOOK_VENUE,
  collectAgentVenue,
  storedToAgentEvents,
  toVenueEvents,
  validateAgentEvents,
  WYNDHAM_VENUE,
} from "../../src/collectors/agent-venues.ts";
import type { AgentEvent, AgyRunResult } from "../../src/collectors/agent-venues.ts";

function ev(over: Partial<AgentEvent> = {}): AgentEvent {
  return {
    title: "Cold Wars 2027",
    startDate: "2027-02-04",
    endDate: "2027-02-07",
    startTime: "",
    endTime: "",
    category: "convention",
    status: "scheduled",
    sourceUrl: "https://hmgs.org/conventions/",
    evidence: "Cold Wars 2027 February 4-7, 2027 Wyndham Resort & Convention Center",
    ...over,
  };
}

function stream(steps: Array<{ tool: string; server?: string; name?: string; command?: string }>, events: unknown, status = "SUCCESS"): string {
  const lines = steps.map((s, i) =>
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: i,
        state: "DONE",
        step_type: "tool",
        tool_name: s.tool,
        tool_info: {
          name: s.tool,
          parameters: s.server ? { ServerName: s.server, ToolName: s.name, Arguments: {} } : s.command ? { CommandLine: s.command } : {},
        },
      },
    }),
  );
  lines.push(JSON.stringify({ event: "result", result: { status, structured_output: { events } } }));
  return lines.join("\n");
}

describe("agy stream parsing", () => {
  it("counts calls to the crawl server and returns structured events", () => {
    const run = parseAgyStream(stream([
      { tool: "call_mcp_tool", server: "crawl", name: "web_search" },
      { tool: "call_mcp_tool", server: "crawl", name: "scrape" },
      { tool: "view_file" },
    ], [ev()]));
    assert.equal(run.crawlCalls, 2);
    assert.deepEqual(run.violations, []);
    assert.equal((run.events as AgentEvent[]).length, 1);
  });

  it("flags built-in web tools and other MCP servers", () => {
    const run = parseAgyStream(stream([
      { tool: "search_web" },
      { tool: "read_url_content" },
      { tool: "browser_click_element" },
      { tool: "call_mcp_tool", server: "other-search", name: "google_search" },
    ], []));
    assert.deepEqual(run.violations, ["search_web", "read_url_content", "browser_click_element", "mcp other-search.google_search"]);
  });

  it("takes the crawl server name as a parameter", () => {
    const steps = [{ tool: "call_mcp_tool", server: "my-crawler", name: "scrape" }];
    assert.deepEqual(parseAgyStream(stream(steps, []), "my-crawler").crawlCalls, 1);
    assert.deepEqual(parseAgyStream(stream(steps, [])).violations, ["mcp my-crawler.scrape"]);
  });

  it("allows local shell commands but flags ones that can reach the network", () => {
    const run = parseAgyStream(stream([
      { tool: "run_command", command: 'grep -o -i "lancaster" /tmp/agent/steps/27/output.txt | head -5' },
      { tool: "run_command", command: "curl -s https://example.com" },
      { tool: "run_command", command: "python3 -c 'import urllib'" },
    ], []));
    assert.deepEqual(run.violations, ["run_command: curl -s https://example.com", "run_command: python3 -c 'import urllib'"]);
  });

  it("throws when the agy run did not succeed", () => {
    assert.throws(() => parseAgyStream(stream([], [], "ERROR")), /status ERROR/);
  });
});

describe("Wyndham event validation", () => {
  it("keeps good events, normalizes times, and rejects bad ones with reasons", () => {
    const { kept, rejected } = validateAgentEvents([
      ev({ startTime: "9:00 AM", endTime: "17:00" }),
      ev({ title: "No source", sourceUrl: "coldwars.org" }),
      ev({ title: "Backwards", startDate: "2027-02-07", endDate: "2027-02-04" }),
      ev({ title: "Fake date", startDate: "2027-02-30", endDate: "2027-02-30" }),
      ev({ title: "Too long", startDate: "2027-03-01", endDate: "2027-04-01" }),
      ev({ startTime: "" }),
      ev({ title: "Odd category", category: "festival" as AgentEvent["category"], startDate: "2027-05-01", endDate: "" }),
    ]);
    assert.equal(kept.length, 2);
    assert.equal(kept[0]!.startTime, "09:00");
    assert.equal(kept[1]!.category, "other");
    assert.equal(kept[1]!.endDate, "2027-05-01");
    assert.equal(rejected.length, 5);
    assert.match(rejected.join("\n"), /No source: no valid source URL/);
    assert.match(rejected.join("\n"), /duplicate/);
  });

  it("expands multi-day events into stable per-day ids, clipped to the window", () => {
    const days = toVenueEvents([ev({ startTime: "10:00", endTime: "18:00" })], "2027-02-05", "2027-12-31");
    assert.deepEqual(days.map((d) => d.externalId), [
      "cold-wars-2027-2027-02-04:2027-02-05",
      "cold-wars-2027-2027-02-04:2027-02-06",
      "cold-wars-2027-2027-02-04:2027-02-07",
    ]);
    assert.equal(days[0]!.allDay, false);
    assert.equal(days[0]!.totalSeats, null);
    assert.equal(days[0]!.url, "https://hmgs.org/conventions/");
    const allDay = toVenueEvents([ev()], "2027-01-01", "2027-12-31");
    assert.equal(allDay[0]!.allDay, true);
    assert.equal(allDay[0]!.startTime, null);
    assert.equal(allDay[0]!.endTime, null);
  });

  it("collapses stored days back into one known event for the prompt", () => {
    const known = storedToAgentEvents(toVenueEvents([ev()], "2027-01-01", "2027-12-31"));
    assert.equal(known.length, 1);
    assert.equal(known[0]!.startDate, "2027-02-04");
    assert.equal(known[0]!.endDate, "2027-02-07");
    const prompt = buildAgentPrompt({ venue: WYNDHAM_VENUE, today: "2026-12-06", windowStart: "2026-12-06", windowEnd: "2027-12-05", known });
    assert.match(prompt, /ONLY the crawl MCP tools/);
    assert.match(prompt, /Cold Wars 2027/);
  });

  it("builds a venue-specific prompt for every configured venue", () => {
    assert.equal(new Set(AGENT_VENUES.map((v) => v.venueId)).size, AGENT_VENUES.length);
    for (const venue of AGENT_VENUES) {
      const prompt = buildAgentPrompt({ venue, today: "2026-12-06", windowStart: "2026-12-06", windowEnd: "2027-12-05", known: [] });
      assert.ok(prompt.includes(`at ${venue.venueName}, ${venue.address}, from 2026-12-06 through 2027-12-05`));
      assert.ok(prompt.includes(venue.guide));
      assert.match(prompt, /ONLY the crawl MCP tools/);
    }
    const nook = buildAgentPrompt({ venue: SPOOKY_NOOK_VENUE, today: "2026-12-06", windowStart: "2026-12-06", windowEnd: "2027-12-05", known: [] });
    assert.match(nook, /Find only sports tournaments/);
    assert.match(nook, /expos, trade shows/);
    assert.match(nook, /Hamilton, Ohio/);
  });
});

describe("collectAgentVenue", () => {
  const window = { windowStart: "2027-02-01", windowEnd: "2027-02-14" };
  const ok = (events: unknown, crawlCalls = 3): (() => Promise<AgyRunResult>) => async () => ({ events, crawlCalls, violations: [] });

  it("returns per-day events for the window and names the crawl server in the prompt", async () => {
    let prompt = "";
    const result = await collectAgentVenue({
      venue: WYNDHAM_VENUE,
      ...window,
      today: "2027-01-31",
      stored: [],
      crawlServer: "my-crawler",
      runAgent: async (p) => {
        prompt = p;
        return { events: [ev()], crawlCalls: 2, violations: [] };
      },
      log: () => {},
    });
    assert.match(prompt, /ONLY the my-crawler MCP tools/);
    assert.equal(result.kept.length, 1);
    assert.deepEqual(result.events.map((e) => e.eventDate), ["2027-02-04", "2027-02-05", "2027-02-06", "2027-02-07"]);
  });

  it("keeps the current week's earlier days when run mid-week", async () => {
    // Run on Sunday 2027-02-07 with a Saturday-Sunday tournament in the current week.
    const result = await collectAgentVenue({
      venue: SPOOKY_NOOK_VENUE,
      ...window,
      today: "2027-02-07",
      stored: [],
      runAgent: ok([ev({ title: "Weekend Showcase", category: "sports", startDate: "2027-02-06", endDate: "2027-02-07" })]),
      log: () => {},
    });
    assert.deepEqual(result.events.map((e) => e.eventDate), ["2027-02-06", "2027-02-07"]);
  });

  it("keeps only tournaments at a sports complex", async () => {
    const result = await collectAgentVenue({
      venue: SPOOKY_NOOK_VENUE,
      ...window,
      today: "2027-01-31",
      stored: [],
      runAgent: ok([ev({ title: "Winter Slam", category: "sports" }), ev({ title: "Crop Expo", category: "expo" })]),
      log: () => {},
    });
    assert.deepEqual(result.kept.map((e) => e.title), ["Winter Slam"]);
    assert.deepEqual(result.rejected, ["Crop Expo: category expo is not tracked here"]);
  });

  it("retries once after a policy violation and uses the clean run", async () => {
    let calls = 0;
    const runAgent = async (): Promise<AgyRunResult> => {
      calls++;
      return calls === 1 ? { events: [], crawlCalls: 1, violations: ["search_web"] } : { events: [ev()], crawlCalls: 4, violations: [] };
    };
    const logs: string[] = [];
    const result = await collectAgentVenue({ venue: WYNDHAM_VENUE, ...window, today: "2027-01-31", stored: [], runAgent, log: (m) => logs.push(m) });
    assert.equal(calls, 2);
    assert.equal(result.kept.length, 1);
    assert.match(logs.join("\n"), /attempt 1 rejected: agent used web tools other than crawl \(search_web\)/);
  });

  it("fails when the agent used other web tools or never used the crawl server", async () => {
    await assert.rejects(
      collectAgentVenue({ venue: WYNDHAM_VENUE, ...window, today: "2027-01-31", stored: [], runAgent: async () => ({ events: [ev()], crawlCalls: 2, violations: ["search_web"] }), log: () => {} }),
      /other than crawl \(search_web\); nothing saved/,
    );
    await assert.rejects(
      collectAgentVenue({ venue: WYNDHAM_VENUE, ...window, today: "2027-01-31", stored: [], runAgent: ok([ev()], 0), log: () => {} }),
      /no crawl calls/,
    );
  });

  it("refuses a run that drops most known events, and passes known events to the agent", async () => {
    const stored = toVenueEvents(
      ["A", "B", "C", "D"].map((t, i) => ev({ title: t, startDate: `2027-02-0${i + 1}`, endDate: `2027-02-0${i + 1}` })),
      "2027-01-01",
      "2027-12-31",
    );
    let prompt = "";
    await assert.rejects(
      collectAgentVenue({
        venue: WYNDHAM_VENUE,
        ...window,
        today: "2027-01-31",
        stored,
        runAgent: async (p) => {
          prompt = p;
          return { events: [ev({ title: "A", startDate: "2027-02-01", endDate: "2027-02-01" })], crawlCalls: 3, violations: [] };
        },
        log: () => {},
      }),
      /returned 1 event\(s\) but 4 were known/,
    );
    assert.match(prompt, /"title":"D"/);
  });
});
