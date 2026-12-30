// Matching Prime Gaming titles against the GOG library.
// Prime and GOG don't always use the same name for a game: Prime's
// "Construction Simulator 3" is "Construction Simulator 3 - Pocket Edition"
// on GOG, and "DOOM" is "DOOM (2016)".
import { normalizeTitle, matchKey } from './util.js';

// What may follow the Prime title in the GOG title: a release year or an
// "... Edition" style suffix. Never a bare number or a subtitle, so
// "Space Grunts" doesn't match "Space Grunts 2".
const SUFFIX_RX = /^(?:(?:19|20)\d\d|(?:(?!\d)\S+ ){0,3}(?:edition|complete|goty|remastered))$/;

// Same game for certain: the exact title, or the title GOG itself gave for
// this code (entry.gogTitle). Safe for codes that may still be unused.
export const inGogLibrary = (libraryTitles, title, gogTitle) =>
  [title, gogTitle].some(t => t && libraryTitles.has(normalizeTitle(t)));

// Looser match, ONLY for codes GOG reports as used: nothing is left to
// redeem then, so a wrong match can't lose a code.
export const usedCodeInGogLibrary = (libraryTitles, title, gogTitle) => {
  if (inGogLibrary(libraryTitles, title, gogTitle)) return true;
  const name = normalizeTitle(title);
  if (!name) return false;
  const key = matchKey(title);
  for (const owned of libraryTitles) {
    if (matchKey(owned) === key) return true;
    if (owned.startsWith(name + ' ') && SUFFIX_RX.test(owned.slice(name.length + 1))) return true;
  }
  return false;
};

export const GOG_USED_NOT_FOUND = 'claimed, code consumed but not in library (likely expired)';
