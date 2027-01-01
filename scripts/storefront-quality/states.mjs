// The states a page is judged in, each reached as a buyer reaches it: with a
// press, a scroll or a key. A state whose control the theme does not draw is
// "absent" (a header without search), never passed.

const visible = (page, selector) => page.locator(selector).filter({ visible: true }).first();

/** Presses the first visible match; false when there is none. */
async function press(page, selector) {
  const control = visible(page, selector);
  if ((await control.count()) === 0) return false;
  await control.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  await control.click({ timeout: 4000 });
  return true;
}
const settle = (page, ms = 350) => page.waitForTimeout(ms);
const appears = (page, selector, timeout = 4000) => visible(page, selector).waitFor({ state: "visible", timeout }).then(() => true, () => false);

const OPEN_MENU = "#mobile-menu-toggle, [data-mobile-menu-open]";
const MENU = "#mobile-menu-panel[open], #mobile-menu-panel:popover-open";
const BUY = '[data-buy-part="actions"] button:not(:disabled), [data-sx-buy="ctas"] button:not(:disabled)';
const DRAWER = '[role="dialog"]:has([data-cart-line-template]), [data-drawer][data-open], [role="dialog"][aria-modal="true"]';

/** What says that it opens something: by its role, its state or the element it is. */
const OPENERS = '[aria-haspopup]:not([aria-haspopup="false"]), [aria-expanded="false"], [popovertarget], [commandfor], summary, [role="combobox"], [data-search-open], [data-catalog-filter-open], [data-cart-open], #cart-button, [data-mobile-menu-open], #mobile-menu-toggle, .gallery-open';
/** At most so many on one page: each kind once (a list's twenty rows open alike). */
const OPENERS_MOST = 14;

/**
 * Opens what the page can open, one thing after another as a finger does, and hands each to `judge` while it stands
 * open. What opens is where a theme's colours, a narrow phone and long words meet unseen: the page at rest is whole.
 * Returns how many opened.
 */
export async function openEach(page, judge) {
  const names = await page.evaluate(({ OPENERS, OPENERS_MOST }) => {
    const kinds = new Map();
    const place = (el) => { for (let node = el; node; node = node.parentElement) { const file = node.getAttribute("data-astro-source-file"); if (file) return `${file}:${node.getAttribute("data-astro-source-loc")}`; } return el.className; };
    for (const el of document.querySelectorAll(OPENERS)) {
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.disabled || el.closest("[inert],dialog:not([open])")) continue;
      const kind = `${el.localName}|${place(el)}|${el.id.replace(/\d+/g, "")}`;
      if (kinds.has(kind) || kinds.size >= OPENERS_MOST) continue;
      kinds.set(kind, el);
      el.dataset.opener = String(kinds.size);
    }
    return [...kinds.values()].map((el) => (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.id).replace(/\s+/g, " ").trim().slice(0, 40));
  }, { OPENERS, OPENERS_MOST });
  /** What stands open now, to tell whether a press opened anything and whether it has gone. */
  const standing = () => page.evaluate(() => [...document.querySelectorAll('dialog[open], [popover]:popover-open, details[open], [aria-expanded="true"], [role="dialog"], [role="listbox"]')].filter((el) => el.checkVisibility({ visibilityProperty: true })).length).catch(() => -1);
  const url = page.url();
  let opened = 0;
  for (const [index, name] of names.entries()) {
    const control = page.locator(`[data-opener="${index + 1}"]`);
    if (!(await control.isVisible().catch(() => false))) continue;
    const before = await standing();
    await control.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    if (!(await control.click({ timeout: 2500 }).then(() => true, () => false))) continue;
    await settle(page, 450);
    if (page.url().split("#")[0] !== url.split("#")[0]) {
      // It led to a page of its own: nothing opened here. (A sheet keeps the address.)
      await page.goBack({ timeout: 8000 }).catch(() => {});
      return opened;
    }
    if (await standing() > before) {
      opened += 1;
      await judge(name);
    }
    for (let tries = 0; tries < 2 && await standing() > before; tries += 1) {
      if (tries === 0) await page.keyboard.press("Escape");
      else await control.click({ timeout: 1500 }).catch(() => {});
      await settle(page, 350);
    }
  }
  return opened;
}

