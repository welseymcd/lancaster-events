// @ts-check
// Renders the month calendar as HTML strings. Shared by the server (first paint, no script needed)
// and the browser (month changes). Pure functions, no DOM. Times are the venues' local times as given.

export const TIME_ZONE = "America/New_York";
const DAY_MS = 86_400_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * @typedef {{ venueId: string, venueName: string }} Venue
 * @typedef {{ venueId: string, title: string, date: string, start: string | null, end: string | null,
 *             allDay: boolean, status: "scheduled" | "sold_out" | "cancelled", url: string | null,
 *             soldSeats?: number | null, totalSeats?: number | null, availableSeats?: number | null,
 *             capacityExact?: boolean | null }} CalEvent
 * @typedef {{ generatedAt: string | null, venues: Venue[], events: CalEvent[] }} CalData
 * @typedef {{ venueId: string, venueName: string, slot: number }} ListedVenue
 * @typedef {{ title: string, grid: string, agenda: string, notice: string, updated: string, venues: ListedVenue[],
 *             month: string, prev: string, next: string, current: string }} Rendered
 * @typedef {{ hidden?: Iterable<string> }} RenderOptions
 */

// Fixed colour slots per known venue, so a venue keeps its colour in every month.
// The slot order (red, blue, orange, aqua, yellow, magenta, green) passes the CVD checks in both themes.
/** @type {Record<string, number>} */
const KNOWN_SLOTS = {
  "spooky-nook-sports": 1,
  "american-music-theatre": 2,
  "bird-in-hand-stage": 3,
  "high-fine-arts-center": 4,
  "classics-soccer-park": 5,
  "magic-and-wonder": 6,
  "wyndham-lancaster": 7,
};
const SLOT_COUNT = 7;

/** @param {string} s */
export function esc(s) {
  return s.replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"));
}

