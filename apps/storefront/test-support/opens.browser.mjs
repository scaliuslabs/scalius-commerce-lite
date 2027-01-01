// What a control promises to open, it opens: headless Chromium with a real
// finger, mouse and keyboard on the built shop (`pnpm build` first: the built
// styles stand in another order than the dev server's), over the gallery's
// sample shops. Each case presses and asks for the outcome: the words can be
// read, a panel is as large as what stands in it, a small photo shows its own large one.
//
//   pnpm test:opens [--case "menu"] [--shots <folder>]
//   Exit 0: everything opened; 1: something did not; 2: the check could not run.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import sharp from "sharp";
import { builtWorker } from "../../../scripts/check-worker-boot.mjs";
import { chromeExecutable } from "../../../scripts/chrome-path.mjs";
import { seedStorage, startServer, storages } from "../../../scripts/storefront-quality/gallery.mjs";
import { openShop } from "../../../scripts/storefront-quality/speed.mjs";

const at = process.argv.indexOf("--case");
const ONLY = at >= 0 ? process.argv[at + 1] : "";
/** Where a picture of each case goes, as it stands at its end and with its menu open. */
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : "";
/** Pages at once, each in a shop and a browser context of its own. */
const JOBS = 4;
const SIZES = {
  phone: { viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true },
  computer: { viewport: { width: 1440, height: 900 } },
  laptop: { viewport: { width: 1024, height: 640 } },
  tablet: { viewport: { width: 1180, height: 820 }, hasTouch: true },
};
/** The widest strip of a panel with nothing in it, px: the room a panel leaves round its rows, not a missing column. */
const EMPTY_MOST = 44;
/** The menu waits this long under a resting pointer before it opens (site-menu.ts), and then some. */
const REST_MS = 700;
/** A photo that does not come is waited for this long at most (gallery.ts), and then some. */
const PHOTO_MS = 800;
/** What opens at all has come by then, on a machine with every core taken too. */
const COMES_MS = 6000;
/** The bar comes in one short move, and then some. */
const BAR_MS = 400;