export const STATES = {
  top: async () => "reached",
  // What the page opens is judged one after another while it stands open (pairs.mjs, `openEach`).
  opened: async () => "reached",
  scrolled: async (page) => {
    // Past the first screen, then a little back: where sticky bars come and go.
    await page.mouse.move(100, 300);
    await page.evaluate(() => window.scrollTo(0, window.innerHeight * 1.6));
    await settle(page, 250);
    await page.evaluate(() => window.scrollBy(0, -60));
    await settle(page);
    return "reached";
  },
  end: async (page) => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await settle(page);
    return "reached";
  },
  focus: async () => "reached",
  menu: async (page) => ((await press(page, OPEN_MENU)) ? ((await appears(page, MENU)) ? (await settle(page), "reached") : "failed") : "absent"),
  search: async (page) => {
    // A header with its field in view is typed into where it stands.
    if (await press(page, "[data-search-open]")) {
      if (!(await appears(page, '#site-search[open] input[type="search"]'))) return "failed";
    } else if (!(await press(page, 'header input[type="search"], header [role="search"] input'))) return "absent";
    await page.keyboard.type("saree", { delay: 15 });
    await settle(page, 900);
    return "reached";
  },
  drawer: async (page) => {
    // Where the cart stands under the thumb as a bar, every way in leads to its page: there is no drawer.
    if (await visible(page, "[data-cart-bar]").count()) return "absent";
    if (!(await press(page, "#cart-button, [data-cart-open]"))) return "absent";
    if (!(await appears(page, DRAWER, 6000))) return "failed";
    await settle(page, 1200);
    return "reached";
  },
  filters: async (page) => {
    if (!(await press(page, "[data-catalog-filter-open], .flt-group > summary"))) return "absent";
    await settle(page, 600);
    return "reached";
  },
  options: async (page) => {
    // Another choice of every option group, as a buyer compares.
    const groups = page.locator('[data-buy-part="options"] fieldset, [data-buy-part="options"] [role="radiogroup"], [data-sx-buy="options"] fieldset');
    const count = await groups.count();
    if (count === 0) return "absent";
    for (let index = 0; index < count; index += 1) {
      const choice = groups.nth(index).locator("label, button").filter({ visible: true });
      await choice.nth(Math.min(1, (await choice.count()) - 1)).click({ timeout: 3000 }).catch(() => {});
    }
    await settle(page);
    return "reached";
  },
  added: async (page) => {
    if (!(await press(page, BUY))) return "absent";
    await settle(page, 1500);
    return "reached";
  },
  errors: async (page) => {
    const submit = page.locator("#submitButton");
    if ((await submit.count()) === 0 || !(await submit.isVisible())) return "absent";
    await submit.scrollIntoViewIfNeeded();
    await submit.click({ timeout: 3000, force: true }).catch(() => {});
    await settle(page, 600);
    return "reached";
  },
  // On paper, once the order is there.
  print: async (page) => {
    await appears(page, "#orderContent, [data-order-success-print]", 8000);
    await page.emulateMedia({ media: "print" });
    await settle(page);
    return "reached";
  },
  // Its scripts are taken out on the way (pairs.mjs `withoutScripts`): the page as the server sent it.
  scriptless: async () => "reached",
  // The cart's prices come late: what the buyer sees meanwhile.
  loading: async () => "reached",
  returned: async (page) => {
    // Away to the shop and back with the browser's own button, the cart as it was.
    const link = visible(page, '#main-content a[href^="/products/"], #main-content a[href^="/"]');
    if ((await link.count()) === 0) return "absent";
    await Promise.all([page.waitForURL((url) => !url.pathname.includes("/e/") || true, { timeout: 5000 }).catch(() => {}), link.click({ timeout: 4000 }).catch(() => {})]);
    await page.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
    await page.goBack({ timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
    await settle(page, 900);
    return "reached";
  },
};
