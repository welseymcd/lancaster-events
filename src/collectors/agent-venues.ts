/**
 * Event venues with no usable public calendar, researched by an agent.
 *
 * A weekly headless `agy` run per venue searches organizers' sites through one web-crawl MCP server
 * (web_search + scrape) and returns structured events. This module checks from the run's own tool
 * log that the agent used only that server for web access, validates what it returned, and turns it
 * into per-day VenueEvents. Seat counts are unknown (null) for every agent event.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDaysYmd, parseTimeToHhMm } from "./venues.ts";
import type { VenueEvent, VenueInfo } from "./venues.ts";

export interface AgentVenue extends VenueInfo {
  /** Venue-specific search instructions for the agent prompt. */
  guide: string;
  /** When set, events in other categories are rejected (sports complexes keep only tournaments). */
  onlyCategories?: readonly AgentEventCategory[];
}

/** What counts as an event at a sports complex (shared by the sports venues). */
const SPORTS_SCOPE =
  "Find only sports tournaments: multi-team tournaments, showcases, championships, qualifiers, and meets that bring visiting teams and families, all with category 'sports'. Exclude everything else: leagues, camps, clinics, classes, practices, open play, recurring programs, and non-tournament events such as expos, trade shows, conventions, dances, concerts, shows, and parties.";

export const WYNDHAM_VENUE: AgentVenue = {
  venueId: "wyndham-lancaster",
  venueName: "Wyndham Lancaster Resort & Convention Center",
  address: "2300 Lincoln Highway East, Lancaster, PA 17602",
  sourceUrl: "https://www.wyndhamresortlancaster.com/",
  timeZone: "America/New_York",
  guide: [
    "The Wyndham publishes no event calendar, so search organizers' sites: conventions (gaming, fan, hobby), expos and trade shows, dance/cheer/music competitions, sports tournaments, and similar public events. The venue was formerly called the Host Resort; its convention center is also listed at 2285 Lincoln Hwy E. Exclude events at other Wyndham hotels.",
    "",
    "Be thorough: run at least 12 different web_search queries before answering. Cover the venue name (\"Wyndham Lancaster Resort\", \"Wyndham Resort & Convention Center Lancaster\", \"2300 Lincoln Highway East\") combined with each of: convention, expo, trade show, dance competition, cheer, tournament, wargaming/HMGS, fan convention, craft or book show, and each calendar year in the window. When an organizer runs several events here (for example HMGS runs Cold Wars, Historicon and Fall In!), check its schedule page for all of them. For dance competitions, also scrape https://dancefinder.net/dance-competitions/lancaster and keep the ones whose venue is this Wyndham. Scrape a page whenever a search snippet does not clearly give both the venue and the dates.",
  ].join("\n"),
};

export const SPOOKY_NOOK_VENUE: AgentVenue = {
  venueId: "spooky-nook-sports",
  venueName: "Spooky Nook Sports",
  address: "75 Champ Blvd, Manheim, PA 17545",
  sourceUrl: "https://www.spookynooksports.com/manheim/events-calendar",
  timeZone: "America/New_York",
  onlyCategories: ["sports"],
  guide: [
    `${SPORTS_SCOPE} Spooky Nook is the largest indoor sports complex in North America (also listed at 2913 Spooky Nook Rd, Manheim). Exclude its other location, Spooky Nook Sports Champion Mill in Hamilton, Ohio.`,
    "",
    "Start by scraping https://www.spookynooksports.com/manheim/events-calendar and https://thetourneylist.com/venues/spooky-nook-sports-manheim-pa/. Then be thorough: run at least 12 different web_search queries before answering. Combine \"Spooky Nook\" (and \"75 Champ Blvd\") and \"tournament\" with each of: volleyball, basketball, field hockey, wrestling, soccer or futsal, lacrosse, softball or baseball, gymnastics, cheer, archery (the Lancaster Archery Classic), pickleball, and each calendar year in the window. When an organizer runs several events here (volleyball and basketball event companies, field hockey clubs), check its schedule page for all of them. Scrape a page whenever a search snippet does not clearly give both the venue and the dates.",
  ].join("\n"),
};

