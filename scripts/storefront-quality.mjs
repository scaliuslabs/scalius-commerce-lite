#!/usr/bin/env node
/**
 * pnpm quality:storefront: the storefront quality audit (docs/STOREFRONT-QUALITY.md).
 *
 * For every gallery entry at 390, 768, 1280 and 1440 px, in headless
 * Chromium (Playwright): axe-core WCAG 2.2 AA, keyboard reachability and
 * visible focus, horizontal overflow, layout shift, images without
 * dimensions, contrast under a dark colour-scheme preference, and the page's
 * lang and dir. It saves a screenshot per entry and width, compares it with
 * a baseline when one exists, and writes results.json plus an HTML report.
 *
 * Modes:
 *   (default)         starts the fixture gallery itself: no API, no secrets.
 *   --base-url <url>  audits a gallery that already runs there
 *                     (`pnpm gallery:storefront`); with --paths, audits those
 *                     real storefront pages instead (a running `pnpm dev`).
 *
 *   pnpm quality:storefront [--only <id-part>[,...]] [--family <prefix>[,...]]
 *     [--widths 390,768,1280,1440] [--out .quality/storefront] [--concurrency 4]
 *     [--baseline <dir>] [--update-baseline] [--base-url <url>] [--paths /,/cart]
 *
 *   --pairs quick|deep  every pair of settings that can share a screen, judged by the design
 *                     rules (storefront-quality/pairs.mjs): quick is most of them in minutes, deep is all.
 *     [--seed 1] [--rows <n>] [--only page=product,width=360 | --only 12,40] [--pages 16] [--servers 5]
 *   --pictures        every place for a picture or an icon, with every kind of picture merchants have, in every
 *                     look (gallery/pictures.ts): each drawn frame is the one the editor shows; same options as --pairs.
 *   --press quick|deep  the shop used like a buyer: every control pressed, watched frame by frame,
 *                     on the difficult goods and the pairs (storefront-quality/press.mjs); same options as --pairs.
 *   --numbers         how compact each built-in theme is and what rhythm its spaces have (numbers.mjs).
 *   --speed           Lighthouse on each built-in theme's pages, as the built Worker serves them (speed.mjs).
 *   --sheets          Every page of the built shop links the styles of what it draws (sheets.mjs).
 *   --known-cases     every rule on pages it must report and pages it must not.
 *
 * Exit code 1 on any axe "serious" or "critical" violation, horizontal
 * overflow, or a page that does not render, unless the entry and rule are in
 * scripts/storefront-quality/allowlist.json (each with a reason).
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeQualityReport } from "./storefront-quality/report.mjs";
import { browserOptions } from "./storefront-quality/gallery.mjs";
import { REQUIRED_STATE_RULES, runInteractions } from "./storefront-quality/interactions.mjs";
import { pageChecks } from "./storefront-quality/page-rules.mjs";
import { summarizeResults } from "./quality-shared/report-kit.mjs";
import { CLS_INIT, focusVisibleCheck, globMatch } from "./quality-shared/page-checks.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const DEFAULT_WIDTHS = [390, 768, 1280, 1440];
const VIEWPORT_HEIGHT = 900;
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const GATING_IMPACTS = new Set(["serious", "critical"]);
const DIFF_THRESHOLD = 0.005;

function parseArgs(argv) {
  const args = { widths: DEFAULT_WIDTHS, out: join(ROOT, ".quality/storefront"), concurrency: 4, only: [], family: [], paths: [], seed: 1 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--base-url") args.baseUrl = value().replace(/\/$/, "");
    else if (flag === "--only") args.only = value().split(",").filter(Boolean);
    else if (flag === "--family") args.family = value().split(",").filter(Boolean);
    else if (flag === "--widths") args.widths = value().split(",").map(Number).filter((width) => width > 0);
    else if (flag === "--out") args.out = resolve(value());
    else if (flag === "--concurrency") args.concurrency = Math.max(1, Number(value()) || 1);
    else if (flag === "--baseline") args.baseline = resolve(value());
    else if (flag === "--update-baseline") args.updateBaseline = true;
    else if (flag === "--paths") args.paths = value().split(",").filter(Boolean);
    else if (flag === "--pairs") { args.pairs = value(); if (!["quick", "deep"].includes(args.pairs)) throw new Error("--pairs is quick or deep"); }
    else if (flag === "--pictures") args.pictures = true;
    else if (flag === "--press") { args.press = value(); if (!["quick", "deep"].includes(args.press)) throw new Error("--press is quick or deep"); }
    else if (["--seed", "--rows", "--pages", "--servers"].includes(flag)) { args[flag.slice(2)] = Number(value()); if (!Number.isInteger(args[flag.slice(2)]) || args[flag.slice(2)] < 1) throw new Error(`${flag} needs a whole number`); }
    else if (flag === "--known-cases") args.knownCases = true;
    else if (flag === "--numbers") args.numbers = true;
    else if (flag === "--speed") args.speed = true;
    else if (flag === "--sheets") args.sheets = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`Unknown flag ${flag}`);
  }
  args.baseline ??= join(ROOT, ".quality/storefront-baseline");
  return args;
}

function loadAllowlist() {
  const file = join(ROOT, "scripts/storefront-quality/allowlist.json");
  const list = JSON.parse(readFileSync(file, "utf8"));
  for (const item of list) {
    if (!item.entry || !item.rule || !item.reason?.trim()) throw new Error(`Allowlist items need entry, rule and a reason: ${JSON.stringify(item)}`);
  }
  return list;
}


function allowed(allowlist, entryId, rule, width) {
  return allowlist.find((item) => globMatch(item.entry, entryId) && globMatch(item.rule, rule) && (!item.widths || item.widths.includes(width))) ?? null;
}

// ─── Screenshots and diffs ────────────────────────────────────────────────

/**
 * The entry's region (a section, the footer), the top of the page for the
 * header region, or the whole page; clipped from a full-page capture, so a
 * running carousel never blocks it.
 */
