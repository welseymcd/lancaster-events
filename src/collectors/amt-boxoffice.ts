/**
 * American Music Theatre box office seat counts.
 *
 * boxoffice.amtshows.com (Tessitura TNEW) sits behind a Cloudflare challenge, so a plain fetch gets
 * a 403. A headless browser passes the challenge, so this goes through a Firecrawl-compatible scrape
 * service (POST {CRAWL_URL}/v2/scrape with an executeJavascript action). One browser session loads
 * one seat map, then fetches the other performances' seat maps same-origin and counts seats in the
 * page, so only small JSON results leave the browser instead of ~750 KB of HTML per performance.
 */
import type { FetchLike } from "./venues.ts";

export interface AmtSeatCounts {
  totalSeats: number;
  availableSeats: number;
  soldSeats: number;
  heldSeats: number;
}

const BOXOFFICE = "https://boxoffice.amtshows.com";
/** Performances per browser session; each seat map is ~750 KB, fetched three at a time. */
const CHUNK_SIZE = 12;

export function amtSeatMapUrl(perfId: string): string {
  return `${BOXOFFICE}/online/mapSelect.asp?doWork::WSmap::loadMap=Load&createBO::WSmap=1&BOparam::WSmap::loadMap::performance_ids=${perfId}`;
}

/**
 * Count seats in a raw seat-map page. The first section renders as
 * `<circle data-status>` elements and the rest as inline
 * `sectionSeatData[..].seats.push({id, status})` calls; seats are deduped by id.
 * Status A is available, S sold, anything else (U) held or unsellable.
 *
 * Must stay self-contained: its source text runs inside the crawl browser.
 */
export function countAmtSeatMap(html: string): AmtSeatCounts | null {
  const seats = new Map<string, string>();
  const circleRe = /<circle\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = circleRe.exec(html)) !== null) {
    const id = /\sid="([^"]+)"/.exec(m[0]);
    const status = /\sdata-status="([A-Za-z])"/.exec(m[0]);
    if (id && status) seats.set(id[1]!, status[1]!.toUpperCase());
  }
  const pushRe = /\.seats\.push\(\{id:"([^"]+)"[^}]*?[,{]status:"([A-Za-z])"/g;
  while ((m = pushRe.exec(html)) !== null) seats.set(m[1]!, m[2]!.toUpperCase());
  if (seats.size === 0) return null;
  let availableSeats = 0;
  let soldSeats = 0;
  seats.forEach((status) => {
    if (status === "A") availableSeats++;
    else if (status === "S") soldSeats++;
  });
  return { totalSeats: seats.size, availableSeats, soldSeats, heldSeats: seats.size - availableSeats - soldSeats };
}

/** Browser-side script: fetch each seat map same-origin and count it. Returns JSON `{[perfId]: counts|null}`. */
export function amtSeatScript(perfIds: string[]): string {
  return `(async () => {
  const count = ${countAmtSeatMap.toString()};
  const ids = ${JSON.stringify(perfIds)};
  const out = {};
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        const res = await fetch(${JSON.stringify(amtSeatMapUrl(""))} + id, { credentials: "include" });
        out[id] = res.ok ? count(await res.text()) : null;
      } catch (e) {
        out[id] = null;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return JSON.stringify(out);
})()`;
}

interface CrawlResponse {
  success?: boolean;
  code?: string;
  data?: { actions?: { javascriptReturns?: Array<{ value?: unknown }> } };
}

async function scrapeChunk(fetchFn: FetchLike, crawlUrl: string, apiKey: string | undefined, perfIds: string[]): Promise<Record<string, AmtSeatCounts | null>> {
  const resp = await fetchFn(`${crawlUrl}/v2/scrape`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    // A fixed wait is more reliable here than waiting on a selector.
    body: JSON.stringify({
      url: amtSeatMapUrl(perfIds[0]!),
      formats: ["markdown"],
      includeTags: ["h3"],
      proxy: "basic",
      timeout: 110_000,
      actions: [
        { type: "wait", milliseconds: 4000 },
        { type: "executeJavascript", script: amtSeatScript(perfIds) },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await resp.json().catch(() => ({}))) as CrawlResponse;
  const value = body.data?.actions?.javascriptReturns?.[0]?.value;
  if (!resp.ok || typeof value !== "string") {
    throw new Error(`crawl service ${resp.status}${body.code ? ` ${body.code}` : ""}`);
  }
  return JSON.parse(value) as Record<string, AmtSeatCounts | null>;
}

/**
 * Exact seat counts for AMT performance ids via the crawl service. Chunks run one at a
 * time and each retries once (the crawl occasionally fails a session outright).
 * Performances whose map could not be read are absent from the result.
 */
export async function fetchAmtSeatCounts(
  perfIds: string[],
  opts: { crawlUrl: string; apiKey?: string; fetchFn?: FetchLike; log?: (message: string) => void },
): Promise<Map<string, AmtSeatCounts>> {
  const fetchFn = opts.fetchFn ?? fetch;
  const crawlUrl = opts.crawlUrl.replace(/\/+$/, "");
  const unique = [...new Set(perfIds)];
  const out = new Map<string, AmtSeatCounts>();
  for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
    const chunk = unique.slice(i, i + CHUNK_SIZE);
    let result: Record<string, AmtSeatCounts | null> | null = null;
    for (let attempt = 1; attempt <= 2 && !result; attempt++) {
      try {
        result = await scrapeChunk(fetchFn, crawlUrl, opts.apiKey, chunk);
      } catch (err) {
        opts.log?.(`AMT seat maps ${i + 1}-${i + chunk.length} attempt ${attempt} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const id of chunk) {
      const counts = result?.[id];
      if (counts && Number.isInteger(counts.totalSeats) && counts.totalSeats > 0) out.set(id, counts);
    }
  }
  return out;
}
