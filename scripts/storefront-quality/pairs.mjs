// The combinations run of `pnpm quality:storefront` (docs/STOREFRONT-QUALITY.md):
// every pair of settings that can share a screen (apps/storefront/src/gallery/combinations.ts),
// each page opened at its width, brought into its state as a buyer brings it
// there, and judged by the design rules (design-rules.mjs, pixel-rules.mjs).
// Many pages at once over several gallery servers; the same seed gives the same pages.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { DESIGN_RULES, measureDesign, measureFocus, measureMoments, measureScrollJump, pageFingerprint } from "./design-rules.mjs";
import { photoFindings } from "./photo-truth.mjs";
import { pictureFindings } from "./picture-frames.mjs";
import { contrastFindings } from "./pixel-rules.mjs";
import { HEIGHTS, browserOptions, seedStorage, startServer, storages, workerContext } from "./gallery.mjs";
import { STATES, openEach } from "./states.mjs";
import { groupFindings, writeContactSheets, writePairsReport } from "./pairs-report.mjs";

const QUICK_ROWS = 260;
/** A page may move this much in all before it reads as a jump (Chrome's "good"). The gallery's fonts come later than a built shop's, where `--speed` counts none. */
const MAX_SHIFT = 0.1;
/** What still matters on paper: nobody presses it, and it has sizes of its own. */
const ON_PAPER = ["overlap", "cut-text", "squeezed-text", "lines-touch", "hole", "stretched-photo", "paper"];

/** What a whole page is judged by, not a part that stands open on it. */
const PAGE_AT_REST = ["hole", "two-next-steps", "next-step-hidden", "too-many-styles", "no-air", "whose"];

/** The page as a browser that runs no script draws it: measuring needs the browser's own scripts, so only the page's go. */
async function withoutScripts(route) {
  const response = await route.fetch();
  const html = (await response.text()).replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<\/?noscript\b[^>]*>/gi, "");
  await route.fulfill({ response, body: html });
}

