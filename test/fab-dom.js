// FAB listing-page scoped text checks (#154).
// Run with: node test/fab-dom.js   (needs patchright's Chromium, e.g. inside the image)
import assert from 'node:assert/strict';
import { chromium } from 'patchright';
import { textOnListing, listingOwned, OWNED_TEXT_SEL, CLAIMED_TEXT_SEL, FREE_TEXT_SEL } from '../src/fab-dom.js';

const SELF = 'c8189b81-15f5-466a-b70d-e0958b0f6209';
const card = (id, badge) => `
  <div class="card"><a href="/listings/${id}"><img alt=""></a>
    <a href="/listings/${id}">Other asset ${id}</a><div>Seller</div><div>${badge}</div></div>`;
const page_ = ({ panel, cards = [] }) => `<!doctype html><body><main>
  <nav><a href="/listings/${SELF}">Breadcrumb self link</a></nav>
  <h1>Toy Maker's Workshop Environment</h1>
  <section class="panel">${panel}</section>
  <section class="related"><h2>More from this seller</h2>${cards.join('')}</section>
</main></body>`;

const UNOWNED_PANEL = '<div><span>-100%</span> Free* <s>₹1,316.53</s></div><button>Buy now</button><button>Add to cart</button>';
const OWNED_PANEL = '<div>Saved in My Library</div><a href="/library">View in My Library</a>';

const browser = await chromium.launch({ headless: true, channel: 'chromium' });
const page = await browser.newPage();
let passed = 0;
const test = async (title, html, sel, want) => {
  await page.setContent(html);
  const got = sel === 'owned' ? await listingOwned(page) : await textOnListing(page, sel, SELF);
  try {
    assert.equal(got, want);
    console.log(`✓ [PASS] ${title}`);
    passed++;
  } catch {
    console.error(`✗ [FAIL] ${title}: got ${got}, want ${want}`);
    process.exitCode = 1;
  }
};

// The #154 case: unowned listing, related card for an owned asset.
await test('owned card on unowned listing is ignored', page_({ panel: UNOWNED_PANEL, cards: [card('aaa', '✓ Saved in My Library'), card('bbb', '-100% Free*')] }), OWNED_TEXT_SEL, false);
await test('owned card does not confirm a claim', page_({ panel: UNOWNED_PANEL, cards: [card('aaa', 'Saved in My Library')] }), CLAIMED_TEXT_SEL, false);
await test('own panel owned state is detected', page_({ panel: OWNED_PANEL, cards: [card('aaa', '-100% Free*'), card('bbb', 'Saved in My Library')] }), OWNED_TEXT_SEL, true);
await test('owned with no related cards', page_({ panel: OWNED_PANEL }), OWNED_TEXT_SEL, true);
await test('single related card, owned panel', page_({ panel: OWNED_PANEL, cards: [card('aaa', 'x')] }), OWNED_TEXT_SEL, true);
await test('single related card, unowned panel', page_({ panel: UNOWNED_PANEL, cards: [card('aaa', 'Saved in My Library')] }), OWNED_TEXT_SEL, false);
await test('badge inside the card link is ignored', page_({ panel: UNOWNED_PANEL, cards: ['<a href="/listings/zzz"><div>Saved in My Library</div></a>'] }), OWNED_TEXT_SEL, false);
await test('"Added to library" toast confirms claim', page_({ panel: '<div role="status">Added to library</div>', cards: [card('aaa', 'y'), card('bbb', 'z')] }), CLAIMED_TEXT_SEL, true);
await test('free badge on own price box', page_({ panel: UNOWNED_PANEL, cards: [card('aaa', '₹99')] }), FREE_TEXT_SEL, true);
await test('paid listing with free related card is not free', page_({ panel: '<div>₹1,316.53</div><button>Buy now</button>', cards: [card('aaa', '-100% Free*'), card('bbb', '₹5')] }), FREE_TEXT_SEL, false);
await test('hidden owned text is ignored', page_({ panel: UNOWNED_PANEL + '<div style="display:none">Saved in My Library</div>' }), OWNED_TEXT_SEL, false);

// listingOwned(): the probe fab.js uses for "already owned".
await test('listingOwned: #154 unowned listing + owned card', page_({ panel: UNOWNED_PANEL, cards: [card('aaa', '✓ Saved in My Library'), card('bbb', '-100% Free*')] }), 'owned', false);
await test('listingOwned: owned listing', page_({ panel: OWNED_PANEL, cards: [card('aaa', 'Saved in My Library')] }), 'owned', true);
await test('listingOwned: owned listing, single card', page_({ panel: OWNED_PANEL, cards: [card('aaa', 'x')] }), 'owned', true);
await test('listingOwned: Add to My Library CTA', page_({ panel: '<button>Add to My Library</button>', cards: [card('aaa', 'Saved in My Library')] }), 'owned', false);
await test('listingOwned: no owned text', page_({ panel: UNOWNED_PANEL }), 'owned', false);

await browser.close();
console.log(`\n${passed} passed`);