/** The gallery draws its photos as SVG; a shop serves WebP, each in its own shape. */
const photoOf = async (path) => sharp(Buffer.from(await (await fetch(`${gallery.url}${path}`)).arrayBuffer())).webp().toBuffer();
const shoot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name.replace(/[^\w-]+/g, "-")}.png`) }); };
const near = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

/** The letters of the words that hide behind "Read more" a buyer can read: drawn, with a height, and not cut off by a box around them. */
const readable = (page, selector) => page.evaluate((selector) => {
  let letters = 0;
  let all = 0;
  for (const root of document.querySelectorAll(selector)) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent.trim();
      if (!text) continue;
      all += text.length;
      if (!node.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()];
      let shown = boxes.filter((box) => box.height > 0 && box.width > 0);
      for (let box = node.parentElement; box && box !== document.body; box = box.parentElement) {
        if (getComputedStyle(box).overflowY === "visible") continue;
        const { top, bottom } = box.getBoundingClientRect();
        shown = shown.filter((line) => line.top >= top - 2 && line.bottom <= bottom + 6);
      }
      letters += boxes.length ? text.length * (shown.length / boxes.length) : 0;
    }
  }
  return { letters: Math.round(letters), all };
}, selector);

/** Presses "Read more" and asks: is every word there, does the control still say something, and does it fold again? */
async function readMore(page, { words, control, press }) {
  const button = page.locator(control).first();
  if (await button.count() === 0) return [`no ${control} on the page: the case tests nothing`];
  await button.scrollIntoViewIfNeeded();
  const before = await readable(page, words);
  const says = async () => (await button.innerText()).trim();
  const first = await says();
  await press(button);
  await near(page);
  const open = await readable(page, words);
  const second = await says();
  const wrong = [];
  if (before.letters >= before.all) wrong.push("nothing was folded: the case tests nothing");
  if (open.letters < open.all) wrong.push(`after the press ${open.letters} of ${open.all} letters can be read (${before.letters} before it)`);
  if (!second) wrong.push("after the press the control says nothing");
  else if (second === first) wrong.push(`the control still says "${second}"`);
  if (!second) return wrong;
  await press(button);
  await near(page);
  const shut = await readable(page, words);
  if (shut.letters !== before.letters || await says() !== first) wrong.push(`the second press does not fold it again (${shut.letters} letters, "${await says()}")`);
  return wrong;
}

/**
 * The panel under the names: its widest and highest strip with nothing in it, what leaves it, and what the keyboard's
 * ring lies on. A row counts whole, from edge to edge: it is what a buyer can press.
 */
const panelOf = (page) => page.evaluate(() => {
  const panel = document.querySelector("#mobile-menu-panel:popover-open");
  if (!panel) return null;
  const frame = panel.getBoundingClientRect();
  const rows = [...panel.querySelectorAll("a, summary, p")].filter((row) => row.checkVisibility({ visibilityProperty: true }) && row.getBoundingClientRect().height > 0)
    .map((row) => ({ name: row.textContent.trim(), box: row.getBoundingClientRect() }));
  // (A row scrolled out of a long list fills nothing.)
  const widest = (from, to, spans) => {
    let reached = from;
    let gap = 0;
    for (const [start, end] of spans.filter(([start, end]) => start < to && end > from).toSorted((a, b) => a[0] - b[0])) { gap = Math.max(gap, start - reached); reached = Math.max(reached, end); }
    return Math.round(Math.max(gap, to - reached));
  };
  const held = document.activeElement;
  return {
    rows: rows.length,
    across: frame.width >= innerWidth - 24,
    emptyWide: widest(frame.left, frame.right, rows.map(({ box }) => [box.left, box.right])),
    emptyHigh: widest(frame.top, frame.bottom, rows.map(({ box }) => [box.top, box.bottom])),
    outside: rows.filter(({ box }) => box.left < frame.left - 1 || box.right > frame.right + 1).map(({ name }) => name),
    size: `${Math.round(frame.width)} x ${Math.round(frame.height)}`,
    ringed: panel.contains(held) && held.matches(":focus-visible") ? held.textContent.trim() || held.localName : null,
    // What a ring outside its row would lose to the edge of the box that scrolls.
    cut: panel.contains(held) && held.matches(":focus-visible") && Number.parseFloat(getComputedStyle(held).outlineOffset) >= 0 && held.getBoundingClientRect().left - Number.parseFloat(getComputedStyle(held).outlineWidth) < frame.left,
    inside: panel.contains(held),
  };
});

function judge(panel, wrong, where) {
  if (!panel) return void wrong.push(`${where}: no panel opened`);
  if (panel.rows === 0) wrong.push(`${where}: the panel is empty`);
  // A panel across the whole window keeps the page's own margin at its sides.
  const margin = panel.across ? 72 : EMPTY_MOST;
  if (panel.emptyWide > margin) wrong.push(`${where}: a strip ${panel.emptyWide} px wide of the panel (${panel.size}) holds nothing`);
  if (panel.emptyHigh > EMPTY_MOST) wrong.push(`${where}: a strip ${panel.emptyHigh} px high of the panel (${panel.size}) holds nothing`);
  if (panel.outside.length > 0) wrong.push(`${where}: outside the panel (${panel.size}) stand ${panel.outside.slice(0, 3).join(", ")}`);
}

/** Every category of the menu, opened by a resting pointer, a press and the keyboard. */
async function menu(page, shots) {
  const wrong = [];
  const openers = page.locator(".hdr-names [data-menu-open]:visible");
  if (await openers.count() === 0) return ["no name opens a menu: the case tests nothing"];
  const panel = page.locator("#mobile-menu-panel");
  for (let index = 0; index < Math.min(3, await openers.count()); index += 1) {
    const opener = openers.nth(index);
    const name = (await opener.innerText()).trim();
    await page.mouse.move(700, 630);
    await opener.hover();
    await page.waitForTimeout(REST_MS);
    const rested = await panelOf(page);
    judge(rested, wrong, `"${name}" under a resting pointer`);
    if (index === 0) await shoot(page, `${shots}-open`);
    if (rested?.inside) wrong.push(`"${name}": a pointer that only rests there takes the keyboard's place${rested.ringed ? ` and draws its ring round "${rested.ringed}"` : ""}`);
    // Each category with more in it, as the pointer goes down the list.
    const groups = panel.locator('[data-depth="0"] > li > details > summary:visible');
    for (let group = 0; group < Math.min(4, await groups.count()); group += 1) {
      await groups.nth(group).hover();
      await page.mouse.move(...await groups.nth(group).boundingBox().then((box) => [box.x + 30, box.y + box.height / 2 + 3]));
      await page.waitForTimeout(300);
      judge(await panelOf(page), wrong, `"${name}", its category ${group + 1}`);
    }
    await page.keyboard.press("Escape");
    await page.mouse.move(700, 630);
    // A press of the mouse, then Tab: on into the panel, not past it.
    await opener.click();
    await page.keyboard.press("Tab");
    const tabbed = await panelOf(page);
    judge(tabbed, wrong, `"${name}" pressed`);
    if (tabbed && !tabbed.inside) wrong.push(`"${name}": after a press Tab goes past what it opened`);
    await page.keyboard.press("Escape");
    await page.mouse.move(700, 630);
    await opener.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    const keyed = await panelOf(page);
    judge(keyed, wrong, `"${name}" by the keyboard`);
    if (keyed && !keyed.ringed) wrong.push(`"${name}": the keyboard opens it and stands nowhere in it`);
    if (keyed?.cut) wrong.push(`"${name}": the keyboard's ring is cut off at the panel's edge`);
    await page.keyboard.press("Escape");
  }
  return wrong;
}

