// Microsoft Rewards session check must not report a signed-out profile as logged in.
// Run with: node test/microsoft-session.js
import assert from 'node:assert/strict';
import '#src/util.js'; // load order: sites.js alone trips the config/util import cycle
import { SITES_BY_ID } from '#src/sites.js';

// Stub page: stays on rewards.bing.com; the ME Control widget exists only when signedIn.
const page = signedIn => ({
  goto: async () => {},
  waitForTimeout: async () => {},
  url: () => 'https://rewards.bing.com/',
  waitForSelector: async () => {
    if (!signedIn) throw new Error('Timeout 8000ms exceeded.');
  },
  evaluate: async () => 'Jane Doe',
});

let passed = 0;
for (const id of ['microsoft', 'microsoft-mobile']) {
  const { checkLogin } = SITES_BY_ID[id];
  assert.deepEqual(await checkLogin(page(false)), { loggedIn: false });
  assert.deepEqual(await checkLogin(page(true)), { loggedIn: true, user: 'Jane Doe' });
  console.log(`✓ [PASS] ${id}`); passed++;
}
console.log(`${passed} passed`);
