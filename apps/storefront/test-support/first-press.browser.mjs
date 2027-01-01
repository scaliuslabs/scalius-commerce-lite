// The first press on the cart's button arrives, once, whatever the buyer did
// just before it: headless Chromium
// with a real finger or mouse on the real cart page, drawn by the fixture
// gallery (apps/storefront/scripts/gallery-server.mjs), whose server answers
// slowly here. Each case fills the form in, lets the page come to rest, does
// one last thing (a field, a choice) and presses, without leaving the field first.
//
//   pnpm test:first-press [--case "postal"]
//   Exit 0: every press arrived; 1: one did not; 2: the check could not run.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "playwright";

const at = process.argv.indexOf("--case");
const ONLY = at >= 0 ? process.argv[at + 1] : "";
/** The server's time for delivery options and totals: long enough that no press waits by luck. */
const SLOW_MS = 500;
/** How long a mouse button stays down: a hand's, longer than the page needs to redraw. */
const HOLD_MS = 120;
/** Cases at once, each in a browser context of its own. */
const JOBS = 4;
const SIZES = {
  phone: { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true },
  computer: { viewport: { width: 1280, height: 800 } },
};

async function startGallery() {
  const child = spawn(process.execPath, [resolve("apps/storefront/scripts/gallery-server.mjs"), "--port", "0", "--quiet"], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  process.once("exit", () => child.kill("SIGKILL"));
  return new Promise((done, fail) => {
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      const url = /Storefront gallery: (http:\/\/[^/\s]+)/.exec(text)?.[1];
      if (url) done(url);
    });
    child.once("exit", (code) => fail(new Error(`the gallery exited (${code}) before it listened`)));
  });
}

const type = async (page, selector, value) => {
  const field = page.locator(selector);
  await field.click();
  await field.fill("");
  await field.pressSequentially(value);
};
const choosePlace = async (page, level, name) => {
  // On a phone one sheet asks for the thana by itself once the city is chosen (place-sheet.ts).
  if (!await page.locator("dialog.places[open]").isVisible()) await page.locator(`#checkout-${level}`).click();
  await page.getByRole("option", { name, exact: true }).first().click();
  // Both chosen, the sheet slides away: the button can be seen, and pressed, once it has gone.
  if (level === "zone") await page.locator("dialog.places[open]").waitFor({ state: "hidden" });
};