const tap = (button) => button.tap();
const click = (button) => button.click();
const key = async (button) => { const field = button.locator("input"); await (await field.count() ? field : button).focus(); await button.press("Space"); };
/** The photo that stands in the large frame, and the small one that is marked, counted from 1 among those the choice shows. */
const photoSeen = (page) => page.evaluate(() => {
  const track = document.querySelector("[data-gallery-track]");
  const shown = (all) => [...all].filter((each) => !each.hidden);
  const photos = shown(track.children);
  const start = (each) => Math.abs(each.getBoundingClientRect().left - track.getBoundingClientRect().left);
  return {
    large: photos.indexOf(photos.reduce((best, each) => (start(each) < start(best) ? each : best))) + 1,
    small: shown(document.querySelectorAll("[data-gallery-thumbnail]")).findIndex((each) => each.getAttribute("aria-current") === "true") + 1,
  };
});

/** Each small photo shows its own large one, from wherever the last one stands: near, far, back to the first. */
async function photos(page, press) {
  const small = page.locator("[data-gallery-thumbnail]:not([hidden])");
  const all = await small.count();
  if (all < 4) return [`${all} small photos: the case tests nothing`];
  const wrong = [];
  for (const n of [3, all, 1, all - 1]) {
    await press(small.nth(n - 1));
    await page.waitForTimeout(PHOTO_MS);
    const { large, small: marked } = await photoSeen(page);
    if (large !== n || marked !== n) wrong.push(`small photo ${n} of ${all} shows large photo ${large} and marks ${marked}`);
  }
  return wrong;
}

