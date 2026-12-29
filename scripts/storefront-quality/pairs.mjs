// The combinations run of `pnpm quality:storefront` (docs/STOREFRONT-QUALITY.md):
// every pair of settings that can share a screen (apps/storefront/src/gallery/combinations.ts),
// each page opened at its width, brought into its state as a buyer brings it
// there, and judged by the design rules (design-rules.mjs, pixel-rules.mjs).
// Many pages at once over several gallery servers; the same seed gives the same pages.
import { fork } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { CLS_INIT } from "../quality-shared/page-checks.mjs";
import { DESIGN_RULES, measureDesign, measureFocus, measureScrollJump, pageFingerprint } from "./design-rules.mjs";
import { contrastFindings } from "./pixel-rules.mjs";
import { STATES } from "./states.mjs";
import { groupFindings, writeContactSheets, writePairsReport } from "./pairs-report.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
/** What a phone's browser leaves of its screen under its address bar; a tablet's and a computer's window. */
const HEIGHTS = { 320: 568, 360: 660, 390: 740, 768: 960, 1024: 760, 1280: 800, 1440: 900 };
const QUICK_ROWS = 260;
/** A page may move this much in all before it reads as a jump (Chrome's "good" is 0.1). */
const MAX_SHIFT = 0.05;
/** What still matters on paper: nobody presses it, and it has sizes of its own. */
const ON_PAPER = ["overlap", "cut-text", "squeezed-text", "lines-touch", "hole", "stretched-photo", "paper"];