/** Where a control stands, pressed as a hand does: a finger's tap or a mouse's click, without waiting for the page to rest. */
const handOn = async (locator) => { await locator.scrollIntoViewIfNeeded(); const { x, y, width, height } = await locator.boundingBox(); return [x + width / 2, y + height / 2]; };
const handPress = (page, [x, y]) => (page.viewportSize().width < 768 ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
/** The same on a place that has just come, the moment its list stands: well inside the half second after the first press. */
const quickly = async (page, name) => handPress(page, await page.evaluate(async (wanted) => {
  for (;;) {
    await new Promise(requestAnimationFrame);
    const row = [...document.querySelectorAll('[role="option"]')].find((each) => each.textContent.trim() === wanted && each.checkVisibility());
    if (!row) continue;
    await Promise.all((row.closest("dialog")?.getAnimations() ?? []).map((way) => way.finished));
    const { left, top, width, height } = row.getBoundingClientRect();
    return [left + width / 2, top + height / 2];
  }
}, name));
const chosenCity = (page) => page.evaluate(() => document.querySelector("[data-location-fields] select[name=city]").selectedOptions[0]?.textContent.trim() ?? "");

/**
 * What the buyer does last, in which country, on a form that is otherwise
 * complete. The press then places the order; `priced`: the last thing may
 * change the total, and a total the buyer has not seen is said, never placed.
 */
const CASES = [
  ["name", "BD", (page) => type(page, "#customerName", "Rahima Begum")],
  ["phone number", "BD", (page) => type(page, "#customerPhone-input", "01812345678")],
  ["street", "BD", (page) => type(page, "#shippingAddress", "House 9, Road 3, Dhanmondi")],
  ["city and thana", "BD", async (page) => { await choosePlace(page, "city", "Chattogram"); await page.waitForTimeout(200); await choosePlace(page, "zone", "Gulshan"); }, "priced"],
  ["thana", "BD", (page) => choosePlace(page, "zone", "Gulshan")],
  // A buyer who knows his city presses it as soon as its row stands: that press is his next one, not the second half of the first.
  ["a quick press on another place counts", "BD", async (page) => {
    await handPress(page, await handOn(page.locator("#checkout-city")));
    await quickly(page, "Chattogram");
    await page.waitForTimeout(300);
    const chosen = await chosenCity(page);
    if (chosen !== "Chattogram") throw new Error(`the quick press on Chattogram was not heard: ${chosen} stands`);
    await choosePlace(page, "zone", "Gulshan");
  }, "priced"],
  ["the same place twice does nothing", "BD", async (page) => {
    const before = await chosenCity(page);
    const at = await handOn(page.locator("#checkout-city"));
    const row = page.getByRole("option", { name: "Chattogram", exact: true }).first();
    await handPress(page, at);
    await row.waitFor();
    await handPress(page, at);
    await page.waitForTimeout(700);
    const chosen = await chosenCity(page);
    if (chosen !== before) throw new Error(`the second half of a double press chose ${chosen}`);
    if (!await row.isVisible()) throw new Error("the second half of a double press closed the list");
    await row.click();
    await page.waitForTimeout(200);
    await choosePlace(page, "zone", "Gulshan");
  }, "priced"],
  ["delivery option", "BD", (page) => page.locator('input[name="shippingLocation"]').nth(1).click(), "priced"],
  ["required terms box", "BD", (page) => page.locator("#cartTermsAccepted").click()],
  ["postal code", "GB", (page) => type(page, "#checkout-shippingPostalCode", "1205")],
  ["postal code, by the keyboard's Go", "GB", (page) => type(page, "#checkout-shippingPostalCode", "1205"), "enter"],
  ["postal code the store refused, corrected", "GB", async (page, server) => {
    server.refuse = "9999";
    await type(page, "#checkout-shippingPostalCode", "9999");
    await page.keyboard.press("Tab");
    await page.waitForFunction(() => document.getElementById("submitButton").disabled);
    await type(page, "#checkout-shippingPostalCode", "1205");
  }, "priced"],
  ["town", "GB", (page) => type(page, "#checkout-shippingLocality", "Leeds")],
  // An address belongs to its country: after a look at another one the town is asked again, and the press says so.
  ["country", "GB", async (page) => { await page.locator("#checkout-country").selectOption("BD"); await page.locator("#checkout-country").selectOption("GB"); }, "told"],
  // The answer lands under the finger: delivery is refused there while the button is down, then the press is heard and told why.
  ["an answer that switches the button off under the press", "GB", async (page, server) => {
    server.refuse = "9999";
    server.slow = SLOW_MS;
    await type(page, "#checkout-shippingPostalCode", "9999");
    await page.keyboard.press("Tab");
    await page.waitForTimeout(SLOW_MS - HOLD_MS / 2);
  }, "told"],
];

/** Tap (phone) or press, hold and let go (computer) where the button stands. */
async function press(page, size) {
  const { x, y, width, height } = await page.locator("#submitButton").boundingBox();
  const [cx, cy] = [x + width / 2, y + height / 2];
  if (size === "phone") return page.touchscreen.tap(cx, cy);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(HOLD_MS);
  await page.mouse.up();
}

let gallery;
let browser;
try {
  gallery = await startGallery().catch(() => startGallery());
  browser = await chromium.launch();
} catch (error) {
  console.error("the check could not run:", error);
  process.exit(2);
}
const registered = await fetch(`${gallery}/__gallery/private-theme`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "first-press", state: "one", abroad: true, terms: true, privatePages: {} }) });
if (!registered.ok) {
  console.error("the check could not run: the gallery refused its page:", await registered.text());
  process.exit(2);
}
const { storage } = await registered.json();

