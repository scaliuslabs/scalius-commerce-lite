// `pnpm quality:storefront --numbers` (docs/STOREFRONT-QUALITY.md): how
// compact each built-in theme is and what rhythm its spaces have, as numbers,
// theme by theme and page by page. The thresholds are in limits.mjs.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPORT_STYLE, esc } from "../quality-shared/report-kit.mjs";
import { browserOptions, seedStorage, startServer, workerContext } from "./gallery.mjs";
import { LIMITS } from "./limits.mjs";

/** The ruler for the counts: a phone's whole screen, not what its browser leaves of it (`LIMITS.screens`). */
const SCREENS = { phone: { width: 390, height: 844 }, computer: { width: 1440, height: 900 } };

/** Runs in the page (keep it self-contained): what a buyer sees of a product or a shop before the first scroll. */
function firstScreen({ kind, phone }) {
  const H = innerHeight;
  const seen = (selector) => [...document.querySelectorAll(selector)].filter((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.closest("[inert],[aria-hidden=true]")).map((el) => el.getBoundingClientRect()).filter((box) => box.width > 1 && box.height > 1 && box.top >= -1 && box.left < innerWidth && box.right > 0);
  const whole = (selector) => seen(selector).some((box) => box.bottom <= H + 1);
  const lacks = [];
  if (kind === "product") {
    for (const [name, selector] of [["the name", "h1"], ["the price", '[data-sx-buy="price"]'], ["a buy button", '[data-sx-buy="add"],[data-sx-buy="buy"],[data-sticky-buy-action]']]) if (!whole(selector)) lacks.push(name);
    if (document.querySelector('[data-sx-buy="option"],[data-sx-buy="option-select"]') && !whole('[data-sx-buy="option"],[data-sx-buy="option-select"]')) lacks.push("the first choice");
    // On a phone the photo begins the page; the path stands between it and the name.
    const path = seen("nav[aria-label] ol, [data-breadcrumbs], .noor-crumbs")[0], photo = seen("[data-gallery-photo][data-current] img,[data-mobile-main-image],[data-product-gallery] img,.noor-photo")[0];
    if (phone && path && photo && path.top < photo.top) lacks.push("the photo before the path");
  }
  if (kind === "home" && phone) {
    const groups = new Set([...document.querySelectorAll("main a[href*='/categories/']")].filter((el) => { const box = el.getBoundingClientRect(); return el.checkVisibility() && box.top >= 0 && box.bottom <= H && box.left < innerWidth && box.width > 1; }).map((el) => el.getAttribute("href")));
    if (groups.size < 2 && !document.querySelector("[data-sx-product-summary]")) lacks.push("two categories");
  }
  return lacks;
}

/** Runs in the page (keep it self-contained): where the things a buyer comes for stand, and every space between neighbours. */
function measurePage({ rhythm }) {
  const main = document.querySelector("#main-content, main") ?? document.body;
  const H = innerHeight;
  const clean = (text) => (text ?? "").replace(/\s+/g, " ").trim();
  const shown = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.closest("[inert],[aria-hidden=true],[data-sticky-buy]");
  const boxOf = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top + scrollY, b: r.bottom + scrollY, w: r.width, h: r.height }; };
  const origin = (el) => {
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 6; depth += 1, node = node.parentElement) {
      const file = node.getAttribute("data-astro-source-file");
      if (file) return `${file.replace(/^.*?(apps|packages|plugins)\//, "$1/")}:${(node.getAttribute("data-astro-source-loc") ?? "").split(":")[0]}`;
      const own = [...node.classList].find((name) => /^(?:noor|pc|cart|order|checkout|account|catalog|product|filter|mobile|footer|header|buy|sx)-/.test(name));
      if (own) return `.${own}`;
    }
    return el.tagName.toLowerCase();
  };
  const find = (selector) => [...document.querySelectorAll(selector)].find((el) => shown(el) && boxOf(el).h > 1) ?? null;
  const bottom = (selector) => { const el = find(selector); return el ? Math.round(boxOf(el).b) : null; };

  /** A product's card: the box marked as one, else from its link up to the box that holds its photo and its words. */
  const cardOf = (link) => {
    const marked = link.closest(".product-card");
    if (marked) return boxOf(marked).h > 900 ? null : marked;
    for (let node = link, depth = 0; node && node !== main && depth < 7; node = node.parentElement, depth += 1) {
      const box = boxOf(node);
      if (box.w > innerWidth * 0.7 && box.h > 260 || box.h > 900) return null;
      if (node.querySelector("img,[class*=media],svg") && clean(node.textContent).length > 3 && box.h > 120) return node;
    }
    return null;
  };
  const cards = new Set([...main.querySelectorAll("a[href*='/products/']")].filter((link) => shown(link) && !link.closest("[data-sx-product-summary],[data-product-gallery]")).map(cardOf).filter(Boolean));
  /** Its photo at least half in view: such a card counts. */
  const half = [...cards].filter((card) => { const box = boxOf(card.querySelector("img,[class*=media]") ?? card); return (box.t + box.b) / 2 <= H * 2 && box.t >= 0 && box.r <= innerWidth + 2 && box.l >= -2; });
  const photo = find("[data-gallery-photo][data-current] img,[data-mobile-main-image],[data-desktop-main-image],[data-product-gallery] img,.noor-photo img,.noor-photo");
  const place = find("#submitButton, [data-pay-button], [class*=pay] button:not([aria-expanded]), main form button[type=submit]:not([data-sx-buy])");
  const compact = {
    price: bottom('[data-sx-buy="price"]'),
    firstChoice: bottom('[data-sx-buy="option"], [data-sx-buy="option-select"]'),
    buyEnd: bottom('[data-buy-part="actions"], [data-sx-buy="ctas"]'),
    cards: half.length, firstCard: cards.size ? Math.round(Math.min(...[...cards].map((card) => boxOf(card).t))) : null, photo: photo ? Math.round(boxOf(photo).t) : null, mainButton: place ? Math.round(boxOf(place).b) : null, screens: Math.round((document.documentElement.scrollHeight / H) * 10) / 10,
  };

  // ── The parts, as the eye takes them: a control, a text, a photo, a line ──
  const parts = [];
  const CONTROL = "button,input:not([type=hidden]),select,textarea,summary,[role=button]";
  const walk = (el, window_ = { l: -Infinity, r: Infinity, t: -Infinity, b: Infinity }) => {
    const before = parts.length;
    enter(el, window_);
    // Only what its boxes let through is on the page: a strip's other photos wait outside.
    for (let at = parts.length - 1; at >= before; at -= 1) {
      const { box } = parts[at];
      const cut_ = { l: Math.max(box.l, window_.l), r: Math.min(box.r, window_.r), t: Math.max(box.t, window_.t), b: Math.min(box.b, window_.b) };
      if (cut_.r - cut_.l < 2 || cut_.b - cut_.t < 2) parts.splice(at, 1);
      else parts[at].box = { ...cut_, w: cut_.r - cut_.l, h: cut_.b - cut_.t };
    }
  };
  const enter = (el, window_) => {
    if (/^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT|SVG)$/i.test(el.tagName)) return;
    const style = getComputedStyle(el);
    // An island's own element has no box, its children have.
    if (style.display === "contents") { for (const child of el.children) walk(child, window_); return; }
    if (!shown(el)) return;
    if (/fixed|sticky/.test(style.position) && el !== main && boxOf(el).h < 160) return;
    const box = boxOf(el);
    if (box.w <= 1.5 || box.h <= 1.5) return;
    // A product's card is one part here: its inside is the same on every shelf.
    if (cards.has(el)) return void parts.push({ el, box, kind: "card" });
    if (el.matches(CONTROL)) { const label = [...(el.labels ?? [])].find((each) => each.contains(el)); return void parts.push({ el: label ?? el, box: label ? boxOf(label) : box, kind: "control" }); }
    if (/^(?:IMG|VIDEO|IFRAME|HR|PICTURE)$/.test(el.tagName)) return void parts.push({ el, box, kind: "photo" });
    // Words of its own; loose words between whole blocks are not what the box is.
    const blocks = [...el.children].some((child) => !/^inline|^none|^contents/.test(getComputedStyle(child).display));
    if (!blocks && [...el.childNodes].some((node) => node.nodeType === 3 && /\S/.test(node.textContent))) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()].filter((rect) => rect.width > 1);
      if (lines.length === 0) return;
      // The words with their line's height, not the padding a box puts around them; a box that is painted counts whole.
      const pad = (side) => Number.parseFloat(style[`padding${side}`]) || 0;
      const painted = style.backgroundColor !== "rgba(0, 0, 0, 0)" || Number.parseFloat(style.borderTopWidth) > 0;
      const inline = style.display === "inline";
      return void parts.push({ el, box: painted || inline ? box : { ...box, t: box.t + pad("Top"), b: box.b - pad("Bottom") }, kind: el.matches("label,legend") || el.closest("legend") ? "label" : /^H[1-6]$/.test(el.tagName) ? "title" : "text" });
    }
    const clips = /hidden|auto|scroll|clip/.test(`${style.overflowX} ${style.overflowY}`);
    const inside = clips ? { l: Math.max(window_.l, box.l), r: Math.min(window_.r, box.r), t: Math.max(window_.t, box.t), b: Math.min(window_.b, box.b) } : window_;
    for (const child of el.children) walk(child, inside);
  };
  walk(main);
  const seen = new Set();
  const list = parts.filter(({ el }) => !seen.has(el) && seen.add(el));
  const name = ({ el, kind }) => `${kind === "photo" ? "photo" : kind === "card" ? "a card" : `"${clean(el.textContent || el.getAttribute("aria-label") || el.getAttribute("placeholder")).slice(0, 28)}"`}`;
  const step = (gap) => rhythm.steps.reduce((best, each) => (Math.abs(each - gap) < Math.abs(best - gap) ? each : best));
  const gaps = [];
  const order = [];
  /**
   * Cuts the page as the eye does: into rows where nothing stands between
   * them, each row into columns, each column into its rows again. A space is
   * what lies between two rows; `above` is the space (and what is over it)
   * before the first of them.
   */
  const cut = (group, above, sideways) => {
    const [from, to, gutter] = sideways ? ["l", "r", 12] : ["t", "b", 0.5];
    const rows = [];
    let end = -Infinity;
    for (const part of group.toSorted((a, b) => a.box[from] - b.box[from])) {
      if (part.box[from] >= end + (rows.length ? gutter - 0.51 : 0)) rows.push([]);
      rows.at(-1).push(part);
      end = Math.max(end, part.box[to]);
    }
    if (rows.length === 1) {
      if (!sideways && group.length > 1) cut(group, above, true);
      return;
    }
    if (sideways) { for (const row of rows) cut(row, above, false); return; }
    const last = (row) => row.reduce((a, b) => (b.box.b > a.box.b ? b : a));
    const head = (row) => row.reduce((a, b) => (b.box.t < a.box.t ? b : a));
    const spaces = rows.slice(1).map((row, index) => ({ upper: last(rows[index]), lower: head(row), gap: Math.round((head(row).box.t - last(rows[index]).box.b) * 10) / 10 }));
    for (const [index, row] of rows.entries()) {
      const before = index === 0 ? above : spaces[index - 1];
      const after = spaces[index];
      if (index > 0) gaps.push({ from: name(before.upper), to: name(before.lower), gap: before.gap, off: before.gap <= 200 && Math.abs(step(before.gap) - before.gap) > rhythm.off, at: origin(before.lower.el), over: origin(before.upper.el), y: Math.round(before.upper.box.b) });
      // A label belongs to what is under it: nearer to it than to what stands above.
      const label = row.find((part) => part.kind === "label");
      if (label && after && before && !row.some((part) => part.kind === "control")) {
        if (after.gap > before.gap * rhythm.labelShare) order.push({ rule: "label-order", at: origin(label.el), message: `${name(label)} stands ${after.gap} px over its control and ${before.gap} px under ${name(before.upper)}.`, y: Math.round(label.box.t) });
        else if (before.gap < rhythm.groups) order.push({ rule: "groups-stick", at: origin(label.el), message: `${name(label)} starts ${before.gap} px under ${name(before.upper)}: two questions stick together (at least ${rhythm.groups}).`, y: Math.round(label.box.t) });
      } else if (label && before && before.gap < rhythm.groups && row.some((part) => part.kind === "control")) order.push({ rule: "groups-stick", at: origin(label.el), message: `${name(label)} starts ${before.gap} px under ${name(before.upper)} (at least ${rhythm.groups}).`, y: Math.round(label.box.t) });
      if (row.length > 1) cut(row, before, true);
    }
  };
  if (list.length > 1) cut(list, null, false);
  return { compact, gaps, order, parts: list.map((part) => ({ name: name(part), kind: part.kind, ...part.box })) };
}