async function screenshot(page, entry, file) {
  const width = page.viewportSize().width;
  const options = { path: file, type: "jpeg", quality: 72, animations: "disabled", caret: "hide", timeout: 30_000 };
  const focus = entry.focus;
  const selector = focus.include.length === 1 && !focus.exclude && !["body", "#main-content"].includes(focus.include[0]) ? focus.include[0] : null;
  const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  if (selector) {
    const box = await page.evaluate((query) => {
      const element = document.querySelector(query);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { y: rect.top + window.scrollY, height: rect.height };
    }, selector);
    if (box && box.height > 0) {
      const y = Math.max(0, Math.floor(box.y) - 16);
      const height = Math.min(Math.ceil(box.height) + 32, pageHeight - y, 6_000);
      await page.screenshot({ ...options, fullPage: true, clip: { x: 0, y, width, height } });
      return;
    }
  }
  if (focus.exclude) {
    await page.screenshot({ ...options, clip: { x: 0, y: 0, width, height: VIEWPORT_HEIGHT } });
    return;
  }
  await page.screenshot({ ...options, fullPage: true, clip: { x: 0, y: 0, width, height: Math.min(pageHeight, 12_000) } });
}

/** Pixel difference of two images, computed in the browser (no image library). */
async function diffImages(browser, baselineFile, currentFile, diffFile) {
  const page = await browser.newPage();
  try {
    const toData = (file) => `data:image/jpeg;base64,${readFileSync(file).toString("base64")}`;
    const result = await page.evaluate(async ({ a, b }) => {
      const load = (src) => new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = src;
      });
      const [left, right] = await Promise.all([load(a), load(b)]);
      const width = Math.max(left.width, right.width);
      const height = Math.max(left.height, right.height);
      const draw = (image) => {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, width, height);
      };
      const one = draw(left);
      const two = draw(right);
      const out = new ImageData(width, height);
      let changed = 0;
      for (let index = 0; index < one.data.length; index += 4) {
        const delta = Math.abs(one.data[index] - two.data[index]) + Math.abs(one.data[index + 1] - two.data[index + 1]) + Math.abs(one.data[index + 2] - two.data[index + 2]);
        const differs = delta > 96;
        if (differs) changed += 1;
        out.data[index] = differs ? 255 : two.data[index] * 0.3 + 178;
        out.data[index + 1] = differs ? 0 : two.data[index + 1] * 0.3 + 178;
        out.data[index + 2] = differs ? 60 : two.data[index + 2] * 0.3 + 178;
        out.data[index + 3] = 255;
      }
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d").putImageData(out, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      return { ratio: changed / (width * height), png: btoa(binary), sizeChanged: left.width !== right.width || left.height !== right.height };
    }, { a: toData(baselineFile), b: toData(currentFile) });
    mkdirSync(dirname(diffFile), { recursive: true });
    writeFileSync(diffFile, Buffer.from(result.png, "base64"));
    return { ratio: result.ratio, sizeChanged: result.sizeChanged };
  } finally {
    await page.close();
  }
}

