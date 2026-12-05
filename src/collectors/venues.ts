// Venues with a public calendar API: American Music Theatre (Tribe Events REST plus box-office seat
// maps), Magic & Wonder (FareHarbor), Bird-in-Hand Stage (CSSTix) and the High Fine Arts Center
// (WordPress REST). Each fetcher returns normalized VenueEvents; collectCalendarVenues() runs them
// one at a time and isolates failures, so one broken venue never blocks the others.

import { fetchAmtSeatCounts, type AmtSeatCounts } from "./amt-boxoffice.ts";

export type VenueEventStatus = "scheduled" | "sold_out" | "cancelled";

/** One event on one day, as every collector reports it. Seat counts are null when unknown. */
export interface VenueEvent {
  externalId: string;
  title: string;
  eventDate: string;
  startTime: string | null;
  endTime: string | null;
  allDay: boolean;
  category: string | null;
  status: VenueEventStatus;
  url: string | null;
  totalSeats: number | null;
  availableSeats: number | null;
  soldSeats: number | null;
  /** true when the seat counts come from the box office's own seat map, not an estimate. */
  capacityExact: boolean;
}

/** One venue's events from one collector run. */
export interface CollectedVenue {
  venueId: string;
  venueName: string;
  events: VenueEvent[];
}

export interface CollectResult {
  venues: CollectedVenue[];
  /** Venue ids whose fetch failed; their stored rows are left as they are. */
  failed: string[];
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface VenueInfo {
  venueId: string;
  venueName: string;
  /** Public street address; agent prompts use it to tell the venue from similarly named places. */
  address: string;
  sourceUrl: string;
  timeZone: string;
}

export interface VenueSource extends VenueInfo {
  fetchEvents(range: DateRange, fetchFn: FetchLike, log: (message: string) => void): Promise<VenueEvent[]>;
}

export interface DateRange {
  startDate: string;
  endDate: string;
}

const DEFAULT_TZ = "America/New_York";
const REQUEST_HEADERS = {
  "user-agent": "lancaster-events/1.0",
  accept: "application/json, text/html, */*",
};

/** Decode common HTML entities found in WordPress / ticketing responses. */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&ndash;/g, "–")
    .replace(/&mdash;/g, "—")
    .replace(/\s+/g, " ")
    .trim();
}

