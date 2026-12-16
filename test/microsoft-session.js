// Microsoft Rewards session check must not report a signed-out profile as
// logged in, and must not report a new-UI session (no ME widget) as logged out.
// Run with: node test/microsoft-session.js
import assert from 'node:assert/strict';
import '#src/util.js'; // load order: sites.js alone trips the config/util import cycle
import { SITES_BY_ID, microsoftRewardsSignedInFromRsc } from '#src/sites.js';

// RSC fragments as rewards.bing.com served them on 2026-12-16.
const RSC_SIGNED_IN = '46:["$","$L71",null,{"balance":1234,"level":3}]\n59:"$undefined"';
const RSC_SIGNED_OUT = '24:["$","$L72",null,{"balance":"$undefined","level":"$undefined"}]';
const RSC_UNKNOWN = '0:["$","div",null,{}]';

// Stub page that stays on rewards.bing.com. widget = ME Control name or null;
// rsc = what the dashboard RSC fetch returns (an Error makes the fetch throw).
const page = ({ widget, rsc }) => ({
  goto: async () => {},
  waitForTimeout: async () => {},
  url: () => 'https://rewards.bing.com/about',
  waitForSelector: async () => {
    if (!widget) throw new Error('Timeout 8000ms exceeded.');
  },
  evaluate: async (_fn, arg) => {
    if (arg === undefined) return widget; // readMicrosoftRewardsUser
    if (rsc instanceof Error) throw rsc; // readMicrosoftRewardsSignedIn
    return rsc;
  },
});

assert.equal(microsoftRewardsSignedInFromRsc(RSC_SIGNED_IN), true);
assert.equal(microsoftRewardsSignedInFromRsc('{"balance":0,"level":1}'), true);
assert.equal(microsoftRewardsSignedInFromRsc(RSC_SIGNED_OUT), false);
assert.equal(microsoftRewardsSignedInFromRsc(RSC_UNKNOWN), null);
assert.equal(microsoftRewardsSignedInFromRsc(undefined), null);

let passed = 0;
for (const id of ['microsoft', 'microsoft-mobile']) {
  const { checkLogin } = SITES_BY_ID[id];
  // Old UI: widget names the account.
  assert.deepEqual(await checkLogin(page({ widget: 'Jane Doe', rsc: RSC_SIGNED_IN })), { loggedIn: true, user: 'Jane Doe' });
  // New UI: no widget, balance in the dashboard data.
  assert.deepEqual(await checkLogin(page({ widget: null, rsc: RSC_SIGNED_IN })), { loggedIn: true, user: 'Microsoft account' });
  // Fresh or expired profile: no widget, balance undefined (#202).
  assert.deepEqual(await checkLogin(page({ widget: null, rsc: RSC_SIGNED_OUT })), { loggedIn: false });
  // Can't tell (stream changed or fetch failed): keep the old answer, no false stale alert.
  assert.deepEqual(await checkLogin(page({ widget: null, rsc: RSC_UNKNOWN })), { loggedIn: true, user: 'Microsoft account' });
  assert.deepEqual(await checkLogin(page({ widget: null, rsc: new Error('Failed to fetch') })), { loggedIn: true, user: 'Microsoft account' });
  console.log(`✓ [PASS] ${id}`); passed++;
}
console.log(`${passed} passed`);
