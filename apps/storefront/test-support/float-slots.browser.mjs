// What apps let float over the page covers nothing of the store's (rules/apps/apps-float-in-the-stores-boxes.md):
// headless Chromium on the gallery's product pages (apps/storefront/scripts/gallery-server.mjs), whose shop has one,
// two or three floating apps, a bar and a dialog, the phone's tab bar, the buy bar and the cookie question.
//
//   pnpm test:floats [--case "three"]      FLOAT_SHOTS=<folder> keeps a picture of each state
//   Exit 0: all held; 1: something did not; 2: the check could not run.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "playwright";

const at = process.argv.indexOf("--case");
const ONLY = at >= 0 ? process.argv[at + 1] : "";
const SHOTS = process.env.FLOAT_SHOTS;
const SIZES = {
  360: { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true },
  768: { viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true },
  1280: { viewport: { width: 1280, height: 800 } },
};
const CASES = ["one", "two", "three", "bar", "bangla"];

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

/** Everything that stands at the page's edge now, as the eye sees it. */
const standing = (page) => page.evaluate(() => {
  const rect = (node) => { const { left, top, right, bottom } = node.getBoundingClientRect(); return { left, top, right, bottom }; };
  const seen = (node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && node.getBoundingClientRect().width > 0;
  const list = (selector) => [...document.querySelectorAll(selector)].filter(seen);
  return {
    boxes: list("[data-app-floats] > *").map((node) => ({ kind: node.dataset.appFloat, id: node.dataset.appFloatId, open: node.hasAttribute("data-open"), ...rect(node) })),
    bars: list("#mobile-tab-bar, [data-sticky-buy]:not(.invisible), #scalius-consent").map((node) => ({ name: node.id || "buy bar", ...rect(node) })),
    buying: list('[data-sx-buy="ctas"]').map((node) => ({ name: "Add to cart and Buy now", ...rect(node) })),
    icons: list(".gf-button .gf-icon").map(rect),
    windows: [...document.querySelectorAll("[data-app-floats] .gf-window")].filter(seen).map((node) => ({ ...rect(node), box: rect(node.closest("[data-app-float]")) })),
    width: innerWidth, height: innerHeight,
  };
});
const over = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

/** The rule, on whatever the page shows now. */
function wrong(now, wide) {
  const out = [];
  const others = [...now.bars, ...now.buying];
  now.boxes.forEach((box, index) => {
    if (box.left < -0.5 || box.right > now.width + 0.5 || box.top < 0) out.push(`${box.id} leaves the screen`);
    for (const other of others) if (over(box, other)) out.push(`${box.id} covers ${other.name}`);
    for (const next of now.boxes.slice(index + 1)) if (over(box, next)) out.push(`${box.id} and ${next.id} overlap`);
  });
  for (const cover of now.windows) if (cover.left < cover.box.left - 0.5 || cover.right > cover.box.right + 0.5 || cover.top < cover.box.top - 0.5 || cover.bottom > cover.box.bottom + 0.5) out.push("an app's fixed layer leaves its box");
  if (!wide && !now.boxes.some(({ kind, open }) => kind === "float.button" && open) && now.boxes.length > 0) {
    const height = Math.max(...now.boxes.map(({ bottom }) => bottom)) - Math.min(...now.boxes.map(({ top }) => top));
    if (height > 64.5) out.push(`at rest they are ${height} px high on a phone, more than one button`);
  }
  return out;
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

let failed = 0;
async function runCase(size, name) {
  const wide = Number(size) >= 1024;
  const problems = [];
  const context = await browser.newContext(SIZES[size]);
  const page = await context.newPage();
  const shot = async (state) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${size}-${name}-${state}.png` }); };
  const rest = () => page.waitForTimeout(400);
  const holds = async (state) => { await rest(); const now = await standing(page); problems.push(...wrong(now, wide).map((each) => `${state}: ${each}`)); await shot(state); return now; };
  /** To the top, or as little below it as leaves the page's own buy button beside the boxes: under them it hides them. */
  const clear = async () => {
    for (let y = 0; y < 2000; y += 120) {
      await page.evaluate((to) => scrollTo(0, to), y);
      await rest();
      if (await page.evaluate(() => !document.querySelector("[data-app-floats]").hasAttribute("data-yield"))) return;
    }
    problems.push("the boxes stand aside all the way down");
  };
  const must = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: ${JSON.stringify(got)} instead of ${JSON.stringify(want)}`); };
  const url = `${gallery}/__gallery/e/app-floats-${name}`;
  try {
    const response = await page.goto(url);
    if (!response?.ok()) throw new Error(`${url} answered ${response?.status()}`);
    await page.waitForSelector("[data-app-floats][data-live]", { state: "attached" });
    // The cookie question is up: nothing of an app beside it.
    const asked = await holds("asked");
    if (!asked.bars.some(({ name: bar }) => bar === "scalius-consent")) problems.push("the page asks no cookie question: this case proves nothing about it");
    must("while the question is up", asked.boxes, []);
    await page.locator('#scalius-consent [data-consent-action="reject"]').click();
    const buttons = name === "one" ? 1 : name === "two" ? 2 : 3;
    const bar = name === "bar" || name === "bangla";
    await holds("top");
    await clear();
    const now = await holds("rest");
    const kinds = now.boxes.map(({ kind }) => kind);
    must("what stands", kinds, [...Array.from({ length: bar && !wide ? 0 : buttons }, () => "float.button"), ...(bar ? ["float.bar"] : [])]);
    // Cut at its share or not, a button shows its icon and keeps its whole name.
    must("icons seen", now.icons.filter((icon) => now.boxes.some((box) => icon.left >= box.left && icon.right <= box.right)).length, bar && !wide ? 0 : buttons);
    // Between and beside them a tap reaches the page.
    if (now.boxes.length > 0) {
      const left = Math.min(...now.boxes.map((box) => box.left));
      const middle = (now.boxes[0].top + now.boxes[0].bottom) / 2;
      if (left > 16) must("a tap beside them", await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-app-floats]") === null, [left - 8, middle]), true);
    }
    // Down the whole page: the buy button passes under them, the buy bar comes and goes.
    const length = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < length; y += 180) {
      await page.evaluate((to) => scrollTo(0, to), y);
      await page.waitForTimeout(260);
      problems.push(...wrong(await standing(page), wide).map((each) => `scrolled to ${y}: ${each}`));
    }
    await holds("end");
    await clear();
    if (bar) {
      // The keyboard closes the bar, and it stays closed on the next page.
      await page.locator('[data-app-float="float.bar"] [data-app-float-close]').click();
      must("the bar after its close button", (await holds("bar-closed")).boxes.map(({ kind }) => kind), Array.from({ length: 3 }, () => "float.button"));
      await page.reload();
      await page.waitForSelector("[data-app-floats][data-live]", { state: "attached" });
      await clear();
      must("the bar on the next page", (await holds("next-page")).boxes.map(({ kind }) => kind), Array.from({ length: 3 }, () => "float.button"));
    }
    // By the keyboard into the panel and out again.
    const first = page.locator('[data-app-float="float.button"] .gf-button').first();
    await page.waitForSelector('[data-app-float="float.button"] scalius-island[data-mounted]');
    await first.focus();
    await page.keyboard.press("Enter");
    const open = await holds("open");
    must("the open panel stands alone", open.boxes.map(({ open: is }) => is), [true]);
    must("the focus is in the panel", await page.evaluate(() => document.activeElement?.closest("[data-app-float]")?.getAttribute("role")), "dialog");
    if (buttons > 1) must("a second app's open()", await page.evaluate(() => document.querySelectorAll('[data-app-float="float.button"] scalius-island')[1].float.open()), false);
    await page.keyboard.press("Escape");
    await rest();
    must("the focus is back on its button", await page.evaluate(() => document.activeElement?.className), "gf-button");
    if (bar) {
      must("the dialog's one time", await page.evaluate(() => document.querySelector("dialog scalius-island").float.open()), true);
      await shot("dialog");
      must("a button beside the dialog", await page.evaluate(() => document.querySelector('[data-app-float="float.button"] scalius-island').float.open()), false);
      await page.keyboard.press("Escape");
      await rest();
      must("the dialog a second time", await page.evaluate(() => [document.querySelector("dialog").open, document.querySelector("dialog scalius-island").float.open()]), [false, false]);
    }
  } catch (error) {
    problems.push(String(error).split("\n")[0]);
  }
  await context.close();
  // Without JavaScript a link in a button is a link, and the bar stands.
  const plain = await browser.newContext({ ...SIZES[size], javaScriptEnabled: false });
  try {
    const still = await plain.newPage();
    await still.goto(url);
    const shown = name === "bar" || name === "bangla" ? '[data-app-float="float.bar"] .gf-strip' : '[data-app-float="float.button"] a.gf-button[href="/pages/help"]';
    if (!(await still.locator(shown).first().isVisible())) problems.push("without JavaScript nothing stands");
    if (SHOTS) await still.screenshot({ path: `${SHOTS}/${size}-${name}-plain.png` });
  } catch (error) {
    problems.push(`without JavaScript: ${String(error).split("\n")[0]}`);
  }
  await plain.close();
  if (problems.length > 0) failed += 1;
  console.log(`${problems.length > 0 ? "✗" : "✓"} ${size} px, ${name}${problems.length > 0 ? `\n    ${[...new Set(problems)].slice(0, 12).join("\n    ")}` : ""}`);
}
const queue = Object.keys(SIZES).flatMap((size) => CASES.filter((name) => name.includes(ONLY)).map((name) => [size, name]));
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) await runCase(...next);
}));
await browser.close();
console.log(failed ? `${failed} pages did not hold` : "what floats covered nothing");
process.exit(failed ? 1 : 0);
