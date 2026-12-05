// @ts-check
// The viewer's filter: which venues are hidden and whether the phone agenda shows this month's earlier
// days. Kept in localStorage when the browser allows it; every read and write is guarded, so the page
// works the same without storage (the choices then last until the page is closed).

export const FILTER_KEY = "events.filter.v1";
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_HIDDEN = 200;

/** @typedef {{ hidden: string[], earlier: boolean }} Filter */

/** @returns {Filter} */
export function defaultFilter() {
  return { hidden: [], earlier: false };
}

/**
 * Read a stored filter. Anything malformed (bad JSON, wrong version, wrong types) gives the default;
 * unknown venue ids are dropped one by one.
 * @param {unknown} raw what localStorage.getItem returned
 * @returns {Filter}
 */
export function parseFilter(raw) {
  if (typeof raw !== "string" || raw.length > 20_000) return defaultFilter();
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return defaultFilter();
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) || value.v !== 1) return defaultFilter();
  const hidden = Array.isArray(value.hidden)
    ? [...new Set(value.hidden.filter((/** @type {unknown} */ id) => typeof id === "string" && id.length <= 64 && SLUG_RE.test(id)))].slice(0, MAX_HIDDEN)
    : [];
  return { hidden: /** @type {string[]} */ (hidden), earlier: value.earlier === true };
}

/** @param {Filter} filter */
export function serializeFilter(filter) {
  return JSON.stringify({ v: 1, hidden: [...new Set(filter.hidden)].sort(), earlier: filter.earlier });
}

/**
 * localStorage, or null where reading it throws (blocked storage, some private windows).
 * @param {() => Storage} get
 * @returns {Storage | null}
 */
export function safeStorage(get) {
  try {
    return get() ?? null;
  } catch {
    return null;
  }
}

/** @param {Pick<Storage, "getItem"> | null} storage @returns {Filter} */
export function loadFilter(storage) {
  try {
    return parseFilter(storage?.getItem(FILTER_KEY));
  } catch {
    return defaultFilter();
  }
}

/** @param {Pick<Storage, "setItem"> | null} storage @param {Filter} filter @returns {boolean} saved */
export function saveFilter(storage, filter) {
  if (!storage) return false;
  try {
    storage.setItem(FILTER_KEY, serializeFilter(filter));
    return true;
  } catch {
    return false;
  }
}

/**
 * Show or hide one venue. Venues hidden in another month stay hidden.
 * @param {Filter} filter @param {string} venueId @param {boolean} visible @returns {Filter}
 */
export function setVenue(filter, venueId, visible) {
  const hidden = new Set(filter.hidden);
  if (visible) hidden.delete(venueId);
  else hidden.add(venueId);
  return { ...filter, hidden: [...hidden] };
}

/** "All": nothing hidden, in any month. @param {Filter} filter @returns {Filter} */
export function showAll(filter) {
  return { ...filter, hidden: [] };
}

/** "None": hide every venue listed now, on top of any already hidden. @param {Filter} filter @param {string[]} venueIds */
export function hideAll(filter, venueIds) {
  return { ...filter, hidden: [...new Set([...filter.hidden, ...venueIds])] };
}

/**
 * How many of the listed venues are hidden: the number on the Filter button.
 * @param {Filter} filter @param {string[]} venueIds @returns {number}
 */
export function hiddenCount(filter, venueIds) {
  const hidden = new Set(filter.hidden);
  return venueIds.filter((id) => hidden.has(id)).length;
}