/** A pressed photo opens whole, whatever its shape and whether or not the theme's frames cut it; so does every other one in its strip. */
async function largePhoto(page, press) {
  const wrong = [];
  const shown = () => page.evaluate(() => {
    const image = document.querySelector("dialog[open] [data-large-photo]");
    if (!image?.naturalWidth) return null;
    const [stage, box] = [image.closest("[data-large-stage]").getBoundingClientRect(), image.getBoundingClientRect()];
    const ways = [box.width / image.naturalWidth, box.height / image.naturalHeight];
    const scale = getComputedStyle(image).objectFit === "cover" ? Math.max(...ways) : Math.min(...ways);
    return Math.min(1, stage.width / (image.naturalWidth * scale)) * Math.min(1, stage.height / (image.naturalHeight * scale));
  });
  // A busy machine opens it later, and "nothing" is what does not come at all: waited for, then left to settle.
  const settled = async (ms) => {
    for (const until = Date.now() + COMES_MS; Date.now() < until && await shown() === null;) await page.waitForTimeout(50);
    await page.waitForTimeout(ms);
    return shown();
  };
  await press(page.locator("[data-gallery-photo]:visible a").first());
  let share = await settled(PHOTO_MS);
  const small = page.locator("dialog[open] [data-large-strip] button");
  for (let at = -1; at < await small.count(); at += 1) {
    if (at >= 0) { await press(small.nth(at)); share = await settled(PHOTO_MS / 2); }
    if (share === null || share < 0.99) wrong.push(`${at < 0 ? "the pressed photo" : `small photo ${at + 1}`} ${share === null ? "opens nothing" : `shows ${Math.round(share * 100)} % of itself`}`);
  }
  return wrong;
}

/** The bar the theme promises to keep in sight: a buy button at every height below the buy row, and its press leads to what is missing or into the cart. */
async function buyBar(page) {
  const wrong = [];
  const row = page.locator("[data-buy-row]");
  if (await page.locator("[data-buy-bar]").count() === 0) return ["no bar on the page: the case tests nothing"];
  const inSight = () => page.evaluate(() => [...document.querySelectorAll("[data-buy-row] .button-main, [data-buy-bar-button]")].some((button) => {
    const box = button.getBoundingClientRect();
    return box.width > 0 && box.top >= 0 && box.bottom <= innerHeight && button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  }));
  // (The bar itself holds to the screen's foot from the start: what it stands in says where it ends.)
  const end = await page.evaluate(() => document.querySelector("[data-buy-bar]").parentElement.getBoundingClientRect().bottom + scrollY - innerHeight);
  const from = await row.evaluate((each) => each.getBoundingClientRect().bottom + scrollY);
  for (let y = from + 40; y < end; y += Math.max(200, (end - from) / 6)) {
    await page.evaluate((to) => scrollTo(0, to), y);
    await page.waitForTimeout(BAR_MS);
    if (!await inSight()) wrong.push(`${Math.round(y)} px down no buy button is in sight`);
  }
  if (end <= from + 40) wrong.push("the page ends with the buy row: the case tests nothing");
  const asks = await page.locator('[data-sx-buy="option-group"]').count();
  await page.locator("[data-buy-bar-button]").click();
  await page.waitForTimeout(PHOTO_MS);
  const missing = await page.evaluate(() => [...document.querySelectorAll(".option-missing-message:not([hidden])")].map((each) => { const box = each.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; }));
  if (asks > 1 && missing.length === 0) wrong.push("a press with nothing chosen marks nothing as missing");
  if (missing.length > 0 && !missing[0]) wrong.push("a press with nothing chosen does not bring what is missing into view");
  return wrong;
}

/** What a phone's keyboard takes of the screen, px. */
const KEYBOARD = 280;

/**
 * City and thana, as a buyer in a hurry gives them: letters the keyboard still holds when the place is pressed, a
 * keyboard over the foot of the screen, a slow connection. The list is never see-through, asks for the thana by
 * itself, does not come back once both are chosen, and what was chosen stands in its field.
 */