/** Today's date in the venues' time zone, YYYY-MM-DD. */
export function todayISO(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** @param {string} date */
function dayNum(date) {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(/** @type {number} */ (y), /** @type {number} */ (m) - 1, /** @type {number} */ (d)) / DAY_MS;
}

/** @param {number} n */
function fromDayNum(n) {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/** @param {string} date */
function weekday(date) {
  return new Date(dayNum(date) * DAY_MS).getUTCDay();
}

/** "YYYY-MM" between 2000 and 2100, or null. @param {unknown} value */
export function parseMonth(value) {
  if (typeof value !== "string" || !/^(\d{4})-(0[1-9]|1[0-2])$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  return year >= 2000 && year <= 2100 ? value : null;
}

/** @param {string} month @param {number} delta */
export function shiftMonth(month, delta) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(/** @type {number} */ (y), /** @type {number} */ (m) - 1 + delta, 1)).toISOString().slice(0, 7);
}

/** @param {string} month */
export function monthTitle(month) {
  return `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
}

/** The Sunday-to-Saturday weeks that show a month: from..to inclusive. @param {string} month */
export function gridRange(month) {
  const first = `${month}-01`;
  const last = fromDayNum(dayNum(`${shiftMonth(month, 1)}-01`) - 1);
  return { from: fromDayNum(dayNum(first) - weekday(first)), to: fromDayNum(dayNum(last) + 6 - weekday(last)) };
}

/** A colour slot (1..7, 0 for overflow) for every venue, stable for a given venue list. @param {Venue[]} venues */
export function venueSlots(venues) {
  /** @type {Map<string, number>} */
  const slots = new Map();
  const used = new Set();
  for (const v of venues) {
    const s = KNOWN_SLOTS[v.venueId];
    if (s) { slots.set(v.venueId, s); used.add(s); }
  }
  const free = [];
  for (let s = 1; s <= SLOT_COUNT; s++) if (!used.has(s)) free.push(s);
  for (const v of [...venues].sort((a, b) => a.venueId.localeCompare(b.venueId))) {
    if (!slots.has(v.venueId)) slots.set(v.venueId, free.shift() ?? 0);
  }
  return slots;
}

/** "15:00" -> "3pm", "10:30" -> "10:30am". @param {string} t */
export function clock(t) {
  const h = Number(t.slice(0, 2));
  const m = t.slice(3, 5);
  return `${h % 12 || 12}${m === "00" ? "" : `:${m}`}${h < 12 ? "am" : "pm"}`;
}

/** @param {string} start @param {string | null} end */
function span(start, end) {
  if (!end) return clock(start);
  const a = clock(start);
  const b = clock(end);
  return a.slice(-2) === b.slice(-2) ? `${a.slice(0, -2)}–${b}` : `${a}–${b}`;
}

/**
 * @typedef {{ start: string | null, end: string | null, sold: number | null, total: number | null }} Showing
 * @typedef {{ venueId: string, title: string, status: CalEvent["status"], url: string | null, allDay: boolean,
 *             times: Showing[] }} Group
 */

const numFmt = new Intl.NumberFormat("en-US");

/**
 * Seats in a short sold line: "1,137 of 1,154 sold", or "40 sold" when
 * the venue gives no capacity; nothing without a sold count. Estimates read the same as exact counts.
 * @param {number | null} sold @param {number | null} total
 */
export function soldText(sold, total) {
  if (sold === null || sold === undefined) return "";
  return total === null || total === undefined ? `${numFmt.format(sold)} sold` : `${numFmt.format(sold)} of ${numFmt.format(total)} sold`;
}

/** @param {CalEvent} e @returns {Showing} */
function showing(e) {
  return { start: e.start, end: e.end, sold: e.soldSeats ?? null, total: e.totalSeats ?? null };
}

/** Same show, same venue, same day: one entry with several times. @param {CalEvent[]} events */
function group(events) {
  /** @type {Map<string, Group>} */
  const groups = new Map();
  for (const e of events) {
    const key = [e.venueId, e.title, e.status, e.url ?? "", e.allDay].join("\u0000");
    const g = groups.get(key);
    if (g) g.times.push(showing(e));
    else groups.set(key, { venueId: e.venueId, title: e.title, status: e.status, url: e.url, allDay: e.allDay, times: [showing(e)] });
  }
  return [...groups.values()];
}

/** @param {Group} g @param {boolean} withEnd */
function timeText(g, withEnd) {
  if (g.allDay) return "All day";
  return g.times
    .filter((t) => t.start)
    .map((t) => (withEnd ? span(/** @type {string} */ (t.start), t.end) : clock(/** @type {string} */ (t.start))))
    .join(", ");
}

/**
 * One small line per showing that has a sold count, under the venue. When several showings share an
 * entry, each line starts with its time so the counts stay attached to the right showing.
 * @param {Group} g
 */
function seatLines(g) {
  const several = g.times.length > 1;
  return g.times
    .map((t) => {
      const text = soldText(t.sold, t.total);
      if (!text) return "";
      if (!several || !t.start) return `<span class="ev__seats">${esc(text)}</span>`;
      // The count is one inline-block (app.css), so a narrow cell breaks after the time, not before "sold".
      return `<span class="ev__seats"><span class="ev__seattime">${esc(clock(t.start))}</span> <span class="ev__sold">${esc(text)}</span></span>`;
    })
    .join("");
}

/** @param {Group} g @param {Map<string, number>} slots @param {Map<string, string>} names @param {boolean} wide */
function entry(g, slots, names, wide) {
  const cls = ["ev", `v${slots.get(g.venueId) ?? 0}`];
  if (g.allDay) cls.push("ev--allday");
  if (g.status === "cancelled") cls.push("is-cancelled");
  const time = timeText(g, wide);
  const tag = g.status === "cancelled" ? "Cancelled" : g.status === "sold_out" ? "Sold out" : "";
  const venue = names.get(g.venueId) ?? g.venueId;
  const body =
    `<span class="ev__main">${time ? `<span class="ev__time">${esc(time)}</span> ` : ""}` +
    `<span class="ev__title">${esc(g.title)}</span></span>` +
    `<span class="ev__venue">${tag ? `<span class="ev__tag">${tag}</span> · ` : ""}${esc(venue)}</span>` +
    seatLines(g);
  const inner = g.url
    ? `<a class="${cls.join(" ")}" href="${esc(g.url)}" rel="noopener">${body}</a>`
    : `<div class="${cls.join(" ")}">${body}</div>`;
  return `<li>${inner}</li>`;
}

/** @param {string} date */
function longDate(date) {
  return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
}

/** "Dec 5 at 6:06am" in the venues' zone. @param {string} iso */
function updatedAt(iso) {
  const d = new Date(iso);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.month} ${parts.day} at ${clock(`${parts.hour}:${parts.minute}`)}`;
}

/**
 * Render a month.
 * @param {CalData} data events covering at least gridRange(month)
 * @param {string} month YYYY-MM
 * @param {string} today YYYY-MM-DD in the venues' zone
 * @param {RenderOptions} [opts] hidden: venue ids the viewer filtered out (the server renders none)
 * @returns {Rendered}
 */
export function render(data, month, today, opts = {}) {
  const { from, to } = gridRange(month);
  const slots = venueSlots(data.venues);
  const names = new Map(data.venues.map((v) => [v.venueId, v.venueName]));
  const hidden = new Set(opts.hidden ?? []);
  /** @type {Map<string, CalEvent[]>} */
  const byDay = new Map();
  /** Venues with an event on screen, before filtering: the filter's list. */
  const onScreen = new Set();
  let monthEvents = 0;
  let monthShown = 0;
  for (const e of data.events) {
    if (e.date < from || e.date > to) continue;
    onScreen.add(e.venueId);
    const inMonth = e.date.startsWith(month);
    if (inMonth) monthEvents++;
    // A filtered-out event is simply not there: its day looks like any day without listings.
    if (hidden.has(e.venueId)) continue;
    if (inMonth) monthShown++;
    const list = byDay.get(e.date);
    if (list) list.push(e);
    else byDay.set(e.date, [e]);
  }

  // Desktop: the month grid, Sunday first.
  let rows = "";
  for (let d = dayNum(from); d <= dayNum(to); d += 7) {
    rows += "<tr>";
    for (let i = 0; i < 7; i++) {
      const date = fromDayNum(d + i);
      const inMonth = date.startsWith(month);
      const isToday = date === today;
      const cls = ["day", inMonth ? "" : "is-out", isToday ? "is-today" : "", date < today ? "is-past" : ""].filter(Boolean);
      const label = date.endsWith("-01") ? `${MONTHS[Number(date.slice(5, 7)) - 1]?.slice(0, 3)} 1` : String(Number(date.slice(8, 10)));
      const groups = group(byDay.get(date) ?? []);
      rows +=
        `<td class="${cls.join(" ")}"><div class="day__head"><time class="day__num" datetime="${date}"${isToday ? ' aria-current="date"' : ""}>${label}</time></div>` +
        (groups.length ? `<ul class="evs">${groups.map((g) => entry(g, slots, names, false)).join("")}</ul>` : "") +
        "</td>";
    }
    rows += "</tr>";
  }
  const head = WEEKDAYS.map((w) => `<th scope="col"><abbr title="${w}">${w.slice(0, 3)}</abbr></th>`).join("");
  const grid = `<table class="month"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;

  // Phone: the month's days that have events, today always. In the current month the days before today
  // are a separate list, hidden unless the viewer turns "Show earlier days" on (app.css, app.js).
  /** @param {string} date */
  const agendaDay = (date) => {
    const groups = group(byDay.get(date) ?? []);
    const isToday = date === today;
    const list = groups.length
      ? `<ul class="evs">${groups.map((g) => entry(g, slots, names, true)).join("")}</ul>`
      : `<p class="aday__empty">No listings today.</p>`;
    return (
      `<li class="aday${isToday ? " is-today" : ""}"><h2 class="aday__head"><time datetime="${date}"${isToday ? ' aria-current="date"' : ""}>` +
      `${WEEKDAYS[weekday(date)]}, ${longDate(date)}</time>${isToday ? ' <span class="aday__today">Today</span>' : ""}</h2>${list}</li>`
    );
  };
  const days = [];
  const monthEnd = gridRange(month).to;
  for (let d = dayNum(`${month}-01`); d <= dayNum(monthEnd); d++) {
    const date = fromDayNum(d);
    if (!date.startsWith(month)) break;
    if (byDay.has(date) || date === today) days.push(date);
  }
  const earlier = days.filter((d) => d < today && today.startsWith(month));
  const later = days.filter((d) => !earlier.includes(d));
  // Every listing this month belongs to a hidden venue: say so once, above both views, with a way back.
  const allFiltered = monthEvents > 0 && monthShown === 0;
  const notice = allFiltered
    ? `<div class="cal__notice" role="status"><p>All ${monthEvents === 1 ? "of the listings" : `${monthEvents} listings`} in ${monthTitle(month)} are from venues you’ve hidden.</p>` +
      `<button class="btn btn--secondary" type="button" data-filter-reset>Show all venues</button></div>`
    : "";
  let agenda = "";
  if (earlier.length) agenda += `<ol class="agenda agenda--earlier" aria-label="Earlier this month">${earlier.map(agendaDay).join("")}</ol>`;
  if (later.length) agenda += `<ol class="agenda">${later.map(agendaDay).join("")}</ol>`;
  else if (!allFiltered) agenda += `<p class="agenda__empty">No listings in ${monthTitle(month)}.</p>`;

  // The filter's venue list: every venue with an event on screen (hidden or not), by name.
  const venues = data.venues
    .filter((v) => onScreen.has(v.venueId))
    .sort((a, b) => a.venueName.localeCompare(b.venueName))
    .map((v) => ({ venueId: v.venueId, venueName: v.venueName, slot: slots.get(v.venueId) ?? 0 }));

  const updated = data.generatedAt
    ? `Listings from each venue’s own calendar, updated ${esc(updatedAt(data.generatedAt))}.`
    : "No listings have been loaded yet.";

  return {
    title: monthTitle(month),
    grid,
    agenda,
    notice,
    updated,
    venues,
    month,
    prev: shiftMonth(month, -1),
    next: shiftMonth(month, 1),
    current: today.slice(0, 7),
  };
}
