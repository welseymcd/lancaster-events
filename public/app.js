// @ts-check
// Month changes without a page load, and the venue filter. The server already rendered the first month
// with every listing, so this takes over the Today / previous / next links (without it they are
// ordinary links) and applies the viewer's filter, kept in localStorage when the browser allows it.

import { gridRange, parseMonth, render, todayISO } from "./calendar.js";
import { hiddenCount, hideAll, loadFilter, safeStorage, saveFilter, setVenue, showAll } from "./filter.js";

/** @typedef {import("./calendar.js").CalData} CalData */
/** @typedef {import("./calendar.js").ListedVenue} ListedVenue */
/** @typedef {import("./filter.js").Filter} Filter */

const root = /** @type {HTMLElement | null} */ (document.querySelector("[data-cal]"));
const seed = document.getElementById("cal-data");

if (root && seed) {
  /** @template {HTMLElement} T @param {string} sel @returns {T} */
  const el = (sel) => /** @type {T} */ (document.querySelector(sel));
  const parts = {
    title: el("[data-title]"),
    notice: el("[data-notice]"),
    grid: el("[data-grid]"),
    agenda: el("[data-agenda]"),
    updated: el("[data-updated]"),
  };
  const links = {
    today: /** @type {HTMLAnchorElement} */ (el('[data-nav="today"]')),
    prev: /** @type {HTMLAnchorElement} */ (el('[data-nav="prev"]')),
    next: /** @type {HTMLAnchorElement} */ (el('[data-nav="next"]')),
  };
  const ui = {
    open: /** @type {HTMLButtonElement} */ (el("[data-filter-open]")),
    count: el("[data-filter-count]"),
    panel: el("[data-filter-panel]"),
    scrim: el("[data-filter-scrim]"),
    close: /** @type {HTMLButtonElement} */ (el("[data-filter-close]")),
    list: el("[data-filter-list]"),
    all: /** @type {HTMLButtonElement} */ (el("[data-filter-all]")),
    none: /** @type {HTMLButtonElement} */ (el("[data-filter-none]")),
    earlier: /** @type {HTMLButtonElement} */ (el("[data-filter-earlier]")),
  };

  const storage = safeStorage(() => window.localStorage);
  /** @type {Filter} */
  let filter = loadFilter(storage);
  /** The venues listed in the panel for the month on screen. @type {ListedVenue[]} */
  let listed = [];

  const initial = /** @type {{ month: string, data: CalData }} */ (JSON.parse(seed.textContent || "{}"));
  /** @type {Map<string, Promise<CalData>>} */
  const cache = new Map([[initial.month, Promise.resolve(initial.data)]]);
  let shown = initial.month;
  let shownData = initial.data;
  let shownToday = todayISO();
  let ticket = 0;

  /** @param {string} month */
  const load = (month) => {
    let p = cache.get(month);
    if (!p) {
      const { from, to } = gridRange(month);
      p = fetch(`/api/events?from=${from}&to=${to}`, { headers: { accept: "application/json" } }).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return /** @type {Promise<CalData>} */ (r.json());
      });
      p.catch(() => cache.delete(month));
      cache.set(month, p);
    }
    return p;
  };

  // ---------------------------------------------------------------- the filter panel

  /** Rebuild the venue list only when the month's venues change, so a checkbox keeps its focus. */
  const syncList = () => {
    const hidden = new Set(filter.hidden);
    const ids = listed.map((v) => v.venueId).join("\u0000");
    if (ui.list.dataset.ids !== ids) {
      ui.list.dataset.ids = ids;
      ui.list.replaceChildren(
        ...listed.map((v) => {
          const li = document.createElement("li");
          const label = document.createElement("label");
          label.className = "filter__venue";
          const box = document.createElement("input");
          box.type = "checkbox";
          box.className = "m-check";
          box.value = v.venueId;
          const dot = document.createElement("span");
          dot.className = `dot v${v.slot}`;
          dot.setAttribute("aria-hidden", "true");
          const name = document.createElement("span");
          name.textContent = v.venueName;
          label.append(box, dot, name);
          li.append(label);
          return li;
        }),
      );
      if (!listed.length) {
        const li = document.createElement("li");
        li.className = "filter__empty";
        li.textContent = "No venues have listings this month.";
        ui.list.append(li);
      }
    }
    for (const box of ui.list.querySelectorAll("input")) box.checked = !hidden.has(box.value);
    const n = hiddenCount(filter, listed.map((v) => v.venueId));
    ui.count.hidden = n === 0;
    ui.count.textContent = n ? ` · ${n}` : "";
    ui.open.classList.toggle("is-active", n > 0);
    if (n) ui.open.setAttribute("aria-label", `Filter, ${n} ${n === 1 ? "venue" : "venues"} hidden`);
    else ui.open.removeAttribute("aria-label");
    ui.earlier.setAttribute("aria-checked", String(filter.earlier));
    root.dataset.earlier = filter.earlier ? "show" : "hide";
  };

  /** Put a rendered month on screen. @param {import("./calendar.js").Rendered} view */
  const paint = (view) => {
    parts.title.textContent = view.title;
    parts.notice.innerHTML = view.notice;
    parts.grid.innerHTML = view.grid;
    parts.agenda.innerHTML = view.agenda;
    parts.updated.innerHTML = view.updated;
    listed = view.venues;
    syncList();
  };

  /** The filter changed: store it and redraw the month from data already loaded. @param {Filter} next */
  const applyFilter = (next) => {
    filter = next;
    saveFilter(storage, filter);
    paint(render(shownData, shown, shownToday, { hidden: filter.hidden }));
  };

  const isOpen = () => !ui.panel.hidden;

  const openPanel = () => {
    ui.panel.hidden = false;
    ui.scrim.hidden = false;
    ui.open.setAttribute("aria-expanded", "true");
    const first = /** @type {HTMLElement | null} */ (ui.panel.querySelector("input, .filter__quick button"));
    (first ?? ui.panel).focus();
  };

  /** @param {boolean} refocus return focus to the Filter button */
  const closePanel = (refocus) => {
    if (!isOpen()) return;
    ui.panel.hidden = true;
    ui.scrim.hidden = true;
    ui.open.setAttribute("aria-expanded", "false");
    if (refocus) ui.open.focus();
  };

  ui.open.addEventListener("click", () => (isOpen() ? closePanel(true) : openPanel()));
  ui.close.addEventListener("click", () => closePanel(true));
  ui.list.addEventListener("change", (event) => {
    const box = /** @type {HTMLInputElement} */ (event.target);
    if (box.type === "checkbox") applyFilter(setVenue(filter, box.value, box.checked));
  });
  ui.all.addEventListener("click", () => applyFilter(showAll(filter)));
  ui.none.addEventListener("click", () => applyFilter(hideAll(filter, listed.map((v) => v.venueId))));
  ui.earlier.addEventListener("click", () => {
    filter = { ...filter, earlier: !filter.earlier };
    saveFilter(storage, filter);
    syncList();
  });
  // "Show all venues" in the notice when every listing is filtered out.
  parts.notice.addEventListener("click", (event) => {
    if (!(/** @type {HTMLElement} */ (event.target).closest("[data-filter-reset]"))) return;
    applyFilter(showAll(filter));
    ui.open.focus();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isOpen()) {
      event.preventDefault();
      closePanel(true);
    }
  });
  // A tap or click anywhere outside the panel (the scrim on a phone) closes it.
  document.addEventListener("pointerdown", (event) => {
    const t = /** @type {Node} */ (event.target);
    if (isOpen() && !ui.panel.contains(t) && !ui.open.contains(t)) closePanel(true);
  });
  // Tabbing out of the panel closes it, leaving focus where it went.
  document.addEventListener("focusin", (event) => {
    const t = /** @type {Node} */ (event.target);
    if (isOpen() && !ui.panel.contains(t) && !ui.open.contains(t)) closePanel(false);
  });

  // ---------------------------------------------------------------- months

  /** @param {string} month @param {"push" | "replace" | "none"} history */
  const show = async (month, history) => {
    const mine = ++ticket;
    root.setAttribute("aria-busy", "true");
    let data;
    try {
      data = await load(month);
    } catch {
      // The API is unreachable: fall back to a normal page load.
      location.href = month === todayISO().slice(0, 7) ? "/" : `/?month=${month}`;
      return;
    }
    if (mine !== ticket) return;
    const today = todayISO();
    const view = render(data, month, today, { hidden: filter.hidden });
    shown = month;
    shownData = data;
    shownToday = today;
    paint(view);
    links.today.dataset.month = view.current;
    links.prev.dataset.month = view.prev;
    links.prev.href = `/?month=${view.prev}`;
    links.next.dataset.month = view.next;
    links.next.href = `/?month=${view.next}`;
    root.removeAttribute("aria-busy");
    const url = month === view.current ? "/" : `/?month=${month}`;
    if (history === "push") window.history.pushState({ month }, "", url);
    else if (history === "replace") window.history.replaceState({ month }, "", url);
    // Warm the neighbours so the next click is instant.
    const idle = window.requestIdleCallback ?? ((/** @type {() => void} */ f) => setTimeout(f, 300));
    idle(() => { load(view.prev).catch(() => {}); load(view.next).catch(() => {}); });
  };

  for (const a of Object.values(links)) {
    a.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const month = parseMonth(a.dataset.month);
      if (!month) return;
      event.preventDefault();
      if (month === shown && a === links.today) {
        // Already on this month: bring today into view on the agenda.
        document.querySelector(".aday.is-today")?.scrollIntoView({ block: "start" });
        return;
      }
      show(month, "push");
    });
  }

  window.addEventListener("popstate", () => {
    const month = parseMonth(new URLSearchParams(location.search).get("month")) ?? todayISO().slice(0, 7);
    show(month, "none");
  });

  // A tab left open past midnight moves its "today" mark when it is looked at again.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && todayISO() !== shownToday) show(shown, "none");
  });

  // First paint came from the server with every venue. Redraw only when something is hidden.
  const first = render(initial.data, initial.month, shownToday, { hidden: filter.hidden });
  if (filter.hidden.length) paint(first);
  else {
    listed = first.venues;
    syncList();
  }

  window.history.replaceState({ month: shown }, "", location.href);
}