export const CLASSICS_SOCCER_PARK_VENUE: AgentVenue = {
  venueId: "classics-soccer-park",
  venueName: "Classics Soccer Park",
  address: "1471 Lancaster Road (PA Route 72), Manheim, PA 17545",
  sourceUrl: "https://www.paclassics.org/fields/classics-soccer-park",
  timeZone: "America/New_York",
  onlyCategories: ["sports"],
  guide: [
    `${SPORTS_SCOPE} Classics Soccer Park is a 10-field outdoor soccer park, home of the Pennsylvania Classics soccer club; it is also listed at 1461 Lancaster Road. Multi-site tournaments count when a page lists this park as one of their venues or as tournament headquarters.`,
    "",
    "Start with https://www.paclassics.org and its tournament pages (for example the Challenger Invitational, Alliance Cup and Mid-Atlantic Cup) for each tournament's dates. Then run at least 8 different web_search queries: \"Classics Soccer Park\" combined with tournament, showcase, cup, invitational, lacrosse, and each calendar year in the window, plus \"1471 Lancaster Road Manheim\". Scrape a page whenever a search snippet does not clearly give both the venue and the dates.",
  ].join("\n"),
};

/** Every venue the weekly agent run covers, in run order. */
export const AGENT_VENUES: readonly AgentVenue[] = [WYNDHAM_VENUE, SPOOKY_NOOK_VENUE, CLASSICS_SOCCER_PARK_VENUE];

/** Weeks of events each agent run covers, starting with the current Monday. */
export const AGENT_VENUE_WEEKS = 52;
/** Longest event accepted; longer spans are almost always misreads. */
const MAX_EVENT_DAYS = 14;

export type AgentEventCategory = "convention" | "expo" | "competition" | "sports" | "other";
const CATEGORIES: readonly AgentEventCategory[] = ["convention", "expo", "competition", "sports", "other"];

/** One event as the agent reports it (empty strings stand for "unknown"). */
export interface AgentEvent {
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  category: AgentEventCategory;
  status: "scheduled" | "cancelled";
  sourceUrl: string;
  evidence: string;
}

export const AGENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["events"],
  properties: {
    events: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "startDate", "endDate", "startTime", "endTime", "category", "status", "sourceUrl", "evidence"],
        properties: {
          title: { type: "string", description: "Public event name, without the venue name" },
          startDate: { type: "string", description: "First day, YYYY-MM-DD" },
          endDate: { type: "string", description: "Last day, YYYY-MM-DD (same as startDate for one-day events)" },
          startTime: { type: "string", description: "Daily start as HH:MM 24-hour, or empty when unknown" },
          endTime: { type: "string", description: "Daily end as HH:MM 24-hour, or empty when unknown" },
          category: { type: "string", enum: CATEGORIES },
          status: { type: "string", enum: ["scheduled", "cancelled"] },
          sourceUrl: { type: "string", description: "The page that states this event is at the venue, with its dates" },
          evidence: { type: "string", description: "Short quote from sourceUrl naming the venue and the dates" },
        },
      },
    },
  },
} as const;

/** The MCP server name the agent's web tools live under (its own MCP config must register it). */
export const DEFAULT_CRAWL_SERVER = "crawl";

export function buildAgentPrompt(args: {
  venue: AgentVenue;
  today: string;
  windowStart: string;
  windowEnd: string;
  known: AgentEvent[];
  crawlServer?: string;
}): string {
  const { venue } = args;
  const crawl = args.crawlServer ?? DEFAULT_CRAWL_SERVER;
  return [
    `Today is ${args.today}. Find every public event scheduled at ${venue.venueName}, ${venue.address}, from ${args.windowStart} through ${args.windowEnd}.`,
    "",
    `Web access: use ONLY the ${crawl} MCP tools — web_search to find pages and scrape to read them. Do not use search_web, read_url_content, any browser tool, or any other MCP server for web access. Do not use run_command at all (no shell, no Python, no curl): when a tool result is saved to a file, read it with view_file or grep_search.`,
    "",
    venue.guide,
    "",
    "Rules:",
    "- Include an event only when a page you read states it is at this venue and gives its dates. Put that page in sourceUrl and a short quote in evidence. Never guess dates or invent URLs.",
    "- Exclude private events (weddings, company meetings, private rentals) and events at other locations with a similar name.",
    "- Multi-day events are one entry with startDate and endDate. Use empty strings for unknown times.",
    "- Re-check each previously known event below. Keep it unless a source shows it moved or cancelled (then fix it or set status 'cancelled'). Correct its details when a source disagrees.",
    "",
    `Previously known events (JSON): ${JSON.stringify(args.known)}`,
    "",
    "Return the complete, updated list of events in the window.",
  ].join("\n");
}