/** Parse "1:00PM", "7:30 pm", "10:30AM", or "19:30:00" into 24-hour "HH:MM". */
export function parseTimeToHhMm(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m12 = trimmed.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (m12) {
    let hour = Number(m12[1]);
    const minute = Number(m12[2]);
    const meridiem = m12[3]!.toLowerCase();
    if (hour < 1 || hour > 12 || minute > 59) return null;
    if (meridiem === "am") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  const m24 = trimmed.match(/^(\d{2}):(\d{2})(?::\d{2})?$/);
  if (m24) {
    const hour = Number(m24[1]);
    const minute = Number(m24[2]);
    if (hour > 23 || minute > 59) return null;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  return null;
}

/** Add `days` calendar days to a YYYY-MM-DD date string. */
export function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Compute the Monday YYYY-MM-DD of the week containing `ymd`. */
export function mondayOfYmd(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Return unique { year, month } pairs covered by [startDate, endDate]. */
export function monthsInRange(startDate: string, endDate: string): Array<{ year: number; month: number }> {
  const out: Array<{ year: number; month: number }> = [];
  let y = Number(startDate.slice(0, 4));
  let m = Number(startDate.slice(5, 7));
  const endY = Number(endDate.slice(0, 4));
  const endM = Number(endDate.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    out.push({ year: y, month: m });
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/.test(trimmed) || trimmed.length > 2048) return null;
  return trimmed;
}

async function fetchText(fetchFn: FetchLike, url: string): Promise<string> {
  const resp = await fetchFn(url, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return await resp.text();
}

async function fetchJson<T>(fetchFn: FetchLike, url: string): Promise<T> {
  const resp = await fetchFn(url, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return (await resp.json()) as T;
}

/** Run async work over `items` with bounded concurrency so seat lookups stay fast and polite. */
async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/* -------------------------------------------------------------------------- */
/* 1. American Music Theatre (The Events Calendar / Tribe REST API v1)        */
/* -------------------------------------------------------------------------- */

interface TribeEventsResponse {
  events?: Array<{
    id?: number;
    title?: string;
    url?: string;
    start_date?: string;
    end_date?: string;
    all_day?: boolean;
    categories?: Array<{ slug?: string }>;
  }>;
  total_pages?: number;
}

/** Parse multi-showtime buttons from an AMT all-day show page HTML. */
export function parseAmtShowtimes(html: string): Array<{ perfId: string; startTime: string }> {
  const out: Array<{ perfId: string; startTime: string }> = [];
  const seen = new Set<string>();
  const re = /performance_ids=([A-Za-z0-9-]+)[^>]*>[\s\S]{0,160}?<strong>([^<]+)<\/strong>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const perfId = m[1]!;
    const startTime = parseTimeToHhMm(decodeHtmlEntities(m[2]!));
    if (startTime && !seen.has(perfId)) {
      seen.add(perfId);
      out.push({ perfId, startTime });
    }
  }
  return out;
}

/** Every distinct box-office performance id linked from an AMT show page, in page order. */
export function parseAmtPerformanceIds(html: string): string[] {
  return [...new Set([...html.matchAll(/performance_ids=([A-Za-z0-9-]+)/g)].map((m) => m[1]!))];
}

type TribeEvent = NonNullable<TribeEventsResponse["events"]>[number];

/** Expand Tribe listings into performances (one per showtime button) carrying their box-office ids. */
async function amtPerformances(
  range: DateRange,
  listings: TribeEvent[],
  fetchFn: FetchLike,
): Promise<Array<VenueEvent & { perfId: string | null }>> {
  const perShow = await mapConcurrent(listings, 4, async (ev) => {
    const id = ev.id;
    const title = decodeHtmlEntities(ev.title ?? "");
    const startRaw = ev.start_date ?? "";
    const eventDate = startRaw.slice(0, 10);
    if (!id || !title || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return [];
    if (eventDate < range.startDate || eventDate > range.endDate) return [];
    const category = ev.categories?.find((c) => c.slug)?.slug ?? null;
    const url = normalizeUrl(ev.url);
    const base = {
      title,
      eventDate,
      category,
      status: "scheduled" as const,
      url,
      totalSeats: 1600,
      availableSeats: null,
      soldSeats: null,
      capacityExact: false,
    };

    let showtimes: Array<{ perfId: string; startTime: string }> = [];
    let perfIds: string[] = [];
    if (url) {
      try {
        const html = await fetchText(fetchFn, url);
        showtimes = parseAmtShowtimes(html);
        perfIds = parseAmtPerformanceIds(html);
      } catch {
        // Keep the Tribe listing (without seat counts) if the show page is unavailable.
      }
    }
    // Multiple showtime buttons (Christmas show days, matinee + evening concerts) are separate performances.
    if (showtimes.length >= 2 || (ev.all_day && showtimes.length === 1)) {
      return showtimes.map((st) => ({
        ...base,
        externalId: `${id}:${st.perfId}`,
        startTime: st.startTime,
        endTime: null,
        allDay: false,
        perfId: st.perfId,
      }));
    }

    const startTime = ev.all_day ? null : parseTimeToHhMm(startRaw.slice(11, 19));
    const endRaw = ev.end_date ?? "";
    const rawEnd = ev.all_day ? null : parseTimeToHhMm(endRaw.slice(11, 19));
    return [{
      ...base,
      externalId: String(id),
      startTime,
      endTime: rawEnd && rawEnd !== startTime ? rawEnd : null,
      allDay: Boolean(ev.all_day),
      perfId: perfIds.length === 1 ? perfIds[0]! : null,
    }];
  });
  return perShow.flat();
}

/**
 * AMT events. With a crawl service configured (CRAWL_URL, and CRAWL_API_KEY when the service wants
 * one; see amt-boxoffice.ts) each performance also
 * gets exact seat counts from its box-office seat map; without one, seats stay null.
 */
export async function fetchAmtEvents(
  range: DateRange,
  fetchFn: FetchLike = fetch,
  log: (message: string) => void = () => {},
  crawlUrl: string | undefined = process.env.CRAWL_URL,
): Promise<VenueEvent[]> {
  const listings: TribeEvent[] = [];
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages && page <= 20) {
    const qs = new URLSearchParams({
      start_date: range.startDate,
      end_date: range.endDate,
      per_page: "50",
      page: String(page),
    });
    const data = await fetchJson<TribeEventsResponse>(
      fetchFn,
      `https://amtshows.com/wp-json/tribe/events/v1/events?${qs.toString()}`,
    );
    totalPages = typeof data.total_pages === "number" ? data.total_pages : 1;
    listings.push(...(data.events ?? []));
    page++;
  }

  const performances = await amtPerformances(range, listings, fetchFn);
  const perfIds = performances.flatMap((p) => (p.perfId ? [p.perfId] : []));
  let seats = new Map<string, AmtSeatCounts>();
  if (perfIds.length > 0 && !crawlUrl) log("AMT seat maps: skipped (CRAWL_URL is not set)");
  else if (perfIds.length > 0 && crawlUrl) {
    seats = await fetchAmtSeatCounts(perfIds, { fetchFn, crawlUrl, apiKey: process.env.CRAWL_API_KEY || undefined, log });
    log(`AMT seat maps: ${seats.size}/${new Set(perfIds).size} performance(s) counted`);
  }

  return performances.map(({ perfId, ...event }) => {
    const counts = perfId ? seats.get(perfId) : undefined;
    if (!counts) return event;
    return {
      ...event,
      totalSeats: counts.totalSeats,
      availableSeats: counts.availableSeats,
      soldSeats: counts.soldSeats,
      capacityExact: true,
      status: counts.availableSeats === 0 ? "sold_out" : event.status,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* 2. Magic & Wonder Dinner Theater (FareHarbor Public REST API v1)           */
/* -------------------------------------------------------------------------- */

interface FareHarborItemsResponse {
  items?: Array<{
    pk?: number;
    name?: string;
  }>;
}

interface FareHarborCalendarResponse {
  calendar?: {
    weeks?: Array<{
      days?: Array<{
        at?: string;
        availabilities?: Array<{
          pk?: number;
          start_at?: string;
          end_at?: string;
          bookable?: boolean | null;
          capacity?: number | null;
          is_full?: boolean | null;
        }>;
      }>;
    }>;
  };
}

interface FareHarborAvailabilityDetail {
  availability?: {
    bookable_capacity?: number | null;
    is_sold_out?: boolean | null;
    is_bookable?: boolean | null;
  };
}

/** Observed unbooked capacity for Magic & Wonder Theater (260 seats). */
const MAGIC_WONDER_BASELINE_SEATS = 260;

function magicWonderBaseTitle(name: string): string {
  return name
    .replace(/\b(?:Dinner & Show|Show Only)\b/gi, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export async function fetchMagicAndWonderEvents(range: DateRange, fetchFn: FetchLike = fetch): Promise<VenueEvent[]> {
  const { items = [] } = await fetchJson<FareHarborItemsResponse>(
    fetchFn,
    "https://fareharbor.com/api/v1/companies/magicandwondershow/items/",
  );
  const active = items.filter((it) => it.pk && it.name && !/\bgift\s*card\b/i.test(it.name));
  // Prefer "Show Only" over "Dinner & Show" when both exist for the same show so each
  // physical performance is recorded once at its actual curtain start/end time.
  const showOnlyBases = new Set(
    active.filter((it) => /\bshow only\b/i.test(it.name!)).map((it) => magicWonderBaseTitle(it.name!)),
  );
  const selected = active.filter(
    (it) => !(/\bdinner & show\b/i.test(it.name!) && showOnlyBases.has(magicWonderBaseTitle(it.name!))),
  );

  const months = monthsInRange(range.startDate, range.endDate);
  const pending: Array<{
    itemPk: number;
    availPk: number;
    cleanTitle: string;
    category: string;
    eventDate: string;
    startTime: string | null;
    endTime: string | null;
    soldOutHint: boolean;
    inlineCapacity: number | null;
    url: string;
  }> = [];
  const seen = new Set<string>();

  for (const item of selected) {
    const cleanTitle = decodeHtmlEntities(item.name!).replace(/\s*\|\s*Show Only\s*\|\s*/i, " — ");
    const category = /^music\b/i.test(item.name!)
      ? "music-show"
      : /^magic\b/i.test(item.name!)
        ? "magic-show"
        : "variety-show";
    for (const { year, month } of months) {
      const calUrl = `https://fareharbor.com/api/v1/companies/magicandwondershow/items/${item.pk}/calendar/${year}/${month}/`;
      const calResp = await fetchFn(calUrl, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(20_000) });
      // FareHarbor returns 404 when a seasonal item has no calendar for a given month.
      if (calResp.status === 404) {
        await calResp.body?.cancel().catch(() => {});
        continue;
      }
      if (!calResp.ok) {
        await calResp.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${calResp.status} fetching ${calUrl}`);
      }
      const cal = (await calResp.json()) as FareHarborCalendarResponse;
      for (const week of cal.calendar?.weeks ?? []) {
        for (const day of week.days ?? []) {
          for (const avail of day.availabilities ?? []) {
            if (!avail.pk || !avail.start_at) continue;
            const eventDate = avail.start_at.slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) continue;
            if (eventDate < range.startDate || eventDate > range.endDate) continue;
            const externalId = String(avail.pk);
            if (seen.has(externalId)) continue;
            seen.add(externalId);
            const startTime = parseTimeToHhMm(avail.start_at.slice(11, 19));
            const endTime = avail.end_at ? parseTimeToHhMm(avail.end_at.slice(11, 19)) : null;
            const soldOutHint = avail.is_full === true || avail.bookable === false || avail.capacity === 0;
            pending.push({
              itemPk: item.pk!,
              availPk: avail.pk,
              cleanTitle,
              category,
              eventDate,
              startTime,
              endTime: endTime && endTime !== startTime ? endTime : null,
              soldOutHint,
              inlineCapacity: typeof avail.capacity === "number" && avail.capacity >= 0 ? avail.capacity : null,
              url: `https://fareharbor.com/embeds/book/magicandwondershow/items/${item.pk}/calendar/${year}/${String(month).padStart(2, "0")}/`,
            });
          }
        }
      }
    }
  }

  return await mapConcurrent(pending, 6, async (row) => {
    let availableSeats: number | null = row.inlineCapacity;
    let soldOut = row.soldOutHint;
    try {
      const detail = await fetchJson<FareHarborAvailabilityDetail>(
        fetchFn,
        `https://fareharbor.com/api/v1/companies/magicandwondershow/items/${row.itemPk}/availabilities/${row.availPk}/`,
      );
      const cap = detail.availability?.bookable_capacity;
      if (typeof cap === "number" && Number.isInteger(cap) && cap >= 0) {
        availableSeats = cap;
      }
      if (detail.availability?.is_sold_out === true || detail.availability?.is_bookable === false || availableSeats === 0) {
        soldOut = true;
      }
    } catch {
      // Keep calendar-level fields if single-availability detail is unavailable.
    }
    const totalSeats = availableSeats !== null ? Math.max(MAGIC_WONDER_BASELINE_SEATS, availableSeats) : MAGIC_WONDER_BASELINE_SEATS;
    const soldSeats = availableSeats !== null ? totalSeats - availableSeats : soldOut ? totalSeats : null;
    return {
      externalId: String(row.availPk),
      title: row.cleanTitle,
      eventDate: row.eventDate,
      startTime: row.startTime,
      endTime: row.endTime,
      allDay: false,
      category: row.category,
      status: soldOut ? "sold_out" : "scheduled",
      url: row.url,
      totalSeats,
      availableSeats: soldOut && availableSeats === null ? 0 : availableSeats,
      soldSeats,
      capacityExact: false,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* 3. Bird-in-Hand Stage (CSSTix Webtix Server-Rendered Catalog & Showtimes)  */
/* -------------------------------------------------------------------------- */

export function parseBirdInHandShowList(html: string): Array<{ showId: string; title: string }> {
  const shows = new Map<string, string>();
  const cardRe = /<h4>\s*<strong>([\s\S]*?)<\/strong>\s*<\/h4>[\s\S]{0,1800}?event-details\.php\?e=(\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = cardRe.exec(html)) !== null) {
    const title = decodeHtmlEntities(m[1]!.replace(/<[^>]+>/g, ""));
    const showId = m[2]!;
    if (title && !/^event details$/i.test(title) && !shows.has(showId)) shows.set(showId, title);
  }
  // Fallback: CSSTix show thumbnail alt text ("SHOW TITLE (Image)") paired with id=<showId>
  const imgRe = /image\.php\?type=show1&amp;id=(\d+)["'][^>]*alt=["']([^"']+)["']/gi;
  while ((m = imgRe.exec(html)) !== null) {
    const showId = m[1]!;
    const title = decodeHtmlEntities(m[2]!).replace(/\s*\(Image\)\s*$/i, "");
    if (title && !shows.has(showId)) shows.set(showId, title);
  }
  const idRe = /event-details\.php\?e=(\d+)/g;
  while ((m = idRe.exec(html)) !== null) {
    const showId = m[1]!;
    if (!shows.has(showId)) shows.set(showId, `Bird-in-Hand Stage Show #${showId}`);
  }
  return [...shows.entries()].map(([showId, title]) => ({ showId, title }));
}

const BIRD_IN_HAND_DEFAULT_SEATS = 145;

/** Parse exact seat counts from CSSTix interactive chart HTML (`wtSvgChartData.seats`). */
export function parseBirdInHandSeatCounts(html: string): { totalSeats: number; availableSeats: number; soldSeats: number } | null {
  const m = html.match(/seats:\s*(\[\{[\s\S]*?\}\])/);
  if (!m) return null;
  try {
    const seats = JSON.parse(m[1]!) as Array<{ status?: string }>;
    if (!Array.isArray(seats) || seats.length === 0) return null;
    let availableSeats = 0;
    for (const s of seats) {
      if (s.status === "available") availableSeats++;
    }
    const totalSeats = seats.length;
    return { totalSeats, availableSeats, soldSeats: totalSeats - availableSeats };
  } catch {
    return null;
  }
}

interface BirdInHandRow extends VenueEvent {
  chartHref: string | null;
}

export function parseBirdInHandPerformances(
  showId: string,
  title: string,
  html: string,
  range: DateRange,
): BirdInHandRow[] {
  const events: BirdInHandRow[] = [];
  const rowRe = /<tr[^>]*class="[^"]*performance_table_row[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
  let m: RegExpExecArray | null;
  while ((m = rowRe.exec(html)) !== null) {
    const rowHtml = m[1]!;
    const dateMatch = rowHtml.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
    if (!dateMatch) continue;
    const eventDate = `${dateMatch[3]}-${dateMatch[1]}-${dateMatch[2]}`;
    if (eventDate < range.startDate || eventDate > range.endDate) continue;

    const tds = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((td) =>
      decodeHtmlEntities(td[1]!.replace(/<[^>]+>/g, " ")),
    );
    const startTime = tds[1] ? parseTimeToHhMm(tds[1]) : null;
    const perfIdMatch = rowHtml.match(/(?:\?|&amp;|&)d=(\d+)/);
    const externalId = perfIdMatch ? `${showId}:${perfIdMatch[1]}` : `${showId}:${eventDate}:${startTime ?? "all"}`;
    const soldOut = /sold\s*out/i.test(rowHtml);
    const chartMatch = rowHtml.match(/href="(tickets\.php\?[^"]+)"/i);
    const chartHref = chartMatch ? chartMatch[1]!.replace(/&amp;/g, "&") : null;
    events.push({
      externalId,
      title,
      eventDate,
      startTime,
      endTime: null,
      allDay: startTime === null,
      category: "stage-show",
      status: soldOut ? "sold_out" : "scheduled",
      url: `https://birdinhand.csstix.com/event-details.php?e=${showId}`,
      totalSeats: BIRD_IN_HAND_DEFAULT_SEATS,
      availableSeats: soldOut ? 0 : null,
      soldSeats: soldOut ? BIRD_IN_HAND_DEFAULT_SEATS : null,
      capacityExact: soldOut,
      chartHref,
    });
  }
  return events;
}

export async function fetchBirdInHandEvents(range: DateRange, fetchFn: FetchLike = fetch): Promise<VenueEvent[]> {
  const listHtml = await fetchText(fetchFn, "https://birdinhand.csstix.com/events.php");
  const shows = parseBirdInHandShowList(listHtml);
  const rows: BirdInHandRow[] = [];
  for (const show of shows) {
    const detailHtml = await fetchText(fetchFn, `https://birdinhand.csstix.com/event-details.php?e=${show.showId}`);
    rows.push(...parseBirdInHandPerformances(show.showId, show.title, detailHtml, range));
  }
  return await mapConcurrent(rows, 6, async ({ chartHref, ...event }) => {
    if (!chartHref) return event;
    try {
      const chartHtml = await fetchText(fetchFn, `https://birdinhand.csstix.com/${chartHref}`);
      const counts = parseBirdInHandSeatCounts(chartHtml);
      if (counts) {
        return {
          ...event,
          ...counts,
          capacityExact: true,
          status: counts.availableSeats === 0 ? "sold_out" : event.status,
        };
      }
    } catch {
      // Keep showtime even if the seat chart page fails transiently.
    }
    return event;
  });
}

/* -------------------------------------------------------------------------- */
/* 4. High Fine Arts Center / Lancaster Mennonite (WP REST v2 /event)         */
/* -------------------------------------------------------------------------- */

interface WpMennoniteEvent {
  id?: number;
  link?: string;
  title?: { rendered?: string };
  event_meta?: {
    event_date?: string[];
    event_date_end?: string[];
    event_time?: string[];
    event_time_end?: string[];
  };
}

function parseYyyymmdd(raw: string | undefined): string | null {
  if (!raw || !/^\d{8}$/.test(raw)) return null;
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}

export async function fetchHighFineArtsEvents(range: DateRange, fetchFn: FetchLike = fetch): Promise<VenueEvent[]> {
  const items = await fetchJson<WpMennoniteEvent[]>(
    fetchFn,
    "https://www.lancastermennonite.org/wp-json/wp/v2/event?per_page=100",
  );
  const events: VenueEvent[] = [];
  for (const ev of items) {
    const id = ev.id;
    const title = decodeHtmlEntities(ev.title?.rendered ?? "");
    const startYmd = parseYyyymmdd(ev.event_meta?.event_date?.[0]);
    if (!id || !title || !startYmd) continue;
    const rawEnd = parseYyyymmdd(ev.event_meta?.event_date_end?.[0]) ?? startYmd;
    const endYmd = rawEnd >= startYmd ? rawEnd : startYmd;
    if (endYmd < range.startDate || startYmd > range.endDate) continue;

    const startTime = parseTimeToHhMm(ev.event_meta?.event_time?.[0] ?? "");
    const rawEndTime = parseTimeToHhMm(ev.event_meta?.event_time_end?.[0] ?? "");
    const endTime = rawEndTime && rawEndTime !== startTime ? rawEndTime : null;
    const allDay = startTime === null && endTime === null;
    const url = normalizeUrl(ev.link);

    // Cap multi-day expansion to 14 days so long-running notices don't spam the calendar.
    let cursor = startYmd < range.startDate ? range.startDate : startYmd;
    const limit = endYmd > range.endDate ? range.endDate : endYmd;
    let emitted = 0;
    while (cursor <= limit && emitted < 14) {
      events.push({
        externalId: startYmd === endYmd ? String(id) : `${id}:${cursor}`,
        title,
        eventDate: cursor,
        startTime,
        endTime,
        allDay,
        category: "campus-event",
        status: "scheduled",
        url,
        totalSeats: 1100,
        availableSeats: null,
        soldSeats: null,
        capacityExact: false,
      });
      cursor = addDaysYmd(cursor, 1);
      emitted++;
    }
  }
  return events;
}

/* -------------------------------------------------------------------------- */
/* Registry and runner                                                         */
/* -------------------------------------------------------------------------- */

/** The calendar-API venues, in run order. */
export const CALENDAR_VENUES: readonly VenueSource[] = [
  {
    venueId: "american-music-theatre",
    venueName: "American Music Theatre",
    address: "2425 Lincoln Highway East, Lancaster, PA 17602",
    sourceUrl: "https://amtshows.com/wp-json/tribe/events/v1/events",
    timeZone: DEFAULT_TZ,
    fetchEvents: fetchAmtEvents,
  },
  {
    venueId: "high-fine-arts-center",
    venueName: "Calvin and Janet High Fine Arts Center (Lancaster Mennonite)",
    address: "2176 Lincoln Highway East, Lancaster, PA 17602",
    sourceUrl: "https://www.lancastermennonite.org/wp-json/wp/v2/event",
    timeZone: DEFAULT_TZ,
    fetchEvents: fetchHighFineArtsEvents,
  },
  {
    venueId: "bird-in-hand-stage",
    venueName: "Bird-in-Hand Stage",
    address: "2760 Old Philadelphia Pike, Bird-in-Hand, PA 17505",
    sourceUrl: "https://birdinhand.csstix.com/events.php",
    timeZone: DEFAULT_TZ,
    fetchEvents: fetchBirdInHandEvents,
  },
  {
    venueId: "magic-and-wonder",
    venueName: "Magic & Wonder Dinner Theater",
    address: "3065 Lincoln Highway East, Paradise, PA 17562",
    sourceUrl: "https://fareharbor.com/api/v1/companies/magicandwondershow/items/",
    timeZone: DEFAULT_TZ,
    fetchEvents: fetchMagicAndWonderEvents,
  },
];

/** Fetch every venue's events on range, one venue at a time. A venue that throws is reported, not fatal. */
export async function collectCalendarVenues(args: {
  range: DateRange;
  sources?: readonly VenueSource[];
  fetchFn?: FetchLike;
  log: (message: string) => void;
}): Promise<CollectResult> {
  const { range, log } = args;
  const fetchFn = args.fetchFn ?? fetch;
  const venues: CollectedVenue[] = [];
  const failed: string[] = [];
  for (const source of args.sources ?? CALENDAR_VENUES) {
    try {
      const events = await source.fetchEvents(range, fetchFn, log);
      venues.push({ venueId: source.venueId, venueName: source.venueName, events });
      log(`${source.venueName}: ${events.length} event(s) (${range.startDate}..${range.endDate})`);
    } catch (err) {
      failed.push(source.venueId);
      log(`${source.venueName} failed (stored events kept): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { venues, failed };
}
