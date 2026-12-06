import { parseMemUsedBytes } from '../format.js';
import { containerProblem } from './containerProblem.js';

// How the List view orders the containers inside each compose group. Pure so the ordering rules -
// above all, where a container with nothing to compare goes - are unit-tested, not left to a browser.

// 'problems' is the default; 'none' is docker's own order, stored explicitly so it survives a reload.
export const SORT_KEYS = ['problems', 'name', 'cpu', 'mem', 'restarts'];
export const DEFAULT_SORT = { key: 'problems', dir: 'desc' };
export const NO_SORT = { key: 'none', dir: 'asc' };
// Keys with no direction to flip: problems always puts the worst first.
export const FIXED_DIR_KEYS = ['problems', 'none'];

// The direction a key starts in when first picked: a name reads A-Z, the others are "which is worst".
export const DEFAULT_SORT_DIR = { name: 'asc', cpu: 'desc', mem: 'desc', restarts: 'desc', problems: 'desc', none: 'asc' };

const LEVEL_RANK = { critical: 0, warning: 1 };
const problemRank = (p) => (p ? LEVEL_RANK[p.level] : 2);

// null means "nothing to compare" - a stopped container has no stats row, and a row that arrives
// with an unreadable figure should not be sorted as though it used 0.
export function sortValue(key, container, stat) {
  if (key === 'name') return container.name.toLowerCase();
  if (key === 'restarts') return container.restartCount1h || 0;
  if (!stat) return null;
  if (key === 'cpu') {
    const n = parseFloat(stat.cpuPerc);
    return Number.isFinite(n) ? n : null;
  }
  if (key === 'mem') {
    const n = parseMemUsedBytes(stat.memUsage);
    return Number.isFinite(n) && stat.memUsage ? n : null;
  }
  return null;
}

// A new array in the requested order, or `items` itself for docker's own order ('none').
// Containers with no value always go last, in either direction - flipping to ascending must not
// float the stopped ones to the top. Ties fall back to name so the order is stable between polls.
// `problems` (id -> containerProblem) may be passed in when the caller already has it.
export function sortContainers(items, sort, stats = {}, problems = null) {
  if (!sort || !SORT_KEYS.includes(sort.key)) return items;
  if (sort.key === 'problems') {
    const rank = (c) => problemRank(problems ? problems[c.id] : containerProblem(c));
    return [...items].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }
  const sign = sort.dir === 'asc' ? 1 : -1;
  const byName = (a, b) => a.name.localeCompare(b.name);
  return items
    .map((c) => ({ c, v: sortValue(sort.key, c, stats[c.id]) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) {
        if (a.v === b.v) return byName(a.c, b.c);
        return a.v === null ? 1 : -1;
      }
      const cmp = typeof a.v === 'string' ? a.v.localeCompare(b.v) : a.v - b.v;
      return cmp ? cmp * sign : byName(a.c, b.c);
    })
    .map((x) => x.c);
}

// With the problems sort, groups holding a problem float above healthy ones (critical, then warning);
// ties keep the incoming order. Any other sort leaves the group order alone.
export function sortGroups(groups, sort, problems) {
  if (!sort || sort.key !== 'problems') return groups;
  const rank = ([, items]) => Math.min(2, ...items.map((c) => problemRank(problems[c.id])));
  return groups
    .map((g, i) => ({ g, i, r: rank(g) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.g);
}

// Whatever came out of storage, as a sort the list can use. Hand-editable, so anything that is not
// a known key and direction is dropped rather than trusted; a missing or bad value is the default.
export function normalizeSort(raw) {
  if (!raw || typeof raw !== 'object') return DEFAULT_SORT;
  if (raw.key === NO_SORT.key) return NO_SORT;
  if (!SORT_KEYS.includes(raw.key)) return DEFAULT_SORT;
  if (FIXED_DIR_KEYS.includes(raw.key)) return DEFAULT_SORT;
  return { key: raw.key, dir: raw.dir === 'asc' || raw.dir === 'desc' ? raw.dir : DEFAULT_SORT_DIR[raw.key] };
}

const STORAGE_KEY = 'odw:list:sort';

// localStorage rather than sessionStorage: how someone likes their list ordered is a standing
// preference, unlike the Logs tab's "what I was just reading" selection.
export function loadSort(storage = globalThis.localStorage) {
  try {
    return normalizeSort(JSON.parse(storage.getItem(STORAGE_KEY)));
  } catch {
    return DEFAULT_SORT;
  }
}

export function saveSort(sort, storage = globalThis.localStorage) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(sort));
  } catch {
    /* storage unavailable - the sort just won't be remembered */
  }
}