/* -------------------------------------------------------------------------- */
/* agy run + tool policy                                                       */
/* -------------------------------------------------------------------------- */

/** agy built-in tools that reach the web without going through the crawl server. */
const OFF_POLICY_TOOLS = new Set([
  "search_web",
  "read_url_content",
  "open_browser_url",
  "read_browser_page",
  "execute_browser_javascript",
  "browser_subagent",
]);

/** Shell commands that could reach the web; local commands (grep over saved scrape output) are fine. */
const NETWORK_COMMAND = /\b(curl|wget|aria2c|lynx|w3m|links|nc|ncat|socat|telnet|ssh|scp|sftp|rsync|ftp|python3?|node|deno|bun|npx|perl|ruby|php|http|httpie)\b|:\/\//i;

export interface AgyRunResult {
  events: unknown;
  crawlCalls: number;
  violations: string[];
}

/**
 * Parse agy `--output-format stream-json` output: the final structured output plus every tool call
 * made. A call to an MCP server whose name starts with crawlServer counts as a crawl call; any other
 * web-capable tool, MCP server or networked shell command is a violation.
 */
export function parseAgyStream(ndjson: string, crawlServer: string = DEFAULT_CRAWL_SERVER): AgyRunResult {
  let events: unknown = undefined;
  let crawlCalls = 0;
  const violations: string[] = [];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const step = msg.step_update as
      | { state?: string; tool_name?: string; tool_info?: { parameters?: { ServerName?: string; ToolName?: string; CommandLine?: string } } }
      | undefined;
    if (step?.tool_name && step.state === "DONE") {
      const tool = step.tool_name;
      if (tool === "call_mcp_tool") {
        const server = step.tool_info?.parameters?.ServerName ?? "";
        const name = step.tool_info?.parameters?.ToolName ?? "";
        if (server.startsWith(crawlServer)) crawlCalls++;
        else violations.push(`mcp ${server}.${name}`);
      } else if (tool === "run_command") {
        const command = step.tool_info?.parameters?.CommandLine ?? "";
        if (!command || NETWORK_COMMAND.test(command)) violations.push(`run_command: ${command.slice(0, 120) || "(unknown)"}`);
      } else if (OFF_POLICY_TOOLS.has(tool) || tool.startsWith("browser_")) {
        violations.push(tool);
      }
    }
    const result = msg.result as { status?: string; structured_output?: { events?: unknown } } | undefined;
    if (msg.event === "result" && result) {
      if (result.status !== "SUCCESS") throw new Error(`agy run ended with status ${result.status ?? "unknown"}`);
      events = result.structured_output?.events;
    }
  }
  return { events, crawlCalls, violations };
}

export type AgentRunner = (prompt: string) => Promise<AgyRunResult>;

/**
 * Run `agy` headless in an empty scratch directory and return its parsed stream. AGY_BIN (default
 * `agy` on PATH) and AGY_MODEL (default: agy's own) choose the binary and model.
 */