// ─── One entry ────────────────────────────────────────────────────────────

/**
 * One browser context per worker: entries share its HTTP cache (the dev
 * server's modules), and every navigation starts with empty storage, so a
 * page never shows what an earlier entry stored (recently viewed, the cart).
 */
async function workerContext(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: DEFAULT_WIDTHS[0], height: VIEWPORT_HEIGHT }, deviceScaleFactor: 1, reducedMotion: "reduce" });
  await context.addInitScript(() => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // Storage is off: nothing to clear.
    }
  });
  await context.addInitScript(CLS_INIT);
  // The audit stays on the audited origin: nothing leaves the machine.
  await context.route((url) => !url.href.startsWith(baseUrl), (route) => route.abort());
  return context;
}

async function auditEntry({ browser, context, axeSource, baseUrl, entry, widths, out, baseline, allowlist }) {
  const result = {
    id: entry.id, family: entry.family, title: entry.title, page: entry.page, locale: entry.locale, dir: entry.dir,
    url: `${baseUrl}${entry.path}`, failing: false, allowlisted: false, allowReason: null, error: null, widths: {},
    fallbacks: entry.fallbacks ?? [], unanswered: [],
  };
  await context.clearCookies();
  const consoleErrors = [];
  let page = null;
  try {
    // An entry's own narrow widths join the run's: a 320 px layout is checked whatever widths were asked for.
    for (const width of [...new Set([...widths, ...(entry.widths ?? [])])].sort((a, b) => a - b)) {
      consoleErrors.length = 0;
      // A fresh page per width: a click on the previous width (an open
      // drawer) can leave a navigation running.
      await page?.close().catch(() => {});
      page = await context.newPage();
      // The cart lives in the browser: a seeded cart is written after the context cleared storage, before the page's scripts read it.
      if (entry.cartSeed) await page.addInitScript((cart) => { try { localStorage.setItem("cart:v3", cart); } catch { /* storage is off */ } }, JSON.stringify(entry.cartSeed));
      page.on("console", (message) => {
        if (message.type() === "error" && !/WebSocket|\[vite\]/.test(message.text())) consoleErrors.push(message.text().slice(0, 200));
      });
      page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${String(error.message ?? error).slice(0, 200)}`));
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
      // Browser storage the entry starts with (a saved cart), set before the page's own scripts run.
      if (entry.storage && Object.keys(entry.storage).length > 0) {
        await page.addInitScript((storage) => {
          for (const [key, value] of Object.entries(storage)) {
            try { localStorage.setItem(key, value); } catch { /* storage blocked: the page renders without it */ }
          }
        }, entry.storage);
      }
      const response = await page.goto(result.url, { waitUntil: "load", timeout: 60_000 });
      if (!response || response.status() >= 400) {
        const status = response?.status() ?? 0;
        result.widths[width] = { screenshot: null, diff: null, metrics: {}, findings: [{ rule: "render", source: "harness", impact: "critical", gating: true, message: `The page answered ${status}.`, help: null, count: 1, nodes: [] }] };
        continue;
      }
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      await page.evaluate(() => document.fonts?.ready).catch(() => {});
      const interactions = await runInteractions(page, entry.interact ?? [], width);
      const findings = interactions.failure ? [interactions.failure] : [];
      if (!interactions.failure) await page.waitForTimeout(400);
      const cls = interactions.failure ? { value: 0, sources: [] }
        : await page.evaluate(() => ({ value: window.__galleryCls ?? 0, sources: window.__galleryShifts ?? [] }));
      const checks = interactions.failure ? { findings: [], metrics: {} }
        : await page.evaluate(pageChecks, { focus: entry.focus, locale: entry.locale, dir: entry.dir });
      findings.push(...checks.findings);
      if (cls.value > 0.1) {
        findings.push({ rule: "layout-shift", source: "harness", impact: cls.value > 0.25 ? "serious" : "moderate", message: `Layout shift while loading: CLS ${cls.value.toFixed(3)} (good is 0.1 or less).`, count: 1, nodes: cls.sources });
      }

      if (!interactions.failure && !findings.some((finding) => finding.rule === "focus-missing")) {
        // axe-core, scoped to the entry's region.
        if (!(await page.evaluate(() => typeof window.axe !== "undefined"))) await page.addScriptTag({ content: axeSource });
        const axe = await page.evaluate(async ({ focus, tags }) => {
          const results = await window.axe.run({ include: focus.include.map((selector) => [selector]), exclude: (focus.exclude ?? []).map((selector) => [selector]) }, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations", "incomplete"] });
          const violations = results.violations.map((violation) => ({
            rule: violation.id, source: "axe", impact: violation.impact ?? "minor", message: violation.help, help: violation.helpUrl,
            count: violation.nodes.length, nodes: violation.nodes.slice(0, 10).map((node) => node.target.join(" ")),
          }));
          // Text axe cannot judge (over a photo or a gradient) is listed for a person to check.
          const review = results.incomplete.filter((item) => item.id === "color-contrast").map((item) => ({
            rule: "color-contrast-review", source: "harness", impact: "minor", message: "Text over an image, gradient or overlap: axe cannot measure its contrast; check it by eye.", help: item.helpUrl,
            count: item.nodes.length, nodes: item.nodes.slice(0, 10).map((node) => node.target.join(" ")),
          }));
          return [...violations, ...review];
        }, { focus: entry.focus, tags: AXE_TAGS });
        findings.push(...axe);

        // Visible focus: a Tab press sets keyboard modality, then each marked control is focused.
        await page.keyboard.press("Tab");
        const focusResult = await page.evaluate(focusVisibleCheck);
        if (focusResult.count) {
          findings.push({ rule: "focus-visible", source: "harness", impact: "serious", message: `${focusResult.count} of ${focusResult.judged} controls look the same focused and unfocused (WCAG 2.4.7).`, count: focusResult.count, nodes: focusResult.missing });
        }

        // The same page under a dark colour-scheme preference must stay readable.
        if (width === 1280 || (widths.length === 1 && width === widths[0])) {
          await page.emulateMedia({ colorScheme: "dark" });
          const dark = await page.evaluate(async ({ focus }) => {
            const results = await window.axe.run({ include: focus.include.map((selector) => [selector]), exclude: (focus.exclude ?? []).map((selector) => [selector]) }, { runOnly: { type: "rule", values: ["color-contrast"] }, resultTypes: ["violations"] });
            return results.violations.flatMap((violation) => violation.nodes.map((node) => node.target.join(" ")));
          }, { focus: entry.focus });
          await page.emulateMedia({ colorScheme: "light" });
          const light = new Set(findings.filter((finding) => finding.rule === "color-contrast").flatMap((finding) => finding.nodes));
          const extra = dark.filter((node) => !light.has(node));
          if (extra.length) findings.push({ rule: "contrast-dark-preference", source: "harness", impact: "serious", message: "Text fails contrast only when the browser prefers a dark colour scheme.", count: extra.length, nodes: extra.slice(0, 10) });

          // A receipt on paper: the items card spans the print grid, the order and delivery cards share a row,
          // whatever the theme's layout or card order.
          await page.emulateMedia({ media: "print" });
          const printProblems = await page.evaluate(() => {
            const grid = document.querySelector('[data-order-success-print="receipt"] .order-success-print-grid');
            if (!grid) return [];
            const box = (selector) => grid.querySelector(selector)?.getBoundingClientRect() ?? null;
            const [whole, items, order, delivery] = [grid.getBoundingClientRect(), box(".order-success-print-items"), box(".order-success-print-order"), box(".order-success-print-shipping")];
            const problems = [];
            if (!items || !order || !delivery) return ["a receipt card is missing from the print grid"];
            if (items.width < whole.width * 0.95) problems.push(`the items card prints ${Math.round(items.width)}px of a ${Math.round(whole.width)}px grid`);
            if (Math.abs(order.top - delivery.top) > 1) problems.push("the order and delivery cards print on different rows");
            for (const [name, card] of [["order", order], ["delivery", delivery]]) {
              if (card.width < whole.width * 0.3) problems.push(`the ${name} card prints ${Math.round(card.width)}px wide`);
            }
            return problems;
          });
          await page.emulateMedia({ media: "screen" });
          if (printProblems.length) findings.push({ rule: "print-layout", source: "harness", impact: "serious", message: `The receipt prints out of its print grid: ${printProblems.join("; ")}.`, count: printProblems.length, nodes: [".order-success-print-grid"] });
        }
      }
      if (consoleErrors.length) findings.push({ rule: "console-error", source: "harness", impact: "minor", message: "The page logged errors.", count: consoleErrors.length, nodes: consoleErrors.slice(0, 10) });

      // Screenshot, and the diff against the baseline.
      const shot = `shots/${entry.id}/${width}.jpg`;
      mkdirSync(join(out, "shots", entry.id), { recursive: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      // A full-page capture does not paint `content-visibility: auto` regions
      // below the fold (the deferred footer); paint them for the picture only,
      // after every check has run.
      await page.addStyleTag({ content: "*{content-visibility:visible!important}" }).catch(() => {});
      let screenshotPath = shot;
      await screenshot(page, entry, join(out, shot)).catch((error) => {
        screenshotPath = null;
        findings.push({ rule: "screenshot", source: "harness", impact: "minor", message: `No screenshot: ${String(error.message).slice(0, 160)}`, count: 1, nodes: [] });
      });
      let diff = null;
      const baselineFile = join(baseline, shot);
      if (screenshotPath && !findings.some((finding) => REQUIRED_STATE_RULES.has(finding.rule)) && existsSync(baselineFile)) {
        const diffPath = `diffs/${entry.id}/${width}.png`;
        const compared = await diffImages(browser, baselineFile, join(out, shot), join(out, diffPath));
        diff = { ratio: compared.ratio, image: diffPath, baseline: pathToFileURL(baselineFile).href };
        if (compared.ratio > DIFF_THRESHOLD || compared.sizeChanged) {
          findings.push({ rule: "visual-diff", source: "harness", impact: "moderate", message: `${(compared.ratio * 100).toFixed(2)}% of pixels differ from the baseline${compared.sizeChanged ? " (size changed)" : ""}.`, count: 1, nodes: [] });
        }
      }

      for (const finding of findings) {
        finding.help ??= null;
        const requiredState = REQUIRED_STATE_RULES.has(finding.rule);
        const gating = requiredState || finding.rule === "render" || finding.rule === "overflow" || finding.rule === "print-layout" || (finding.source === "axe" && GATING_IMPACTS.has(finding.impact));
        const allow = gating && !requiredState ? allowed(allowlist, entry.id, finding.rule, width) : null;
        finding.gating = gating && !allow;
        if (allow) {
          finding.allowlisted = allow.reason;
          result.allowlisted = true;
          result.allowReason = allow.reason;
        }
      }
      result.widths[width] = { screenshot: screenshotPath, diff, metrics: interactions.failure ? {} : { ...checks.metrics, cls: Number(cls.value.toFixed(4)) }, interactions: interactions.steps, findings };
    }
  } catch (error) {
    result.error = String(error?.stack ?? error).slice(0, 2000);
  } finally {
    await page?.close().catch(() => {});
  }
  result.failing = Boolean(result.error) || Object.values(result.widths).some((width) => width.findings.some((finding) => finding.gating));
  return result;
}

// ─── Summary ──────────────────────────────────────────────────────────────


// ─── Main ─────────────────────────────────────────────────────────────────

async function loadEntries(args, baseUrl) {
  if (args.paths.length) {
    return args.paths.map((path) => ({
      id: path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "home",
      family: "page:live", title: `Live page ${path}`, page: "live", locale: "", dir: "ltr",
      path, focus: { include: ["body"] }, interact: [], fallbacks: [], live: true,
    }));
  }
  const response = await fetch(`${baseUrl}/__gallery/index.json`);
  if (!response.ok) throw new Error(`No gallery at ${baseUrl}/__gallery/index.json (${response.status})`);
  const { entries } = await response.json();
  return entries.filter((entry) =>
    (args.only.length === 0 || args.only.some((part) => entry.id.includes(part)))
    && (args.family.length === 0 || args.family.some((prefix) => entry.family.startsWith(prefix))));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 32).join("\n"));
    return 0;
  }
  if (args.pairs) return (await import("./storefront-quality/pairs.mjs")).runPairs(args);
  if (args.pictures) return (await import("./storefront-quality/pairs.mjs")).runPairs({ ...args, pairs: "deep" }, "pictures");
  if (args.press) return (await import("./storefront-quality/press.mjs")).runPress(args);
  if (args.numbers) return (await import("./storefront-quality/numbers.mjs")).runNumbers(args);
  if (args.speed) return (await import("./storefront-quality/speed.mjs")).runSpeed(args);
  if (args.sheets) return (await import("./storefront-quality/sheets.mjs")).runSheets(args);
  if (args.knownCases) return (await import("./storefront-quality/known-cases.mjs")).runKnownCases();
  const allowlist = loadAllowlist();
  const { chromium } = await import("playwright");
  const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

  let gallery = null;
  let baseUrl = args.baseUrl;
  if (!baseUrl) {
    const { startStorefrontGallery } = await import(pathToFileURL(join(ROOT, "apps/storefront/scripts/gallery-server.mjs")).href);
    gallery = await startStorefrontGallery({ port: 0, quiet: true });
    baseUrl = gallery.url;
    console.log(`Fixture gallery at ${baseUrl}/__gallery/`);
  }
  const browser = await chromium.launch(browserOptions());
  const stop = async () => {
    await browser.close().catch(() => {});
    await gallery?.close().catch(() => {});
  };
  process.once("SIGINT", () => void stop().then(() => process.exit(130)));
  try {
    const entries = await loadEntries(args, baseUrl);
    if (entries.length === 0) throw new Error("No gallery entries matched: nothing was verified. Check --only, --family or --paths.");
    if (args.paths.length) {
      // Real pages: the locale is whatever the page declares.
      for (const entry of entries) entry.locale = "";
    }
    console.log(`Auditing ${entries.length} entries at ${args.widths.join(", ")} px (${args.concurrency} at a time)`);
    rmSync(join(args.out, "shots"), { recursive: true, force: true });
    rmSync(join(args.out, "diffs"), { recursive: true, force: true });
    mkdirSync(args.out, { recursive: true });
    const results = new Array(entries.length);
    let next = 0;
    let done = 0;
    const started = Date.now();
    await Promise.all(Array.from({ length: Math.min(args.concurrency, entries.length) }, async () => {
      const context = await workerContext(browser, baseUrl);
      while (next < entries.length) {
        const index = next++;
        results[index] = await auditEntry({ browser, context, axeSource, baseUrl, entry: entries[index], widths: args.widths, out: args.out, baseline: args.baseline, allowlist });
        done += 1;
        const entry = results[index];
        if (entry.failing || done % 25 === 0) {
          console.log(`[${done}/${entries.length}] ${entry.failing ? "FAIL" : "ok  "} ${entry.id}${entry.error ? ` (error: ${entry.error.split("\n")[0]})` : ""}`);
        }
      }
    }));
    if (!args.paths.length) {
      // What each page asked the fixture API for and did not get.
      const index = await (await fetch(`${baseUrl}/__gallery/index.json`)).json().catch(() => ({ entries: [] }));
      const unanswered = new Map(index.entries.map((entry) => [entry.id, entry.unanswered]));
      for (const result of results) result.unanswered = unanswered.get(result.id) ?? [];
    }
    const summary = summarizeResults(results, { ignoreRules: ["visual-diff", "screenshot"] });
    const report = { generatedAt: new Date().toISOString(), baseUrl, mode: gallery ? "fixture" : "base-url", widths: args.widths, durationSeconds: Math.round((Date.now() - started) / 1000), summary, entries: results };
    writeFileSync(join(args.out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    const reportFile = writeQualityReport(args.out, report);
    if (args.updateBaseline && summary.failingEntries === 0) {
      rmSync(join(args.baseline, "shots"), { recursive: true, force: true });
      cpSync(join(args.out, "shots"), join(args.baseline, "shots"), { recursive: true });
      console.log(`Baseline updated: ${args.baseline}`);
    } else if (args.updateBaseline) {
      console.log("Baseline unchanged: required audit checks failed.");
    }
    console.log(`\n${summary.entries} entries, ${summary.failingEntries} failing, ${summary.gatingFindings} gating findings (${report.durationSeconds}s)`);
    for (const [rule, value] of Object.entries(summary.byRule).slice(0, 12)) {
      console.log(`  ${rule.padEnd(28)} ${String(value.findings).padStart(6)} findings in ${String(value.entries).padStart(4)} entries${value.gating ? "  (gating)" : ""}`);
    }
    console.log(`Report: ${reportFile}`);
    return summary.failingEntries > 0 ? 1 : 0;
  } finally {
    await stop();
  }
}

main().then((code) => process.exit(code), (error) => {
  console.error(error);
  process.exit(2);
});
