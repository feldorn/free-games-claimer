// Store links already resolved from GamerPower's /open/ pages (#226).
//
// Resolving one opens a browser tab that lands on the real store page, and
// every run did that again for every listed giveaway, owned games included.
// Kept for a week, so a link GamerPower corrects is picked up again.
// Best effort: a missing or broken file only means resolving again.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dataDir } from '#src/paths.js';

export const LINKS_FILE = dataDir('gamerpower-links.json');
export const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const keyFor = (openUrl, collector) => `${collector} ${openUrl}`;
const isFresh = (entry, now) => {
  const age = now - Date.parse(entry?.at);
  return typeof entry?.url === 'string' && age >= 0 && age < LINK_TTL_MS;
};

function readLinks(file) {
  try {
    const links = JSON.parse(readFileSync(file, 'utf8'));
    return links && typeof links === 'object' && !Array.isArray(links) ? links : {};
  } catch {
    return {};
  }
}

/** @returns {string | null} */
export function getLink(openUrl, collector, { file = LINKS_FILE, now = Date.now() } = {}) {
  const entry = readLinks(file)[keyFor(openUrl, collector)];
  return isFresh(entry, now) ? entry.url : null;
}

export function saveLink(openUrl, collector, url, { file = LINKS_FILE, now = Date.now() } = {}) {
  try {
    const links = Object.fromEntries(Object.entries(readLinks(file)).filter(([, entry]) => isFresh(entry, now)));
    links[keyFor(openUrl, collector)] = { url, at: new Date(now).toISOString() };
    writeFileSync(`${file}.tmp`, JSON.stringify(links, null, 2) + '\n');
    renameSync(`${file}.tmp`, file);
  } catch { /* not saved: the next run resolves it again */ }
}