async function cityList(page, press, phone) {
  const wrong = [];
  await page.waitForLoadState("networkidle").catch(() => {});
  const field = (at) => page.locator("[data-location-fields] .places-field").nth(at);
  if (await field(0).count() === 0) return ["no city field on the page: the case tests nothing"];
  await page.route("**/locations/**", async (route) => { await new Promise((done) => setTimeout(done, 400)); await route.continue().catch(() => {}); });
  const keys = await page.context().newCDPSession(page);
  const compose = async (text) => { for (let at = 1; at <= text.length; at += 1) await keys.send("Input.imeSetComposition", { text: text.slice(0, at), selectionStart: at, selectionEnd: at }); };
  const list = () => page.locator("[role=listbox]:visible");
  const standing = () => page.evaluate(() => {
    const open = [...document.querySelectorAll("[role=listbox]")].find((each) => each.checkVisibility());
    if (!open) return null;
    // From the list up, the first ground that is whole: before anything outside the layer it opened in.
    const layer = open.closest("dialog,[data-part=floating]") ?? open.parentElement;
    const alpha = Number(/rgba\([^)]*[, /]+([\d.]+)\)/.exec(getComputedStyle(layer).backgroundColor)?.[1] ?? 1);
    return { solid: alpha === 1, places: open.querySelectorAll("[role=option]").length };
  });
  await press(field(0));
  await list().first().waitFor({ timeout: COMES_MS });
  if (phone) {
    await page.evaluate((taken) => {
      const height = innerHeight - taken;
      Object.defineProperty(visualViewport, "height", { configurable: true, get: () => height });
      visualViewport.dispatchEvent(new Event("resize"));
    }, KEYBOARD);
    await press(page.locator("dialog[open] input[type=search]"));
  }
  // A double tap on the first city: its second tap finds the thanas under the finger, and chooses none.
  if (phone) {
    const first = await list().first().locator("[role=option]").first().boundingBox();
    const [x, y] = [first.x + 40, first.y + first.height / 2];
    await page.waitForTimeout(500);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(90);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(900);
    const chosen = await page.evaluate(() => ["city", "zone"].map((name) => document.querySelector(`[data-location-fields] select[name=${name}]`).value));
    if (!chosen[0]) wrong.push("a tap on a city chooses nothing");
    if (chosen[1]) wrong.push(`a double tap on a city chooses the thana ${chosen[1]} too`);
    await press(page.locator("dialog[open] .sheet-head .button-icon").first());
    await page.waitForTimeout(500);
  }
  for (const [at, name] of ["city", "thana"].entries()) {
    await page.waitForFunction(() => [...document.querySelectorAll("[role=listbox]")].some((each) => each.checkVisibility() && each.querySelector("[role=option]")), null, { timeout: COMES_MS }).catch(() => {});
    const open = await standing();
    if (!open?.places) { wrong.push(`no ${name} to choose`); return wrong; }
    if (!open.solid) wrong.push(`the page shows through the list of the ${name}`);
    const last = await list().first().evaluate((each) => { const row = each.lastElementChild; row.scrollIntoView({ block: "nearest" }); const box = row.getBoundingClientRect(); return { below: Math.round(box.bottom - visualViewport.offsetTop - visualViewport.height), name: row.textContent }; });
    if (phone && last.below > 1) wrong.push(`the last ${name} ends ${last.below} px under the keyboard`);
    if (phone && await page.locator("dialog[open] input[type=search]").isVisible()) await page.locator("dialog[open] input[type=search]").focus();
    await compose(last.name.slice(0, 3));
    const row = list().locator("[role=option]", { hasText: last.name }).first();
    await row.waitFor({ timeout: COMES_MS });
    await press(row);
    if (!phone && at === 0) { await page.waitForTimeout(500); if (await list().count()) wrong.push("the list comes back after the city was chosen"); await press(field(1)); }
  }
  await page.waitForTimeout(900);
  if (await list().count()) wrong.push("a list still stands open after both were chosen");
  const said = await page.evaluate(() => ["city", "zone"].map((name) => { const select = document.querySelector(`[data-location-fields] select[name=${name}]`); return [select.selectedOptions[0]?.value ? select.selectedOptions[0].text : "", select.parentElement.querySelector(".places-field").value]; }));
  for (const [chosen, shown] of said) if (!chosen || !shown) wrong.push(`the field says "${shown}" where "${chosen}" was chosen`);
  return wrong;
}