export function agyRunner(opts: { bin?: string; model?: string; crawlServer?: string; timeoutSeconds?: number } = {}): AgentRunner {
  const bin = opts.bin ?? (process.env.AGY_BIN || "agy");
  const model = opts.model ?? (process.env.AGY_MODEL || undefined);
  const timeoutSeconds = opts.timeoutSeconds ?? 1200;
  return async (prompt) => {
    const dir = mkdtempSync(join(tmpdir(), "venue-agy-"));
    try {
      const schemaPath = join(dir, "schema.json");
      writeFileSync(schemaPath, JSON.stringify(AGENT_SCHEMA));
      const args = [
        "--print", prompt,
        "--json-schema", schemaPath,
        "--output-format", "stream-json",
        ...(model ? ["--model", model] : []),
        "--dangerously-skip-permissions",
        "--print-timeout", `${timeoutSeconds}s`,
      ];
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(bin, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let errTail = "";
        child.stdout.on("data", (b: Buffer) => { out += b.toString("utf8"); });
        child.stderr.on("data", (b: Buffer) => { errTail = (errTail + b.toString("utf8")).slice(-500); });
        const killer = setTimeout(() => child.kill("SIGTERM"), (timeoutSeconds + 60) * 1000);
        child.on("error", (e) => { clearTimeout(killer); reject(e); });
        child.on("close", (code) => {
          clearTimeout(killer);
          if (code === 0) resolve(out);
          else reject(new Error(`agy exited ${code}${errTail.trim() ? `: ${errTail.trim().split("\n").pop()}` : ""}`));
        });
      });
      return parseAgyStream(stdout, opts.crawlServer);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Validation and conversion                                                   */
/* -------------------------------------------------------------------------- */

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function realYmd(s: string): boolean {
  if (!YMD.test(s)) return false;
  return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "event";
}

/** Validate agent events; returns kept events plus a reason for each rejected one. */
export function validateAgentEvents(raw: unknown): { kept: AgentEvent[]; rejected: string[] } {
  if (!Array.isArray(raw)) throw new Error("agent returned no events array");
  const kept: AgentEvent[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const e = item as Partial<AgentEvent>;
    const title = typeof e.title === "string" ? e.title.replace(/\s+/g, " ").trim() : "";
    const label = title || "(untitled)";
    const startDate = String(e.startDate ?? "");
    const endDate = String(e.endDate ?? "") || startDate;
    const url = String(e.sourceUrl ?? "").trim();
    if (!title) { rejected.push(`${label}: no title`); continue; }
    if (!realYmd(startDate) || !realYmd(endDate) || endDate < startDate) { rejected.push(`${label}: bad dates ${startDate}..${endDate}`); continue; }
    if (addDaysYmd(startDate, MAX_EVENT_DAYS - 1) < endDate) { rejected.push(`${label}: longer than ${MAX_EVENT_DAYS} days`); continue; }
    if (!/^https?:\/\/\S+$/.test(url) || url.length > 2048) { rejected.push(`${label}: no valid source URL`); continue; }
    const key = `${slugify(title)}|${startDate}`;
    if (seen.has(key)) { rejected.push(`${label}: duplicate`); continue; }
    seen.add(key);
    kept.push({
      title,
      startDate,
      endDate,
      startTime: parseTimeToHhMm(String(e.startTime ?? "")) ?? "",
      endTime: parseTimeToHhMm(String(e.endTime ?? "")) ?? "",
      category: CATEGORIES.includes(e.category as AgentEventCategory) ? (e.category as AgentEventCategory) : "other",
      status: e.status === "cancelled" ? "cancelled" : "scheduled",
      sourceUrl: url,
      evidence: String(e.evidence ?? "").slice(0, 300),
    });
  }
  return { kept, rejected };
}

/** Expand each agent event into one VenueEvent per day inside [windowStart, windowEnd]. */
export function toVenueEvents(events: AgentEvent[], windowStart: string, windowEnd: string): VenueEvent[] {
  const out: VenueEvent[] = [];
  for (const e of events) {
    const base = `${slugify(e.title)}-${e.startDate}`;
    for (let day = e.startDate; day <= e.endDate; day = addDaysYmd(day, 1)) {
      if (day < windowStart || day > windowEnd) continue;
      const startTime = e.startTime || null;
      const endTime = e.endTime && e.endTime !== e.startTime ? e.endTime : null;
      out.push({
        externalId: `${base}:${day}`,
        title: e.title,
        eventDate: day,
        startTime: startTime ?? null,
        endTime: startTime ? endTime : null,
        allDay: !startTime,
        category: e.category,
        status: e.status,
        url: e.sourceUrl,
        totalSeats: null,
        availableSeats: null,
        soldSeats: null,
        capacityExact: false,
      });
    }
  }
  return out;
}

/** Collapse stored per-day events back into one agent-style entry per event, for the prompt. */
export function storedToAgentEvents(stored: VenueEvent[]): AgentEvent[] {
  const byBase = new Map<string, VenueEvent[]>();
  for (const e of stored) {
    const base = e.externalId.split(":")[0]!;
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(e);
  }
  return [...byBase.values()].map((days) => {
    days.sort((a, b) => a.eventDate.localeCompare(b.eventDate));
    const first = days[0]!;
    return {
      title: first.title,
      startDate: first.eventDate,
      endDate: days[days.length - 1]!.eventDate,
      startTime: first.startTime ?? "",
      endTime: first.endTime ?? "",
      category: CATEGORIES.includes(first.category as AgentEventCategory) ? (first.category as AgentEventCategory) : "other",
      status: first.status === "cancelled" ? "cancelled" : "scheduled",
      sourceUrl: first.url ?? "",
      evidence: "",
    };
  });
}

/* -------------------------------------------------------------------------- */
/* One venue's run                                                             */
/* -------------------------------------------------------------------------- */

export interface AgentVenueResult {
  /** Per-day events on windowStart..windowEnd, ready to store. */
  events: VenueEvent[];
  /** Agent events kept (a multi-day event counts once). */
  kept: AgentEvent[];
  rejected: string[];
  crawlCalls: number;
}

/**
 * Ask the agent for one venue's events on windowStart..windowEnd. `stored` is what the database
 * already holds for the venue; it goes into the prompt as known events and backs the drop guard.
 * Throws, so the caller stores nothing, when both attempts break the tool policy or when the run
 * loses most known events.
 */
export async function collectAgentVenue(args: {
  venue: AgentVenue;
  windowStart: string;
  windowEnd: string;
  today: string;
  stored: VenueEvent[];
  runAgent: AgentRunner;
  crawlServer?: string;
  log: (message: string) => void;
}): Promise<AgentVenueResult> {
  const { venue, windowStart, windowEnd } = args;
  const tag = venue.venueId;
  const crawl = args.crawlServer ?? DEFAULT_CRAWL_SERVER;
  const known = storedToAgentEvents(args.stored.filter((e) => e.eventDate >= windowStart && e.eventDate <= windowEnd));

  args.log(`${tag}: asking the agent for events ${windowStart}..${windowEnd} (${known.length} known)`);
  const prompt = buildAgentPrompt({ venue, today: args.today, windowStart, windowEnd, known, crawlServer: crawl });
  // Agent runs vary; a run that breaks the tool policy gets one retry before the venue fails.
  let run: AgyRunResult | undefined;
  let policyError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const candidate = await args.runAgent(prompt);
    policyError =
      candidate.violations.length > 0
        ? `agent used web tools other than ${crawl} (${[...new Set(candidate.violations)].join(", ")})`
        : candidate.crawlCalls === 0
          ? `agent made no ${crawl} calls`
          : "";
    if (!policyError) {
      run = candidate;
      break;
    }
    args.log(`${tag}: attempt ${attempt} rejected: ${policyError}`);
  }
  if (!run) throw new Error(`${policyError}; nothing saved`);
  const validated = validateAgentEvents(run.events);
  const rejected = validated.rejected;
  const kept = validated.kept.filter((e) => {
    if (!venue.onlyCategories || venue.onlyCategories.includes(e.category)) return true;
    rejected.push(`${e.title}: category ${e.category} is not tracked here`);
    return false;
  });
  for (const r of rejected) args.log(`${tag}: rejected ${r}`);

  // A run that loses most known events is more likely a failed search than mass cancellations.
  const knownActive = known.filter((e) => e.status === "scheduled").length;
  if (knownActive >= 4 && kept.length < Math.ceil(knownActive / 2)) {
    throw new Error(`agent returned ${kept.length} event(s) but ${knownActive} were known; nothing saved`);
  }

  const events = toVenueEvents(kept, windowStart, windowEnd);
  args.log(`${tag}: ${kept.length} event(s), ${events.length} event-day(s) (${crawl} calls: ${run.crawlCalls})`);
  for (const e of kept) {
    const span = e.endDate === e.startDate ? e.startDate : `${e.startDate}..${e.endDate}`;
    args.log(`  ${span}  ${e.title}${e.status === "cancelled" ? " [cancelled]" : ""}  <${e.sourceUrl}>`);
  }
  return { events, kept, rejected, crawlCalls: run.crawlCalls };
}
