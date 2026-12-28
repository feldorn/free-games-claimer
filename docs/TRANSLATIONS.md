# Epic Games languages

Epic shows its store and checkout in the browser's language (`LANG`), even on
`/en-US` links. The claimer finds buttons by their text, so it needs to know
that text in each language. The phrases live in `src/locales/epic/`, one file per
language: `en`, `de`, `es`, `fr`, `it`, `pl`, `pt`, `ru`, `tr`, `ja`, `ko`, `zh`,
`ar`, `th`.

All languages are matched at once. There is no setting, and a new file is picked
up automatically.

This is for Epic only. The other stores are opened in English.

## Add or fix a language

1. Copy `src/locales/epic/en.js` to `<language code>.js`, or open the existing file.
2. Replace the text with Epic's exact wording. Each phrase is a list, so you can
   give several variants (es-ES and es-MX share `es.js`). Upper and lower case,
   spacing and the style of apostrophe don't matter.
3. Leave out any phrase you haven't seen on Epic's pages. A guess can be worse
   than a gap.
4. Run `node test/epic-locales.js` and open a pull request.

What each phrase is for, and how it's compared, is listed in `PHRASE_KINDS` in
`src/locales/epic.js`.

**Two things to avoid**

- `orderSuccess` is searched in the whole page and means "claimed". Only use a full
  sentence like "Thanks for your order". A short title like Polish "Gotowe" ("Done")
  could appear in a game's description.
- `yesBuyNow` gets clicked. If it has the same text as the normal **Buy Now**
  button, as in Japanese, leave it out.

## Find Epic's exact wording

**Store pages** contain a table with all their text; no login is needed.

1. Open `https://store.epicgames.com/p/fortnite?lang=fr` with your language code.
2. View the page source and search for `epic.purchase.action.add_to_library`.
3. The translation comes right after the key. If a number or another key follows
   instead, the text is stored elsewhere on the page, so search for the button's
   visible text.

| Phrase | Key in the page |
|---|---|
| `loading` | `epic.common.action.loading` |
| `continue` | `epic.common.action.continue` |
| `close` | `epic.common.action.close` |
| `inLibrary` | `epic.purchase.action.in_library`, `epic.pdp.bundle.in_library` |
| `requiresBaseGame` | `epic.purchase.action.base_required` |
| `overview` | `epic.pdp.tertiary_nav.overview` |
| `regionLocked` | `epic.pdp.content_gate.region.title` |
| `eula`, `accept` | `epic.eula.title`, `epic.eula.action.accept` |
| `addToLibrary` | `epic.purchase.action.add_to_library` |
| `yesBuyNow` | `epic.purchase.partial_ownership.confirm` |
| `orderSuccess` | `epic.purchase.post_purchase.free.body` |
| `continueBrowsing` | `epic.purchase.action.continue_browsing` |
| `downloadLauncher` | `epic.purchase.action.download_launcher` |
| `launcherHeading` | `epic.purchase.launcher_onboard.install.eyebrow`, `….install.title` |
| `launcherInstalled` | `epic.purchase.launcher_onboard.action.its_installed` |

**The checkout** has its own table, and you have to be logged in. Click **Get** on
a free game, open the browser's developer tools, choose the checkout frame in the
console and enter `window.i18n.messageProperties`. The useful keys are
`add.to.library` (`addToLibrary`) and `i.accept` (`accept`, the EU
right-of-withdrawal button).

`checkoutRegionLocked`, `captchaWall` and `captchaFailed` can only be copied when
Epic shows them.