/** What Chrome takes the buyer's fields for (its own guess, shown by a switch of its own): a search for a place is no address, or its suggestions lie over the list. */
async function chromesGuess(page, press) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await press(page.locator("[data-location-fields] .places-field").first());
  await page.locator("dialog[open] input[type=search]").waitFor({ timeout: COMES_MS });
  await page.waitForTimeout(1500);
  const guess = (selector) => page.locator(selector).first().getAttribute("autofill-prediction");
  if (!await guess('input[autocomplete="name"]')) return ["Chrome shows no guess: the case tests nothing"];
  const search = await guess("dialog[open] input[type=search]");
  return /ADDRESS|NAME|EMAIL|PHONE/.test(search ?? "") ? [`Chrome takes the search for a place for ${search}`] : [];
}

const description = { words: ".product-words", control: ".product-more" };
const about = { words: ".lst-about .lst-words", control: ".lst-about summary" };
/** Shops whose names open a menu: some categories with more in them, and none. */
const MENUS = [["shop-electronics-home"], ["shop-electronics-home-bn"], ["shop-grocery-home"]];

/** The sample goods with a long description, and where they stand. */
const LONG = { "huge-price": "/products/bridal-set" };

let gallery;
let browser;
let built;
let entries;
let ownMenus;
let photoPages;
let morePages;
let carts;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "scalius-opens-")));
const clean = () => { gallery?.stop(); rmSync(scratch, { recursive: true, force: true }); };
try {
  [gallery, browser, built] = await Promise.all([startServer(), chromium.launch(), builtWorker("storefront", {}, scratch)]);
  ({ entries } = await (await fetch(`${gallery.url}/__gallery/themes.json`)).json());
  // The merchant's own menu, small (each name opens its own) and large (groups in columns), on whatever page holds one.
  const { rows } = await (await fetch(`${gallery.url}/__gallery/pairs.json?set=pair&seed=1`)).json();
  ownMenus = ["compact", "large"].map((menu) => [`pair-1-${rows.findIndex((row) => row["navigation.source"] === "menu" && row.menu === menu && row.look === "store" && row.locale !== "ar" && Number(row.width) >= 1024)}`]);
  // Product pages whose small photos stand beside the large one and under it, five of them.
  photoPages = ["left", "below"].map((photos) => [`pair-1-${rows.findIndex((row) => row.page === "product" && row.look === "store" && row["product.photos"] === photos && row.product === "fashion" && row.locale !== "ar")}`, "/products/jamdani-saree"]);
  // Descriptions that end in "Read more": one shop of a built-in theme, one of the app's.
  const more = [];
  for (const [at, row] of rows.entries()) {
    if (row.page !== "product" || row["product.details"] !== "more" || !LONG[row.product] || row.locale === "ar" || more.some(([look]) => look === row.look)) continue;
    // (A short description has nothing to fold: the page itself says whether it does.)
    if (/class="[^"]*product-more/.test(await (await fetch(`${gallery.url}/__gallery/e/pair-1-${at}`)).text())) more.push([row.look, `pair-1-${at}`, LONG[row.product]]);
  }
  // A cart with one line in a built-in theme and in one that gives the checkout colours of its own.
  const cartRows = ["store", "noor"].map((look) => rows.findIndex((row) => row.page === "cart" && row.look === look && row.state === "opened" && row.cart === "one"));
  const kept = await storages(gallery.url, "pair", 1, cartRows);
  carts = cartRows.map((at) => ({ look: rows[at].look, id: `pair-1-${at}`, storage: kept.get(`pair-1-${at}`).storage }));
  morePages = [...more.filter(([look]) => look === "store").slice(0, 1), ...more.filter(([look]) => look === "noor").slice(0, 1)].map(([, id, path]) => [id, path]);
} catch (error) {
  console.error("the check could not run:", error);
  clean();
  process.exit(2);
}

/** A swipe never meets an empty banner: the next slide's photo is there once the page is, and no other. */
async function nextSlide(page) {
  const photos = () => page.locator("[data-banner]").first().evaluate((banner) => [...banner.querySelectorAll(".bnr-track > *")].map((slide) => { const photo = slide.querySelector("img"); return photo ? photo.complete && photo.naturalWidth > 0 : null; }));
  for (const until = Date.now() + COMES_MS; !(await photos())[1] && Date.now() < until;) await page.waitForTimeout(100);
  const [, second, third] = await photos();
  return [...(second ? [] : ["the next slide's photo is not there before the swipe"]), ...(third ? ["the slide after it is fetched too"] : [])];
}

