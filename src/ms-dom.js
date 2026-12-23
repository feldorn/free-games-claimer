// MS Rewards new-UI (react-aria) page helpers (#213).
//
// They only use Playwright's page API and import nothing, so
// test/ms-dom.js can run them against a synthetic page.

// The "About <section>" box of the redesigned dashboard: an open
// `section[role="dialog"]`. After a collapsed section is expanded this box
// can open (what opens it is not known). While it is open the rest of the
// page is inert, so every card click lands on <body> ("<body> intercepts
// pointer events").
export const NEW_UI_DIALOG_SEL = 'section[role="dialog"]';

// Click point for the toggle of a collapsed section. On accounts where the
// collapsed toggle is the whole header row (the heading and the points chip
// sit inside the button), the default click lands in the middle of the row
// and the pointer stays there while the header re-renders around it. Aim at
// the right edge (the chevron) instead. It is not known what opens the box,
// so this is a precaution. A small toggle keeps the default centre click.
// `box` is locator.boundingBox().
export function toggleClickPosition(box) {
  if (!box || box.width <= 120) return undefined;
  return { x: box.width - 24, y: box.height / 2 };
}

// Close an open "About" box: its Close button, else Escape. `waitMs` waits
// that long for a box that is still opening. Resolves true when a box was
// open and is now closed, false when there was none (or it would not close).
export async function closeNewUiDialog(page, waitMs = 0) {
  // :visible so a hidden dialog earlier in the DOM doesn't shadow the open one.
  const dialog = page.locator(`${NEW_UI_DIALOG_SEL}:visible`).first();
  if (waitMs) await dialog.waitFor({ state: 'visible', timeout: waitMs }).catch(() => {});
  if (!await dialog.isVisible().catch(() => false)) return false;
  const close = dialog.locator('button[slot="close"], button[aria-label*="lose" i]').first();
  if (await close.count()) {
    await close.click({ timeout: 2000 }).catch(() => {});
  } else {
    await page.keyboard.press('Escape').catch(() => {});
  }
  await dialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  if (await dialog.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => {});
    await dialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  }
  return !await dialog.isVisible().catch(() => false);
}