async function judge({ contexts, server, row, id, known, out, cropLeft }) {
  const width = Number(row.width);
  const height = HEIGHTS[width];
  const touch = width < 768;
  const result = { id, row, state: "reached", findings: [], error: null, shot: null, ms: 0 };
  const began = Date.now();
  const context = touch ? contexts.phone : contexts.computer;
  await context.clearCookies();
  const page = await context.newPage();
  const seen = [];
  page.on("pageerror", (error) => seen.push(String(error.message ?? error).slice(0, 160)));
  try {
    await page.setViewportSize({ width, height });
    await seedStorage(page, id, known.storage);
    if (row.state === "scriptless") await page.route(`**/__gallery/e/${id}`, withoutScripts);
    const response = await page.goto(`${server.url}/__gallery/e/${id}`, { waitUntil: "load", timeout: 90_000 });
    if (!response || response.status() >= 400) throw new Error(`The page answered ${response?.status() ?? 0}.`);
    if (!/\S/.test(await page.evaluate(() => document.body?.innerText ?? ""))) throw new Error("The page draws no words.");
    if (row.state !== "loading") await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready).catch(() => {});
    await page.waitForTimeout(row.state === "loading" ? 700 : 250);
    const shift = () => page.evaluate(() => ({ value: window.__galleryCls ?? 0, from: window.__galleryShifts ?? [] }));
    const loaded = await shift();
    const jump = row.state === "scrolled" ? await page.evaluate(measureScrollJump) : null;
    if (jump !== null) result.findings.push({ rule: "layout-shift", at: `scrolling (${row.page})`, what: "scrolling", message: `The page moves ${jump} px in itself while the buyer scrolls 200 px.`, box: { x: 0, y: 0, w: width, h: height } });
    result.state = await STATES[row.state](page);
    // What the page defers below the fold is drawn before it is measured (the browser does so as a buyer scrolls).
    await page.addStyleTag({ content: "*{content-visibility:visible!important}" }).catch(() => {});
    const measured = await page.evaluate(measureDesign, { touch, page: row.page, state: row.state });
    if (row.state === "print") measured.findings = measured.findings.filter(({ rule }) => ON_PAPER.includes(rule));
    if (row.page === "product" && !["print", "scriptless"].includes(row.state)) measured.findings.push(...await page.evaluate(measureMoments));
    measured.scrollY = await page.evaluate(() => scrollY);
    result.findings.push(...measured.findings, ...await contrastFindings(page, measured), ...(row.state === "loading" ? [] : await photoFindings(page)), ...(id.startsWith("pictures-") ? await pictureFindings(page, server.url, id) : []));
    // Words over a banner that has words of its own, because the merchant had it fill the frame: no shade saves that, and the customizer asks him.
    if (row.picture?.startsWith("drawn") && row.fit === "fill") result.findings = result.findings.filter(({ rule }) => rule !== "contrast");
    if (row.state === "opened") {
      const known = new Set(result.findings.map(({ rule, at }) => `${rule}|${at}`));
      const opened = await openEach(page, async (name) => {
        // Only what opening it did wrong: the page's own faults are named already.
        const open = await page.evaluate(measureDesign, { touch, page: row.page, state: "opened" });
        for (const finding of [...open.findings, ...await contrastFindings(page, open)]) {
          if (known.has(`${finding.rule}|${finding.at}`) || PAGE_AT_REST.includes(finding.rule)) continue;
          known.add(`${finding.rule}|${finding.at}`);
          const crop = `crops/${id}-open-${known.size}.jpg`;
          // Pictured while it stands open: nobody finds it on the page at rest.
          await page.screenshot({ path: join(out, crop), type: "jpeg", quality: 70, animations: "allow" }).catch(() => {});
          result.findings.push({ ...finding, message: `With "${name}" open: ${finding.message}`, crop });
        }
      });
      if (opened === 0) result.state = "absent";
    }
    if (loaded.value > MAX_SHIFT) result.findings.push({ rule: "layout-shift", at: loaded.from[0] ?? "page", what: loaded.from.join(", "), message: `The page moved by ${loaded.value.toFixed(3)} while it loaded (at most ${MAX_SHIFT}).`, box: { x: 0, y: 0, w: width, h: height } });
    result.shot = `shots/${id}.jpg`;
    await page.screenshot({ path: join(out, result.shot), type: "jpeg", quality: 62, animations: "allow", caret: "hide" });
    if (row.state === "focus") {
      await page.keyboard.press("Tab");
      result.findings.push(...await page.evaluate(measureFocus, { limit: 60 }));
    }
    if (result.state === "failed") result.findings.push({ rule: "state", at: row.state, what: row.state, message: `The page could not be brought into the state "${row.state}".`, box: { x: 0, y: 0, w: width, h: height } });
    if (seen.length) result.findings.push({ rule: "script-error", at: seen[0].slice(0, 80), what: seen[0], message: seen.join(" | "), box: { x: 0, y: 0, w: width, h: height } });
    for (const finding of result.findings) {
      const key = `${finding.rule}|${finding.at}`;
      if ((cropLeft.get(key) ?? 2) <= 0 || !finding.box || finding.crop) continue;
      cropLeft.set(key, (cropLeft.get(key) ?? 2) - 1);
      finding.crop = `crops/${id}-${result.findings.indexOf(finding)}.jpg`;
      await crop(page, finding.box, join(out, finding.crop)).catch(() => { finding.crop = null; });
    }
  } catch (error) {
    result.error = String(error?.message ?? error).split("\n")[0].slice(0, 300);
  } finally {
    await page.close().catch(() => {});
  }
  result.ms = Date.now() - began;
  return result;
}

/** The finding outlined in red with what surrounds it. */
async function crop(page, box, path) {
  const mark = await page.evaluateHandle(({ x, y, w, h }) => {
    const frame = document.createElement("div");
    frame.style.cssText = `position:absolute;z-index:2147483647;pointer-events:none;left:${x - 3}px;top:${y - 3}px;width:${w + 6}px;height:${h + 6}px;outline:2px solid #f0f;box-sizing:border-box`;
    document.documentElement.append(frame);
    return frame;
  }, box);
  const { width } = page.viewportSize();
  const total = await page.evaluate(() => document.documentElement.scrollHeight);
  const tall = Math.min(Math.max(box.h + 120, 200), 900);
  const top = Math.min(Math.max(0, box.y + Math.min(box.h, 700) / 2 - tall / 2), Math.max(0, total - tall));
  const wide = Math.min(width, Math.max(box.w + 160, 360));
  const left = Math.min(Math.max(0, box.x + box.w / 2 - wide / 2), width - wide);
  await page.screenshot({ path, type: "jpeg", quality: 70, fullPage: true, animations: "allow", clip: { x: left, y: top, width: wide, height: Math.min(tall, total - top) } });
  await mark.evaluate((node) => node.remove());
}