/** A double press opens, does not close again what it has opened, and leaves the keyboard in its field. */
async function pressedTwice(page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.locator("[data-search-open]:visible").first().dblclick({ delay: 20 });
  await page.waitForTimeout(900);
  const open = () => page.locator("dialog[open]").count();
  if (!(await open())) return ["the second press closes the search"];
  await page.keyboard.type("sari");
  if (await page.locator("dialog[open] input[type=search]").first().inputValue() !== "sari") return ["the second press takes the keyboard from the search"];
  await page.mouse.click(4, 600);
  await page.waitForTimeout(900);
  if (await open()) return ["a press beside it, later, no longer closes it"];
  await page.locator('header a[href="/account"]:visible').first().dblclick({ delay: 20 });
  await page.waitForTimeout(900);
  const contact = page.locator("#auth-contact");
  if (!(await contact.count())) return ["the second press closes the sign-in"];
  await page.keyboard.type("017");
  return (await contact.inputValue()).startsWith("017") ? [] : ["the second press takes the keyboard from the sign-in"];
}

/** The buyer's next press, right after the one that opened the search and elsewhere, counts at once. */
async function pressedQuickly(page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.locator("[data-search-open]:visible").first().click();
  await page.locator("dialog[open]").waitFor();
  await page.mouse.click(4, 600);
  await page.waitForTimeout(900);
  return (await page.locator("dialog[open]").count()) ? ["a quick press beside the search is not heard"] : [];
}

/** An app's picture that its new release no longer brings: the empty cart stands without it, and no broken mark with it. */
async function pictureGone(page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  const seen = await page.evaluate(async () => {
    const empty = document.querySelector("[data-cart-empty]");
    const add = (part) => { const image = Object.assign(new Image(48, 48), { alt: "", src: `/gone-${part}.svg` }); image.dataset.part = part; empty.prepend(image); return image; };
    const images = ["cart-empty-icon", "another"].map(add);
    await Promise.all(images.map((image) => new Promise((done) => { image.onerror = done; image.onload = done; })));
    return images.map((image) => ({ part: image.dataset.part, room: image.getBoundingClientRect().height, shown: image.checkVisibility({ visibilityProperty: true }) }));
  });
  return seen.flatMap(({ part, room, shown }) => [...(shown ? [`the broken mark of ${part} is seen`] : []), ...(part === "cart-empty-icon" && room ? ["an empty cart keeps room for a picture that is gone"] : [])]);
}

