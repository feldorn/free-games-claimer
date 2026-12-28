// Epic store/checkout text in every language we know. One file per language in
// ./epic/, picked up automatically. All languages are matched at once, so no
// setting is needed and an account whose checkout ignores LANG still works.
// Adding a language: docs/TRANSLATIONS.md.
import { readdirSync } from 'node:fs';

// What each phrase is, and how it's compared (always case-insensitive):
//   exact    the whole text of the button/link. For short words ("Accept")
//            that would otherwise match unrelated buttons.
//   prefix   the text starts with it.
//   contains anywhere in the text. For distinctive wording only.
export const PHRASE_KINDS = {
  loading: 'exact', // purchase button while the page loads
  continue: 'exact', // age / device / PIN prompts
  inLibrary: 'prefix', // purchase button: already owned
  requiresBaseGame: 'exact', // purchase button on an add-on
  overview: 'exact', // tab on an add-on page, links the base game
  regionLocked: 'contains', // full-page "unavailable in your region"
  yesBuyNow: 'contains', // "This edition contains something you already have"
  eula: 'contains', // license agreement title
  accept: 'exact', // license agreement / EU right of withdrawal
  addToLibrary: 'contains', // checkout confirm button
  orderSuccess: 'contains', // checkout done
  continueBrowsing: 'contains', // button after checkout
  downloadLauncher: 'contains', // button after checkout
  launcherHeading: 'contains', // "Is Epic Games Launcher installed?" popup
  launcherInstalled: 'contains', // its "Yes" button
  close: 'exact', // popup close button
  checkoutRegionLocked: 'contains', // region message inside the checkout
  captchaWall: 'contains', // "One more step" page
  captchaFailed: 'contains', // checkout captcha error
};

const dir = new URL('./epic/', import.meta.url);
/** @type {Record<string, Record<string, string[]>>} */
export const EPIC_LANGUAGES = {};
for (const file of readdirSync(dir).filter(f => f.endsWith('.js')).sort()) {
  EPIC_LANGUAGES[file.slice(0, -3)] = (await import(new URL(file, dir).href)).default;
}

const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
// Typed text → regex: any spacing (incl. non-breaking), any apostrophe.
const toPattern = s => s.trim()
  .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  .replace(/['’]/g, '.?')
  .replace(/\s+/g, '\\s*');

/** All languages' wording for a phrase. */
export const phrases = key => {
  if (!PHRASE_KINDS[key]) throw new Error(`Unknown Epic phrase "${key}"`);
  return [...new Set(Object.values(EPIC_LANGUAGES).flatMap(lang => lang[key] || []))];
};
const build = key => {
  const any = phrases(key).map(toPattern).join('|');
  const kind = PHRASE_KINDS[key];
  return new RegExp(kind === 'exact' ? `^\\s*(?:${any})\\s*$` : kind === 'prefix' ? `^\\s*(?:${any})` : `(?:${any})`, 'i');
};

/** One regex per phrase, covering every language: `RX.addToLibrary`. */
export const RX = Object.fromEntries(Object.keys(PHRASE_KINDS).map(key => [key, build(key)]));

/** Lowercased lists, for checks that run inside the page and can't take a regex. */
export const OWNED_TEXTS = phrases('inLibrary').map(norm);
export const LOADING_TEXTS = phrases('loading').map(norm);

export const isOwnedText = text => RX.inLibrary.test(text || '');
export const isBaseGameRequiredText = text => RX.requiresBaseGame.test(text || '');