export async function runNumbers(args) {
  const { chromium } = await import("playwright");
  const out = args.out;
  mkdirSync(out, { recursive: true });
  rmSync(join(out, "numbers"), { recursive: true, force: true });
  mkdirSync(join(out, "numbers"), { recursive: true });
  const servers = await Promise.all([startServer()]);
  servers.push(...await Promise.all(Array.from({ length: (args.servers ?? 4) - 1 }, () => startServer())));
  const browser = await chromium.launch(browserOptions());
  const results = [];
  try {
    const { entries } = await (await fetch(`${servers[0].url}/__gallery/themes.json`)).json();
    const jobs = entries.filter(({ id }) => args.only.length === 0 || args.only.some((part) => id.includes(part))).flatMap((entry) => Object.keys(SCREENS).map((screen) => ({ ...entry, screen })));
    await Promise.all(Array.from({ length: Math.min(jobs.length, args.pages ?? 8) }, async (_, worker) => {
      const server = servers[worker % servers.length];
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const context = await workerContext(browser, server.url, job.screen === "phone");
        const page = await context.newPage();
        await page.setViewportSize(SCREENS[job.screen]);
        const { entries: own } = await (await fetch(`${server.url}/__gallery/themes.json`)).json();
        await seedStorage(page, job.id, own.find(({ id }) => id === job.id).storage);
        await page.goto(`${server.url}/__gallery/e/${job.id}`, { waitUntil: "load", timeout: 90_000 });
        await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
        await page.evaluate(() => document.fonts.ready.then(() => true));
        const measured = await page.evaluate(measurePage, { rhythm: LIMITS.rhythm });
        const kind = job.page.startsWith("product") ? "product" : job.page;
        const lacks = [];
        for (const screen of LIMITS.screens[job.screen]) {
          await page.setViewportSize(screen);
          await page.waitForTimeout(350);
          for (const thing of await page.evaluate(firstScreen, { kind, phone: job.screen === "phone" })) lacks.push({ thing, screen: `${screen.width} x ${screen.height}` });
        }
        await page.setViewportSize(SCREENS[job.screen]);
        const shot = `numbers/${job.id}-${job.screen}.jpg`;
        await page.screenshot({ path: join(out, shot), type: "jpeg", quality: 60, fullPage: false });
        results.push({ ...job, storage: undefined, before: undefined, ...measured, parts: undefined, lacks, shot });
        await context.close();
      }
    }));
  } finally {
    await browser.close();
    for (const server of servers) server.stop();
  }
  results.sort((a, b) => a.screen.localeCompare(b.screen) * -1 || a.page.localeCompare(b.page) || a.look.localeCompare(b.look));
  const limitOf = (result, name) => {
    const limit = LIMITS.compact[result.screen][name];
    return typeof limit === "object" ? limit[result.theme] ?? limit.other : limit;
  };
  /** What each number is asked of: a product's places, a shelf's counts. */
  const ASKED = { photo: /^product/, price: /^product/, firstChoice: /^product/, buyEnd: /^product/, cards: /home|listing/, firstCard: /listing/ };
  const over = (result) => Object.keys(LIMITS.compact[result.screen]).flatMap((name) => {
    const value = result.compact[name], limit = limitOf(result, name);
    // The study's table is for a name of one line.
    if (!ASKED[name].test(result.page) || value === null || result.page === "product-options" && name !== "photo") return [];
    return (name === "cards" ? value < limit : value > limit) ? [{ name, value, limit }] : [];
  });
  for (const result of results) result.over = over(result);
  writeFileSync(join(out, "numbers.json"), `${JSON.stringify(results, null, 1)}\n`);
  const cell = (result, name) => { const value = result.compact[name]; return value === null ? "-" : `${value}${result.over.some((each) => each.name === name) ? "!" : ""}`; };
  const COLUMNS = ["photo", "price", "firstChoice", "buyEnd", "firstCard", "cards", "mainButton", "screens"];
  const rows = results.map((result) => [result.screen, result.page, result.look, ...COLUMNS.map((name) => cell(result, name)), `${result.gaps.filter((gap) => gap.off).length}/${result.gaps.length}`, String(result.order.length)]);
  const head = ["screen", "page", "look", "photo", "price", "choice", "buy end", "card 1", "cards", "button", "screens", "off step", "label"];
  const table = [head, ...rows].map((row) => row.map((value, index) => (index < 3 ? value.padEnd([9, 17, 19][index]) : value.padStart(8))).join(" ")).join("\n");
  const missing = Map.groupBy(results.flatMap((result) => result.lacks.map((lack) => ({ ...lack, where: `${result.look} ${result.page}` }))), (lack) => lack.thing);
  const first = [...missing].map(([thing, own]) => `${thing}: ${[...Map.groupBy(own, (lack) => lack.screen)].map(([screen, each]) => `${screen}: ${each.map((lack) => lack.where).join(", ")}`).join("; ")}`);
  // Each space once, by where it is written.
  const causes = new Map();
  for (const result of results) for (const finding of [...result.order, ...result.gaps.filter((gap) => gap.off).map((gap) => ({ rule: "off-step", at: gap.at, over: gap.over, message: `${gap.from} to ${gap.to}: ${gap.gap} px.` }))]) {
    const key = `${finding.rule}|${finding.at}|${finding.over ?? ""}`;
    const cause = causes.get(key) ?? { rule: finding.rule, at: finding.at, over: finding.over, messages: new Set(), pages: new Set() };
    cause.messages.add(finding.message);
    cause.pages.add(`${result.look} ${result.page} ${result.screen}`);
    causes.set(key, cause);
  }
  const SAYS = { "label-order": "A label stands nearer to what is above it than to its own control.", "groups-stick": "Two questions stick together.", "off-step": `A space is not one of the steps ${LIMITS.rhythm.steps.join(", ")}.` };
  const listed = Object.keys(SAYS).flatMap((rule) => { const own = [...causes.values()].filter((cause) => cause.rule === rule).toSorted((a, b) => b.pages.size - a.pages.size); return own.length ? [`== ${rule} (${own.length}): ${SAYS[rule]}`, ...own.map((cause) => `${cause.at}${cause.over && cause.over !== cause.at ? `  after ${cause.over}` : ""}\n    ${cause.pages.size} page(s), e.g. ${[...cause.pages].slice(0, 3).join("; ")}\n${[...cause.messages].slice(0, 3).map((message) => `    - ${message}`).join("\n")}`), ""] : []; });
  const text = `px from the top of the page to the bottom of each thing; cards: products with half their photo in the first two screens; ! is past its limit (limits.mjs)\n\n${table}\n\nNot on the first screen:\n${first.join("\n") || "nothing is missing"}\n\n${listed.join("\n")}\n`;
  writeFileSync(join(out, "numbers.txt"), text);
  writeFileSync(join(out, "numbers.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>The themes in numbers</title><style>${REPORT_STYLE}
.row{display:flex;gap:16px;align-items:start;background:var(--card);border:1px solid var(--line);border-radius:8px;margin:10px 0;padding:12px}.row img{width:200px;border:1px solid var(--line)}td,th{padding:2px 10px;text-align:right}th:first-child,td:first-child{text-align:left}.off{color:#c00;font-weight:600}</style></head><body><main><h1>The themes in numbers</h1><pre>${esc(table)}</pre>
${results.map((result) => `<div class="row"><img src="${esc(result.shot)}" alt=""><div><h2>${esc(result.look)}, ${esc(result.page)}, ${esc(result.screen)}</h2><table><tr><th>from</th><th>to</th><th>px</th></tr>${result.gaps.map((gap) => `<tr class="${gap.off ? "off" : ""}"><td>${esc(gap.from)}</td><td>${esc(gap.to)}</td><td>${gap.gap}</td></tr>`).join("")}</table>${result.order.map((finding) => `<p class="off">${esc(finding.message)}</p>`).join("")}</div></div>`).join("\n")}</main></body></html>`);
  console.log(`${text.split("\n\n==")[0]}\n\n${[...causes.values()].length} causes of uneven rhythm. Report: ${join(out, "numbers.html")}`);
  return results.some((result) => result.over.length > 0 || result.lacks.length > 0 || result.order.length > 0) ? 1 : 0;
}