/** One look of each theme: its product page may stand in a layout of its own. */
const looks = (wanted) => entries.filter(({ page, look, theme }, _, all) => page === wanted && look === all.find((each) => each.theme === theme).look);
const cases = [
  ...morePages.map(([id, path]) => ({ id, look: id, path })).flatMap(({ id, look, path }) => [
    { name: `description, ${look}, phone`, id, path, size: "phone", run: (page) => readMore(page, { ...description, press: tap }) },
    { name: `description, ${look}, computer`, id, path, size: "computer", run: async (page) => [...await readMore(page, { ...description, press: click }), ...await readMore(page, { ...description, press: key })] },
  ]),
  ...photoPages.flatMap(([id, path]) => [["tablet", tap, "a finger"], ["computer", key, "the keyboard"], ["computer", click, "the mouse"]].map(([size, press, by]) => ({ name: `photos, ${id}, by ${by}`, id, path, size, run: (page) => photos(page, press) }))),
  ...looks("product-options").flatMap(({ id, look, path }) => [["phone", tap], ["computer", click]].map(([size, press]) => ({ name: `large photo, ${look}, ${size}`, id, path, size, run: (page) => largePhoto(page, press) }))),
  ...looks("product-options").map(({ id, look, path }) => ({ name: `buy bar, ${look}, phone`, id, path, size: "phone", run: buyBar })),
  ...looks("listing").slice(0, 1).flatMap(({ id, look, path }) => [["phone", tap], ["computer", click]].map(([size, press]) => ({ name: `about a category, ${look}, ${size}`, id, path, size, run: (page) => readMore(page, { ...about, press }) }))),
  ...[...MENUS, ...ownMenus].flatMap(([id, path = "/"]) => ["computer", "laptop"].map((size) => ({ name: `menu, ${id}, ${size}`, id, path, size, run: menu }))),
  ...carts.flatMap(({ look, id, storage }) => [["phone", tap], ["computer", click]].map(([size, press]) => ({ name: `city list, ${look}, ${size}`, id, path: "/cart", size, storage, run: (page) => cityList(page, press, size === "phone") }))),
  ...["theme-studio-studio-home", "theme-nest-nest-home"].map((id) => ({ name: `next slide, ${id}`, id, path: "/", size: "phone", run: nextSlide })),
  ...["theme-studio-studio-home", "theme-nest-nest-home"].map((id) => ({ name: `double press, ${id}`, id, path: "/", size: "computer", run: pressedTwice })),
  { name: "a quick press elsewhere counts", id: "theme-studio-studio-home", path: "/", size: "computer", run: pressedQuickly },
  { name: "a picture that is gone, empty cart", id: "theme-studio-studio-home", path: "/cart", size: "phone", run: pictureGone },
  { name: "city list, what Chrome takes it for", id: carts[0].id, path: "/cart", size: "phone", storage: carts[0].storage, chrome: true, run: (page) => chromesGuess(page, tap) },
].filter(({ name }) => name.includes(ONLY));

/** A real Chrome that says what it takes each field for, with a profile of its own (it fills in nothing in a private window); null where none is installed. */
async function chrome(size) {
  let executablePath;
  try { executablePath = chromeExecutable(); } catch { return null; }
  return chromium.launchPersistentContext(join(scratch, "chrome"), { ...size, executablePath, args: ["--show-autofill-type-predictions", "--enable-features=AutofillShowTypePredictions"], ignoreDefaultArgs: ["--disable-component-update", "--disable-features"] });
}

let failed = 0;
const waiting = [...cases];
await Promise.all(Array.from({ length: Math.min(JOBS, cases.length) }, async () => {
  for (let job = waiting.shift(); job; job = waiting.shift()) {
    const shop = await openShop(built, gallery.url, photoOf, { id: job.id });
    const own = job.chrome ? await chrome({ ...SIZES[job.size], reducedMotion: "reduce" }) : null;
    if (job.chrome && !own) { await shop.close(); console.log(`- ${job.name}: not asked, there is no Chrome here`); continue; }
    const context = own ?? await browser.newContext({ ...SIZES[job.size], reducedMotion: "reduce" });
    let wrong;
    try {
      const page = await context.newPage();
      if (job.storage) await seedStorage(page, job.id, job.storage);
      const answer = await page.goto(`${shop.origin}${job.path}`, { waitUntil: "load" });
      wrong = answer.status() >= 400 ? [`the page answered ${answer.status()}`] : await job.run(page, job.name);
      await shoot(page, job.name);
    } catch (error) {
      wrong = [String(error.message ?? error).split("\n").slice(0, process.env.DEBUG_OPENS ? 24 : 1).join("\n")];
    } finally {
      await context.close();
      await shop.close();
    }
    if (wrong.length > 0) failed += 1;
    console.log(`${wrong.length === 0 ? "✓" : "✗"} ${job.name}${[...new Set(wrong)].map((each) => `\n    ${each}`).join("")}`);
  }
}));
await browser.close();
clean();
console.log(failed === 0 && cases.length > 0 ? `\nAll ${cases.length} opened what they promise.` : `\n${failed} of ${cases.length} did not open what they promise.`);
process.exit(failed === 0 && cases.length > 0 ? 0 : 1);