/** `set`: the pairs of the settings, or (`pictures`) of every place for a picture or an icon with every kind of picture merchants have. */
export async function runPairs(args, set_ = "pair") {
  const { chromium } = await import("playwright");
  const cores = availableParallelism();
  const pages = args.pages ?? Math.max(2, Math.min(24, Math.floor(cores / 2.5)));
  const serverCount = args.servers ?? Math.max(1, Math.min(8, Math.round(pages / 3)));
  const out = args.out;
  for (const folder of ["shots", "crops", "sheets"]) { rmSync(join(out, folder), { recursive: true, force: true }); mkdirSync(join(out, folder), { recursive: true }); }
  const began = Date.now();
  // The first server warms the shared module cache alone: two that write it at once break it.
  const first = await startServer();
  const servers = [first];
  const browser = await chromium.launch(browserOptions());
  const stop = async () => { await browser.close().catch(() => {}); for (const server of servers) server.stop(); };
  process.once("SIGINT", () => void stop().then(() => process.exit(130)));
  try {
    const set = await (await fetch(`${first.url}/__gallery/pairs.json?seed=${args.seed}&set=${set_}`)).json();
    let indexes = set.rows.map((_, index) => index);
    if (args.pairs === "quick") indexes = indexes.slice(0, args.rows ?? QUICK_ROWS);
    else if (args.rows) indexes = indexes.slice(0, args.rows);
    if (args.only.length) indexes = set.rows.flatMap((row, index) => (args.only.every((part) => (/^\d+$/.test(part) ? args.only.includes(String(index)) : part.split("|").some((each) => `${Object.entries(row).map(([key, value]) => `${key}=${value}`).join(",")},`.includes(`${each},`)))) ? [index] : []));
    if (indexes.length === 0 && !args.only.includes("singles")) throw new Error("No combination matches --only: nothing was judged.");
    // One page of each kind through a browser, so Vite has found every dependency before the rest start.
    const warm = await workerContext(browser, first.url);
    for (const kind of ["product", "cart", "home", "sample-checkout"]) {
      const at = set.rows.findIndex((row) => row.page === kind);
      if (at < 0) continue;
      const page = await warm.newPage();
      await page.goto(`${first.url}/__gallery/e/${set_}-${args.seed}-${at}`, { waitUntil: "networkidle", timeout: 120_000 }).catch(() => {});
      await page.close();
    }
    await warm.close();
    servers.push(...await Promise.all(Array.from({ length: serverCount - 1 }, startServer)));
    const known = await storages(first.url, set_, args.seed, indexes);
    console.log(`${indexes.length} of ${set.rows.length} combinations (seed ${args.seed}, ${args.only.length ? "a selection" : `${Math.round((100 * set.covered[Math.max(...indexes)]) / set.pairs)}%`} of ${set.pairs.toLocaleString("en")} pairs), ${pages} pages at once over ${serverCount} servers; ready after ${Math.round((Date.now() - began) / 1000)}s`);
    const results = [];
    const cropLeft = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(pages, indexes.length) }, async (_, worker) => {
      const server = servers[worker % servers.length];
      const contexts = { phone: await workerContext(browser, server.url, true), computer: await workerContext(browser, server.url) };
      while (next < indexes.length) {
        const index = indexes[next++];
        const id = `${set_}-${args.seed}-${index}`;
        const job = { contexts, server, row: set.rows[index], id, known: known.get(id), out, cropLeft };
        let result = await judge(job);
        // A server busy with its first render may time one page out: once more, alone.
        if (result.error) result = await judge(job);
        results.push(result);
        if (results.length % 50 === 0) console.log(`  ${results.length}/${indexes.length} (${Math.round((Date.now() - began) / 1000)}s)`);
      }
      await Promise.all([contexts.phone.close(), contexts.computer.close()]);
    }));
    // Every setting alone, once: which of them says nothing on any page.
    if (set_ === "pair" && args.pairs === "deep" && args.only.length === 0 || args.only.includes("singles")) results.push(...await silentSettings({ browser, servers, pages }));
    results.sort((a, b) => Number(a.id.split("-")[2]) - Number(b.id.split("-")[2]));
    const groups = groupFindings(results);
    const report = {
      seed: args.seed, mode: args.pairs, rows: results.length, allRows: set.rows.length, pairs: set.pairs, covered: args.only.length ? null : set.covered[Math.max(...indexes)],
      seconds: Math.round((Date.now() - began) / 1000), errors: results.filter((result) => result.error).map(({ id, error }) => ({ id, error })),
      absent: results.filter((result) => result.state === "absent").length, groups, results,
    };
    writeFileSync(join(out, "pairs.json"), `${JSON.stringify(report, null, 1)}\n`);
    const sheets = await writeContactSheets(browser, out, results, groups);
    const file = writePairsReport(out, report, sheets);
    console.log(`\n${results.length} pages, ${results.filter((result) => result.findings.length === 0 && !result.error).length} clean, ${groups.length} causes, ${report.errors.length} errors, ${report.absent} states absent (${Math.round((Date.now() - began) / 1000)}s)`);
    for (const [rule, own] of Object.entries(Object.groupBy(groups, (group) => group.rule))) console.log(`  ${rule.padEnd(18)} ${String(own.length).padStart(4)} causes on ${new Set(own.flatMap((group) => group.ids)).size} pages`);
    for (const { id, error } of report.errors.slice(0, 5)) console.log(`  error ${id}: ${error}`);
    console.log(`Report: ${file}`);
    return groups.some((group) => DESIGN_RULES[group.rule]?.fails ?? true) || report.errors.length > 0 ? 1 : 0;
  } finally {
    await stop();
  }
}

