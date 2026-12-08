// FAB listing-page DOM helpers (#154).
//
// A FAB listing page is not just the listing: it also renders cards for
// other listings (related items, "more from this seller", ...). A card for
// an asset the user already owns carries the same "Saved in My Library"
// badge as the listing's own action panel, and a card for another free
// asset carries the same "-100%" / "Free*" price badge. A page-wide text
// match therefore marks an unclaimed listing as already owned (and could
// confirm a failed checkout, or make a paid listing look free) whenever
// such a card is on the page. These helpers only accept matches that sit
// outside other listings' cards.

// Runs in the page via locator.evaluateAll(fn, selfId). Kept free of
// closures: Playwright serialises it with Function.prototype.toString.
// An element counts as "inside a card" when it sits in a link to another
// listing, or when the nearest ancestor that holds a link to another
// listing holds links to exactly one other listing and not the page's
// <h1> (the listing title): that ancestor is the card. Several listings,
// or the <h1>, mean we climbed past the action panel to a container of
// the whole page, so the element is the listing's own.
export function anyVisibleOutsideListingCards(els, selfId) {
  const listingId = a => {
    const m = (a.getAttribute('href') || '').match(/\/listings\/([^/?#]+)/);
    return m ? m[1] : null;
  };
  const otherIds = node => {
    const ids = new Set();
    const anchors = node.matches && node.matches('a[href*="/listings/"]')
      ? [node, ...node.querySelectorAll('a[href*="/listings/"]')]
      : [...node.querySelectorAll('a[href*="/listings/"]')];
    for (const a of anchors) {
      const id = listingId(a);
      if (id && id !== selfId) ids.add(id);
    }
    return ids;
  };
  const visible = el => {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
  };
  const h1 = document.querySelector('h1');
  const inCard = el => {
    const link = el.closest('a[href*="/listings/"]');
    if (link) {
      const id = listingId(link);
      if (id && id !== selfId) return true;
    }
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const ids = otherIds(n);
      if (ids.size === 0) continue;
      return ids.size === 1 && !(h1 && n.contains(h1));
    }
    return false;
  };
  return els.some(el => visible(el) && !inCard(el));
}

// Owned-state text ("Saved in My Library", "View in My Library", "View in
// Launcher"), as before #154.
export const OWNED_TEXT_SEL = 'text=/saved in my library|in your library|already in your library|in my library|view in my library|view in launcher/i';
// Post-checkout success text: the owned-state labels plus the transient
// "Added to library" toast.
export const CLAIMED_TEXT_SEL = 'text=/saved in my library|added to (my )?library|in your library|view in launcher|view in my library/i';
// Free badge on the listing's price box.
export const FREE_TEXT_SEL = 'text=/-100\\s*%|free\\*/i';

// True when the selector matches a visible element that is not inside
// another listing's card. selfId = the current listing's id from its URL.
export async function textOnListing(page, selector, selfId) {
  return await page.locator(selector).evaluateAll(anyVisibleOutsideListingCards, selfId).catch(() => false);
}

// Owned-state probe for the current listing. The page also shows cards for
// other listings, and a card for an asset you own carries the same "Saved
// in My Library" badge (#154). An owned listing has no claim CTA, so a
// visible "Buy now" / "Add to My Library" always means not owned, whatever
// badges the cards show. The owned text itself stays page-wide: scoping it
// could miss an owned listing whose action panel shares a container with a
// single related card.
export async function listingOwned(page) {
  const owned = page.locator(OWNED_TEXT_SEL).first();
  if (!await owned.count().catch(() => 0) || !await owned.isVisible().catch(() => false)) return false;
  const cta = page.locator('button:has-text("Add to My Library"), button:has-text("Acquire"), button:has-text("Buy now")').first();
  return !(await cta.count().catch(() => 0) && await cta.isVisible().catch(() => false));
}