function startServer() {
  return new Promise((done, fail) => {
    const child = fork(join(ROOT, "apps/storefront/scripts/gallery-server.mjs"), ["--port", "0", "--quiet", "--audit"], { cwd: ROOT, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child.once("message", ({ url }) => done({ url, stop: () => child.kill("SIGTERM") }));
    child.once("exit", (code) => fail(new Error(`A gallery server stopped (${code}).`)));
  });
}

/** One context per worker: its cache keeps the storefront's modules; the row's own storage is written before its first page only. */
async function workerContext(browser, url, phone = false) {
  // A phone is a finger, not a mouse: the page's touch sizes and hover rules follow it.
  const context = await browser.newContext({ reducedMotion: "reduce", deviceScaleFactor: 1, viewport: { width: 390, height: 740 }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
  await context.addInitScript(CLS_INIT);
  await context.route((target) => !target.href.startsWith(url), (route) => route.abort());
  return context;
}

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
    await page.addInitScript(({ id: rowId, storage }) => {
      try {
        // A journey's later pages keep what the buyer did.
        if (sessionStorage.getItem("audit-row") === rowId) return;
        localStorage.clear(); sessionStorage.clear();
        sessionStorage.setItem("audit-row", rowId);
        for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
      } catch { /* storage is off */ }
    }, { id, storage: known.storage });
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
    const paper = row.state === "print";
    const measured = await page.evaluate(measureDesign, { touch: touch && !paper, page: row.page, state: row.state });
    if (paper) measured.findings = measured.findings.filter(({ rule }) => ON_PAPER.includes(rule));
    measured.scrollY = await page.evaluate(() => scrollY);
    result.findings.push(...measured.findings, ...await contrastFindings(page, measured));
    if (loaded.value > MAX_SHIFT) result.findings.push({ rule: "layout-shift", at: loaded.from[0] ?? "page", what: loaded.from.join(", "), message: `The page moved by ${loaded.value.toFixed(3)} while it loaded (at most ${MAX_SHIFT}).`, box: { x: 0, y: 0, w: width, h: height } });
    result.shot = `shots/${id}.jpg`;
    await page.screenshot({ path: join(out, result.shot), type: "jpeg", quality: 62, animations: "disabled", caret: "hide" });
    if (row.state === "focus") {
      await page.keyboard.press("Tab");
      result.findings.push(...await page.evaluate(measureFocus, { limit: 60 }));
    }
    if (result.state === "failed") result.findings.push({ rule: "state", at: row.state, what: row.state, message: `The page could not be brought into the state "${row.state}".`, box: { x: 0, y: 0, w: width, h: height } });
    if (seen.length) result.findings.push({ rule: "script-error", at: seen[0].slice(0, 80), what: seen[0], message: seen.join(" | "), box: { x: 0, y: 0, w: width, h: height } });
    for (const finding of result.findings) {
      const key = `${finding.rule}|${finding.at}`;
      if ((cropLeft.get(key) ?? 2) <= 0 || !finding.box) continue;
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
  await page.screenshot({ path, type: "jpeg", quality: 70, fullPage: true, animations: "disabled", clip: { x: left, y: top, width: wide, height: Math.min(tall, total - top) } });
  await mark.evaluate((node) => node.remove());
}

export async function runPairs(args) {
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
  const browser = await chromium.launch();
  const stop = async () => { await browser.close().catch(() => {}); for (const server of servers) server.stop(); };
  process.once("SIGINT", () => void stop().then(() => process.exit(130)));
  try {
    const set = await (await fetch(`${first.url}/__gallery/pairs.json?seed=${args.seed}`)).json();
    let indexes = set.rows.map((_, index) => index);
    if (args.pairs === "quick") indexes = indexes.slice(0, args.rows ?? QUICK_ROWS);
    else if (args.rows) indexes = indexes.slice(0, args.rows);
    if (args.only.length) indexes = set.rows.flatMap((row, index) => (args.only.every((part) => (/^\d+$/.test(part) ? args.only.includes(String(index)) : part.split("|").some((each) => `${Object.entries(row).map(([key, value]) => `${key}=${value}`).join(",")},`.includes(`${each},`)))) ? [index] : []));
    if (indexes.length === 0 && !args.only.includes("singles")) throw new Error("No combination matches --only: nothing was judged.");
    // One page of each kind through a browser, so Vite has found every dependency before the rest start.
    const warm = await workerContext(browser, first.url);
    for (const kind of ["product", "cart", "home", "sample-checkout"]) {
      const at = set.rows.findIndex((row) => row.page === kind);
      const page = await warm.newPage();
      await page.goto(`${first.url}/__gallery/e/pair-${args.seed}-${at}`, { waitUntil: "networkidle", timeout: 120_000 }).catch(() => {});
      await page.close();
    }
    await warm.close();
    servers.push(...await Promise.all(Array.from({ length: serverCount - 1 }, startServer)));
    const known = await seeds(first.url, args.seed, indexes);
    console.log(`${indexes.length} of ${set.rows.length} combinations (seed ${args.seed}, ${args.only.length ? "a selection" : `${Math.round((100 * set.covered[Math.max(...indexes)]) / set.pairs)}%`} of ${set.pairs.toLocaleString("en")} pairs), ${pages} pages at once over ${serverCount} servers; ready after ${Math.round((Date.now() - began) / 1000)}s`);
    const results = [];
    const cropLeft = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(pages, indexes.length) }, async (_, worker) => {
      const server = servers[worker % servers.length];
      const contexts = { phone: await workerContext(browser, server.url, true), computer: await workerContext(browser, server.url) };
      while (next < indexes.length) {
        const index = indexes[next++];
        const id = `pair-${args.seed}-${index}`;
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
    if (args.pairs === "deep" && args.only.length === 0 || args.only.includes("singles")) results.push(...await silentSettings({ browser, servers, pages }));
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
  "noor_hero.autoplay": "slides move by themselves only as time passes",
  "noor_header.landing_header": "campaign pages alone (a pair with `page=landing` draws them)",
  "noor_footer.landing_footer": "campaign pages alone",
  "sticky.desktop": "the bar comes when the buy buttons have scrolled away",
  "desktopNav=mega-panel+promoImages": "pictures in a menu that must be open",
  "navigation.source": "the gallery's menu and its categories hold the same links",
  "listing.searchLayout": "the results' own layout: the same as the grid beside it",
  "token.imageRatio=portrait": "what the automatic shape gives the gallery's photos",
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
    if (Object.keys(SEEN_IN_TIME).some((known) => name.split(": ")[1].startsWith(known))) return [];
    return places.some((single) => seen.get(single.id) !== bases.get(single.ground)) ? []
      : [{ rule: "silent-setting", at: name, what: name, message: `Changes nothing on ${[...new Set(places.map(({ row }) => `${row.page} ${row.width}`))].join(", ")}.` }];
  });
  console.log(`  ${singles.length} pages with one setting changed: ${settings.size} choices, ${findings.length} say nothing`);
  return findings.length ? [{ id: "one-0-0", row: singles[0].row, state: "reached", findings, error: null, shot: null, ms: 0 }] : [];
}

/** The browser storage each combination starts with (its cart, what the buyer viewed). */
async function seeds(url, seed, indexes) {
  const { entries } = await (await fetch(`${url}/__gallery/pairs-storage.json?seed=${seed}&rows=${indexes.join(",")}`)).json();
  return new Map(entries.map((entry) => [entry.id, entry]));
}