/** What a still page cannot show, with the reason; every other choice must show somewhere. */
const SEEN_IN_TIME = {
  "navigation.source=menu": "the gallery's menu and its categories hold the same links",
  "token.imageRatio=square": "what the automatic shape gives the gallery's photos",
  "token.imageRatio=auto": "the same, where the theme's own shape is what the photos have",
  "token.buttonEffect": "what a button does under the pointer (interactions)",
  "listing.more": "how the next goods come, once the end is near",
  "listing.groups": "the gallery's categories have no three subcategories; the customizer says that it needs them",
  "card.line=words": "the gallery's goods have no short description; the customizer says that only goods that have it show it",
  "product.sum=true": "two buttons side by side have no room for it; the customizer says so",
  "product.optionColours=dots": "what a choice by photos falls back to where a color has no photo, as in the gallery",
  "+menu=": "what a press on a name opens (test:opens, the menu cases)",
  "+phoneMenu=": "the same on a phone",
  "+over=": "only over a banner from edge to edge at the top of the homepage; the customizer says so",
};

async function silentSettings({ browser, servers, pages }) {
  const { singles } = await (await fetch(`${servers[0].url}/__gallery/pairs.json?singles`)).json();
  const seen = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: pages }, async (_, worker) => {
    const server = servers[worker % servers.length];
    const contexts = { phone: await workerContext(browser, server.url, true), computer: await workerContext(browser, server.url) };
    while (next < singles.length) {
      const single = singles[next++];
      const width = Number(single.row.width);
      const page = await (width < 768 ? contexts.phone : contexts.computer).newPage();
      try {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await page.addInitScript((storage) => { try { localStorage.clear(); for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value); } catch { /* storage is off */ } }, single.storage);
        await page.goto(`${server.url}/__gallery/e/${single.id}`, { waitUntil: "load", timeout: 90_000 });
        await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(250);
        seen.set(single.id, await page.evaluate(pageFingerprint));
      } catch { /* a page that does not draw is a pair's finding */ }
      await page.close();
    }
    await Promise.all([contexts.phone.close(), contexts.computer.close()]);
  }));
  const bases = new Map(singles.filter((single) => single.setting === null).map((single) => [single.ground, seen.get(single.id)]));
  const settings = Map.groupBy(singles.filter((single) => single.setting !== null), (single) => `${single.row.look}: ${single.setting}`);
  const findings = [...settings].flatMap(([name, places]) => {
    if (Object.keys(SEEN_IN_TIME).some((known) => known.startsWith("+") ? name.includes(known) : name.split(": ")[1].startsWith(known))) return [];
    return places.some((single) => seen.get(single.id) !== bases.get(single.ground)) ? []
      : [{ rule: "silent-setting", at: name, what: name, message: `Changes nothing on ${[...new Set(places.map(({ row }) => `${row.page} ${row.width}`))].join(", ")}.` }];
  });
  console.log(`  ${singles.length} pages with one setting changed: ${settings.size} choices, ${findings.length} say nothing`);
  return findings.length ? [{ id: "one-0-0", row: singles[0].row, state: "reached", findings, error: null, shot: null, ms: 0 }] : [];
}