let failed = 0;
async function runCase(size, [name, country, last, how]) {
  const context = await browser.newContext(SIZES[size]);
  await context.addInitScript((saved) => { for (const [key, value] of Object.entries(saved)) if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, storage);
  const page = await context.newPage();
  const server = { slow: 0, refuse: "" };
  let orders = 0;
  await page.route(/\/shipping-methods\?/, async (route) => {
    const refused = server.refuse && new URL(route.request().url()).searchParams.get("postalCode") === server.refuse;
    await new Promise((done) => setTimeout(done, server.slow));
    return refused ? route.fulfill({ json: { success: true, data: { shippingMethods: [] } } }) : route.continue();
  });
  await page.route(/\/checkout\/quote/, async (route) => {
    await new Promise((done) => setTimeout(done, server.slow));
    return route.continue();
  });
  // The order the press places: counted, never sent.
  await page.route((url) => url.href.startsWith(gallery), (route) => {
    if (route.request().method() !== "POST" || !route.request().isNavigationRequest()) return route.fallback();
    orders += 1;
    return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>placed</h1>" });
  });
  let problem = "";
  try {
    await page.goto(`${gallery}/__gallery/e/first-press`);
    await page.waitForFunction(() => document.getElementById("submitButton")?.disabled === false);
    if (country !== "BD") await page.locator("#checkout-country").selectOption(country);
    await type(page, "#customerName", "Amina Khan");
    await type(page, "#customerPhone-input", "+8801712345678");
    await type(page, "#shippingAddress", "12 Station Road, Block C");
    if (country === "BD") {
      await choosePlace(page, "city", "Dhaka");
      await page.waitForTimeout(200);
      await choosePlace(page, "zone", "Dhanmondi");
    } else {
      await type(page, "#checkout-shippingLocality", "London");
      await type(page, "#checkout-shippingPostalCode", "1000");
    }
    if (!name.includes("terms")) await page.locator("#cartTermsAccepted").click();
    else await page.keyboard.press("Tab");
    await page.waitForTimeout(1200);
    server.slow = SLOW_MS;
    await last(page, server);
    if (how === "enter") await page.keyboard.press("Enter");
    else await press(page, size);
    if (how === "told") {
      // No delivery there: the press is over, and the page says why.
      await page.waitForTimeout(3 * SLOW_MS);
      const said = await page.evaluate(() => [...document.querySelectorAll('#submitButtonReason, #checkoutFormMessage, [data-shipping-note], [aria-invalid="true"]')].some((node) => node.getClientRects().length > 0 && (node.textContent.trim() || node.matches("[aria-invalid]"))));
      if (orders > 0) problem = "an order went where nothing is delivered";
      else if (!said) problem = "the press ended without a word";
    } else {
      const words = () => page.evaluate(() => document.getElementById("checkoutFormMessage")?.innerText.trim() ?? "");
      await page.waitForFunction(() => document.querySelector("h1")?.textContent === "placed" || document.getElementById("checkoutFormMessage")?.innerText.trim(), undefined, { timeout: 8 * SLOW_MS }).catch(() => undefined);
      await page.waitForTimeout(SLOW_MS);
      const said = orders === 0 ? await words() : "";
      if (orders > 1) problem = `${orders} orders for one press`;
      else if (orders === 0 && !(how === "priced" && said)) problem = `no order, and the page says "${said}"`;
    }
  } catch (error) {
    problem = String(error).split("\n")[0];
  }
  if (problem) {
    failed += 1;
    if (process.env.FIRST_PRESS_SHOTS) await page.screenshot({ path: `${process.env.FIRST_PRESS_SHOTS}/${size}-${name.replace(/\W+/g, "-")}.png` }).catch(() => undefined);
  }
  console.log(`${problem ? "✗" : "✓"} ${size}, last: ${name}${problem ? `: ${problem}` : ""}`);
  await context.close();
}
const queue = Object.keys(SIZES).flatMap((size) => CASES.filter(([name]) => name.includes(ONLY)).map((each) => [size, each]));
await Promise.all(Array.from({ length: JOBS }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) await runCase(...next);
}));
await browser.close();
console.log(failed ? `${failed} presses did not arrive` : "every first press arrived, once");
process.exit(failed ? 1 : 0);
