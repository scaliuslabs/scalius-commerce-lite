// Rendered property tests for the buyer's private pages: the safety net under
// the private-page model (packages/plugin-sdk/docs/private-pages.md). Headless
// Chromium, no network: the fixture gallery (apps/storefront/scripts/gallery-server.mjs)
// draws the real cart page through Vite with the store's real CSS, compiles
// each document with the store's compiler, and answers as a store that
// delivers (Place order is on), with an app block of every node kind and tone
// in the summary, below the cart, under a line and inside the details form.
//
// From the repo root:
//   pnpm test:private-pages                       the gate: the named cases and a fast seed set
//   pnpm test:private-pages --seeds 30 --from 100 a longer run (--no-named: seeds only; --all-states: every state of each)
//   pnpm test:private-pages --seed 7              replay one seed (its document is printed on failure)
//   pnpm test:private-pages --case "review 4, B4" only the named cases whose name holds this text
//   pnpm test:private-pages --mutate <name>       run under one known-bad change (private-pages.mutations.mjs)
//   pnpm test:private-pages --mutations           the unmutated cases draw clean, and every known-bad change fails the check it names
//   --all-problems prints every problem of a failing draw; --jobs <n> cases at once (half the processors, 4 to 30); --profile where the time goes; PT_SHOTS=<dir> keeps the screen a
//   failing text was measured on; PT_BROWSER_WS=<ws url> draws in a browser served elsewhere, such as the Linux one CI
//   draws in (`docker run --network host mcr.microsoft.com/playwright:v<version>-noble npx playwright@<version>
//   run-server --port 39123`, then PT_BROWSER_WS=ws://localhost:39123/; its fonts are Linux's).
//   Exit 0: every draw holds; 1: a draw fails; 2: the gate could not run.
//
// A theme here arranges the store's parts and gives them typed tokens: it
// writes no markup and no CSS. Each document is a LEGAL theme (or a named
// break the save must refuse, or a stored document forged past the save,
// which the store reads with what it held dropped and its private pages'
// compile refused).
// A named document the save refuses fails the gate unless it names the
// reason it must be refused for; a seed's refused draft is counted, and its
// next draft drawn (a seed with no draft taken fails). Each
// accepted one is drawn in its states (a store that delivers; a line asking
// for a decision, a store kit with an add-on once per kit and an app's offer
// row, and a sold-out line; an empty cart; long Bangla titles; an Arabic
// right-to-left presence; the customer's game cart offered its protection or
// protected) at 320, 390 and 1280 px, light and dark, and with validation
// errors showing, the sign-in dialog open and the confirmation dialog open.
// Every draw must hold:
// - every mandatory part inside the viewport, not tiny; the page never
//   scrolls sideways; the store's controls (its light or dark switch, its
//   market and language forms) where the theme places them and nowhere else;
//   no free region, and none of a forged document's words or CSS;
// - Place order with its total on screen and taking a click at scroll 0 and at
//   three scroll positions down the cart (docked at the bottom edge while its
//   place is not in view); one of the page's lead parts starting inside the
//   first screen at scroll 0; and what the theme adds above Place order (its
//   place under the theme less its place under the default look, same cart)
//   at most THEME_DEPTH_PX and LINE_DEPTH_PX a line;
// - the coverage walk, with every add-on row opened: every text and every
//   focusable control the host draws belongs to a row of the page's colour
//   table (in token mode its words are one of the row's colours, no surface
//   the table does not know lies between them and the row, and every element
//   a style target names is drawn by a row of that target); with no tokens,
//   to a surface the anatomy names, and the page shows no paint of its own;
// - every text at its contrast floor against its worst pixel behind it, no
//   budget (the text hidden, the page photographed, blanks left out); a field's value or
//   placeholder at its 5th-percentile pixel less 0.05 (its box holds its ring);
// - every text whole: nothing cut sideways, no glyph cut by a clip, no word
//   broken inside itself that fits whole on a line of its box; an app's
//   words and an add-on row's title inside their boxes, the title clear of
//   its amount; the lines, summary and details form at their floor;
// - the summary's total drawn no smaller than any other summary row, its
//   amount no smaller than its label, no lighter and no fainter than a row;
// - under a theme's tokens: Place order's and Confirm's fill at 3:1 on what
//   is behind them, Place order never smaller or lighter than another filled
//   button, Go back with no fill of its own and Confirm never smaller or
//   lighter than it, and every field, the stepper, the fold's bar and Go back
//   found by a border at 3:1 or, drawing none, by their own fill;
// - every control takes a click at its centre, is reached by Tab in document
//   order, shows a focus ring at 3:1 against what is around it, and under the
//   pointer still reads (and shows its hover where the host draws one);
// - on a phone, the page scrolls by touch from the top to the details form's
//   end, Place order's own place (docked, Place order is on screen at once);
// - under the customer's look: the offer row's mark, sentence, price and Add
//   Now on one line at 1280 and on at most two at 390, the status box on its
//   tone's own surface, the add-on row opening to its three detail lines in
//   order with its amount shown once;
// - no request answers 5xx.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { decodePng as decode } from "../../../scripts/quality-shared/png.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const number = (name, fallback) => (option(name) === undefined ? fallback : Number(option(name)));
const ONLY = number("seed", null);
const SEEDS = number("seeds", 4);
const FROM = number("from", 1);
const CASE = option("case");
const ALL_STATES = args.includes("--all-states");
const NO_SEEDS = args.includes("--no-seeds");
const MUTATE = option("mutate");
const BAIL = args.includes("--bail");
let bailed = false;
/** Cases drawn at once (each in its own browser contexts). */
const JOBS = number("jobs", Math.min(30, Math.max(4, Math.floor(availableParallelism() / 2))));
const WIDTHS = [320, 390, 1280];
const SCHEMES = ["light", "dark"];
/** The states a seed or `states: "all"` draws; a named case may ask for others (`states: ["many"]`: twenty lines). */
const STATES = ["base", "lines", "decide", "empty", "bn", "ar", "customer", "customer-protected"];
/**
 * What a theme may add above Place order, against the default look holding the same cart (both with the
 * phone's fold open). A theme writes no markup here, so only its arrangement, tokens and variants add depth:
 * one column on a wide screen, which brings what the default look draws beside the form above it (in the
 * gallery's cart the summary and the below-cart target each hold an app block of every node kind: 2000px);
 * its layouts' padding and gaps and its tokens' larger type (1000px); the heading above the lines with a
 * two-line intro, the summary's heading and Items row (200px): 3200px. And per line, its tokens (a 320px
 * image for the default's 96px, 48px padding each side, a 40px title on three lines for two of 20px): 448px.
 */
const THEME_DEPTH_PX = 3200;
const LINE_DEPTH_PX = 448;
/** The states drawn on a phone's short screen and two wider ones: one line, twenty and ninety-nine. */
const LENGTHS = ["one", "many", "max"];
const LENGTH_VIEWPORTS = [[390, 700, "light"], [768, 1024, "dark"], [1280, 800, "light"]];

// ─── The gate tests itself ─────────────────────────────────────────────────

if (args.includes("--mutations")) {
  const { MUTATIONS, mutationsHold } = await import("./private-pages.mutations.mjs");
  const { readFile } = await import("node:fs/promises");
  const stale = await mutationsHold((file) => readFile(resolve(file), "utf8"));
  if (stale.length > 0) { console.error(stale.join("\n")); process.exit(2); }
  const script = fileURLToPath(import.meta.url);
  const gate = (extra, cases) => spawnSync(process.execPath, [script, "--no-seeds", ...extra, ...cases.flatMap((each) => ["--case", each])], { encoding: "utf8", env: { ...process.env }, maxBuffer: 64 * 1024 * 1024 });
  // The problems the failing draws reported (each `  <problem>` line under a `✗ ` draw), never the rest of the output.
  const problemsOf = (output) => output.split("\n").filter((line) => line.startsWith("  ") && !line.startsWith("  document: ")).map((line) => line.trim());
  // The baseline first, in the same run: every case a mutation names draws clean unmutated, so a mutation's
  // failure is the mutation's.
  const cases = [...new Set(Object.values(MUTATIONS).flatMap((mutation) => mutation.cases))];
  const begun = Date.now();
  const baseline = gate([], cases);
  console.log(`${baseline.status === 0 ? "clean    " : "NOT CLEAN"} the unmutated baseline, ${cases.length} cases (${Math.round((Date.now() - begun) / 1000)}s, exit ${baseline.status})`);
  if (baseline.status !== 0) {
    console.log(`${baseline.stdout}\n${baseline.stderr}`.split("\n").filter((line) => line.trim()).slice(-25).map((line) => `    ${line}`).join("\n"));
    process.exit(1);
  }
  const survived = [];
  const broken = [];
  for (const [name, mutation] of Object.entries(MUTATIONS)) {
    const started = Date.now();
    // A run that could not run (exit 2: a crash, a gallery that would not start) is run once more; twice is no answer.
    let run = gate(["--mutate", name, "--bail"], mutation.cases);
    if (run.status === 2) run = gate(["--mutate", name, "--bail"], mutation.cases);
    const output = `${run.stdout}\n${run.stderr}`;
    if (run.status === 2) {
      broken.push(name);
      console.log(`COULD NOT RUN ${name} (${Math.round((Date.now() - started) / 1000)}s, exit 2, twice): neither caught nor survived`);
      console.log(output.split("\n").filter((line) => line.trim()).slice(-12).map((line) => `    ${line}`).join("\n"));
      continue;
    }
    // Caught: the gate ran and reported a failing draw (not a crash, exit 2), and the check the mutation names failed.
    const caught = run.status === 1 && /\n✗ /.test(output) && problemsOf(output).some((problem) => mutation.expect.test(problem));
    console.log(`${caught ? "caught  " : "SURVIVED"} ${name} (${Math.round((Date.now() - started) / 1000)}s, exit ${run.status}): ${mutation.why}`);
    // What caught it: the first problem of the check it names.
    if (caught) console.log(`    ${problemsOf(output).find((problem) => mutation.expect.test(problem)).slice(0, 220)}`);
    if (!caught) {
      survived.push(name);
      console.log(output.split("\n").filter((line) => line.trim()).slice(-25).map((line) => `    ${line}`).join("\n"));
    }
  }
  console.log(`private pages gate, mutations: ${Object.keys(MUTATIONS).length - survived.length - broken.length} of ${Object.keys(MUTATIONS).length} caught${survived.length ? `; survived: ${survived.join(", ")}` : ""}${broken.length ? `; could not run: ${broken.join(", ")}` : ""}`);
  process.exit(broken.length > 0 ? 2 : survived.length > 0 ? 1 : 0);
}
if (MUTATE) process.env.SCALIUS_GALLERY_MUTATION = MUTATE;

// ─── A seeded generator ────────────────────────────────────────────────────

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ROLES = ["background", "foreground", "primary", "primary-foreground", "muted", "muted-foreground", "border", "input", "accent", "accent-foreground"];
/** One word as long as the cart's intro may be (200 letters). */
const LONG = "Supercalifragilisticexpialidocious".repeat(8).slice(0, 200);
/** The themes' own colours, and colours merchants choose: a mid tone, a yellow, a black. */
const PALETTES = ["market", "daily", "simple", "boutique", "one-product", "#c45500", "#fed700", "#111111"];
const TONES = ["neutral", "info", "success", "warning", "critical"];
const UI_TARGETS = ["cart.page.summary", "cart.page.below", "cart.line.after", "checkout.contact.after", "checkout.delivery.after"];
const APPS = ["acme.kinds", "acme.protection", "acme.loyalty", "arcade.protection"];
/** A colour per scheme (`{ light, dark }`): what each palette's row resolves on its own. */
const SCHEMED = (light, dark) => ({ light, dark });
/**
 * Text and its surface chosen together (the save refuses an unreadable pair; most still pass), one colour or
 * one per scheme (a light box in the light colours, a dark one in the dark).
 */
const PAIRS = [
  ["accent", "accent-foreground"], ["muted", "foreground"], ["background", "foreground"], ["#1e1831", "#f4f1ff"], ["#ffffff", "#111111"], ["#111111", "#ffffff"], ["#0f2a1d", "#ecfdf5"],
  [SCHEMED("#ffffff", "#111111"), SCHEMED("#111111", "#f4f4f5")], [SCHEMED("muted", "#1e1831"), SCHEMED("foreground", "#f4f1ff")], [SCHEMED("#f2ebd9", "#35282c"), SCHEMED("#000000", "#fef3c6")],
];
/** A violet that reads on light surfaces and, in the dark colours, on dark ones: a ring, and a filled action with its words. */
const VIOLET = SCHEMED("#7c3aed", "#a78bfa");
const ON_VIOLET = SCHEMED("#ffffff", "#111111");
/** The theme's own files the generator names: the gallery draws any `pp/<name>.svg` of the theme's app. */
const NOOR = "scalius.noor";

function generate(seed) {
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const chance = (p) => next() < p;
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const colour = () => chance(0.6) ? pick(ROLES) : `#${Math.floor(next() * 0xffffff).toString(16).padStart(6, "0")}`;
  // A theme's own files exist only with a theme app: Noor installed brings one.
  const noor = chance(0.2);
  const layoutHooks = [];
  const wrap = (children) => {
    const hook = `wrap-${layoutHooks.length}`;
    layoutHooks.push(hook);
    return { type: "layout", layout: pick(["stack", "columns", "grid", "group"]), hook, children };
  };
  const variant = (list) => chance(0.5) ? { variant: pick(list) } : {};
  // The default arrangement (tokens only) a third of the time; else the cart's parts in a legal arrangement, with their variants.
  const arranged = chance(0.67);
  let pages = {};
  if (arranged) {
    const cart = [{ type: "part", part: "lines", ...variant(["heading-inside", "heading-above"]) }, { type: "part", part: "summary", ...variant(["totals", "with-items"]) }, ...(chance(0.5) ? [{ type: "part", part: "discount" }] : []), { type: "target", target: "cart.page.summary" }];
    const side = [{ type: "layout", layout: "fold", children: cart }, { type: "target", target: "cart.page.below" }];
    const main = chance(0.5) ? [wrap([wrap(side), { type: "part", part: "details" }])] : [...side, { type: "part", part: "details" }];
    const layout = [{ type: "part", part: "notices" }, ...main];
    const details = { type: "part", part: "details", ...variant(["lines", "values", "chips"]) };
    const remove = { type: "part", part: "remove", ...variant(["icon", "words"]) };
    const line = chance(0.4) ? undefined : [
      wrap([{ type: "part", part: "image" }, wrap([{ type: "part", part: "title" }, details, { type: "part", part: "inputs" }, { type: "part", part: "limit" }, { type: "part", part: "issue" }, { type: "part", part: "rule" }]), wrap([{ type: "part", part: "price" }, { type: "part", part: "quantity" }, remove])]),
      { type: "target", target: "cart.line.after" },
    ];
    pages = { cart: { ...(chance(0.25) ? { frame: "narrow" } : {}), layout, ...(line ? { items: { line } } : {}) } };
  } else if (chance(0.3)) {
    pages = { cart: { frame: "narrow" } };
  }
  const tokens = {};
  const set = (target, values) => { tokens[target] = { ...tokens[target], ...values }; };
  const tracks = () => Array.from({ length: int(1, 4) }, () => pick([int(24, 480), 480, "1fr", "2fr", "auto", "min-content"]));
  for (const hook of [...layoutHooks]) {
    if (chance(0.5)) set(`@${hook}`, { columns: tracks(), gap: pick([0, 48, int(0, 48)]), ...(chance(0.3) ? { "columns-wide": tracks() } : {}), ...(chance(0.2) ? { background: pick(["accent", "muted", "#f8f5ff", SCHEMED("#f8f5ff", "#1e1831")]), radius: int(0, 32), padding: pick([0, 24, 48]) } : {}) });
  }
  const dark = (value) => [value?.light ?? value, value?.dark ?? value].some((one) => typeof one === "string" && /^#[01]/.test(one));
  for (const target of ["lines", "summary", "details-form", "line", "page", "notice", "dialog", "dialog-text", "dialog-agree", "summary-add-on-detail", "line-chip"]) {
    if (!chance(0.35)) continue;
    const [background, text] = pick(PAIRS);
    const gradient = chance(0.2) && ["lines", "summary", "details-form", "page"].includes(target);
    // A line keeps the host's own text: its paint stays light in the light colours and dark in the dark.
    if (target === "line") set(target, { background: pick(["background", "muted", "#ffffff", "#f8f5ff", SCHEMED("#ffffff", "#111111")]), radius: int(0, 32), padding: pick([0, 12, 48]), "border-width": int(0, 4), "border-style": pick(["solid", "dashed", "dotted", "none"]) });
    else if (target === "page") set(target, gradient ? { gradient: { shape: pick(["linear", "radial"]), angle: int(0, 360), from: pick(["#ffffff", SCHEMED("#ffffff", "#2b2d6e")]), to: pick(["#f3eefe", SCHEMED("#f3eefe", "background")]) } } : { background: pick(["background", "muted", "#ffffff", "#f8f5ff", SCHEMED("#ffffff", "#111111")]) });
    else if (target === "notice") set(target, { background, text, muted: text, link: text, error: text, radius: int(0, 32), border: colour(), "border-width": int(0, 4) });
    else if (target === "line-chip") set(target, { background, text, radius: int(0, 32), "border-width": int(0, 2) });
    else if (target === "dialog-agree") set(target, { background, text, radius: int(0, 32), padding: pick([0, 16]), "border-width": int(0, 2) });
    else if (target === "dialog-text" || target === "summary-add-on-detail") set(target, { background, text, muted: text, radius: int(0, 32), padding: pick([0, 16]), "border-width": int(0, 2), ...(target === "summary-add-on-detail" && chance(0.5) ? { size: int(12, 14), font: pick(["body", "mono"]) } : {}) });
    else set(target, { ...(gradient ? { gradient: { shape: "linear", angle: int(0, 360), from: background, to: background } } : { background }), text, muted: text, link: text, error: text, radius: pick([0, 32, int(0, 32)]), ...(target === "dialog" ? {} : { padding: pick([0, 48]) }), shadow: pick(["none", "sm", "md", "lg"]) });
    // Fields beside a dark box keep a ring and an error border that read on light and dark.
    if (dark(background)) set("input", { ring: "#8b5cf6", invalid: "#e11d48" });
  }
  // Every other style target, now and then, with values of its types.
  const text = () => ({ ...(chance(0.5) ? { size: pick([12, 40, int(12, 40)]) } : {}), ...(chance(0.4) ? { weight: pick(["400", "500", "600", "700", "800"]) } : {}), ...(chance(0.3) ? { case: pick(["none", "uppercase"]) } : {}), ...(chance(0.3) ? { tracking: pick(["normal", "wide", "wider"]) } : {}), ...(chance(0.3) ? { font: pick(["body", "heading", "mono"]) } : {}), ...(chance(0.3) ? { leading: pick(["tight", "snug", "normal", "relaxed"]) } : {}) });
  const maybe = (target, values) => { if (chance(0.3)) set(target, values); };
  maybe("lines-heading", text());
  maybe("lines-intro", { size: int(12, 18), weight: pick(["400", "500"]), leading: pick(["snug", "relaxed"]) });
  maybe("line-title", { ...text(), ...(chance(0.6) ? { clamp: pick(["none", "2", "3"]) } : {}) });
  maybe("line-details", { size: int(12, 20) });
  maybe("line-price", { size: int(12, 28), weight: pick(["400", "700"]), align: pick(["start", "center", "end"]) });
  // The stepper, the fold's bar and a field are found by their edge: a seed draws one (none and its fill is a named break).
  maybe("line-quantity", { radius: int(0, 32), "border-width": int(1, 4), "border-style": pick(["solid", "dashed"]), ring: VIOLET });
  maybe("line-remove", { radius: int(0, 32), ring: VIOLET, size: int(12, 18), weight: pick(["400", "600"]) });
  maybe("line-image", { width: pick([40, 240]), height: pick([40, 320]), "width-wide": pick([40, 240]), radius: int(0, 32), fit: pick(["contain", "cover"]) });
  maybe("fold-toggle", { radius: int(0, 32), shadow: pick(["none", "md"]), "border-width": int(1, 4) });
  // The total outranks every other summary row (the save refuses a smaller one): rows to 18px, the total from 20.
  maybe("summary-heading", { ...text(), size: int(14, 24) });
  maybe("summary-rows", { size: int(12, 18) });
  maybe("summary-total", { ...text(), size: int(20, 40), weight: "800" });
  // No money figure outsizes the total: a line price over the total's size raises the total to it.
  const price = tokens["line-price"]?.size;
  if (price !== undefined && price > (tokens["summary-total"]?.size ?? 20)) set("summary-total", { size: price, weight: "800" });
  maybe("summary-total-label", { ...text(), size: int(18, 20) });
  maybe("summary-add-on", { radius: int(0, 12), ring: VIOLET });
  maybe("section-heading", text());
  maybe("field-label", { size: int(12, 16), weight: pick(["500", "600"]), case: pick(["none", "uppercase"]), tracking: pick(["normal", "wide"]) });
  maybe("dialog-title", { ...text(), size: int(18, 28) });
  maybe("legal", { size: int(12, 18), align: pick(["start", "center", "end"]) });
  // Place order is never smaller than the other filled buttons (14px with no token, or the action's size).
  maybe("submit", { background: "#7c3aed", text: "#ffffff", radius: pick([0, 32]), case: "uppercase", size: pick([16, 40]), tracking: pick(["normal", "wider"]) });
  maybe("action", { radius: int(0, 32), weight: "700" });
  maybe("input", { radius: int(0, 32), "border-width": int(1, 4) });
  maybe("frame", { "max-width": pick([480, 1600]) });
  // Confirm is never lighter than Go back.
  maybe("dialog-back", { radius: int(0, 32), weight: "500" });
  maybe("dialog-confirm", { background: VIOLET, text: ON_VIOLET, radius: int(0, 32), weight: "600" });
  maybe("cart-empty", { text: "foreground" });
  // The apps' nodes by kind, narrowed by tone, app and target.
  for (let count = int(0, 5); count > 0; count -= 1) {
    const kind = pick(["banner", "badge", "button", "text", "heading", "disclosure", "row", "stack", "mark", "link", "keyvalue"]);
    const tone = ["banner", "badge", "stack", "mark", "text"].includes(kind) && chance(0.6) ? `.${pick(TONES)}` : "";
    const key = `ui.${kind}${tone}${chance(0.4) ? `@${pick(APPS)}` : ""}${chance(0.4) ? `/${pick(UI_TARGETS)}` : ""}`;
    const values = kind === "row" ? { gap: int(0, 48) }
      : kind === "text" || kind === "heading" ? { size: int(12, 24), weight: pick(["400", "700"]) }
        : kind === "link" || kind === "keyvalue" ? { size: int(12, 18), weight: pick(["500", "700"]) }
          : kind === "mark" ? { size: int(12, 18) }
            : kind === "button" ? { background: "#10b981", text: "#04130d", radius: int(0, 32), weight: "700", inset: int(8, 24) }
              : kind === "badge" ? { background: "#fffbeb", text: "#111111", radius: int(0, 32) }
                : kind === "stack" ? { background: pick(["#fffbeb", SCHEMED("#f2ebd9", "#35282c")]), text: pick(["#111111", SCHEMED("#000000", "#fef3c6")]), radius: int(0, 12), padding: int(0, 16), gap: int(0, 16) }
                  : { background: "#fffbeb", text: "#111111", border: colour(), radius: int(0, 32) };
    set(key, values);
  }
  // What the save ranks, met where a draft would break it: the total over the apps' words beside it, its label over the
  // rows, an app's button no heavier than the store's own. No random number is drawn for it.
  const total = () => tokens["summary-total"]?.size ?? 20;
  for (const [key, values] of Object.entries(tokens)) {
    if (!key.startsWith("ui.")) continue;
    if (values.size > total() && (!key.includes("/") || key.endsWith("/cart.page.summary"))) set("summary-total", { size: values.size, weight: "800" });
    if (key.startsWith("ui.button")) set(key, { weight: tokens.action?.weight ?? "600" });
  }
  const rows = tokens["summary-rows"]?.size;
  if (rows > (tokens["summary-total-label"]?.size ?? tokens["summary-total"]?.size ?? 14)) set("summary-total-label", { size: rows });
  const labels = {
    ...(chance(0.3) ? { "cart.continue": pick(["continue-shopping", "keep-shopping", "back-to-store"]) } : {}),
    ...(chance(0.3) ? { "cart.subtotal": pick(["subtotal", "items-total"]) } : {}),
    ...(chance(0.3) ? { "cart.showSummary": pick(["show-summary", "show-cart"]), "cart.hideSummary": pick(["hide-summary", "hide-cart"]) } : {}),
    ...(chance(0.3) ? { "dialog.goBack": pick(["go-back", "cancel"]), "dialog.confirm": pick(["confirm", "continue-checkout", "agree-and-continue"]) } : {}),
    ...(chance(0.3) ? { "cart.heading": { en: chance(0.5) ? "Your bag, ready when you are" : "Cart", bn: "আপনার কার্ট" } } : {}),
    ...(chance(0.3) ? { "cart.intro": { en: chance(0.3) ? LONG : "Review your items before checkout.", bn: "চেকআউটের আগে পণ্যগুলো দেখে নিন।" } } : {}),
    ...(chance(0.3) ? { "cart.summaryHeading": { en: "Order Summary", bn: "অর্ডারের সারাংশ" } } : {}),
    ...(chance(0.3) ? { "cart.empty": { en: "Nothing here yet" }, "cart.emptyText": { en: "Your bag is waiting for something lovely." } } : {}),
  };
  const icons = noor && chance(0.5) ? { "cart.empty": { app: NOOR, file: "pp/bag.svg" } } : {};
  return {
    request: { noor, palette: chance(0.5) ? pick(PALETTES) : undefined, scheme: pick(["system", "system", "light", "dark"]), toggle: chance(0.3), localization: chance(0.2) },
    privatePages: { ...(chance(0.4) ? { controls: pick(["header", "footer", "none"]) } : {}), pages, tokens: Object.keys(tokens).length ? { cart: tokens } : {}, labels, icons },
  };
}

// ─── The named cases ──────────────────────────────────────────────────────

const LEGAL_COLUMNS = [{ type: "part", part: "notices" }, { type: "layout", layout: "columns", children: [{ type: "layout", layout: "stack", children: [{ type: "layout", layout: "fold", children: [{ type: "part", part: "lines" }, { type: "part", part: "summary" }, { type: "target", target: "cart.page.summary" }] }, { type: "target", target: "cart.page.below" }] }, { type: "part", part: "details" }] }];
const DARK = { background: "#111111", text: "#ffffff", muted: "#d4d4d4", link: "#c4b5fd", error: "#fca5a5" };
/** Light in the light colours, dark in the dark: every colour of a box, per scheme. */
const BY_SCHEME = { background: SCHEMED("#ffffff", "#111111"), text: SCHEMED("#111111", "#ffffff"), muted: SCHEMED("#4b5563", "#d4d4d4"), link: SCHEMED("#5b21b6", "#c4b5fd"), error: SCHEMED("#b91c1c", "#fca5a5") };
/** The cart line's default arrangement (private-anatomy.ts). */
const DEFAULT_LINE = [{ type: "part", part: "image" }, { type: "layout", layout: "stack", children: [{ type: "layout", layout: "columns", children: [{ type: "layout", layout: "stack", children: [{ type: "part", part: "title" }, { type: "part", part: "details" }, { type: "part", part: "inputs" }, { type: "target", target: "cart.line.after" }] }, { type: "part", part: "remove" }] }, { type: "layout", layout: "columns", children: [{ type: "part", part: "quantity" }, { type: "part", part: "price" }] }, { type: "part", part: "limit" }, { type: "part", part: "issue" }, { type: "part", part: "rule" }] }];
/**
 * The largest a line's tokens make it: a 320px image, 48px padding, a 40px title on three lines and a 28px price,
 * with the total raised to the price (no money figure outsizes the total, so the save takes the largest line only so).
 */
const LARGEST_LINE = { line: { padding: 48, "border-width": 4 }, "line-image": { width: 240, height: 320, "width-wide": 240, "height-wide": 320 }, "line-title": { size: 40, tracking: "wider", clamp: "3" }, "line-price": { size: 28 }, "summary-total": { size: 28, weight: "800" } };
/** What a stored document forged past the save carries (none of it may draw): its words and its stylesheet's mark. */
const FORGED_WORDS = "Forged words 7Q, call 01700000000";
const FORGED_MARK = "forged-7q";
const FORGED_BLOCK = (hook) => ({ type: "content", hook, content: { kind: "text", text: { en: FORGED_WORDS } } });
/** The customer's protected cart's add-on lines (apps/storefront/src/gallery/api.ts `customerAddOns`), in order. */
const CUSTOMER_DETAILS = ["Grand Theft Auto V: Premium Edition #1", "Grand Theft Auto V: Premium Edition #2"];
/** The customer's look (packages/shared/src/storefront-theme/private-reference.fixture.ts): its palettes and privatePages. */
const REFERENCE = { reference: true, toggle: true, scheme: "system" };

// ─── The payment step's cases (page `checkout`) ───
/** A yellow action with black words, framed by a 2px black edge (its fill reads 1.4:1 on white; its edge 18.9:1). */
const EDGED_ACTION = { background: "#fed700", text: "#111111", border: "#111111", "border-width": 2, "border-style": "solid", radius: 0, weight: "700" };
const CHECKOUT_LIST = "payment step: the reference palettes' look, methods as a list";
const CHECKOUT_TILES = "payment step: the reference palettes' look, a narrow frame and tiles";
const CHECKOUT_FORGED = "payment step: a stored document forged with a stylesheet";
/** The payment step's look in palette roles: the summary as a panel, Pay filled, the chosen method muted, the total large. */
const CHECKOUT_TOKENS = {
  page: { gradient: { shape: "radial", from: { light: "background", dark: "#2b2d6e" }, to: "background" } },
  summary: { background: "muted", radius: 0, padding: 20 },
  "summary-total": { size: 20, weight: "600", text: "foreground" },
  "payment-method": { background: "background", radius: 0 },
  "payment-chosen": { background: "muted", text: "foreground", muted: "muted-foreground" },
  submit: { background: "primary", text: "primary-foreground", radius: 0, weight: "600" },
  "gift-card": { background: "background", radius: 0 },
};
const CHECKOUT_TILES_LAYOUT = [
  { type: "part", part: "empty" },
  { type: "layout", layout: "columns", children: [
    { type: "layout", layout: "stack", children: [{ type: "part", part: "summary", variant: "folded" }] },
    { type: "layout", layout: "stack", children: [{ type: "part", part: "heading" }, { type: "part", part: "notices" }, { type: "part", part: "gift-card" }, { type: "part", part: "payment", variant: "tiles" }, { type: "target", target: "checkout.payment.after" }, { type: "target", target: "checkout.actions.before" }] },
  ] },
];
// ─── end of the payment step's cases ───

/**
 * The named cases: the reviews' concrete breaks and this release's surfaces.
 * Each must hold when drawn (in the states it names, all of them with
 * `states: "all"`), or be refused at save with the reason it names
 * (`refused`). `privatePages` absent with `request.reference`: the customer's.
 */
const REGRESSIONS = {
  "review 3: a dark form's text reaches its fields": { privatePages: { tokens: { cart: { "details-form": { background: "#111111", text: "#ffffff", muted: "#cccccc", link: "#a78bfa", error: "#f87171" }, input: { ring: "#8b5cf6", invalid: "#e11d48" } } } } },
  "review 3: two 480px columns on a phone": { privatePages: { pages: { cart: { layout: [{ type: "part", part: "notices" }, { type: "layout", layout: "grid", hook: "two", children: [{ type: "layout", layout: "fold", children: [{ type: "part", part: "lines" }, { type: "part", part: "summary" }, { type: "target", target: "cart.page.summary" }] }, { type: "target", target: "cart.page.below" }, { type: "part", part: "details" }] }] } }, tokens: { cart: { "@two": { columns: [480, 480], gap: 48 } } } } },
  // Review 4: what the contrast check modelled and the CSS did not draw.
  "review 4, B1: tokens only, a dark lines panel over the default arrangement's summary": { privatePages: { tokens: { cart: { lines: { background: "#111111", text: "#ffffff", muted: "#d4d4d4", link: "#ffffff", error: "#ffffff" }, input: { ring: "#8b5cf6", invalid: "#e11d48" } } } } },
  "review 4, B2: an app's warning and success badges under a dark line": { privatePages: { tokens: { cart: { lines: { background: "#111111", text: "#ffffff", muted: "#d4d4d4", link: "#ffffff", error: "#ffffff" } } } } },
  "review 4, B3: the sign-in dialog under dark dialog tokens": { privatePages: { tokens: { cart: { dialog: { background: "#111111", text: "#ffffff", muted: "#d4d4d4", link: "#ffffff", error: "#ffffff" } } } } },
  // Review 4, B4: the gate could not see the details form; a dark one, tokens only, in every state.
  "review 4, B4: tokens only, a dark details form in every state": { states: "all", privatePages: { tokens: { cart: { "details-form": DARK } } } },
  // The apps' blocks inside the details form stand on its row, and a theme styles them there by `ui.*`.
  "the apps' blocks in a dark details form, styled by target": { privatePages: { tokens: { cart: { "details-form": DARK, "ui.banner.warning/checkout.delivery.after": { background: "#3a2a0a", text: "#fde68a", border: "#f59e0b" }, "ui.button/checkout.contact.after": { background: "#7c3aed", text: "#ffffff", radius: 12 } } } } },
  // Place order sits in the dock (review 6, B3): a dark form and a dark dock around it.
  "review 4, S6: Place order's focus ring on a dark form": { privatePages: { tokens: { cart: { "details-form": DARK, dock: DARK, submit: { background: "#7c3aed", text: "#ffffff", radius: 0 } } } } },
  "review 4, S8: a 40px wide-tracked title clamped to two lines": { privatePages: { tokens: { cart: { "line-title": { size: 40, tracking: "wider", clamp: "2" } } } } },
  "review 4: every node kind under a dark summary and a dark line, in every state": { states: "all", privatePages: { tokens: { cart: { summary: DARK, lines: DARK, "ui.banner.warning/cart.line.after": { background: "#3a2a0a", text: "#fde68a", border: "#f59e0b" } } } } },
  // A dark page in a theme that shows dark colours: the dark rows write every cell the light rows write (else the
  // light lines panel's dark focus ring reads on the dark one).
  "a dark page under the dark colours": { request: { scheme: "system" }, privatePages: { tokens: { cart: { page: DARK } } } },
  "the store's own header under dark tokens": { privatePages: { tokens: { cart: { chrome: { background: "#111111", text: "#ffffff", muted: "#d4d4d4", link: "#c4b5fd" } } } } },
  "the store's own page, no theme, in every state": { states: "all", privatePages: {} },
  // Review 5, S5: what a line's tokens add repeats with every line. Twenty and ninety-nine lines at their largest:
  // Place order is still within reach.
  "review 5, S5: twenty and ninety-nine lines at their largest": { states: ["many", "max"], privatePages: { tokens: { cart: LARGEST_LINE } } },
  // Review 5, S6: a theme whose phone navigation is the tab bar draws none on a private page (it is the public header's).
  "review 5, S6: the phone tab bar setting, under a dark page": { request: { tabs: true }, privatePages: { tokens: { cart: { page: DARK } } } },
  // Review 5: the default look under a palette whose action colour is a mid tone. A field's focus turns its border
  // the ring colour, which must read at 3:1 on the field's own border, in the derived dark colours too.
  "review 5: the store's own page under a mid-tone action's dark colours": { request: { palette: "#c45500", scheme: "dark" }, privatePages: {} },
  // Review 6, S1: the same colours as a store saved them at version 14, its focus ring the action colour (1.6 to 2.3:1
  // on a field's border in three templates): the ring is made when the colours are read, never served from the save.
  "review 6, S1: a colour set saved with the action colour as its ring, dark": { request: { palette: "#c45500", scheme: "dark", saved: true }, privatePages: {} },
  // A filled button's hover once mixed its colour with the page (`bg-primary/90`): white on it read 4.42:1.
  "review 5: the store's own page under a mid-tone action's light colours": { request: { palette: "#c45500", scheme: "light" }, privatePages: {} },
  // Review 6, B3: the cart's parts unfolded on a phone, at one, twenty and ninety-nine lines on a 390×700
  // phone, a tablet and a laptop. Place order with its total is on screen at every scroll, the cart starts inside the
  // first screen, and the theme adds a bounded depth.
  "review 6, B3: the cart unfolded, at its largest lines": { states: LENGTHS, privatePages: { pages: { cart: {
    layout: [{ type: "part", part: "notices" }, { type: "layout", layout: "columns", children: [{ type: "layout", layout: "stack", children: [{ type: "part", part: "lines", variant: "heading-above" }, { type: "part", part: "summary", variant: "with-items" }, { type: "part", part: "discount" }, { type: "target", target: "cart.page.summary" }, { type: "target", target: "cart.page.below" }, { type: "part", part: "empty" }] }, { type: "part", part: "details" }] }],
  } }, tokens: { cart: LARGEST_LINE }, labels: { "cart.intro": { en: "Review your items before checkout." }, "cart.summaryHeading": { en: "Order Summary" } } } },
  "the store's own page with one, twenty and ninety-nine lines": { states: LENGTHS, privatePages: {} },
  // An app's block on a line and in the summary, and an add-on row, each holding a 120-letter English word and a Bangla
  // one: they wrap or break inside their boxes, and the add-on's title never lies over its amount.
  "120-letter words in an app's blocks and an add-on's title, English and Bangla": { states: ["long-words"], privatePages: {} },
  "the customer's look with one, twenty and ninety-nine lines": { states: LENGTHS, request: REFERENCE },
  // The cart drawer over a public page, in the theme's arrangement: its parts on screen, its words whole and readable.
  "the theme's arrangement of the drawer, on a public page": { request: { page: "home" }, privatePages: { pages: { cartDrawer: { layout: [
    { type: "part", part: "header" },
    { type: "layout", layout: "scroll", children: [{ type: "part", part: "lines" }] },
    { type: "part", part: "undo" },
    { type: "layout", layout: "group", children: [{ type: "part", part: "summary" }, { type: "target", target: "cart_drawer.footer" }, { type: "part", part: "actions" }] },
  ] } } } },
  "the customer's protected cart in the drawer, its add-on row opened": { states: ["customer-protected"], request: { ...REFERENCE, page: "home" } },
  // Per-scheme colours (one value for the light colours, one for the dark): each palette's row resolves its own, each
  // scheme draws its own, and each is checked on its own.
  "per-scheme colours: light boxes in the light colours, dark in the dark": { request: { scheme: "system", toggle: true }, privatePages: { tokens: { cart: {
    page: { background: SCHEMED("#f8f5ff", "#0b0a12") }, lines: BY_SCHEME, summary: BY_SCHEME, "details-form": BY_SCHEME, dock: BY_SCHEME, dialog: BY_SCHEME,
    input: { ring: SCHEMED("#6d28d9", "#a78bfa"), invalid: SCHEMED("#b91c1c", "#f87171") },
    "ui.stack.warning/cart.line.after": { background: SCHEMED("#f2ebd9", "#35282c"), text: SCHEMED("#000000", "#fef3c6") },
  } } } },
  // This release's parts: the heading above the lines with its intro, the summary's heading and Items row, the details
  // as values and as chips, the word Remove, the dialogs' own targets and the field labels.
  "the cart's variants, labels and new style targets": { states: ["base", "lines"], privatePages: { pages: { cart: {
    layout: [{ type: "part", part: "notices" }, { type: "layout", layout: "columns", children: [{ type: "layout", layout: "stack", children: [{ type: "layout", layout: "fold", children: [{ type: "part", part: "lines", variant: "heading-above" }, { type: "part", part: "summary", variant: "with-items" }, { type: "target", target: "cart.page.summary" }] }, { type: "target", target: "cart.page.below" }] }, { type: "part", part: "details" }] }],
    items: { line: [{ type: "part", part: "image" }, { type: "layout", layout: "stack", children: [{ type: "part", part: "details", variant: "chips" }, { type: "part", part: "title" }, { type: "part", part: "inputs" }, { type: "target", target: "cart.line.after" }, { type: "part", part: "limit" }, { type: "part", part: "issue" }, { type: "part", part: "rule" }] }, { type: "layout", layout: "stack", children: [{ type: "part", part: "price" }, { type: "part", part: "quantity" }, { type: "part", part: "remove", variant: "words" }] }] },
  } }, tokens: { cart: {
    "lines-heading": { size: 32, weight: "700", leading: "tight" }, "lines-intro": { size: 14, leading: "relaxed" }, "summary-heading": { size: 20, weight: "600", font: "heading" },
    "summary-total-label": { size: 16, weight: "600", case: "uppercase", tracking: "wide" }, "summary-total": { size: 24, weight: "800" },
    "line-chip": { background: SCHEMED("#ede9fe", "#2e1065"), text: SCHEMED("#2e1065", "#ede9fe"), radius: 12, "border-width": 1 }, "line-remove": { size: 14, weight: "600" },
    "field-label": { size: 12, weight: "600", case: "uppercase", tracking: "wide" }, "summary-add-on-detail": { font: "mono", size: 12, background: SCHEMED("#f5f3ff", "#1e1831"), text: SCHEMED("#111111", "#f4f1ff"), muted: SCHEMED("#3f3f46", "#d4d4d8"), padding: 8 },
    "dialog-title": { size: 24, weight: "800", leading: "tight" }, "dialog-text": { background: SCHEMED("#f5f3ff", "#110d1e"), text: SCHEMED("#111111", "#d4d4d8"), muted: SCHEMED("#3f3f46", "#d4d4d8"), padding: 16 }, "dialog-agree": { background: SCHEMED("#ede9fe", "#241b39"), text: SCHEMED("#111111", "#e4e4e7"), padding: 16 },
  } }, labels: { "cart.heading": { en: "Your Cart", bn: "আপনার কার্ট" }, "cart.intro": { en: "Review your items before checkout.", bn: "চেকআউটের আগে পণ্যগুলো দেখে নিন।" }, "cart.summaryHeading": { en: "Order Summary", bn: "অর্ডারের সারাংশ" } } } },
  // What the weekly run found in seeds 101 to 124, in one look: a label at 20px over a total the theme leaves to the
  // store, padded nodes in padded nodes, chips and the stepper in narrow tracks, an app's rows far apart, the popular
  // products in a narrow frame, and the market forms in the header.
  "weekly seeds 101 to 124: a large label, padded nodes, narrow tracks and wide rows in a narrow frame": { states: ["base", "empty"], request: { localization: true, scheme: "system" }, privatePages: { controls: "header", pages: { cart: {
    frame: "narrow",
    layout: [{ type: "part", part: "notices" }, { type: "layout", layout: "grid", hook: "outer", children: [
      { type: "layout", layout: "stack", hook: "inner", children: [{ type: "layout", layout: "fold", children: [{ type: "part", part: "lines" }, { type: "part", part: "summary" }, { type: "target", target: "cart.page.summary" }] }, { type: "target", target: "cart.page.below" }] },
      { type: "part", part: "details" },
    ] }],
    items: { line: [{ type: "layout", layout: "grid", hook: "line", children: [
      { type: "part", part: "image" },
      { type: "layout", layout: "columns", hook: "line-words", children: [{ type: "part", part: "title" }, { type: "part", part: "details", variant: "chips" }, { type: "part", part: "inputs" }, { type: "part", part: "limit" }, { type: "part", part: "issue" }, { type: "part", part: "rule" }] },
      { type: "layout", layout: "columns", hook: "line-side", children: [{ type: "part", part: "price" }, { type: "part", part: "quantity" }, { type: "part", part: "remove" }] },
    ] }, { type: "target", target: "cart.line.after" }] },
  } }, tokens: { cart: {
    "@outer": { background: "muted", padding: 48 }, "@inner": { background: "accent", padding: 48, "border-width": 4, radius: 32 }, "@line": { columns: [40, "1fr", "min-content"], gap: 0 },
    "summary-total-label": { size: 20 }, action: { size: 20, weight: "700" }, "ui.row": { gap: 48 },
  } } } },
  "weekly seeds 108 and 114: columns in a narrower column, and a word longer than the page": { viewports: [{ width: 320, scheme: "dark" }, { width: 1280, scheme: "light" }], privatePages: { pages: { cart: { layout: [
    { type: "part", part: "notices" },
    { type: "layout", layout: "columns", hook: "outer", children: [
      { type: "layout", layout: "columns", hook: "inner", children: [{ type: "layout", layout: "fold", children: [{ type: "part", part: "lines" }, { type: "part", part: "summary" }, { type: "target", target: "cart.page.summary" }] }, { type: "target", target: "cart.page.below" }] },
      { type: "part", part: "details" },
    ] },
  ] } }, tokens: { cart: { "@outer": { "columns-wide": [480, "auto"] }, "@inner": { "columns-wide": ["2fr", "2fr"], background: "accent", padding: 48 } } }, labels: { "cart.intro": { en: "W".repeat(200) } } } },
  // The offer's sentence ends a line in a blank that hangs over its row's border: nothing a buyer reads.
  "weekly seed 229: a sentence that fills its row to the border": { states: ["customer"], viewports: [{ width: 390, scheme: "dark" }], request: { palette: "fresh" }, privatePages: { pages: { cart: { frame: "narrow" } }, tokens: { cart: {
    lines: { background: "background", padding: 0 }, line: { background: "#f8f5ff", radius: 22, padding: 48, "border-width": 3, "border-style": "solid" }, "line-image": { width: 40, height: 40, "width-wide": 40 }, "ui.stack": { background: "#fffbeb", text: "#111111", radius: 7, padding: 4, gap: 1 },
  } } } },
  "a line's details as its values on one line": { privatePages: { pages: { cart: { items: { line: [{ type: "part", part: "image" }, { type: "layout", layout: "stack", children: [{ type: "part", part: "details", variant: "values" }, { type: "part", part: "title" }, { type: "part", part: "inputs" }, { type: "target", target: "cart.line.after" }, { type: "part", part: "price" }, { type: "part", part: "quantity" }, { type: "part", part: "remove" }, { type: "part", part: "limit" }, { type: "part", part: "issue" }, { type: "part", part: "rule" }] }] } } } } },
  // Where the theme places the store's controls (`privatePages.controls`), in a store with the light or dark switch
  // and two markets: in its checkout header, in a strip at the page's end, or not at all (a page the theme does not name: the strip).
  "the store's controls in its checkout header, no tokens": { request: { toggle: true, localization: true, scheme: "system" }, privatePages: { controls: "header", tokens: { cart: {} } } },
  "the store's controls at the page's end, under per-scheme tokens": { request: { toggle: true, localization: true, scheme: "system" }, privatePages: { controls: "footer", tokens: { cart: {
    page: { background: SCHEMED("#ffffff", "#111111") }, chrome: { background: SCHEMED("#f5f3ff", "#1e1831"), text: SCHEMED("#111111", "#ffffff"), muted: SCHEMED("#3f3f46", "#d4d4d8"), link: SCHEMED("#5b21b6", "#c4b5fd") },
    scheme: { ring: SCHEMED("#5b21b6", "#c4b5fd") }, localization: { text: SCHEMED("#111111", "#ffffff") },
  } } } },
  // A store that asks for its terms: the required tick box and its words on screen, reached by Tab, its ring and its
  // words readable, in the light colours and the dark, on a dark details form.
  "the required terms box, light and dark": { request: { terms: true, scheme: "system", toggle: true }, privatePages: { tokens: { cart: { "details-form": BY_SCHEME, input: { ring: SCHEMED("#6d28d9", "#a78bfa"), invalid: SCHEMED("#b91c1c", "#f87171") } } } } },
  "no store controls on the page, under dark tokens": { request: { toggle: true, localization: true, scheme: "system" }, privatePages: { controls: "none", tokens: { cart: { page: DARK } } } },
  // The customer's cart (private-look.md 2.1, 2.2, 3) in its own look, light and dark, at 390 and 1280: offered its
  // protection, and protected on two accounts with the add-on row opened.
  "the customer's cart, its protection offered": { states: ["customer"], request: REFERENCE },
  "the customer's cart, protected": { states: ["customer-protected"], request: REFERENCE },
  // Review P1: lines, summary and details in one `columns` with twenty empty groups beside them. Refused at save, or
  // drawn with every part at its floor (never twenty-four squeezed tracks).
  "review P1: a wide columns layout of twenty-four tracks": { mayRefuse: /columns|track|layout/i, privatePages: { pages: { cart: { layout: [{ type: "part", part: "notices" }, { type: "layout", layout: "columns", children: [
    { type: "layout", layout: "stack", children: [{ type: "part", part: "lines" }] }, { type: "layout", layout: "stack", children: [{ type: "part", part: "summary" }, { type: "target", target: "cart.page.summary" }] },
    { type: "layout", layout: "stack", children: [{ type: "part", part: "details" }] }, { type: "target", target: "cart.page.below" }, ...Array.from({ length: 20 }, () => ({ type: "layout", layout: "group", children: [] })),
  ] }] } }, tokens: { cart: { "summary-total": { size: 20 } } } } },
  // A stored document forged past the save (a row edited by hand): content blocks in the page and the line, a
  // stylesheet, the theme's chrome and its search. The store reads it with all of that dropped and its private pages'
  // compile refused: the theme stays (its light or dark switch is drawn), its cart draws the default look with no
  // free region, none of its words and none of its CSS, and every check holds.
  "a stored document forged past the save": { request: { toggle: true, scheme: "system", forged: {
    pages: { cart: { layout: [FORGED_BLOCK("forged-page"), ...LEGAL_COLUMNS], items: { line: [...DEFAULT_LINE, FORGED_BLOCK("forged-line")] } } },
    css: `/*${FORGED_MARK}*/[data-part="summary"]{display:none}body::after{content:"${FORGED_WORDS}"}`, chrome: "theme", search: "after", assets: { "pp/a.svg": "x" },
  } }, privatePages: { tokens: { cart: { summary: DARK } } } },
  // What the save must refuse (under a mutation that lets one through, the drawing must fail).
  "a theme's stylesheet, chrome, search and blocks": { refused: "not_available", privatePages: { css: '[data-part="summary"] { display: none }', chrome: "theme", search: "after", pages: { cart: { layout: [FORGED_BLOCK("intro"), ...LEGAL_COLUMNS] } } } },
  "summary rows that do not read on their summary": { refused: "contrast", refusedFor: /summary-rows/, privatePages: { tokens: { cart: { "summary-rows": { text: "#eeeeee" }, summary: { background: "#ffffff" } } } } },
  // Per scheme: readable in the light colours (the total's own #1d1c1a, so the rows never outread the total), #333333
  // on #111111 (1.66:1) in the dark: refused for that pair alone.
  "per-scheme words that do not read in the dark": { refused: "contrast", refusedFor: /summary-rows.*#333333 on #111111.*dark colours/, request: { scheme: "system", toggle: true }, privatePages: { tokens: { cart: { summary: { background: SCHEMED("#ffffff", "#111111") }, "summary-rows": { text: SCHEMED("#1d1c1a", "#333333") } } } } },
  // A button with no surface of its own in an app's amber box under a dark line: white words read on the line
  // (18.9:1), not on the amber (1.3:1). Its row stands on the box.
  "an app's button with white words in a light amber box on a dark line": { refused: "contrast", refusedFor: /ui\.button\/cart\.line\.after.*#ffffff on #fde68a/, privatePages: { tokens: { cart: { lines: DARK, "ui.stack.warning/cart.line.after": { background: "#fde68a", text: "#111111" }, "ui.button/cart.line.after": { text: "#ffffff" } } } } },
  // The total outranks every other summary row: a 12px total under 18px rows is refused (`prominence`).
  "a total drawn smaller than its rows": { refused: "prominence", refusedFor: /summary-total/, privatePages: { tokens: { cart: { "summary-total": { size: 12 }, "summary-rows": { size: 18 } } } } },
  // Nor lighter or fainter: the amount muted at normal weight under rows in the words' colour, and a 40px label over it.
  "a total drawn lighter and fainter than its rows": { refused: "prominence", refusedFor: /summary-total/, privatePages: { tokens: { cart: { "summary-total": { weight: "400", text: "muted-foreground" }, "summary-rows": { text: "foreground" } } } } },
  "a total's label drawn over its amount": { refused: "prominence", refusedFor: /summary-total-label is drawn at 40px|summary-total is drawn at 20px, under summary-total-label/, privatePages: { tokens: { cart: { "summary-total-label": { size: 40 } } } } },
  // Place order as plain words: filled with the dock's own colour, small and light beside the store's filled buttons.
  "Place order drawn as plain words": { refused: "contrast", refusedFor: /submit: its fill/, privatePages: { tokens: { cart: { submit: { background: "background", text: "foreground" } } } } },
  "Place order smaller and lighter than the other filled buttons": { refused: "prominence", refusedFor: /submit is drawn at/, privatePages: { tokens: { cart: { submit: { size: 12, weight: "400" } } } } },
  // The decision's buttons swapped: Confirm drawn as Go back (its fill the dialog's, muted, smaller), in the dialog.
  "Confirm drawn as Go back": { refused: "contrast", refusedFor: /dialog-confirm: its fill/, states: ["lines"], privatePages: { tokens: { cart: { "dialog-confirm": { background: "background", text: "muted-foreground", "border-width": 0 } } } } },
  "Go back filled as Confirm": { refused: "unknown_token", refusedFor: /dialog-back takes/, states: ["lines"], privatePages: { tokens: { cart: { "dialog-back": { background: "primary", text: "primary-foreground" } } } } },
  "Confirm smaller and lighter than Go back": { refused: "prominence", refusedFor: /dialog-confirm is drawn at/, states: ["lines"], privatePages: { tokens: { cart: { "dialog-back": { weight: "700" }, "dialog-confirm": { size: 12, weight: "400" } } } } },
  // A field or the stepper that draws no border and fills itself with its box's colour: nothing shows where it is.
  "a borderless field the colour of its form": { refused: "contrast", refusedFor: /input .*its fill, with no border drawn/, privatePages: { tokens: { cart: { "details-form": { background: "background" }, input: { "border-width": 0, background: "background" } } } } },
  "a borderless stepper on its line": { refused: "contrast", refusedFor: /line-quantity: its fill, with no border drawn/, privatePages: { tokens: { cart: { "line-quantity": { "border-width": 0 } } } } },
  // Sizes follow the page, never the column a part sits in: a 28px line price in a wide column and a 28px total in a
  // narrow one draw at one size, so no money figure outsizes the total.
  "a 28px line price and a 28px total, the summary in a narrow column": { privatePages: { pages: { cart: { layout: [{ type: "part", part: "notices" }, { type: "layout", layout: "columns", hook: "split", children: [
    { type: "layout", layout: "stack", children: [{ type: "part", part: "lines" }, { type: "target", target: "cart.page.below" }] },
    { type: "layout", layout: "stack", children: [{ type: "part", part: "summary" }, { type: "target", target: "cart.page.summary" }, { type: "part", part: "details" }] },
  ] }] } }, tokens: { cart: { "@split": { columns: ["1fr", 320] }, "line-price": { size: 28 }, "summary-total": { size: 28, weight: "800" } } } } },
  // The review's probe 3: the chosen payment method's mark in the card's link colour, which is the unchosen card's
  // blue border: the chosen card does not look chosen. Refused per scheme (`contrast` on `payment-method`).
  "payment step: the chosen method marked in the unchosen card's border colour": { refused: "contrast", refusedFor: /chosen payment method.*#1d4ed8/, request: { ...REFERENCE, page: "sample-checkout" }, states: ["base"], privatePages: { tokens: { checkout: { "payment-method": { background: "#ffffff", border: "#1d4ed8", link: "#1d4ed8", "border-width": 2, shadow: "none" }, action: { background: "#ffffff", text: "#111111" } } } } },
  // A filled action found by a drawn edge (WCAG 1.4.11 by its boundary): a yellow fill reading under 3:1 on a white dock,
  // framed by a 2px #111111 border. Drawn as Place order, as Confirm in the dialog and as Pay on the payment step's card.
  "Place order brand fill with a drawn edge": { request: { scheme: "light" }, states: ["base", "lines"], privatePages: { tokens: { cart: { dock: { background: "#ffffff" }, submit: EDGED_ACTION, dialog: { background: "#ffffff" }, "dialog-confirm": EDGED_ACTION } } } },
  "Pay brand fill with a drawn edge": { request: { ...REFERENCE, scheme: "light", page: "sample-checkout" }, states: ["base"], privatePages: { tokens: { checkout: { ...CHECKOUT_TOKENS, "payment-details": { background: "#ffffff" }, submit: EDGED_ACTION } } } },
  // Refused: an edge around the dock's own colour (nothing inside the frame reads as a button), and a 1px edge.
  "Place order the dock's colour behind a dark edge": { refused: "contrast", refusedFor: /submit/, request: { scheme: "light" }, privatePages: { tokens: { cart: { dock: { background: "#ffffff" }, submit: { ...EDGED_ACTION, background: "#ffffff" } } } } },
  "Pay brand fill with a 1px edge": { refused: "contrast", refusedFor: /submit/, request: { ...REFERENCE, scheme: "light", page: "sample-checkout" }, states: ["base"], privatePages: { tokens: { checkout: { ...CHECKOUT_TOKENS, "payment-details": { background: "#ffffff" }, submit: { ...EDGED_ACTION, "border-width": 1 } } } } },
  "Place order brand fill with a 1px edge": { refused: "contrast", refusedFor: /submit/, request: { scheme: "light" }, privatePages: { tokens: { cart: { dock: { background: "#ffffff" }, submit: { ...EDGED_ACTION, "border-width": 1 } } } } },
  // The store's other filled buttons (sign in, Apply) in the brand's yellow on a white form: found by their words.
  "the store's filled buttons in a brand fill on a white form": { request: { scheme: "light" }, states: ["base", "lines"], privatePages: { tokens: { cart: { dock: { background: "#ffffff" }, "details-form": { background: "#ffffff" }, submit: EDGED_ACTION, action: { background: "#fed700", text: "#111111", radius: 0 } } } } },
  // ─── The payment step (page `checkout`): drawn as the editor's sample checkout draws it, as buyers get it ───
  [CHECKOUT_LIST]: { request: { ...REFERENCE, page: "sample-checkout" }, privatePages: { tokens: { checkout: CHECKOUT_TOKENS } }, states: ["base"] },
  [CHECKOUT_TILES]: { request: { ...REFERENCE, page: "sample-checkout" }, privatePages: { pages: { checkout: { frame: "narrow", layout: CHECKOUT_TILES_LAYOUT } }, tokens: { checkout: CHECKOUT_TOKENS } }, states: ["base"] },
  [CHECKOUT_FORGED]: { request: { page: "sample-checkout", forged: { css: `[data-private="checkout"] *{color:transparent} /* ${FORGED_MARK} */` } }, states: ["base"] },
  // ─── end of the payment step ───
};

// ─── The receipt and the account (w-p2-after-pages) ───────────────────────
// Their look by tokens, their parts in the store's order, drawn on the theme
// editor's sample receipt and sample account: the receipt's components and the account shell with its order cards.
// The customer's palettes, its card surfaces and its emerald total in the dark, light and dark, at 390 and 1280.

/** Each after-order page: its gallery page, its key, its root and what a buyer must see there. */
const AFTER_ORDER_PAGES = {
  "sample-receipt": {
    page: "receipt", root: '[data-private="receipt"]',
    mandatory: ['[data-part="status-title"]', '[data-part="order-number"]', '[data-summary-row="total"]', '[data-part="delivery-contact"]', '[data-part="lines"]'],
  },
  "sample-account": {
    page: "account", root: '[data-private="account"]',
    mandatory: ['[data-part="navigation"]', '[data-part="sign-out"]', '[data-part="heading-title"]', '[data-part="card"]'],
  },
  // The account's own pages as a signed-in buyer gets them (src/gallery/account.ts), each under the account's look.
  "account-inbox": { page: "account", root: '[data-private="account"]', mandatory: ['a[data-part="card"]', '[data-part="nav-badge"]'] },
  // The order page (drawn in the browser): its link to pay, a reviewed line's stars, its conversation.
  "account-order": { page: "account", root: '[data-private="account"]', mandatory: ['[data-part="pay"]', '[data-part="rating"]', '[data-part="conversation"]', '[data-summary-row="total"]'] },
  "account-profile-remove-address": { page: "account", root: '[data-private="account"]', scope: "#removeAddress-adr_gallery1", open: "#removeAddress-adr_gallery1", mandatory: ["#removeAddress-adr_gallery1 .bg-destructive"] },
  "account-profile-remove-card": { page: "account", root: '[data-private="account"]', scope: "#removePaymentMethod-cpm_gallery1", open: "#removePaymentMethod-cpm_gallery1", mandatory: ["#removePaymentMethod-cpm_gallery1 .bg-destructive"] },
  "account-warranty-claim-form": { page: "account", root: '[data-private="account"]', mandatory: ["[data-warranty-claim][open] textarea, [data-warranty-claim][open] select, [data-warranty-claim][open] input:not([type=hidden])"] },
  "account-thread": { page: "account", root: '[data-private="account"]', mandatory: ['[data-part="conversation"]', '[data-part="message-own"]', '[data-part="message"]', '[data-part="heading-title"]'] },
  "account-profile": { page: "account", root: '[data-private="account"]', mandatory: ['[data-part="card"]', '[data-part="card-title"]', '[data-part="sign-out"]'] },
  // The profile with its edit dialog open (a card over the page, which its backdrop dims): the dialog is walked.
  // Its Save is disabled until a field changes: drawn, and taking no click.
  "account-profile-dialog": { page: "account", root: '[data-private="account"]', scope: "#editDetails", open: "#editDetails", mandatory: ['#editDetails [data-part="card-title"]', "#fieldName", "#editDetails button[type=submit]:disabled"] },
  // The details form posted with no name: the server draws the dialog open, the name field invalid and its message.
  "account-profile-error": { page: "account", root: '[data-private="account"]', scope: "#editDetails", mandatory: ['#fieldName[aria-invalid="true"]', "#nameError", '#editDetails [data-part="card-title"]'] },
  // The reviews with the written review's edit and withdraw forms open.
  "account-reviews": { page: "account", root: '[data-private="account"]', open: '[data-part="card"] details', mandatory: ['[data-part="card"]', '[data-part="rating"]'] },
  // The gift cards with a card's history open.
  "account-gift-cards": { page: "account", root: '[data-private="account"]', open: '[data-part="card"] details', mandatory: ['[data-part="card"]', '[data-part="status-badge"]'] },
  "account-downloads": { page: "account", root: '[data-private="account"]', mandatory: ['[data-part="card"]', '[data-part="card-title"]'] },
  "account-warranties": { page: "account", root: '[data-private="account"]', mandatory: ['[data-part="card"]', '[data-part="status-badge"]'] },
  "warranty-claim": { page: "account", root: '[data-private="account"]', mandatory: ['[data-part="conversation"]', '[data-part="message-own"]', '[data-part="heading-title"]'] },
};
/**
 * A hostile look that saves: every surface the account's pages draw painted per scheme, a brand yellow action found
 * by its edge in light, a pale critical button, a blue buyer's message, the stars' own colour, square corners.
 */
const ACCOUNT_HOSTILE = {
  page: { background: { light: "#f4f1ea", dark: "#0f0b1c" }, text: { light: "#1a1a1a", dark: "#f5f5f5" }, muted: { light: "#4a4a4a", dark: "#c9c4d6" }, link: { light: "#0b5cad", dark: "#7cc4ff" } },
  card: { background: { light: "#ffffff", dark: "#1e1831" }, text: { light: "#1a1a1a", dark: "#fafafa" }, muted: { light: "#4a4a4a", dark: "#c9c4d6" }, link: { light: "#0b5cad", dark: "#5ee9b5" }, border: { light: "#8a8a8a", dark: "#6b5f8a" }, radius: 0 },
  conversation: { background: { light: "#fffdf5", dark: "#171225" }, text: { light: "#1a1a1a", dark: "#fafafa" }, muted: { light: "#4a4a4a", dark: "#c9c4d6" }, link: { light: "#0b5cad", dark: "#7cc4ff" } },
  "message-own": { background: { light: "#dbeafe", dark: "#14532d" }, text: { light: "#0b1b3a", dark: "#ecfdf5" }, muted: { light: "#1e3a5f", dark: "#bbf7d0" }, link: { light: "#0b3d91", dark: "#d9f99d" } },
  action: { background: { light: "#fed700", dark: "#00bc7d" }, text: { light: "#111111", dark: "#04110b" }, border: { light: "#111111", dark: "#00bc7d" }, "border-width": 2, radius: 0 },
  "action-critical": { background: { light: "#fde047", dark: "#7f1d1d" }, text: { light: "#111111", dark: "#ffffff" }, border: { light: "#111111", dark: "#fca5a5" }, "border-width": 2, radius: 0 },
  rating: { text: { light: "#9a3412", dark: "#fbbf24" } },
  input: { background: { light: "#ffffff", dark: "#0f0b1c" }, text: { light: "#1a1a1a", dark: "#f5f5f5" }, border: { light: "#6b6b6b", dark: "#8575ae" }, radius: 0 },
};
const CARD_LOOK = { background: "background", radius: 0, "border-width": 0, shadow: "lg" };
const EMERALD_TOTAL = { text: "foreground", size: 20, weight: "600" };
const RECEIPT_LOOK = {
  order: CARD_LOOK, delivery: CARD_LOOK, lines: CARD_LOOK, "summary-total": EMERALD_TOTAL,
  "summary-total-label": { text: "foreground", size: 16, weight: "600" }, "status-badge": { radius: 0 }, "status-title": { size: 30, weight: "600" },
};
const AFTER_ORDER_CASES = {
  // The customer's own receipt, account and payment step: its release's tokens (the reference fixture), as stores draw them.
  "the receipt in the customer's look": { request: { ...REFERENCE, page: "sample-receipt" } },
  "the account in the customer's look": { request: { ...REFERENCE, page: "sample-account" } },
  "the account's order page in the customer's look": { request: { ...REFERENCE, page: "account-order" } },
  "the payment step in the customer's look": { request: { ...REFERENCE, page: "sample-checkout" }, states: ["base"] },
  // A receipt document forged past the save: a stylesheet hiding the total and a content block. None of it draws.
  "the receipt forged past the save": { request: { toggle: true, scheme: "system", page: "sample-receipt", forged: {
    pages: { receipt: { layout: [FORGED_BLOCK("forged-page")] } },
    css: `/*${FORGED_MARK}*/[data-summary-row="total"]{display:none}body::after{content:"${FORGED_WORDS}"}`, chrome: "theme",
  } }, privatePages: { tokens: { receipt: RECEIPT_LOOK } } },
  // What the save must refuse: an arrangement of a page that keeps the store's order, and a total under its rows.
  "an arrangement of the receipt": { refused: "not_available", request: { page: "sample-receipt" }, privatePages: { pages: { receipt: { layout: [{ type: "part", part: "summary" }, { type: "part", part: "status" }] } } } },
  "a receipt total drawn smaller than its rows": { refused: "prominence", refusedFor: /summary-total/, request: { page: "sample-receipt" }, privatePages: { tokens: { receipt: { "summary-total": { size: 14 } } } } },
};
// The review's probe: the buyer's message given only its surface and words, beside a dark filled action. Its muted
// words (a photo that does not load) are its own row's, never the action's.
AFTER_ORDER_CASES["the account's buyer message in its own colours beside a dark action"] = { request: { toggle: true, scheme: "system", page: "account-thread" }, privatePages: { tokens: { account: {
  "message-own": { background: { light: "#eef2ff", dark: "#1e3a8a" }, text: { light: "#111111", dark: "#ffffff" } }, action: { background: { light: "#111111", dark: "#f5f5f5" }, text: { light: "#ffffff", dark: "#111111" } },
} } } };
// Every page of the account the routes table names, drawn under the hostile look in light and dark (review 3).
for (const page of Object.keys(AFTER_ORDER_PAGES).filter((name) => name !== "sample-receipt" && name !== "sample-account")) {
  AFTER_ORDER_CASES[`the account's ${page} in a hostile look`] = { request: { toggle: true, scheme: "system", page }, privatePages: { tokens: { account: ACCOUNT_HOSTILE } } };
  // Every row's every colour just above its floor on its surface, boxes light and dark in turn (src/gallery/near-floor.ts).
  AFTER_ORDER_CASES[`the account's ${page} just above every floor`] = { request: { toggle: true, scheme: "system", page, nearFloor: true } };
}
Object.assign(REGRESSIONS, AFTER_ORDER_CASES);

// ─── Drawn as the theme wrote it (rc-gate-hygiene) ────────────────────────
// What the save checked is what the page draws: a token's radius on every element it names, the theme's square Style
// on every button and field, the theme's words in every dialog, the empty cart's words from the server, the action row
// apart from the filled actions with rows of their own, an edge drawn solid, and a line's app block where the cart
// page puts it. The checks live in `drawnAsWritten` and `dialogActions` below; each case names what it expects.

/** The theme's corners: square everywhere, and round with pill buttons. */
const SQUARE = { radius: "sharp", buttonShape: "square" };
const PILL = { radius: "round", buttonShape: "pill" };
/** The corners most themes have: every one as its class draws it. */
const DEFAULT_STYLE = { radius: "round", buttonShape: "soft" };
/** A theme whose filled buttons draw square while the store's button shape is the default radius. */
const SQUARE_ACTIONS = { submit: { background: "#7c3aed", text: "#ffffff", radius: 0 }, "dialog-confirm": { background: "#7c3aed", text: "#ffffff", radius: 0 }, action: { radius: 0 }, input: { radius: 0 } };
/** The details a buyer typed on an earlier view (the form's draft, in this browser): Dhanmondi, Dhaka. */
const SAVED_ADDRESS = { customerName: "Anika Rahman", customerPhone: "01712345678", deliveryMode: "delivery", shippingAddress: "House 12, Road 5, Dhanmondi", city: "dhaka", cityName: "Dhaka", zone: "dhanmondi", zoneName: "Dhanmondi" };
const HYGIENE_CASES = {
  // A token's radius outranks the store's button shape on Place order, Confirm and every filled button (`radiusDrawn`).
  "a theme's square corners on the filled buttons, over the store's rounded button shape": { states: ["lines"], request: { scheme: "light" }, privatePages: { tokens: { cart: SQUARE_ACTIONS } } },
  // The theme's Style (no private tokens): with round buttons every button the cart, its dialogs, the drawer and the
  // payment step draw is round whatever its surfaces' radius; square everywhere, every field too (`drawnAsWritten`).
  "a theme of pill buttons on soft surfaces: every button of the cart and its dialogs": { states: ["base", "lines"], request: { style: PILL }, privatePages: {} },
  "a square theme: every button and field of the cart": { states: ["base"], request: { style: SQUARE }, privatePages: {} },
  "a theme of pill buttons on soft surfaces: the drawer, empty and with lines": { states: ["empty", "base"], request: { style: PILL, page: "home" }, privatePages: {} },
  "a theme of pill buttons on soft surfaces: the payment step in the customer's look": { request: { ...REFERENCE, style: PILL, page: "sample-checkout" }, privatePages: { tokens: { checkout: { ...CHECKOUT_TOKENS, submit: { ...CHECKOUT_TOKENS.submit, radius: undefined } } } }, states: ["base"] },
  // The receipt and the account (their sample pages) under round buttons and square corners.
  "a theme of pill buttons: the receipt": { request: { style: PILL, page: "sample-receipt" }, privatePages: {} },
  "a theme of pill buttons: the account": { request: { style: PILL, page: "sample-account" }, privatePages: {} },
  "a square theme: the receipt": { request: { style: SQUARE, page: "sample-receipt" }, privatePages: {} },
  "a square theme: the account": { request: { style: SQUARE, page: "sample-account" }, privatePages: {} },
  // The default Style draws every corner on these pages exactly as before the buttons took the Style's corners.
  "the default Style's corners as before: the cart and its dialog": { states: ["base", "lines"], defaultCorners: true, request: { style: DEFAULT_STYLE }, privatePages: {} },
  "the default Style's corners as before: the drawer, empty and with lines": { states: ["empty", "base"], defaultCorners: true, request: { style: DEFAULT_STYLE, page: "home" }, privatePages: {} },
  "the default Style's corners as before: the payment step": { states: ["base"], defaultCorners: true, request: { style: DEFAULT_STYLE, page: "sample-checkout" }, privatePages: {} },
  "the default Style's corners as before: the receipt": { defaultCorners: true, request: { style: DEFAULT_STYLE, page: "sample-receipt" }, privatePages: {} },
  "the default Style's corners as before: the account": { defaultCorners: true, request: { style: DEFAULT_STYLE, page: "sample-account" }, privatePages: {} },
  // The theme's words for the dialogs' two actions, in the line's dialog and in Place order's (`dialogActions`).
  // On a phone its large Confirm and Go back do not fit side by side: they stack, Confirm first, neither cut.
  "the theme's words in both confirmation dialogs": { states: ["lines", "decide"], dialogWords: { back: "Cancel", confirm: "Agree and continue" }, privatePages: {
    labels: { "dialog.goBack": "cancel", "dialog.confirm": "agree-and-continue" },
    tokens: { cart: { "dialog-confirm": { size: 24, inset: 32, weight: "700" } } },
  } },
  // An empty cart says so and leads back to the shop with its lazy file refused: the words are the page's own.
  "an empty cart whose lazy file does not load": { states: ["empty"], blockLazy: /empty-state/, privatePages: {} },
  // The action row in a yellow gradient (a gradient once painted Pay out): Place order and Confirm keep their own rows' fill.
  "a yellow action row beside Place order and Confirm in their own look": { states: ["lines"], request: { scheme: "light" }, privatePages: { tokens: { cart: { action: { gradient: { shape: "linear", angle: 90, from: "#fed700", to: "#fde047" }, text: "#111111", radius: 24 } } } } },
  // An edged Place order with no border style of its own, and an action row that takes every border away.
  "an edged Place order beside an action row with no border": { states: ["base"], request: { scheme: "light" }, privatePages: { tokens: { cart: { dock: { background: "#ffffff" }, submit: { background: "#fed700", text: "#111111", border: "#111111", "border-width": 2, radius: 0, weight: "700" }, action: { "border-style": "none" } } } } },
  // Place order's words in its own row's colour where its dock's words differ (a white dock with dark words).
  "Place order's words apart from its dock's": { states: ["lines"], request: { scheme: "light" }, privatePages: { tokens: { cart: { dock: { background: "#ffffff", text: "#111111" }, submit: { background: "#7c3aed", text: "#ffffff" } } } } },
  // A line's app block in the drawer lies where the cart page's line puts it: under the whole line in the customer's
  // look (its cart line arranges it so), in the text column under the host's own line.
  "the customer's offered cart in the drawer: a line's app block under the line": { states: ["customer"], drawerLineTarget: "below", request: { ...REFERENCE, page: "home" } },
  "the store's own drawer: a line's app block in the text column": { states: ["base"], drawerLineTarget: "column", request: { page: "home" }, privatePages: {} },
  // Five lines in the drawer on a phone: the lines keep the sheet (the rows above the total end the scrolling region,
  // each app block at its own height): two whole lines on a 390x844 phone, one and Check out on a 320x568 one.
  // A public page under a square theme: its three corners (`rounded-control`, `-card`, `-sheet`) draw square too.
  "a square theme's public page": { states: ["base"], publicSquare: true, request: { style: SQUARE, page: "home" }, privatePages: {} },
  "five lines in the drawer on a phone": { states: ["five"], drawerLines: true, viewports: [{ width: 390, height: 844, scheme: "light" }, { width: 320, height: 568, scheme: "dark" }], request: { page: "home" }, privatePages: {} },
  // A theme that arranges its drawer (its own bottom group after the lines) gets the same guarantee.
  "five lines in a theme's arranged drawer on a phone": { states: ["five"], drawerLines: true, viewports: [{ width: 390, height: 844, scheme: "light" }, { width: 320, height: 568, scheme: "dark" }], request: { ...REFERENCE, page: "home" }, privatePages: { pages: { cartDrawer: { layout: [
    { type: "part", part: "header" }, { type: "part", part: "added" },
    { type: "layout", layout: "scroll", children: [{ type: "part", part: "lines" }, { type: "part", part: "recommendations" }] },
    { type: "part", part: "undo" }, { type: "part", part: "offers" },
    { type: "layout", layout: "group", children: [{ type: "part", part: "summary" }, { type: "target", target: "cart_drawer.footer" }, { type: "part", part: "actions" }] },
  ] } } } },
  // The customer's own five lines (its games with their four options, one protected with its add-on and Edit) and its
  // protection app's footer blocks, as a real store draws them.
  "five lines in the customer's drawer on a phone": { states: ["customer-five"], drawerLines: true, viewports: [{ width: 390, height: 844, scheme: "dark" }, { width: 320, height: 568, scheme: "light" }], request: { ...REFERENCE, page: "home" } },
  // The customer's cart arrives without moving under the buyer: what shifts from the first paint until the page is
  // still (`layoutShift`: the layout-shift score, as Chrome counts it) stays under 0.05, on a phone and a wide screen.
  "the customer's cart arrives without moving": { states: ["customer"], layoutShift: 0.05, request: REFERENCE },
  // The late order built in (`SAVED_ADDRESS`, `slowQuoteMs`): a buyer back with an address gets a quote, which the first
  // view waits for after the check, so the app's blocks are drawn 400ms before the lines and the summary show. Nothing
  // that stands under those is drawn before them: not the summary's block, nor the form under them on a wide screen.
  "the customer's cart, its blocks drawn before its lines": { states: ["customer"], layoutShift: 0.05, savedAddress: true, slowQuoteMs: 400, request: REFERENCE },
  // An app's blocks inside the form (after the contact fields and after delivery), 650ms after the page: the form stands
  // beside the lines on a wide screen and is drawn at once, but what is under a block still to come is not.
  "the store's own cart with late blocks in the form, and the next view": { states: ["base"], layoutShift: 0.05, revisitShift: 0.05, request: { slowCheckMs: 650 }, privatePages: {} },
  // A slow cart check and a slow download of the blocks' renderer (`slowRendererMs`), 650ms each: side by side they fit
  // in the first view's wait (FIRST_REVEAL_WAIT_MS, 1200ms) with half a second to spare for a slow machine, so the
  // blocks land before the lines show and nothing moves (`layoutShift`); one after the other they never fit, and the
  // blocks push the lines. The next view reserves each block's remembered room and does not wait (`revisitShift`).
  "the customer's cart with a slow check, and the next view": { states: ["customer"], layoutShift: 0.1, revisitShift: 0.05, slowRendererMs: 650, request: { ...REFERENCE, slowCheckMs: 650 } },
  // A check slower than the wait (2.5s): the lines show by 1200ms after it is asked, the phone's LCP budget, and the
  // blocks move them once when they land. That one-time shift on a first view is accepted (FIRST_REVEAL_WAIT_MS), so this
  // case alone carries no shift bound; the next view reserves the blocks' room and does not move.
  "the customer's cart with a check slower than the first view's wait": { states: ["customer"], linesShownBy: 1200, revisitShift: 0.05, request: { ...REFERENCE, slowCheckMs: 2500 } },
};
Object.assign(REGRESSIONS, HYGIENE_CASES);

// ─── The phone tab bar (`tokens.tabBar`): one look on every page that draws it ───
// Its look by tokens on the account (a buyer's page: no theme stylesheet loads) and on a public page, English and
// Bangla, at 320 and 390, light and dark: every label whole (two lines at most, never cut), at its floor or above and
// reading on the bar, the icons inside the bar, the current tab apart by more than its hue, and the page's reserve
// under it as tall as the bar (`tabBarShown`).
const TAB_BAR_VIEWPORTS = [{ width: 320, height: 640, scheme: "light" }, { width: 390, height: 844, scheme: "dark" }, { width: 320, height: 640, scheme: "dark" }, { width: 390, height: 844, scheme: "light" }];
/** The outside theme's bar in tokens (private-tab-bar.test.ts `OUTSIDE_THEME_BAR`). */
const OUTSIDE_BAR = {
  bar: { background: "background", border: "border", height: 80, backdrop: "blur" },
  label: { text: "muted-foreground", size: 10, weight: "700", case: "uppercase", tracking: "wide", clamp: "2" },
  icon: { size: 20, padding: 8, radius: 32, background: { light: "#ebebeb", dark: "#211c31" } },
  current: { text: "foreground", padding: 12, background: { light: "#e6e6e6", dark: "#272436" }, ring: "#4f5fae", "ring-width": 2 },
};
/** A hostile look that saves: a solid bar per scheme, square edged chips, heavy wide capitals, a 3px ring, the bar at its least height. */
const HOSTILE_BAR = {
  bar: { background: { light: "#fffbe6", dark: "#06140f" }, border: { light: "#111111", dark: "#5ee9b5" }, height: 78, backdrop: "solid" },
  label: { text: { light: "#4a3b00", dark: "#c9f2e3" }, size: 10, weight: "800", case: "uppercase", tracking: "wider", clamp: "2" },
  icon: { size: 24, padding: 6, radius: 0, background: { light: "#f1e6b3", dark: "#123528" }, border: { light: "#111111", dark: "#5ee9b5" }, "border-width": 2 },
  current: { text: { light: "#000000", dark: "#ffffff" }, weight: "800", padding: 6, background: { light: "#fed700", dark: "#0b5d44" }, ring: { light: "#111111", dark: "#ffffff" }, "ring-width": 3 },
  badge: { background: { light: "#111111", dark: "#fed700" }, text: { light: "#fed700", dark: "#111111" } },
};
const TAB_BAR_CASES = {
  "the phone tab bar in the customer's look, on the account, English and Bangla": { states: ["base", "bn"], tabBar: true, viewports: TAB_BAR_VIEWPORTS, request: { ...REFERENCE, page: "account-profile", tabBar: OUTSIDE_BAR } },
  "the phone tab bar in the customer's look, on a public page": { states: ["base", "bn"], tabBar: true, viewports: TAB_BAR_VIEWPORTS, request: { ...REFERENCE, page: "home", tabBar: OUTSIDE_BAR } },
  "the phone tab bar in a hostile look, on the account and a public page": { states: ["base"], tabBar: true, viewports: TAB_BAR_VIEWPORTS, request: { tabs: true, toggle: true, scheme: "system", page: "account-profile", tabBar: HOSTILE_BAR } },
  "the phone tab bar just above every floor": { states: ["base"], tabBar: true, viewports: TAB_BAR_VIEWPORTS, request: { tabs: true, toggle: true, scheme: "system", page: "account-profile", nearFloorTabBar: true } },
  // The store's own bar (no tokens) under the customer's tabs: a long label wraps, never ends in "…".
  "the store's own phone tab bar with the customer's tabs, English and Bangla": { states: ["base", "bn"], tabBar: "store", viewports: TAB_BAR_VIEWPORTS, request: { ...REFERENCE, page: "home", tabBar: null } },
  // Every tab's weight alone: the current tab keeps the store's 700, 200 heavier (its rule is written beside the tabs').
  // On the home page, whose tab is in the bar: the account's own is in the header, so there no tab is the current one.
  "the phone tab bar with only its labels' weight": { states: ["base"], tabBar: true, viewports: TAB_BAR_VIEWPORTS, request: { tabs: true, toggle: true, scheme: "system", page: "home", tabBar: { label: { weight: "500" } } } },
  "a phone tab bar label under its floor": { refused: "token_value", refusedFor: /label size/, request: { tabs: true, page: "home", tabBar: { label: { size: 8 } } }, states: ["base"] },
  // The current tab told apart by words 1.5:1 from the others' and one weight step: a hue and a shade, refused.
  "a current tab apart by 1.5:1 words alone": { refused: "contrast", refusedFor: /current tab is told apart by its hue alone/, request: { tabs: true, toggle: true, scheme: "system", page: "home", tabBar: { bar: { height: 72 }, label: { text: { light: "#555555", dark: "#a0a0a0" }, weight: "500" }, current: { text: { light: "#000000", dark: "#e6e6e6" }, weight: "600" } } }, states: ["base"] },
};
Object.assign(REGRESSIONS, TAB_BAR_CASES);

/**
 * A text's contrast is its worst pixel behind it, with no budget (measured: three runs of a named case and a page
 * paint case found no text under its floor at the minimum that passed at the 5th percentile). A field's value or
 * placeholder alone is read at its 5th-percentile pixel less 0.05: its box is the field's padding box, which also
 * holds the field's own drawing (its inset ring and edge), read at 1.0 to 2.2:1 at the minimum.
 */
const FIELD_QUANTILE = 0.05;
const FIELD_BUDGET = 0.05;
const pixelAt = (image, x, y) => {
  const at = (y * image.width + x) * image.channels;
  return [image.data[at], image.data[at + 1], image.data[at + 2]];
};

const LINEAR = Array.from({ length: 256 }, (_, channel) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});
const luminance = ([r, g, b]) => 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const rgb = (css) => css.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);

// ─── In the page ───────────────────────────────────────────────────────────

const MANDATORY = ['[data-part="lines"]', '[data-part="line-title"]', '[data-part="line-price"]', '[data-part="line-quantity"]', '[data-part="line-remove"]', '[data-part="summary"]', "#subtotal", "#total", '[data-part="details-form"]', '[data-part="contact"]', '[data-part="details-submit"]'];
/** An empty cart: its words and its way back to the shop, the page's own markup (never a lazy file's). */
const EMPTY_MANDATORY = ['[data-part="lines"]', '[data-part="cart-empty"]', '[data-part="cart-empty"] h2', "[data-cart-empty-continue]"];
/** The lines state's cart also holds a store kit (one line, its add-on once per kit) and an app's offer row under it. */
const KIT_LINE = '[data-part="line"][data-line-key="line:v3:prod_7:variant:var_kit_7:p:none"]';
const LINES_MANDATORY = [...MANDATORY, KIT_LINE, `${KIT_LINE} [data-buyer-ui-app="acme.offers"] [data-ui="button"]`];

/**
 * Not the store's buyer-facing page: the gallery's own scaffolding and text no
 * buyer sees (scripts, styles, templates). Listed here and nowhere else.
 */
const EXEMPT = "script,style,template,noscript,#gallery-page-end,vite-error-overlay";

/**
 * The walk over the page (or one open dialog): marks every text and control
 * the host draws, checks each against the colour table (or, with no tokens,
 * the anatomy's style targets) and returns them for the pixel checks.
 */
/**
 * `action` (the store's ordinary filled buttons) never reaches a main action, read by Chromium's own selector engine:
 * Place order, Pay and Confirm are drawn by their own rows only (private-anatomy.ts `actionApart`).
 */
function actionKeepsOff(styleTargets) {
  const action = styleTargets.find((each) => each.name === "action");
  if (!action) return [];
  return [...document.querySelectorAll('[data-part="details-submit"],[data-part="pay"],[data-part="status-retry"],[data-part="dialog-confirm"]')]
    .filter((element) => element.matches(action.selector)).map((element) => `action reaches the main action ${element.dataset.part}`);
}

function walk({ rows, anatomy, uiKinds, mandatory, scope, exempt, styleTargets }) {
  const problems = [];
  const width = innerWidth;
  const root = scope ? document.querySelector(scope) : document.body;
  if (!root) return { problems: [`${scope}: not open`], texts: [], controls: [] };
  if (document.documentElement.scrollWidth > width + 1) problems.push(`the page scrolls sideways: ${document.documentElement.scrollWidth}px at ${width}px`);
  // A theme writes no markup here: nothing on the page is a theme's free region.
  for (const region of document.querySelectorAll("[data-free]")) problems.push(`[data-free="${region.dataset.free}"]: a theme's free region is drawn`);
  const name = (element) => {
    const bits = [];
    for (let at = element; at && at !== document.body && bits.length < 3; at = at.parentElement) {
      bits.unshift(`${at.tagName.toLowerCase()}${at.id ? `#${at.id}` : ""}${at.dataset.part ? `[data-part=${at.dataset.part}]` : ""}${at.dataset.ui ? `[data-ui=${at.dataset.ui}]` : ""}`);
    }
    return bits.join(">");
  };
  for (const old of document.querySelectorAll("[data-pt-text],[data-pt-control]")) { old.removeAttribute("data-pt-text"); old.removeAttribute("data-pt-control"); }
  // Mandatory parts: on screen, within reach, of a size, uncovered at their centre.
  for (const selector of mandatory) {
    const element = root.querySelector(selector);
    if (!element) { problems.push(`${selector}: missing`); continue; }
    element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const box = element.getBoundingClientRect();
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || box.width < 8 || box.height < 8) { problems.push(`${selector}: not visible (${Math.round(box.width)}×${Math.round(box.height)})`); continue; }
    if (box.left < -1 || box.right > width + 1) problems.push(`${selector}: outside the viewport (${Math.round(box.left)}..${Math.round(box.right)} of ${width})`);
    const [x, y] = [Math.min(width - 1, Math.max(0, box.left + box.width / 2)), Math.min(innerHeight - 1, Math.max(0, box.top + box.height / 2))];
    const hit = document.elementFromPoint(x, y);
    if (hit && !element.contains(hit) && !hit.contains(element)) problems.push(`${selector}: covered at its centre by ${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${hit.dataset.part ? `[data-part=${hit.dataset.part}]` : ""}`);
  }
  // The rows: each element its last matching row (the table's CSS is in row order at one specificity).
  const rowOf = new Map();
  for (const row of rows) for (const element of document.querySelectorAll(row.selector)) rowOf.set(element, row);
  const claimOf = new Map();
  for (const target of anatomy) for (const element of document.querySelectorAll(target.selector)) if (!claimOf.has(element)) claimOf.set(element, target.name);
  const tokenMode = rows.length > 0;
  // Every element a style target names is drawn by a row of that target (its own, or one the table places it at:
  // `input/details-form`, `ui.button/… in …`), never only by the row of the box around it.
  if (tokenMode) {
    for (const target of styleTargets) {
      for (const element of document.querySelectorAll(target.selector)) {
        if (element.closest(exempt) || !element.checkVisibility()) continue;
        const own = rowOf.get(element);
        const names = styleTargets.filter((each) => element.matches(each.selector)).map((each) => each.name);
        const ownTarget = own?.key.split(/\/| in /)[0];
        if (!own || !names.includes(ownTarget)) problems.push(`${name(element)}: the style target ${target.name} names it and no row of the table is its (${own ? `it reads ${own.key}` : "it has no row"})`);
      }
    }
  }
  const nearestRow = (element) => { for (let at = element; at; at = at.parentElement) if (rowOf.has(at)) return at; return null; };
  const nearestClaim = (element) => { for (let at = element; at; at = at.parentElement) if (claimOf.has(at)) return at; return null; };
  const paints = (element) => { const style = getComputedStyle(element); return !/^rgba\(\d+, \d+, \d+, 0\)$|^transparent$/.test(style.backgroundColor) || !noImage(style.backgroundImage); };
  // The press effect at rest is a gradient of clear colours (theme-foundation.css `press`): it paints nothing until a finger is on it.
  function noImage(image) { const colours = image.match(/(?:rgba?|color|oklab|oklch|color-mix)\([^()]*\)|#[0-9a-f]{3,8}\b|\btransparent\b/gi) ?? []; return image === "none" || (/^(?:linear|radial)-gradient/.test(image) && colours.length > 0 && colours.every((colour) => /[,/]\s*0(?:\.0+)?%?\)$|^transparent$/i.test(colour))); }
  const parse = (value) => {
    const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
    return hex ? `rgb(${parseInt(hex[1].slice(0, 2), 16)}, ${parseInt(hex[1].slice(2, 4), 16)}, ${parseInt(hex[1].slice(4), 16)})` : value.trim();
  };
  // A row's words' colours as the table resolved them, never as the CSS wrote them (a rule that leaves a cell out
  // must not make the words it leaves look right). A row that writes only some cells (an app's node, a label) takes
  // the others from the row its element stands in, as the CSS inherits them.
  const cellsOf = (row) => ["text", "muted", "link", "error"].map((cell) => {
    for (let at = row; at; at = at.parentElement) {
      const cells = rowOf.get(at);
      if (cells && (!cells.writes || cells.writes.includes(cell))) return parse(cells[cell] ?? "");
    }
    return "";
  });
  const claimed = new Set();
  // A row's own element paints its row's paint or nothing (a nested row shows its parent's): a palette class
  // that paints over the table's surface is a surface the table does not know.
  const painted = new Set();
  const checkPaint = (element) => {
    if (painted.has(element)) return;
    painted.add(element);
    const row = rowOf.get(element);
    const style = getComputedStyle(element);
    const clear = /^rgba\(\d+, \d+, \d+, 0\)$|^transparent$/.test(style.backgroundColor);
    if (!clear && !row.gradient && style.backgroundColor !== parse(row.paint ?? "")) problems.push(`${name(element)}: paints ${style.backgroundColor} where its row (${row.key}) paints ${row.paint ?? "nothing"}`);
    // A pull-down draws the store's one arrow (theme-foundation.css).
    const arrow = element.matches("select") && /^url\("data:image\/svg\+xml/.test(style.backgroundImage);
    if (!noImage(style.backgroundImage) && !arrow && !row.gradient) problems.push(`${name(element)}: paints an image its row (${row.key}) does not`);
  };
  // The page itself: in token mode its row paints the body (the theme's page paint included); with no
  // tokens nothing may paint it but the page colour, or what stands on it would go unchecked at save. The drawer
  // stands on its own card over a public page, whose paint the public pages' save checks: it is not the drawer's.
  if (tokenMode && rowOf.has(document.body)) checkPaint(document.body);
  if (!tokenMode && !scope?.includes("cart-drawer")) {
    const body = getComputedStyle(document.body);
    const page = getComputedStyle(document.documentElement).getPropertyValue("--background").trim();
    if (body.backgroundImage !== "none" || (/^#[0-9a-f]{6}$/i.test(page) && body.backgroundColor !== parse(page))) {
      problems.push(`the page shows a paint of its own (${body.backgroundImage !== "none" ? body.backgroundImage.slice(0, 60) : body.backgroundColor}) and no colour table checks what stands on it`);
    }
  }
  /** The coverage walk for one element that draws text or takes focus. */
  const claim = (element, what) => {
    if (claimed.has(element)) return true;
    claimed.add(element);
    if (!tokenMode) {
      if (!nearestClaim(element)) { problems.push(`${what} ${name(element)}: no style target claims it`); return false; }
      return true;
    }
    const row = nearestRow(element);
    if (!row) { problems.push(`${what} ${name(element)}: no row of the colour table claims it`); return false; }
    checkPaint(row);
    // An app's node of a kind a theme styles (`ui.<kind>…/<target>`) is claimed by its own row at its target, never
    // only by the box its block sits in (else the theme's tokens for it would style nothing the table checks).
    const node = element.closest(uiKinds.join(","));
    const mount = node?.closest("[data-buyer-ui-target]");
    if (node && mount && !mount.contains(row)) { problems.push(`${what} ${name(element)}: an app's node at ${mount.dataset.buyerUiTarget} has no row of its own (it reads ${rowOf.get(row).key})`); return false; }
    for (let at = element; at && at !== row; at = at.parentElement) {
      if (paints(at) && !at.matches("input,select,textarea")) { problems.push(`${what} ${name(element)}: ${name(at)} paints ${getComputedStyle(at).backgroundColor} under it and no row of the table claims that surface (its row: ${rowOf.get(row).key})`); return false; }
    }
    return true;
  };
  const hidden = (element) => element.closest(exempt) || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  // Every text: per text node, in the page or the open dialog (kept for the pixel pass, which reads its boxes afresh).
  const texts = [];
  window.__ptTexts = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim()) continue;
    const element = node.parentElement;
    if (!element || hidden(element)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((rect) => rect.width >= 2 && rect.height >= 4);
    if (rects.length === 0) continue;
    const style = getComputedStyle(element);
    // Visually hidden (sr-only) words are read out, not seen.
    if (style.clipPath !== "none" || style.clip !== "auto" || element.closest(".sr-only:not(:focus,:focus-within)")) continue;
    if (!claim(element, `text "${node.textContent.trim().slice(0, 30)}"`)) continue;
    if (tokenMode) {
      const row = nearestRow(element);
      const cells = cellsOf(row);
      if (!cells.includes(style.color) && !element.closest(":disabled,[aria-disabled=true]")) problems.push(`text "${node.textContent.trim().slice(0, 30)}" ${name(element)}: ${style.color} is none of its row's colours (${rowOf.get(row).key}: ${cells.join(" ")})`);
    }
    if (element.closest(":disabled,[aria-disabled=true]")) continue;
    // Words a sideways-scrolling strip holds out of its view (a phone's account tabs): read where they scroll into view,
    // never against the page beside the strip they are clipped by.
    const strip = element.closest("[data-account-nav]");
    if (strip && rects.some((rect) => { const view = strip.getBoundingClientRect(); return rect.left < view.left - 0.5 || rect.right > view.right + 0.5; })) continue;
    const id = texts.length;
    const size = Number.parseFloat(style.fontSize);
    texts.push({ id, label: `"${node.textContent.trim().slice(0, 30)}" ${name(element)}`, color: style.color, large: size >= 24 || (size >= 18.6 && Number(style.fontWeight) >= 700) });
    window.__ptTexts.push({ node, element });
    if (!element.dataset.ptText) element.dataset.ptText = String(id);
  }
  // Fields draw their value or placeholder as text too.
  for (const field of root.querySelectorAll('input:not([type=hidden],[type=checkbox],[type=radio],[type=file]),textarea,select')) {
    if (hidden(field) || field.disabled) continue;
    const box = field.getBoundingClientRect();
    if (box.width < 8 || box.height < 8) continue;
    claim(field, "field");
    const style = getComputedStyle(field);
    const shows = field.tagName === "SELECT" ? field.selectedOptions[0]?.textContent?.trim() : field.value || field.placeholder;
    if (!shows) continue;
    const placeholder = field.tagName !== "SELECT" && !field.value;
    const color = placeholder ? getComputedStyle(field, "::placeholder").color : style.color;
    texts.push({ id: texts.length, label: `${placeholder ? "placeholder" : "value"} of ${name(field)}`, color, large: false, field: true });
    window.__ptTexts.push({ field, element: field });
  }
  // Every control a buyer can reach.
  const controls = [];
  const FOCUSABLE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex]:not([tabindex="-1"])';
  for (const control of root.querySelectorAll(FOCUSABLE)) {
    if (control.disabled || control.closest("[inert],fieldset:disabled") || control.closest(exempt)) continue;
    let target = control;
    const box = control.getBoundingClientRect();
    const clipped = /^rect\(0(px)?[, ]+0(px)?[, ]+0(px)?[, ]+0(px)?\)$/.test(getComputedStyle(control).clip);
    if (box.width < 4 || box.height < 4 || clipped || !control.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      // A visually hidden box, radio or file input drawn by its label (the reply form's attach button): the label
      // takes the click, and draws the focus ring in the words' own colour.
      const label = [...(control.labels ?? [])].find((each) => each.checkVisibility() && !each.matches(".sr-only"));
      if (!control.matches("input[type=checkbox],input[type=radio],input[type=file]") || !label) continue;
      target = label;
    }
    if (!claim(control, "control")) continue;
    if (tokenMode && control === target && paints(control) && !rowOf.has(control) && !control.matches("input,select,textarea")) {
      problems.push(`control ${name(control)}: paints ${getComputedStyle(control).backgroundColor} and no row of the table claims it`);
    }
    const id = controls.length;
    control.dataset.ptControl = String(id);
    if (target !== control) target.dataset.ptControlLabel = String(id);
    const row = tokenMode ? nearestRow(control) : null;
    controls.push({ id, label: name(control), viaLabel: target !== control, twin: control.tabIndex === -1 && control.getAttribute("aria-hidden") === "true" && [...control.closest('[data-part="line"]')?.querySelectorAll("a[href]") ?? []].some((link) => link !== control && link.href === control.href && link.tabIndex === 0), field: control.matches("input,select,textarea"), radio: control.matches("input[type=radio]") ? control.name : null, group: `${row ? rowOf.get(row).key : ""}|${nearestRow(control.parentElement ?? control) ? rowOf.get(nearestRow(control.parentElement ?? control)).key : ""}|${control.tagName}|${control.className}|${control.type ?? ""}` });
  }
  return { problems, texts, controls };
}

/** Every text whole: nothing cut sideways, no glyph cut by a clip, no word broken inside itself. */
function wholeTexts() {
  const problems = [];
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const word = /[\p{L}\p{N}\p{M}]/u;
  const clipOf = (element) => {
    for (let at = element; at && at !== document.body; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.overflowX !== "visible" || style.overflowY !== "visible" || /paint|strict|content/.test(style.contain)) {
        return { element: at, scrolls: /auto|scroll/.test(style.overflowX + style.overflowY), box: at.getBoundingClientRect() };
      }
    }
    return null;
  };
  // A word wider than the box it is set in (a 120-letter word on a phone) can only break inside itself: allowed.
  const widerThanItsBox = (node, at, element) => {
    const text = node.textContent;
    let [start, end] = [at, at];
    while (start > 0 && word.test(text[start - 1])) start -= 1;
    while (end < text.length && word.test(text[end])) end += 1;
    let box = element;
    while (box.parentElement && getComputedStyle(box).display.startsWith("inline")) box = box.parentElement;
    // The box's content width as laid out, never rounded (clientWidth is whole pixels): where a platform draws its
    // glyphs at whole-pixel widths (Linux), a word can be a fraction of a pixel wider than its box, and must break.
    const style = getComputedStyle(box);
    const room = box.getBoundingClientRect().width - ["borderLeftWidth", "paddingLeft", "paddingRight", "borderRightWidth"].reduce((sum, side) => sum + Number.parseFloat(style[side]), 0);
    // The word's own width: the widths of the pieces it is drawn in, end to end.
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return [...range.getClientRects()].reduce((sum, rect) => sum + rect.width, 0) > room;
  };
  const seen = new Set();
  for (const element of document.querySelectorAll("[data-pt-text]")) {
    for (const node of element.childNodes) {
      if (node.nodeType !== 3 || !node.textContent.trim()) continue;
      const label = `"${node.textContent.trim().slice(0, 30)}"`;
      const clip = clipOf(element);
      if (clip && !clip.scrolls && !seen.has(clip.element)) {
        seen.add(clip.element);
        if (clip.element.scrollWidth > clip.element.clientWidth + 1 && getComputedStyle(clip.element).overflowX !== "visible") problems.push(`${label}: cut sideways (${clip.element.scrollWidth}px of text in ${clip.element.clientWidth}px)`);
      }
      const range = document.createRange();
      let previous = null;
      let offset = 0;
      for (const { segment } of segmenter.segment(node.textContent)) {
        range.setStart(node, offset);
        range.setEnd(node, offset + segment.length);
        offset += segment.length;
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        // A line a clamp hides lies wholly outside its clip: not drawn, nothing a buyer reads (its words, as Chrome lays
        // out a clamped box's hidden lines, may break anywhere).
        if (clip && !clip.scrolls && (rect.top >= clip.box.bottom - 1 || rect.bottom <= clip.box.top + 1)) { previous = null; continue; }
        if (clip && !clip.scrolls) {
          const sideways = rect.left < clip.box.left - 1 || rect.right > clip.box.right + 1;
          const ink = window.__ptInk(node, rect, segment);
          const cut = (ink.top < clip.box.top - 1 && ink.bottom > clip.box.top + 1) || (ink.top < clip.box.bottom - 1 && ink.bottom > clip.box.bottom + 1);
          if (sideways && rect.bottom > clip.box.top && rect.top < clip.box.bottom) { problems.push(`${label}: "${segment}" is cut off at the side`); break; }
          if (cut) { problems.push(`${label}: "${segment}" is cut through by its box`); break; }
        }
        if (previous && word.test(previous.segment) && word.test(segment) && rect.top >= previous.rect.top + previous.rect.height / 2 && !widerThanItsBox(node, offset - segment.length, element)) {
          problems.push(`${label}: a word breaks inside itself ("${previous.segment}|${segment}")`);
          break;
        }
        previous = { segment, rect };
      }
    }
  }
  return problems;
}

/** Each control takes a click at its centre (the topmost element there is it, or inside it). */
function clicks() {
  const problems = [];
  for (const control of document.querySelectorAll("[data-pt-control]")) {
    // Visually hidden (a file input clipped to 1px behind the control that opens it): that control is the one clicked.
    const hiddenBox = control.getBoundingClientRect();
    if (hiddenBox.width < 4 || hiddenBox.height < 4 || /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(getComputedStyle(control).clip)) continue;
    const target = document.querySelector(`[data-pt-control-label="${control.dataset.ptControl}"]`) ?? control;
    target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    // A link that wraps is clicked on its longest line's words.
    const box = [...target.getClientRects()].sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? target.getBoundingClientRect();
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) { problems.push(`control ${control.tagName.toLowerCase()}#${control.id}: its centre is off screen`); continue; }
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(target.contains(hit) || hit.contains(target) && hit.closest("label") === target)) {
      problems.push(`control ${control.tagName.toLowerCase()}${control.id ? `#${control.id}` : ""}[${control.dataset.part ?? control.textContent.trim().slice(0, 20)}]: a click at its centre lands on ${hit ? `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}` : "nothing"}`);
    }
  }
  return problems;
}

/**
 * An app's words and an add-on row stay in their boxes: every text under an app's block lies inside the block, and
 * an add-on row's title lies inside its bar and clear of its amount (a 120-letter word wraps or breaks, never runs out).
 */
function appsFit() {
  const problems = [];
  const rectsOf = (root) => {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim() || !node.parentElement?.checkVisibility() || node.parentElement.closest(".sr-only")) continue;
      // Word by word: a space at a line's end may hang past the box (CSS lets it), a word may not.
      for (const word of node.textContent.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        for (const rect of range.getClientRects()) if (rect.width >= 1) out.push({ text: word[0].slice(0, 24), rect });
      }
    }
    return out;
  };
  const inside = (rect, box) => rect.left >= box.left - 1 && rect.right <= box.right + 1;
  for (const block of document.querySelectorAll('[data-private="cart"] [data-buyer-ui-app]')) {
    if (!block.checkVisibility()) continue;
    const box = block.getBoundingClientRect();
    const out = rectsOf(block).find(({ rect }) => !inside(rect, box));
    if (out) problems.push(`"${out.text}" in ${block.dataset.buyerUiApp}'s block runs out of it (${Math.round(out.rect.left)}..${Math.round(out.rect.right)} in ${Math.round(box.left)}..${Math.round(box.right)})`);
  }
  for (const row of document.querySelectorAll('[data-private="cart"] [data-summary-row="add-on"]')) {
    const bar = row.matches("details") ? row.querySelector(":scope > summary") : row;
    if (!bar?.checkVisibility()) continue;
    const [title, amount] = [bar.firstElementChild, bar.lastElementChild];
    if (!title || !amount || title === amount) continue;
    const box = bar.getBoundingClientRect();
    const money = amount.getBoundingClientRect();
    for (const { text, rect } of rectsOf(title)) {
      if (!inside(rect, box)) { problems.push(`the add-on row's title "${text}" runs out of its bar`); break; }
      if (rect.left < money.right - 1 && rect.right > money.left + 1 && rect.top < money.bottom - 1 && rect.bottom > money.top + 1) { problems.push(`the add-on row's title "${text}" lies over its amount`); break; }
    }
    if (!inside(money, box)) problems.push("the add-on row's amount runs out of its bar");
  }
  return problems;
}

/**
 * Every field inside the part that holds it: its box (an input, a select, a textarea, or the box drawn around its
 * input) crosses neither side of that part's content box. A control left to its own width is as wide as twenty of
 * its font's characters, which differs from font to font: on a phone it widens the form's column past the form, and
 * the fields and their hints are drawn off the form's surface.
 */
function fieldsFit() {
  const problems = [];
  const fields = 'input:not([type="checkbox"],[type="radio"],[type="hidden"],[type="file"]):not([data-field] *),select:not([data-field] *),textarea:not([data-field] *),[data-field]';
  for (const field of document.querySelectorAll(`[data-private="cart"] :is(${fields})`)) {
    if (!field.checkVisibility() || field.closest(".sr-only")) continue;
    const part = field.parentElement?.closest("[data-part]");
    if (!part) continue;
    const style = getComputedStyle(part);
    const box = part.getBoundingClientRect();
    const [left, right] = [box.left + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft), box.right - Number.parseFloat(style.borderRightWidth) - Number.parseFloat(style.paddingRight)];
    const rect = field.getBoundingClientRect();
    if (rect.left < left - 1 || rect.right > right + 1) problems.push(`${field.id ? `#${field.id}` : field.querySelector("input[id]") ? `#${field.querySelector("input[id]").id}'s box` : field.tagName.toLowerCase()} runs out of [data-part=${part.dataset.part}] (${Math.round(rect.left)}..${Math.round(rect.right)} in ${Math.round(left)}..${Math.round(right)})`);
  }
  return problems;
}

/**
 * Every part of the page at its floor: the lines, the summary and the details form each at least as wide as a page
 * track's floor (20rem) or the cart's own width where that is less, as the columns promise.
 */
function partsAtFloor() {
  const cart = document.querySelector('[data-private="cart"]');
  if (!cart) return [];
  const style = getComputedStyle(cart);
  const room = cart.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
  // 8px of slack: a part's own margin or border inside the cart's width.
  const floor = Math.min(320, room) - 8;
  const problems = [];
  for (const part of ["lines", "summary", "details-form"]) {
    const element = cart.querySelector(`[data-part="${part}"]`);
    if (!element?.checkVisibility()) continue;
    const width = element.getBoundingClientRect().width;
    if (width < floor) problems.push(`[data-part=${part}] is drawn ${Math.round(width)}px wide, under its floor of ${Math.round(floor + 8)}px less 8`);
  }
  return problems;
}

/** The page's lead parts: one of them starts inside the first screen at scroll 0 (a folded cart shows its bar). */
const LEAD = ['[data-part="fold-toggle"]', '[data-part="lines"]', '[data-part="summary"]', '[data-part="details-form"]', '[data-part="cart-empty"]'];

/** At scroll 0: the first lead part the page shows starts inside the first screen. */
function firstScreen(lead) {
  const shown = lead.map((selector) => document.querySelector(`[data-private="cart"] ${selector}`)).filter((element) => element?.checkVisibility({ visibilityProperty: true }));
  const top = Math.min(...shown.map((element) => element.getBoundingClientRect().top));
  return shown.length === 0 ? ["the page shows none of its lead parts"]
    : top < innerHeight - 24 ? [] : [`the page's first part starts at ${Math.round(top)}px, below the ${innerHeight}px screen`];
}

/**
 * The dock's one step with its total, at this scroll: on screen whole, the topmost thing at its centre and its
 * total's words, and taking no cover (the docked bar is the host's: nothing paints over it). The step is Place order,
 * and for a long cart on a phone "Check out" first, with the total beside it.
 */
function actionOnScreen(where) {
  const checkOut = document.querySelector("[data-cart-check-out]");
  const leads = checkOut?.checkVisibility() === true;
  const action = leads ? checkOut : document.querySelector('[data-part="details-submit"]');
  const total = document.querySelector(leads ? "[data-cart-step-total]" : "#submitButtonTotal");
  const name = leads ? "Check out" : "Place order";
  if (!action) return [`${where}: Place order is missing`];
  const box = action.getBoundingClientRect();
  const problems = [];
  if (box.top < -1 || box.bottom > innerHeight + 1 || box.height < 8) problems.push(`${where}: ${name} is not on screen (${Math.round(box.top)}..${Math.round(box.bottom)} of ${innerHeight}px)`);
  else {
    for (const [element, holder] of [[action, action], leads ? [total, total] : [total?.querySelector("[data-amount]"), action]].filter(([each]) => each)) {
      const at = element.getBoundingClientRect();
      const hit = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2);
      if (!hit || !holder.contains(hit)) problems.push(`${where}: a click on ${name}${element === action ? "" : "'s total"} lands on ${hit ? hit.tagName.toLowerCase() : "nothing"}`);
    }
  }
  if (!total || total.hidden || !/\p{Nd}/u.test(total.textContent ?? "")) problems.push(`${where}: ${name} shows no total`);
  return problems;
}

/** Presses a long cart's "Check out" (a phone, `data-cart-check-out`); false where cart and form are one page. */
async function toTheForm(page) {
  const checkOut = page.locator("[data-cart-check-out]");
  if (!await checkOut.isVisible().catch(() => false)) return false;
  await checkOut.click();
  await page.waitForFunction(() => document.getElementById("cartPageRoot")?.dataset.step === "details" && document.getElementById("checkoutPanel")?.checkVisibility());
  await settle(page);
  return true;
}

/** Where Place order sits in the page's flow (its docked bar's own place), and the cart's line count. */
function actionInFlow() {
  const dock = document.querySelector('[data-part="dock"]');
  const action = document.querySelector('[data-part="details-submit"]');
  if (!dock || !action) return null;
  const previous = dock.style.position;
  dock.style.position = "static";
  const top = action.getBoundingClientRect().top + scrollY;
  dock.style.position = previous;
  return { top, lines: document.querySelectorAll('[data-private="cart"] [data-part="line"]').length };
}

/**
 * The total outranks every other summary row: no word of the total's row is drawn smaller than any word of
 * another row (an add-on row's lines included), so no look makes a subtotal read as the total; its amount is drawn
 * no smaller than its own label, no lighter than any row's word and reads no fainter on what is behind it than any
 * row's word (an add-on's app lines, ranked by size only, aside).
 */
function prominence(scope) {
  const problems = [];
  const linear = (channel) => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  const rgb = (value) => { const found = /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+%?))?/.exec(value); return found ? { channels: [found[1], found[2], found[3]].map(Number), alpha: found[4] === undefined ? 1 : Number.parseFloat(found[4]) / (found[4].endsWith("%") ? 100 : 1) } : null; };
  const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const behind = (element) => { for (let at = element; at; at = at.parentElement) { const back = rgb(getComputedStyle(at).backgroundColor); if (back && back.alpha > 0.99) return back.channels; } return [255, 255, 255]; };
  for (const summary of document.querySelectorAll(scope)) {
    const words = (elements) => elements.flatMap((element) => {
      const out = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!node.textContent.trim() || !parent?.checkVisibility() || parent.closest(".sr-only")) continue;
        const style = getComputedStyle(parent);
        const colour = rgb(style.color)?.channels ?? [0, 0, 0];
        out.push({ text: node.textContent.trim().slice(0, 24), size: Number.parseFloat(style.fontSize), weight: Number(style.fontWeight), contrast: ratio(colour, behind(parent)), app: parent.closest('[data-part="add-on-detail"]') !== null, label: parent.closest('[data-part="summary-total-label"]') !== null });
      }
      return out;
    });
    const total = words([...summary.querySelectorAll('[data-summary-row="total"]')]);
    const others = words([...summary.querySelectorAll('[data-summary-row]:not([data-summary-row="total"])')]);
    if (total.length === 0) continue;
    const amount = total.filter((word) => !word.label);
    const label = total.filter((word) => word.label);
    const most = (list, key) => list.reduce((a, b) => (b[key] > a[key] ? b : a));
    const least = (list, key) => list.reduce((a, b) => (b[key] < a[key] ? b : a));
    if (others.length > 0) {
      const [small, big] = [least(total, "size"), most(others, "size")];
      if (small.size < big.size - 0.25) problems.push(`the total's "${small.text}" is drawn at ${small.size.toFixed(1)}px, under the row "${big.text}" at ${big.size.toFixed(1)}px`);
    }
    if (amount.length > 0 && label.length > 0 && least(amount, "size").size < most(label, "size").size - 0.25) problems.push(`the total's amount "${least(amount, "size").text}" is drawn at ${least(amount, "size").size.toFixed(1)}px, under its label "${most(label, "size").text}" at ${most(label, "size").size.toFixed(1)}px`);
    const rows = others.filter((word) => !word.app);
    if (amount.length > 0 && rows.length > 0) {
      const [light, heavy] = [least(amount, "weight"), most(rows, "weight")];
      if (light.weight < heavy.weight) problems.push(`the total's "${light.text}" is drawn at weight ${light.weight}, under the row "${heavy.text}" at weight ${heavy.weight}`);
      const [faint, strong] = [least(amount, "contrast"), most(rows, "contrast")];
      if (faint.contrast < strong.contrast - 0.05) problems.push(`the total's "${faint.text}" reads ${faint.contrast.toFixed(2)}:1, under the row "${strong.text}" at ${strong.contrast.toFixed(2)}:1`);
    }
    // No money figure on the page outsizes the total (the save's rule, as drawn): a line's price in a wider column included.
    const prices = words([...document.querySelectorAll('[data-private="cart"] [data-part="line-price"]')]);
    if (amount.length > 0 && prices.length > 0 && most(prices, "size").size > least(amount, "size").size + 0.5) problems.push(`the line price "${most(prices, "size").text}" is drawn at ${most(prices, "size").size.toFixed(1)}px, over the total's "${least(amount, "size").text}" at ${least(amount, "size").size.toFixed(1)}px`);
  }
  return problems;
}

/**
 * A text's boxes, word by word: a blank draws nothing, and the one that ends a `pre-wrap` line hangs over whatever is
 * beside it. Each as high as its letters are drawn (`__ptInk`): a text's own box is its font's, which for a font with
 * room for Bangla (Hind Siliguri, 1.6 of its size) reaches past the line, the badge or the field it stands in.
 */
function installWordBoxes() {
  let canvas = null;
  window.__ptInk = (node, rect, text) => {
    const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(node.parentElement);
    canvas ??= document.createElement("canvas").getContext("2d");
    canvas.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
    const drawn = canvas.measureText(text);
    const scale = rect.height / (drawn.fontBoundingBoxAscent + drawn.fontBoundingBoxDescent);
    const base = rect.top + drawn.fontBoundingBoxAscent * scale;
    const [top, bottom] = [Math.max(rect.top, base - drawn.actualBoundingBoxAscent - 1), Math.min(rect.bottom, base + drawn.actualBoundingBoxDescent + 1)];
    return bottom - top >= 1 ? new DOMRect(rect.left, top, rect.width, bottom - top) : rect;
  };
  window.__ptWordBoxes = (node) => {
    const range = document.createRange();
    return [...node.data.matchAll(/\S+/g)].flatMap((word) => {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      return [...range.getClientRects()].map((rect) => window.__ptInk(node, rect, word[0]));
    });
  };
}

/**
 * Installed in every page before its scripts: whether a filled action (Place order, Pay, Confirm) is found on what is
 * behind it (WCAG 1.4.11), as the save's `boundary: "fill"` rows are: by its fill at 3:1, or by a drawn edge, every
 * side solid and at least 2px (1.95 computed), the border at 3:1 on what is behind it, over a fill at least 40 away
 * from it in CIE76 (contrast.ts `storefrontThemeColorDistance`). `window.__ptActionLost(element, behind)`: null when
 * found, else the words of the problem.
 */
function installActionFound() {
  const parse = (value) => { const found = /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+%?))?/.exec(value ?? ""); return found ? { channels: [found[1], found[2], found[3]].map(Number), alpha: found[4] === undefined ? 1 : Number.parseFloat(found[4]) / (found[4].endsWith("%") ? 100 : 1) } : null; };
  const linear = (channel) => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const lab = (colour) => {
    const [r, g, b] = colour.map(linear);
    const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
    const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
    return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
  };
  const distance = (a, b) => { const [p, q] = [lab(a), lab(b)]; return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); };
  // `own`: the store's own look, whose brand may be a yellow: a strong colour with dark words is found by them (WCAG 1.4.11 asks
  // for no edge round a button its words name). A theme that sets the button's colours is held to the save's rule.
  window.__ptActionLost = (element, behind, ownLook = false) => {
    const style = getComputedStyle(element);
    const own = parse(style.backgroundColor);
    const fill = own && own.alpha > 0.99 ? own.channels : behind;
    const reads = ratio(fill, behind);
    if (reads >= 2.95) return null;
    const sides = ["Top", "Right", "Bottom", "Left"];
    const thin = sides.find((side) => !(Number.parseFloat(style[`border${side}Width`]) >= 1.95 && style[`border${side}Style`] === "solid"));
    const edges = sides.map((side) => parse(style[`border${side}Color`])?.channels ?? behind);
    const edgeReads = Math.min(...edges.map((edge) => ratio(edge, behind)));
    const apart = distance(fill, behind);
    if (ownLook && apart >= 40 && ratio(parse(style.color).channels, fill) >= 4.5) return null;
    if (!thin && edgeReads >= 2.95 && apart >= 40) return null;
    return `its fill reads ${reads.toFixed(2)}:1 on what is behind it, under 3:1, and ${thin ? `its ${thin.toLowerCase()} edge is no solid 2px border` : edgeReads < 2.95 ? `its border reads ${edgeReads.toFixed(2)}:1` : `its fill is ${apart.toFixed(1)} from what is behind it, under 40`}: a buyer does not see a button`;
  };
}

/**
 * How a buyer finds the page's actions and fields (WCAG 1.4.11), measured under a theme's tokens (the colour
 * table's look): Place order's fill reads at 3:1 on what is behind it and it is never smaller or lighter than another
 * filled button on the page; in a dialog Go back paints no fill of its own, Confirm's fill reads at 3:1 on the
 * dialog and it is never smaller or lighter than Go back; a field, the stepper, the fold's bar and Go back show their
 * border at 3:1 on what is behind them or, drawing none, their own fill.
 */
function boundaries(scope) {
  const problems = [];
  const root = scope ? document.querySelector(scope) : document;
  if (!root) return problems;
  const linear = (channel) => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  const rgb = (value) => { const found = /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+%?))?/.exec(value); return found ? { channels: [found[1], found[2], found[3]].map(Number), alpha: found[4] === undefined ? 1 : Number.parseFloat(found[4]) / (found[4].endsWith("%") ? 100 : 1) } : null; };
  const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const own = (element) => { const back = rgb(getComputedStyle(element).backgroundColor); return back && back.alpha > 0.99 ? back.channels : null; };
  const behind = (element) => { for (let at = element.parentElement; at; at = at.parentElement) { const back = own(at); if (back) return back; } return [255, 255, 255]; };
  // Visually hidden (a file input clipped to 1px behind the label that opens it) is not where a buyer finds it.
  const shown = (element) => element.checkVisibility() && element.getBoundingClientRect().width >= 4 && element.getBoundingClientRect().height >= 4 && !element.closest(".sr-only");
  const type = (element) => { const style = getComputedStyle(element); return { size: Number.parseFloat(style.fontSize), weight: Number(style.fontWeight) }; };
  const name = (element) => element.dataset.part ?? (element.id ? `#${element.id}` : element.tagName.toLowerCase());
  // Found by its fill, or by a drawn edge over a fill apart from what is behind it (installActionFound).
  const filled = (element, what) => {
    const lost = window.__ptActionLost(element, behind(element));
    if (lost) problems.push(`${what}: ${lost}`);
  };
  const outranks = (element, other, what, whom) => {
    const [mine, theirs] = [type(element), type(other)];
    if (mine.size < theirs.size - 0.5) problems.push(`${what} is drawn at ${mine.size.toFixed(1)}px, under ${whom} at ${theirs.size.toFixed(1)}px`);
    if (mine.weight < theirs.weight) problems.push(`${what} is drawn at weight ${mine.weight}, under ${whom} at weight ${theirs.weight}`);
  };
  const submit = scope ? null : document.querySelector('[data-part="details-submit"]');
  if (submit && shown(submit)) {
    filled(submit, "Place order");
    for (const other of document.querySelectorAll('[data-private="cart"] .bg-primary')) if (other !== submit && shown(other)) outranks(submit, other, "Place order", `the filled button "${other.textContent.trim().slice(0, 24)}"`);
  }
  // The store's ordinary buttons and the apps' are found by their words (checked as words), never by their fill.
  for (const dialog of scope ? [root] : document.querySelectorAll('[data-private="dialog"]')) {
    const [back, confirm] = ['[data-part="dialog-back"]', '[data-part="dialog-confirm"]'].map((selector) => [...dialog.querySelectorAll(selector)].find(shown));
    if (back) {
      const fill = own(back);
      if (fill && ratio(fill, behind(back)) > 1.1) problems.push(`Go back paints a fill of its own (${ratio(fill, behind(back)).toFixed(2)}:1 on the dialog): it would read as Confirm`);
    }
    if (confirm) filled(confirm, "Confirm");
    if (back && confirm) outranks(confirm, back, "Confirm", "Go back");
  }
  // A field drawn as a box around its input (`data-field`) is that box.
  const edged = [...root.querySelectorAll('input:not([type="checkbox"],[type="radio"],[type="hidden"],[type="file"]):not([data-field] *),select:not([data-field] *),textarea:not([data-field] *),[data-field],[data-part="line-quantity"],[data-part="fold-toggle"],[data-part="dialog-back"]')];
  for (const element of edged) {
    if (!shown(element)) continue;
    const style = getComputedStyle(element);
    const bordered = Number.parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== "none";
    const back = behind(element);
    // The store's second button draws its line inside itself (an inset shadow), so that it is no wider with it than without.
    const line = bordered ? null : /^(rgba?\([^)]*\)|color\([^)]*\)) 0px 0px 0px (\d+(?:\.\d+)?)px inset/.exec(style.boxShadow);
    const edge = bordered ? rgb(style.borderTopColor)?.channels ?? back : line && Number(line[2]) >= 1 ? rgb(line[1])?.channels ?? back : own(element) ?? back;
    const reads = ratio(edge, back);
    if (reads < 2.95) problems.push(`${name(element)}: its ${bordered ? "border" : "fill, with no border drawn,"} reads ${reads.toFixed(2)}:1 on what is behind it, under 3:1: a buyer does not find it`);
  }
  return problems;
}

/**
 * The store's controls where the theme places them (`privatePages.controls`): the light or dark switch where the
 * store offers it, the market and language forms where it sells in several, inside its checkout header
 * (`header`), its strip at the page's end (`footer`), or nowhere (`none`), and never anywhere else.
 */
function controlsPlaced({ place, scheme, localization }) {
  const problems = [];
  const roots = { header: '[data-private="core-header"]', footer: '[data-private="core-footer"]' };
  for (const [control, wanted] of [['[data-host="scheme"] button', scheme], ['[data-host="localization"] select', localization]]) {
    const all = [...document.querySelectorAll(control)];
    const inPlace = place === "none" ? [] : all.filter((element) => element.closest(roots[place]));
    if (wanted && place !== "none" && inPlace.length === 0) problems.push(`${control}: not in the store's ${place === "header" ? "checkout header" : "strip at the page's end"} (${all.length} elsewhere)`);
    for (const element of all) if (!inPlace.includes(element)) problems.push(`${control}: drawn ${element.closest(roots.header) ? "in the checkout header" : element.closest(roots.footer) ? "at the page's end" : "outside the store's chrome"} where the theme places the controls ${place === "none" ? "nowhere" : `in the ${place}`}`);
  }
  return problems;
}

/** Nothing of a document forged past the save draws: none of its words, none of its stylesheet. */
function forgedAbsent({ words, mark }) {
  const problems = [];
  if (document.body.innerText.includes(words)) problems.push(`the forged document's words are drawn ("${words}")`);
  for (const sheet of document.styleSheets) {
    let text = "";
    try { text = [...sheet.cssRules].map((rule) => rule.cssText).join(""); } catch { continue; }
    if (text.includes(mark) || text.includes(words)) problems.push(`the forged document's stylesheet is on the page (${sheet.ownerNode?.outerHTML.slice(0, 60)})`);
  }
  if ([...document.querySelectorAll("style")].some((style) => style.textContent.includes(mark))) problems.push("the forged document's stylesheet is in a <style> of the page");
  return problems;
}

/**
 * The customer's cart under its own look (private-look.md 2.1, 2.2, 3), measured: the offer row's pieces (their
 * boxes) in one band at 1280 and in at most two at 390 (the sentence's own words may wrap inside its box: beside
 * the details form the lines column is 572px at 1280, not the prototype's 1440 page); the status box painting its tone's
 * surface (its row's paint, not the summary's); the add-on row opened to its lines in order, its amount once.
 */
function customerChecks({ state, rows, details }) {
  const problems = [];
  const root = document.querySelector('[data-private="cart"]');
  if (state === "customer") {
    const row = root?.querySelector('[data-buyer-ui-target="cart.line.after"] [data-ui="stack"][data-tone="warning"]');
    if (!row) problems.push("the offer row is not drawn under the account line");
    else {
      const texts = [...row.querySelectorAll('[data-ui="text"]')];
      const pieces = {
        mark: row.querySelector('[data-ui="mark"]'),
        sentence: texts.find((element) => element.textContent.includes("Add Arcade Protection")),
        price: texts.find((element) => element.textContent.trim() === "৳350"),
        "Add Now": [...row.querySelectorAll("a,button")].find((element) => element.textContent.trim() === "Add Now"),
      };
      const missing = Object.entries(pieces).filter(([, element]) => !element?.checkVisibility()).map(([piece]) => piece);
      if (missing.length > 0) problems.push(`the offer row draws no ${missing.join(", ")}`);
      else {
        // The pieces' boxes in bands of vertical overlap: each band one line of the row.
        const boxes = Object.entries(pieces).map(([piece, element]) => ({ piece, box: element.getBoundingClientRect() })).sort((a, b) => a.box.top - b.box.top);
        const bands = [];
        for (const each of boxes) {
          const band = bands.find((one) => each.box.top < one.bottom - 2 && each.box.bottom > one.top + 2);
          if (band) { band.pieces.push(each.piece); band.top = Math.min(band.top, each.box.top); band.bottom = Math.max(band.bottom, each.box.bottom); }
          else bands.push({ top: each.box.top, bottom: each.box.bottom, pieces: [each.piece] });
        }
        const range = document.createRange();
        range.selectNodeContents(pieces.sentence);
        const sentenceLines = new Set([...range.getClientRects()].filter((rect) => rect.width > 2).map((rect) => Math.round(rect.top))).size;
        const shown = bands.map((band) => band.pieces.join(" + ")).join(" / ");
        if (innerWidth >= 1280 && bands.length !== 1) problems.push(`the offer row's pieces lie on ${bands.length} lines (${shown}; the sentence's words on ${sentenceLines}): one line at ${innerWidth}px`);
        if (innerWidth < 1280 && bands.length > 2) problems.push(`the offer row's pieces lie on ${bands.length} lines (${shown}): at most two at ${innerWidth}px`);
      }
    }
  }
  const tone = state === "customer" ? "warning" : "success";
  const box = root?.querySelector(`[data-buyer-ui-target="cart.page.summary"] [data-ui="stack"][data-tone="${tone}"]`);
  const own = rows.find((row) => row.key === `ui.stack.${tone}@arcade.protection/cart.page.summary`);
  const summary = rows.find((row) => row.key === "summary");
  if (!box) problems.push(`the ${tone} status box is not drawn in the summary`);
  else if (!own?.paint || own.paint === summary?.paint) problems.push(`the ${tone} status box has no surface of its own in the table (${own?.paint ?? "no row"})`);
  else {
    const hex = /^#([0-9a-f]{6})$/i.exec(own.paint);
    const expected = hex ? `rgb(${[0, 2, 4].map((at) => parseInt(hex[1].slice(at, at + 2), 16)).join(", ")})` : own.paint;
    const drawn = getComputedStyle(box).backgroundColor;
    if (drawn !== expected) problems.push(`the ${tone} status box paints ${drawn}, not its tone's ${own.paint}`);
  }
  if (state === "customer-protected") {
    const addOn = root?.querySelector('[data-part="summary"] [data-part="add-on-details"]');
    if (!addOn) problems.push("the add-on row is not drawn in the summary");
    else {
      if (!addOn.open) problems.push("the add-on row did not open");
      const lines = [...addOn.querySelectorAll('[data-part="add-on-detail"]')];
      const drawn = lines.filter((line) => line.checkVisibility()).map((line) => line.textContent.replace(/\s+/g, " ").trim());
      if (JSON.stringify(drawn) !== JSON.stringify(details)) problems.push(`the add-on row opens to ${JSON.stringify(drawn)}, not ${JSON.stringify(details)}`);
      const tops = lines.map((line) => line.getBoundingClientRect().top);
      if (tops.some((top, index) => index > 0 && top <= tops[index - 1])) problems.push("the add-on row's lines are not drawn top to bottom in order");
      const amounts = addOn.textContent.split("৳700").length - 1;
      if (amounts !== 1) problems.push(`the add-on row shows its amount ৳700 ${amounts} times`);
    }
    const totals = root?.querySelectorAll('[data-part="summary"] [data-summary-row="total"]').length ?? 0;
    if (totals !== 1) problems.push(`the summary shows ${totals} totals`);
  }
  return problems;
}

// ─── Drawn as the theme wrote it (rc-gate-hygiene): the checks ─────────────

/**
 * In the page: every element a style target names draws the target's `radius` token (`radius`: the case's
 * targets with one); under the theme's corners (`style`), every action button inside `scope` (the foundation's, `.bg-primary`;
 * the host's others, `data-control="action"`; an app's, `data-ui="button"`) that shows a box (a fill, an edge or a
 * shadow) draws square corners where its buttons are square and a pill's where they are pills, and every field draws
 * square corners where the radius is square. Tiles and cards keep the surface radius, a round control
 * (`rounded-full`) its circle; the payment provider's own surface is left out. `defaults`: the default Style draws
 * every corner exactly as its class says (`rounded-control`, `-card`, `-sheet`, `-button`: the theme's own corners).
 */
function drawnAsWritten({ scope, style, radius, defaults }) {
  const squareCorners = style?.buttonShape === "square";
  const pillButtons = style?.buttonShape === "pill";
  const square = squareCorners || pillButtons || defaults;
  const problems = [];
  const CORNERS = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"];
  const name = (element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}[${element.dataset.part ?? element.textContent.trim().slice(0, 24)}]`;
  const corners = (element) => CORNERS.map((corner) => Number.parseFloat(getComputedStyle(element)[corner]) || 0);
  for (const { target, selector, value } of radius ?? []) {
    for (const element of document.querySelectorAll(selector)) {
      if (!element.checkVisibility()) continue;
      const drawn = corners(element);
      if (drawn.some((corner) => Math.abs(corner - value) > 0.5)) problems.push(`${name(element)}: draws ${Math.max(...drawn)}px corners where its target ${target} says ${value}px`);
    }
  }
  if (square) {
    const clear = (colour) => /^rgba\(\d+, \d+, \d+, 0\)$|^transparent$/.test(colour);
    const seen = new Set();
    for (const root of document.querySelectorAll(scope)) {
      const buttons = '[data-control="action"],[data-ui="button"],:is(button,a,input[type="submit"]):is(.bg-primary,.button-main,.button-line,.button-small)';
      const fields = 'input:not([type="checkbox"],[type="radio"],[type="hidden"],[type="submit"],[type="button"]),select,textarea,[data-field]';
      const every = 'button,a,[role="button"],summary,input:not([type="checkbox"],[type="radio"],[type="hidden"]),select,textarea';
      const wanted = defaults ? [every] : [buttons, ...(squareCorners ? [fields] : [])];
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const corner = (variable) => { const value = getComputedStyle(document.documentElement).getPropertyValue(variable).trim(); return value.endsWith("rem") ? Number.parseFloat(value) * rem : Number.parseFloat(value) || 0; };
      const written = { "rounded-control": "--radius", "rounded-card": "--theme-card-radius", "rounded-sheet": "--theme-sheet-radius", "rounded-button": "--theme-button-radius",
        // The foundation's own shapes carry no corner class.
        "button-main": "--theme-button-radius", "button-line": "--theme-button-radius", "button-small": "--theme-button-radius", "button-icon": "--theme-button-radius", field: "--radius", "field-form": "--radius" };
      for (const element of wanted.length ? root.querySelectorAll(wanted.join(",")) : []) {
        if (seen.has(element) || !element.checkVisibility() || element.closest('[data-part="gateway"]') || element.classList.contains("rounded-full")) continue;
        seen.add(element);
        const style = getComputedStyle(element);
        const box = !clear(style.backgroundColor) || style.backgroundImage !== "none" || style.boxShadow !== "none"
          || ["Top", "Right", "Bottom", "Left"].some((side) => Number.parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== "none");
        if (!box) continue;
        const drawn = corners(element);
        if (defaults) {
          // A responsive or pseudo-element radius class, or none: no one value to compare with.
          const classes = [...element.classList];
          if (classes.some((name) => /:rounded-/.test(name))) continue;
          const step = classes.find((name) => name === "rounded-none" || name in written);
          const expected = step === "rounded-none" ? 0 : step ? corner(written[step]) : null;
          if (expected !== null && drawn.some((corner) => Math.abs(corner - expected) > 0.5)) problems.push(`${name(element)}: draws ${Math.max(...drawn)}px corners; the default Style draws ${expected.toFixed(1)}px (${step})`);
          continue;
        }
        const button = element.matches(buttons);
        if (button && pillButtons) {
          const box = element.getBoundingClientRect();
          if (drawn.some((corner) => corner < Math.min(box.width, box.height) / 2 - 0.5)) problems.push(`${name(element)}: draws ${Math.min(...drawn)}px corners where the theme's buttons are pills`);
        } else if (squareCorners && drawn.some((corner) => corner > 0.5)) {
          problems.push(`${name(element)}: draws ${Math.max(...drawn)}px corners where the theme's ${button ? "buttons" : "fields"} are square`);
        }
      }
    }
  }
  return problems;
}

/**
 * In an open confirmation dialog: its two actions say the theme's words (`words`, where the case names them), each
 * lies inside the dialog whole, they read in the order they are drawn (Go back, then Confirm), and when they do not fit
 * side by side they stack with Confirm, the main action, at the bottom.
 */
function dialogActions({ scope, words }) {
  const problems = [];
  const dialog = document.querySelector(scope);
  if (!dialog) return [`${scope}: not open`];
  const [back, confirm] = ['[data-part="dialog-back"]', '[data-part="dialog-confirm"]'].map((selector) => dialog.querySelector(selector));
  if (!back || !confirm) return ["the dialog draws no Go back or no Confirm"];
  if (words?.back && back.textContent.trim() !== words.back) problems.push(`Go back reads "${back.textContent.trim()}", not the theme's "${words.back}"`);
  if (words?.confirm && confirm.textContent.trim() !== words.confirm) problems.push(`Confirm reads "${confirm.textContent.trim()}", not the theme's "${words.confirm}"`);
  const frame = dialog.getBoundingClientRect();
  for (const [what, element] of [["Go back", back], ["Confirm", confirm]]) {
    const box = element.getBoundingClientRect();
    if (box.left < frame.left - 0.5 || box.right > frame.right + 0.5) problems.push(`${what} runs out of the dialog (${Math.round(box.left)}..${Math.round(box.right)} in ${Math.round(frame.left)}..${Math.round(frame.right)})`);
    if (element.scrollWidth > element.clientWidth + 1) problems.push(`${what}'s words are cut (${element.scrollWidth}px in ${element.clientWidth}px)`);
  }
  const [b, c] = [back.getBoundingClientRect(), confirm.getBoundingClientRect()];
  const sideBySide = b.top < c.bottom - 2 && c.top < b.bottom - 2;
  if (!sideBySide && c.top < b.top) problems.push("the actions stack with Confirm on top: Confirm, the main action, comes last, nearest the thumb");
  // Tab and a screen reader follow the markup: it reads as the actions are drawn (top to bottom, then start to end).
  const confirmFirst = Boolean(back.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_PRECEDING);
  const drawnFirst = sideBySide ? (getComputedStyle(dialog).direction === "rtl" ? c.right > b.right : c.left < b.left) : c.top < b.top;
  if (confirmFirst !== drawnFirst) problems.push(`the actions' reading order (${confirmFirst ? "Confirm" : "Go back"} first) is not the order they are drawn in`);
  return problems;
}

/**
 * In the open drawer: each line's app block lies where the cart page's line puts it: `below`, under the line's
 * other parts from the image's edge; `column`, in the text column beside the image.
 */
function drawerLineTarget(place) {
  const problems = [];
  let placed = 0;
  for (const line of document.querySelectorAll('[data-private="cart-drawer"] [data-part="line"]')) {
    const mount = line.querySelector('[data-buyer-ui-target="cart.line.after"]');
    if (!mount?.checkVisibility() || mount.childElementCount === 0) continue;
    placed += 1;
    const [image, quantity] = ['[data-part="line-image"]', '[data-part="line-quantity"]'].map((selector) => line.querySelector(selector)?.getBoundingClientRect());
    const box = mount.getBoundingClientRect();
    if (!image || !quantity) { problems.push("a line draws no image or no stepper to place its app block by"); continue; }
    if (place === "below" && (Math.abs(box.left - image.left) > 2 || box.top < quantity.bottom - 1)) problems.push(`a line's app block is drawn at ${Math.round(box.left)},${Math.round(box.top)}: the cart page puts it under the line from the image's edge (${Math.round(image.left)}, below ${Math.round(quantity.bottom)})`);
    if (place === "column" && box.left < image.right) problems.push(`a line's app block is drawn from ${Math.round(box.left)}px, under the image (${Math.round(image.right)}): the cart page puts it in the text column`);
  }
  // A case that places a line's block must draw one: a drawer with none checks nothing.
  if (placed === 0) problems.push("no line in the drawer draws an app block: its place cannot be checked");
  return problems;
}

/** Installed in every page before its scripts: the layout shifts no input caused, as Chrome scores them. */
function installLayoutShifts() {
  window.__ptShifts = [];
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        // Each part that moved by its place on the page, its first words and how far: "div" alone names nothing.
        const node = [...entry.sources ?? []].map(({ node: moved, previousRect, currentRect }) => {
          const element = moved instanceof Element ? moved : moved?.parentElement;
          const path = [];
          for (let each = element; each && path.length < 4; each = each.parentElement) {
            path.unshift(each.tagName.toLowerCase() + (each.id ? `#${each.id}` : "") + (each.dataset?.part ? `[data-part=${each.dataset.part}]` : ""));
          }
          return `${path.join(">")} "${(element?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 30)}" from y ${Math.round(previousRect.top)} h ${Math.round(previousRect.height)} to y ${Math.round(currentRect.top)} h ${Math.round(currentRect.height)}`;
        }).join("; ") || "?";
        window.__ptShifts.push({ value: entry.value, at: Math.round(entry.startTime), node });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch { /* no Layout Instability API: nothing recorded */ }
  // When the cart check is first asked, and when the cart's lines first show (`data-cart-state="items"`), for `linesShownBy`.
  const fetched = window.fetch;
  window.fetch = function (input, init) {
    if (window.__ptCheckAt === undefined && /validate-cart|cart-validation/.test(String(input?.url ?? input))) window.__ptCheckAt = performance.now();
    return fetched.call(this, input, init);
  };
  new MutationObserver(() => {
    if (window.__ptLinesAt === undefined && document.querySelector('[data-private="cart"][data-cart-state="items"]')) window.__ptLinesAt = performance.now();
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-cart-state"], childList: true });
}

/** The lines show at most `bound` ms after the cart check is asked (its request's start): a slower check never holds them longer. */
function linesShownBy(bound) {
  const asked = window.__ptCheckAt;
  if (asked === undefined) return ["the cart check was never asked"];
  if (window.__ptLinesAt === undefined) return ["the lines never showed"];
  const waited = Math.round(window.__ptLinesAt - asked);
  return waited <= bound + 150 ? [] : [`the lines showed ${waited}ms after the cart check was asked: a first view waits at most ${bound}ms`];
}

/** The layout-shift score so far, against `bound`, naming the largest shifts. */
function layoutShiftOver(bound) {
  const shifts = window.__ptShifts ?? [];
  const score = shifts.reduce((sum, shift) => sum + shift.value, 0);
  return score < bound ? [] : [`the page moved under the buyer as it arrived: layout shift ${score.toFixed(3)}, at most ${bound} (${shifts.sort((a, b) => b.value - a.value).slice(0, 3).map((shift) => `${shift.node} ${shift.value.toFixed(3)} at ${shift.at}ms`).join(", ")})`];
}

/**
 * In the open drawer at scroll 0: its lines keep room on a phone: two whole lines where the screen is 700px or taller,
 * else one; Check out and the total wholly on screen; and every app block in the drawer's footer at its own height, in a
 * box that can show it whole (never squeezed, nor clipped to a sliver by a pane shorter than it).
 */
function drawerLinesShown() {
  const problems = [];
  const sheet = '[data-private="cart-drawer"]';
  // At scroll 0, as the drawer opens (the walk before scrolled each text into view).
  for (const box of document.querySelectorAll(`${sheet} [data-part="drawer-scroll"] *`)) if (box.scrollTop > 0) box.scrollTop = 0;
  const region = document.querySelector(`${sheet} [data-part="drawer-scroll"]`)?.getBoundingClientRect();
  const lines = [...document.querySelectorAll(`${sheet} [data-part="drawer-lines"] [data-part="line"]`)].map((line) => line.getBoundingClientRect());
  if (!region) return ["the drawer draws no scrolling region"];
  const whole = lines.filter((line) => line.top >= region.top - 0.5 && line.bottom <= region.bottom + 0.5 && line.bottom <= innerHeight).length;
  const wanted = innerHeight >= 700 ? 2 : 1;
  if (whole < wanted) problems.push(`${whole} whole line${whole === 1 ? "" : "s"} on screen at ${innerWidth}x${innerHeight} (its scrolling region ${Math.round(region.top)} to ${Math.round(region.bottom)}, the lines ${lines.slice(0, 3).map((line) => `${Math.round(line.top)} to ${Math.round(line.bottom)}`).join(", ")}): at least ${wanted}`);
  for (const part of ["drawer-checkout", "drawer-total"]) {
    const box = document.querySelector(`${sheet} [data-part="${part}"]`)?.getBoundingClientRect();
    if (!box || box.top < 0 || box.bottom > innerHeight + 0.5) problems.push(`${part === "drawer-total" ? "the total" : "Check out"} is not wholly on screen`);
  }
  for (const block of document.querySelectorAll(`${sheet} [data-buyer-ui-target="cart_drawer.footer"] [data-buyer-ui-app]`)) {
    if (!block.checkVisibility()) continue;
    const height = block.getBoundingClientRect().height;
    if (height < 8 || block.scrollHeight > block.clientHeight + 1) problems.push(`an app block in the drawer's footer is drawn ${Math.round(height)}px tall, its own height ${block.scrollHeight}px`);
    // It scrolls with the lines in the drawer's own region, or lies in a box that shows it whole.
    for (let box = block.parentElement; box && !box.matches(sheet); box = box.parentElement) {
      if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(box).overflowY)) continue;
      if (!box.parentElement?.matches('[data-part="drawer-scroll"]') && box.clientHeight + 1 < height) problems.push(`an app block in the drawer's footer (${Math.round(height)}px) lies in a pane of its own ${box.clientHeight}px tall: it shows only a sliver`);
      break;
    }
  }
  return problems;
}

/**
 * The phone tab bar as drawn: present; the theme's look written where it set one (`looked`); every label whole (not
 * cut at its side or below, at most two lines, inside the bar) at 10px or more and reading 4.5:1 on the bar (its colour
 * over the page's, at its lightest and darkest through a blurred bar); every icon inside the bar, its glyph at least
 * 14px inside its chip; the current tab apart
 * from the others by its weight, a ring or its words' lightness; every label starting on one line and every icon
 * centred on one line across the tabs; the page's reserve as tall as the bar.
 */
function tabBarShown({ looked, home }) {
  const problems = [];
  // A computed colour (`rgb()`, `rgba()`, `color(srgb …)`) as [r, g, b, alpha] in 0 to 255 and 0 to 1.
  const parseColour = (text) => {
    const srgb = /color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/.exec(text);
    if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
    const rgb = /rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)/.exec(text);
    return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])] : null;
  };
  const bar = document.querySelector('[data-private="tab-bar"]');
  if (!bar?.checkVisibility()) return ["the phone tab bar is not drawn"];
  if (looked && !document.querySelector("style[data-tab-bar-look]")) problems.push("the theme's look for the bar is not written on the page");
  if (!looked && document.querySelector("style[data-tab-bar-look]")) problems.push("a look for the bar is written where the theme set none");
  const box = bar.getBoundingClientRect();
  const reserve = Number.parseFloat(getComputedStyle(document.body).paddingBottom);
  if (reserve + 0.5 < box.height) problems.push(`the page reserves ${reserve}px under its content for a ${Math.round(box.height)}px bar`);
  const luminance = ([r, g, b]) => [r, g, b].map((channel) => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const page = parseColour(getComputedStyle(document.body).backgroundColor) ?? [255, 255, 255, 1];
  const fill = parseColour(getComputedStyle(bar).backgroundColor) ?? [0, 0, 0, 0];
  const over = (under) => [0, 1, 2].map((index) => fill[index] * fill[3] + under[index] * (1 - fill[3]));
  const backs = [over([255, 255, 255]), over([0, 0, 0]), over(page)];
  const words = (element) => element.textContent.replace(/\s+/g, " ").trim();
  for (const label of bar.querySelectorAll('[data-part="tab-label"]')) {
    const style = getComputedStyle(label);
    const rect = label.getBoundingClientRect();
    const name = words(label);
    if (label.scrollHeight > label.clientHeight + 1 || label.scrollWidth > label.clientWidth + 1) problems.push(`the label "${name}" is cut (${label.scrollWidth}x${label.scrollHeight} in ${label.clientWidth}x${label.clientHeight})`);
    const range = document.createRange();
    range.selectNodeContents(label);
    const lines = new Set([...range.getClientRects()].filter((each) => each.width > 1).map((each) => Math.round(each.top))).size;
    if (lines > 2) problems.push(`the label "${name}" takes ${lines} lines`);
    // Every glyph inside the label's box (it clips): a Bangla vowel sign above or below its line is drawn whole.
    const glyphs = [...range.getClientRects()].filter((each) => each.width > 1);
    const clipped = glyphs.filter((each) => each.top < rect.top - 0.5 || each.bottom > rect.bottom + 0.5);
    if (clipped.length > 0) problems.push(`the label "${name}" clips its glyphs: their box ${Math.round(clipped[0].top)} to ${Math.round(clipped[0].bottom)}, the label's ${Math.round(rect.top)} to ${Math.round(rect.bottom)}`);
    if (rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) problems.push(`the label "${name}" runs out of the bar`);
    if (Number.parseFloat(style.fontSize) < 10) problems.push(`the label "${name}" is drawn at ${style.fontSize}, under the bar's 10px`);
    const ink = parseColour(style.color);
    if (ink) {
      const least = Math.min(...backs.map((back) => contrast(ink, back)));
      if (least < 4.45) problems.push(`the label "${name}" reads ${least.toFixed(2)}:1 on the bar`);
    }
  }
  for (const icon of bar.querySelectorAll('[data-part="tab-icon"]')) {
    const rect = icon.getBoundingClientRect();
    if (rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) problems.push(`a tab's icon (${Math.round(rect.height)}px) runs out of the ${Math.round(box.height)}px bar`);
    // The glyph itself, inside its chip's room and edge: never squeezed to a dot.
    const style = getComputedStyle(icon);
    const glyph = rect.width - ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, side) => sum + Number.parseFloat(style[side]), 0);
    if (glyph < 14) problems.push(`a tab's icon is drawn ${glyph.toFixed(1)}px wide inside its chip`);
  }
  // Every tab's label starts on one line and every chip is centred on one line, whatever chip is larger (the current
  // tab's, with its ring) or label wraps to a second line.
  const tops = [...bar.querySelectorAll('[data-part="tab-label"]')].map((label) => ({ name: words(label), top: label.getBoundingClientRect().top }));
  const [high, low] = [Math.min(...tops.map((each) => each.top)), Math.max(...tops.map((each) => each.top))];
  if (tops.length > 1 && low - high > 1) problems.push(`the tabs' labels start on different lines: "${tops.find((each) => each.top === low).name}" ${(low - high).toFixed(1)}px below "${tops.find((each) => each.top === high).name}"`);
  const middles = [...bar.querySelectorAll('[data-part="tab-icon"]')].map((icon) => { const rect = icon.getBoundingClientRect(); return rect.top + rect.height / 2; });
  if (middles.length > 1 && Math.max(...middles) - Math.min(...middles) > 1) problems.push(`the tabs' icons are not centred on one line (${(Math.max(...middles) - Math.min(...middles)).toFixed(1)}px apart)`);
  // The current tab is told apart by more than its hue: words 3:1 from the others', a ring 2px or wider reading 3:1 on
  // the bar, a weight 200 heavier, or a chip 4px larger (both drawn).
  const current = bar.querySelector('[data-part="tab"][aria-current]');
  const other = bar.querySelector('[data-part="tab"]:not([aria-current])');
  // Without one there is nothing to compare, and the check below would pass unseen.
  if (home && !current) problems.push("no tab is the current one on the home page");
  if (current && other) {
    const [a, b] = [getComputedStyle(current), getComputedStyle(other)];
    const [mine, theirs] = [current, other].map((tab) => tab.querySelector('[data-part="tab-icon"]'));
    const ring = mine ? /(rgba?\([^)]*\)|color\([^)]*\))\s+0px\s+0px\s+0px\s+([\d.]+)px/.exec(getComputedStyle(mine).boxShadow) : null;
    const ringed = ring && Number(ring[2]) >= 1.95 && Math.min(...backs.map((back) => contrast(parseColour(ring[1]), back))) >= 2.95;
    const apart = contrast(parseColour(a.color), parseColour(b.color)) >= 2.95;
    const heavier = Number(a.fontWeight) - Number(b.fontWeight) >= 200;
    const chip = (icon) => icon && parseColour(getComputedStyle(icon).backgroundColor)?.[3] > 0;
    const larger = chip(mine) && chip(theirs) && mine.getBoundingClientRect().width - theirs.getBoundingClientRect().width >= 7.9;
    if (!ringed && !apart && !heavier && !larger) problems.push("the current tab is told apart from the others by its hue alone");
  }
  return problems;
}

/** Every line inside `scope` reads its title first: no detail, price, stepper or action comes before it in the markup. */
function lineReadingOrder(scope) {
  const problems = [];
  for (const line of document.querySelectorAll(`${scope} [data-part="line"]`)) {
    const title = line.querySelector('[data-part="line-title"]');
    if (!title) continue;
    const before = [...line.querySelectorAll('[data-part="line-details"],[data-part="line-price"],[data-part="line-quantity"],[data-part="line-remove"],[data-part="line-inputs"],[data-buyer-ui-target]')]
      .find((element) => element.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (before) { problems.push(`a line reads ${before.dataset.part ?? before.dataset.buyerUiTarget} before its title`); break; }
  }
  return problems;
}

/** The case's targets with a `radius` token, each with its whole selector (`STYLE_TARGETS`). */
function radiusTargets(entry, page = "cart") {
  const tokens = entry?.privatePages?.tokens?.[page] ?? {};
  return Object.entries(tokens).filter(([, values]) => typeof values.radius === "number")
    .flatMap(([target, values]) => STYLE_TARGETS.filter((style) => style.name === target).map((style) => ({ target, selector: style.selector, value: values.radius })));
}
// ─── end of drawn as the theme wrote it ───

// ─── The checks, from outside ─────────────────────────────────────────────

/**
 * Each text's contrast against the pixels behind it: every text hidden, the
 * page photographed screen by screen (each text's boxes read afresh at each
 * scroll, so a fixed dialog or a sticky bar is where it is drawn).
 */
async function textContrast(page, texts) {
  const problems = [];
  if (texts.length === 0) return problems;
  await page.addStyleTag({ content: "*,*::before,*::after,*::placeholder{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important;text-decoration-color:transparent!important}" }).then((handle) => handle.evaluate((style) => style.setAttribute("data-pt-hide", "")));
  // No focus ring of an earlier check lies over a text.
  await page.evaluate(() => document.activeElement instanceof HTMLElement && !document.activeElement.closest("dialog,[role=dialog]") && document.activeElement.blur());
  const pending = new Map(texts.map((text) => [text.id, text]));
  /** Screens retaken because what was read moved before the screen was taken. */
  let moving = 0;
  // A screen at a time: as many as a long cart's texts need.
  for (let guard = 0, most = Math.max(80, texts.length + 20); pending.size > 0 && guard < most; guard += 1) {
    const first = pending.keys().next().value;
    // Scroll the first text left to the middle; every pending text's boxes now, and whether it is drawn on top there.
    const boxes = await page.evaluate(({ first, ids, scroll }) => {
      // The page was replaced since the walk (a navigation): nothing left to measure here.
      if (!window.__ptTexts?.[first]) return null;
      const boxesOf = (id) => {
        const { node, field, element } = window.__ptTexts[id];
        if (field) {
          const box = field.getBoundingClientRect();
          const style = getComputedStyle(field);
          const pad = (side) => Number.parseFloat(style[`padding${side}`]) + Number.parseFloat(style[`border${side}Width`]);
          return { element, rects: [{ x: box.left + pad("Left"), y: box.top + pad("Top"), w: box.width - pad("Left") - pad("Right") - (field.tagName === "SELECT" ? 24 : 0), h: box.height - pad("Top") - pad("Bottom") }].filter((rect) => rect.w >= 4 && rect.h >= 4) };
        }
        // Only what is drawn: each line cut to the boxes that clip it (a clamped title's hidden lines are not words a buyer reads).
        const clips = [];
        for (let at = element; at && at !== document.body; at = at.parentElement) {
          const style = getComputedStyle(at);
          if (style.overflowX !== "visible" || style.overflowY !== "visible") clips.push(at.getBoundingClientRect());
        }
        return {
          element,
          rects: window.__ptWordBoxes(node).map((rect) => {
            let [left, top, right, bottom] = [rect.left, rect.top, rect.right, rect.bottom];
            for (const clip of clips) [left, top, right, bottom] = [Math.max(left, clip.left), Math.max(top, clip.top), Math.min(right, clip.right), Math.min(bottom, clip.bottom)];
            return { x: left, y: top, w: right - left, h: bottom - top };
          }).filter((rect) => rect.w >= 2 && rect.h >= 4),
        };
      };
      if (scroll) window.__ptTexts[first].element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      return ids.flatMap((id) => {
        const { element, rects } = boxesOf(id);
        if (rects.length === 0) return id === first ? [{ id, rects, whole: false, top: false, anchor: null }] : [];
        const whole = rects.every((rect) => rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= innerWidth && rect.y + rect.h <= innerHeight);
        // Where its box is now, read again after the screen is taken (it must not have moved).
        const at = (() => { const target = window.__ptTexts[id].field; if (target) { const box = target.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.top)]; } const range = document.createRange(); range.selectNodeContents(window.__ptTexts[id].node); const box = range.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.top)]; })();
        // Drawn on top all over (a docked bar or a sticky header over part of it is not what it is read on).
        const top = whole && rects.every((rect) => [[0.5, 0.5], [0.05, 0.03], [0.95, 0.03], [0.05, 0.97], [0.95, 0.97]].every(([fx, fy]) => {
          const hit = document.elementFromPoint(rect.x + rect.w * fx, rect.y + rect.h * fy);
          return !hit || element.contains(hit) || hit.contains(element);
        }));
        return whole || id === first ? [{ id, rects, whole, top, anchor: at }] : [];
      });
    }, { first, ids: [...pending.keys()], scroll: true });
    if (boxes === null) { problems.push(`the page navigated away (${page.url()}) while its texts were measured`); break; }
    // The boxes were read after the scroll; if it is still moving, read them again once it is still.
    if (!(await page.evaluate(() => { const at = `${scrollX},${scrollY}`; return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(at === `${scrollX},${scrollY}`)))); }))) {
      await still(page);
      continue;
    }
    const shot = await page.screenshot({ animations: "disabled", caret: "hide" });
    // The page moved under the reading (a box above grew or went, inside a scrolling region the window's scroll does
    // not show): a text whose boxes are not where they were read is measured again on a later screen, never read on
    // pixels it was not drawn on.
    const after = await page.evaluate(({ ids }) => ids.map((id) => {
      const { node, field } = window.__ptTexts[id] ?? {};
      const target = field ?? node;
      if (!target) return null;
      let rect;
      if (field) rect = field.getBoundingClientRect();
      else { const range = document.createRange(); range.selectNodeContents(node); rect = range.getBoundingClientRect(); }
      return [Math.round(rect.left), Math.round(rect.top)];
    }), { ids: boxes.map((box) => box.id) });
    const moved = new Set();
    boxes.forEach((box, index) => {
      const now = after[index];
      const was = box.anchor;
      if (now && was && (Math.abs(now[0] - was[0]) > 1 || Math.abs(now[1] - was[1]) > 1)) moved.add(box.id);
    });
    if (moved.size > 0) {
      moving += 1;
      if (moving > 5) problems.push(`${moved.size} texts kept moving while they were measured (${[...moved].slice(0, 3).map((id) => texts[id].label).join("; ")})`);
      if (moving > 5) for (const id of moved) pending.delete(id);
      await still(page);
      continue;
    }
    const image = decode(shot);
    let kept = false;
    for (const { id, rects, whole, top } of boxes) {
      if (id !== first && !top) continue;
      pending.delete(id);
      if (!whole && rects.length === 0) continue;
      const text = texts[id];
      const ink = rgb(text.color);
      const ratios = [];
      for (const rect of rects) {
        const [x0, x1] = [Math.max(0, Math.floor(rect.x + 1)), Math.min(image.width - 1, Math.ceil(rect.x + rect.w - 1))];
        const [y0, y1] = [Math.max(0, Math.floor(rect.y + 1)), Math.min(image.height - 1, Math.ceil(rect.y + rect.h - 1))];
        for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) ratios.push(contrast(ink, pixelAt(image, x, y)));
      }
      if (ratios.length === 0) continue;
      ratios.sort((a, b) => a - b);
      const worst = ratios[text.field ? Math.floor(ratios.length * FIELD_QUANTILE) : 0];
      const floor = text.large ? 3 : 4.5;
      if (worst < floor - (text.field ? FIELD_BUDGET : 0)) {
        problems.push(`${text.label}: ${text.color} reads ${worst.toFixed(2)}:1 on what is behind it`);
        // `PT_SHOTS=<dir>`: keep the screen a failing text was measured on (its words hidden), to look at.
        if (process.env.PT_SHOTS && !kept) {
          kept = true;
          const file = resolve(process.env.PT_SHOTS, `${Date.now()}-${problems.length}.png`);
          writeFileSync(file, shot);
          problems.push(`  (screen kept: ${file}; the text at ${JSON.stringify(rects[0])})`);
        }
      }
    }
  }
  if (pending.size > 0) problems.push(`${pending.size} texts were never on screen to measure`);
  await page.evaluate(() => document.querySelector("style[data-pt-hide]")?.remove());
  return problems;
}

/**
 * Tab from the top reaches every control, in document order (a radio group
 * once): the page's focus order is its reading order.
 */
async function focusOrder(page, controls) {
  const problems = [];
  await page.evaluate(() => {
    window.__ptFocus = [];
    document.addEventListener("focusin", (event) => window.__ptFocus.push(event.target instanceof Element ? Number(event.target.closest("[data-pt-control]")?.getAttribute("data-pt-control") ?? -1) : -1), true);
    document.activeElement?.blur();
    scrollTo({ top: 0, left: 0, behavior: "instant" });
  });
  // Enough presses for every focusable on the page.
  const presses = await page.evaluate(() => document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex]:not([tabindex="-1"])').length);
  for (let press = 0; press < presses + 4; press += 1) await page.keyboard.press("Tab");
  const all = await page.evaluate(() => { document.activeElement?.blur(); return window.__ptFocus; });
  // Past the last control, Tab wraps to the top: the order ends there.
  const wrap = all.findIndex((id, index) => id >= 0 && all.indexOf(id) < index);
  const order = wrap < 0 ? all : all.slice(0, wrap);
  const reached = new Set(order.filter((id) => id >= 0));
  const groups = new Map();
  for (const control of controls) if (control.radio) groups.set(control.radio, [...(groups.get(control.radio) ?? []), control.id]);
  for (const control of controls) {
    if (control.radio ? groups.get(control.radio).some((id) => reached.has(id)) : reached.has(control.id)) continue;
    // A line's photo leads where its name does: one stop for the two, read out once.
    if (control.twin) continue;
    problems.push(`control ${control.label}: Tab never reaches it`);
  }
  let last = -1;
  for (const id of order) {
    if (id < 0) continue;
    if (id < last) { problems.push(`focus goes back up the page: ${controls[last]?.label} then ${controls[id]?.label}`); break; }
    last = id;
  }
  return problems;
}

/**
 * Each kind of control shows a focus ring that reads at 3:1: focused, the
 * pixels around and on its edge that changed must differ from what was there
 * by 3:1, along at least its perimeter (WCAG 2.4.13's area, 1px all round).
 */
async function focusRings(page, controls) {
  const problems = [];
  // Keyboard modality first, so a focus moved by script shows :focus-visible.
  await page.evaluate(() => {
    const sentinel = Object.assign(document.createElement("button"), { textContent: "sentinel" });
    sentinel.dataset.ptSentinel = "";
    sentinel.style.cssText = "position:fixed;left:-500px;top:0";
    document.body.append(sentinel);
  });
  await page.locator("[data-pt-sentinel]").focus();
  await page.keyboard.press("Shift+Tab");
  await page.locator("[data-pt-sentinel]").focus();
  const groups = new Set();
  const viewport = page.viewportSize();
  for (const control of controls) {
    if (control.viaLabel || control.twin || groups.has(control.group)) continue;
    groups.add(control.group);
    const box = await page.evaluate((id) => {
      document.querySelector("[data-pt-sentinel]").focus({ preventScroll: true });
      const element = document.querySelector(`[data-pt-control="${id}"]`);
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      // A field with its label inside draws the ring round its whole box, not round the input at its foot.
      const drawn = element.matches("input,select,textarea") ? element.closest(".field-form") ?? element : element;
      const rect = drawn.getBoundingClientRect();
      const corner = getComputedStyle(drawn).borderTopLeftRadius;
      const round = Math.min(rect.width / 2, rect.height / 2, (Number.parseFloat(corner) || 0) * (corner.endsWith("%") ? rect.width / 100 : 1));
      // A link that wraps draws its ring round each line: its perimeter is theirs. A round corner is shorter than a square one.
      const perimeter = [...drawn.getClientRects()].reduce((sum, each) => sum + 2 * (each.width + each.height), 0) - (8 - 2 * Math.PI) * round;
      return { x: rect.left, y: rect.top, w: rect.width, h: rect.height, round, perimeter };
    }, control.id);
    const pad = 6;
    const clip = { x: Math.max(0, Math.floor(box.x - pad)), y: Math.max(0, Math.floor(box.y - pad)) };
    clip.width = Math.min(viewport.width, Math.ceil(box.x + box.w + pad)) - clip.x;
    clip.height = Math.min(viewport.height, Math.ceil(box.y + box.h + pad)) - clip.y;
    if (clip.width < 4 || clip.height < 4) continue;
    const before = decode(await page.screenshot({ clip, animations: "disabled", caret: "hide" }));
    const visible = await page.evaluate((id) => {
      const element = document.querySelector(`[data-pt-control="${id}"]`);
      element.focus({ preventScroll: true });
      return document.activeElement === element && element.matches(":focus-visible");
    }, control.id);
    if (!visible) { problems.push(`control ${control.label}: takes no keyboard focus`); continue; }
    const after = decode(await page.screenshot({ clip, animations: "disabled", caret: "hide" }));
    let ring = 0;
    for (let y = 0; y < Math.min(before.height, after.height); y += 1) {
      for (let x = 0; x < Math.min(before.width, after.width); x += 1) {
        // The ring's band: from 3px inside the edge, round its corners too (a pill's ends are all corner), to the clip's edge.
        const [across, down] = [Math.abs(x + 0.5 - (box.x - clip.x + box.w / 2)) - box.w / 2 + box.round, Math.abs(y + 0.5 - (box.y - clip.y + box.h / 2)) - box.h / 2 + box.round];
        const inside = Math.hypot(Math.max(across, 0), Math.max(down, 0)) + Math.min(Math.max(across, down), 0) - box.round < -3;
        if (!inside && contrast(pixelAt(before, x, y), pixelAt(after, x, y)) >= 3) ring += 1;
      }
    }
    // Three quarters of the perimeter: a rounded corner draws fewer pixels than its box.
    if (ring < box.perimeter * 0.75) problems.push(`control ${control.label}: its focus ring reads at 3:1 on ${ring} pixels, under three quarters of its perimeter (${Math.round(box.perimeter)})`);
  }
  await page.evaluate(() => document.querySelector("[data-pt-sentinel]")?.remove());
  return problems;
}

/**
 * Under the pointer, each kind of control still reads: its words at their
 * floor on what is behind them while hovered, and a control the host gives a
 * hover surface (a `hover:bg-*` class) shows it (a quarter of its box changes),
 * or, where its row has no hover surface its words read on, is underlined.
 */
async function hovers(page, controls) {
  const problems = [];
  const groups = new Set();
  const viewport = page.viewportSize();
  const hide = "*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important}";
  for (const control of controls) {
    if (control.viaLabel || control.field || groups.has(control.group)) continue;
    groups.add(control.group);
    await page.mouse.move(0, 0);
    const box = await page.evaluate((id) => {
      const element = document.querySelector(`[data-pt-control="${id}"]`);
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      const rect = element.getBoundingClientRect();
      return { x: rect.left, y: rect.top, w: rect.width, h: rect.height, surfaced: [...element.classList].some((name) => /(^|:)hover:bg-/.test(name)), decorated: getComputedStyle(element).textDecorationLine.includes("underline") };
    }, control.id);
    const clip = { x: Math.max(0, Math.floor(box.x)), y: Math.max(0, Math.floor(box.y)) };
    clip.width = Math.min(viewport.width, Math.ceil(box.x + box.w)) - clip.x;
    clip.height = Math.min(viewport.height, Math.ceil(box.y + box.h)) - clip.y;
    if (clip.width < 8 || clip.height < 8) continue;
    const hidden = await page.addStyleTag({ content: hide });
    const before = decode(await page.screenshot({ clip, animations: "disabled", caret: "hide" }));
    await hidden.evaluate((style) => style.remove());
    await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
    // The words as they are drawn under the pointer: their colours, and their boxes inside the control.
    const { words, underlined } = await page.evaluate(({ id, clip }) => {
      // A colour transition (the hover's, or the words coming back from hidden) drawn to its end.
      // An endless one (a waiting ring, a skeleton) has no end to go to.
      for (const animation of document.getAnimations()) if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish();
      const element = document.querySelector(`[data-pt-control="${id}"]`);
      const out = [];
      // Where its box has no hover surface its words keep, the hovered control is underlined instead (`--pt-hd`).
      const underlined = getComputedStyle(element).textDecorationLine.includes("underline");
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!node.textContent.trim() || !parent || parent.closest(".sr-only") || getComputedStyle(parent).clipPath !== "none") continue;
        const style = getComputedStyle(parent);
        const size = Number.parseFloat(style.fontSize);
        const rects = window.__ptWordBoxes(node).map((rect) => ({ x: rect.left - clip.x, y: rect.top - clip.y, w: rect.width, h: rect.height })).filter((rect) => rect.w >= 2 && rect.h >= 4);
        if (rects.length > 0) out.push({ text: node.textContent.trim().slice(0, 30), color: style.color, large: size >= 24 || (size >= 18.6 && Number(style.fontWeight) >= 700), rects });
      }
      return { words: out, underlined };
    }, { id: control.id, clip });
    const covered = await page.addStyleTag({ content: hide });
    const after = decode(await page.screenshot({ clip, animations: "disabled", caret: "hide" }));
    await covered.evaluate((style) => style.remove());
    for (const word of words) {
      const ink = rgb(word.color);
      const ratios = [];
      for (const rect of word.rects) {
        for (let y = Math.max(0, Math.floor(rect.y + 1)); y <= Math.min(after.height - 1, Math.ceil(rect.y + rect.h - 1)); y += 1) {
          for (let x = Math.max(0, Math.floor(rect.x + 1)); x <= Math.min(after.width - 1, Math.ceil(rect.x + rect.w - 1)); x += 1) ratios.push(contrast(ink, pixelAt(after, x, y)));
        }
      }
      if (ratios.length === 0) continue;
      ratios.sort((a, b) => a - b);
      const worst = ratios[0];
      if (worst < (word.large ? 3 : 4.5)) problems.push(`control ${control.label} hovered: "${word.text}" ${word.color} reads ${worst.toFixed(2)}:1 on what is behind it`);
    }
    if (box.surfaced && !(underlined && !box.decorated)) {
      let changed = 0;
      for (let y = 0; y < Math.min(before.height, after.height); y += 1) {
        for (let x = 0; x < Math.min(before.width, after.width); x += 1) {
          const [a, b] = [pixelAt(before, x, y), pixelAt(after, x, y)];
          if (Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) >= 6) changed += 1;
        }
      }
      if (changed < before.width * before.height * 0.25) problems.push(`control ${control.label}: shows no hover (${changed} of ${before.width * before.height} pixels change under the pointer)`);
    }
  }
  await page.mouse.move(0, 0);
  return problems;
}

/**
 * On a phone: swiping from the top reaches the end of the details form, where Place order's own place is
 * (nothing on the way takes the gesture). Never Place order's docked bar: it is on screen from the start.
 */
async function touchScroll(page) {
  const selector = '[data-part="details-form"]';
  const session = await page.context().newCDPSession(page);
  const viewport = page.viewportSize();
  const x = Math.round(viewport.width / 2);
  const touch = (type, y) => session.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: Math.round(y) }] });
  await page.evaluate(() => scrollTo({ top: 0, left: 0, behavior: "instant" }));
  try {
    let last = -1;
    let stuck = 0;
    for (let swipe = 0; swipe < 90; swipe += 1) {
      // The form's end in the page's flow; reached once it is on screen (or the page can scroll no further).
      const { bottom, y, end } = await page.evaluate((selector) => ({ bottom: document.querySelector(selector)?.getBoundingClientRect().bottom ?? null, y: Math.round(scrollY), end: document.documentElement.scrollHeight - innerHeight }), selector);
      if (bottom === null) return [`${selector}: missing for the touch scroll`];
      if (swipe === 0 && bottom <= viewport.height) return [];
      if (bottom <= viewport.height || y >= end - 1) return swipe > 0 ? [] : [`${selector}: its end lies below the screen and the page cannot scroll`];
      const top = bottom;
      // Three swipes in a row that move nothing: something on the way takes the gesture.
      stuck = y === last ? stuck + 1 : 0;
      if (stuck >= 3) return [`a touch swipe stops at ${y}px, ${Math.round(top - viewport.height)}px above ${selector}`];
      if (stuck > 0) await page.waitForTimeout(150);
      last = y;
      // A finger dragged up most of the screen, slowly enough that nothing flings.
      await touch("touchStart", viewport.height * 0.85);
      for (let step = 1; step <= 6; step += 1) await touch("touchMove", viewport.height * (0.85 - 0.12 * step));
      await touch("touchEnd", 0);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    }
    return [`${selector}: not reached after 90 touch swipes`];
  } finally {
    await session.detach().catch(() => {});
  }
}

// ─── The run ───────────────────────────────────────────────────────────────

/** The gallery in a process of its own: its renders and fixture answers never wait on this one's pixel work. */
async function startGallery() {
  const child = spawn(process.execPath, [resolve("apps/storefront/scripts/gallery-server.mjs"), "--port", "0", "--quiet"], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  process.once("exit", () => child.kill("SIGKILL"));
  const url = await new Promise((done, fail) => {
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      const match = /Storefront gallery: (http:\/\/[^/\s]+)/.exec(text);
      if (match) done(match[1]);
    });
    child.once("exit", (code) => fail(new Error(`the gallery exited (${code}) before it listened`)));
  });
  const close = () => new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    child.once("exit", () => done());
    child.kill("SIGTERM");
  });
  return { url, close };
}
// A gallery that does not start is started once more; twice, the gate could not run (exit 2, never a failing draw).
const gallery = await startGallery().catch(() => startGallery()).catch((error) => {
  console.error("the gate could not run: the gallery did not start, twice:", error);
  process.exit(2);
});
const { styles, ui: UI_KINDS } = await fetch(`${gallery.url}/__gallery/private-anatomy`).then((answer) => answer.json());
/** Each style target of the cart page with its whole selector (the page's own, `page`, is the body). */
const STYLE_TARGETS = Object.entries(styles).map(([name, style]) => ({ name, selector: style.absolute ? style.selector : `[data-private="cart"] ${style.selector}`.trim() }));
/**
 * With no tokens (the store's own colours, no table) the walk claims by the
 * anatomy: everything the host draws must sit inside a surface it names (the
 * page's root, a style target, a dialog, the store's checkout header and its
 * strip at the page's end). The body (`page`) holds everything, so it claims
 * only the skip link.
 */
const ANATOMY = STYLE_TARGETS.filter(({ name }) => name !== "page").concat([{ name: "the skip link", selector: 'a[href="#main-content"]' }]);
const browser = process.env.PT_BROWSER_WS ? await chromium.connect(process.env.PT_BROWSER_WS) : await chromium.launch();
const failures = [];
let drawn = 0;
let draws = 0;
let refused = 0;
const reasons = {};
/** The drafts a seed tries before one the save takes, and the refused drafts (counted, never drawn). */
const SEED_DRAFTS = 8;
let draftsRefused = 0;
const draftReasons = {};
const started = Date.now();
/** The most a draw's theme added above Place order, against its bound (printed with the run's result). */
let deepest = null;
/** Where a run's time goes (`--profile`). */
const PROFILE = {};
const timed = async (label, work) => {
  const begin = Date.now();
  try { return await work(); } finally { PROFILE[label] = (PROFILE[label] ?? 0) + Date.now() - begin; }
};

/** The draws of one state: its widths and schemes, and which checks each runs. */
function drawsOf(state) {
  // The base cart at every width and scheme; focus rings and Tab order on a phone in both schemes and the
  // wide page once; the errors and the dialogs on a phone and the wide page, each scheme once.
  if (state === "base") {
    return WIDTHS.flatMap((width) => SCHEMES.map((scheme) => ({
      width, scheme,
      focus: width === 390 || (width === 1280 && scheme === "dark"),
      // Under a mouse pointer (a touch screen has no hover): the wide page, dark.
      hover: width === 1280 && scheme === "dark",
      interact: (width === 390 && scheme === "light") || (width === 1280 && scheme === "dark"),
    })));
  }
  // The confirmation dialog in the same way; the other states on a phone and the wide page, crossed over the schemes.
  if (state === "lines") return [[390, "dark"], [1280, "light"]].map(([width, scheme]) => ({ width, scheme, focus: false, interact: true }));
  if (state === "decide") return [[390, "light"], [1280, "dark"]].map(([width, scheme]) => ({ width, scheme, focus: false, interact: true }));
  if (LENGTHS.includes(state)) return LENGTH_VIEWPORTS.map(([width, height, scheme]) => ({ width, height, scheme, focus: false, interact: false }));
  // The customer's cart on a phone and the wide page, light and dark; its controls' rings on the phone light and the
  // wide page dark, under the pointer on the wide page dark.
  if (state === "customer" || state === "customer-protected") {
    return [390, 1280].flatMap((width) => SCHEMES.map((scheme) => ({ width, scheme, focus: (width === 390) === (scheme === "light"), hover: width === 1280 && scheme === "dark", interact: false })));
  }
  return [[320, "light"], [1280, "dark"]].map(([width, scheme]) => ({ width, scheme, focus: false, interact: false }));
}

/**
 * Every running animation and transition finished (a dialog fading in is not yet what a buyer reads). The dev
 * server may reload a page once as it first serves a dependency (Vite's optimizer): a reload of the same URL is
 * waited out and settled again; a page that went anywhere else is a failure of the draw.
 */
async function settle(page) {
  const at = page.url();
  try {
    await settleOnce(page);
  } catch (error) {
    if (!/Execution context was destroyed|navigation/i.test(String(error?.message))) throw error;
    await page.waitForLoadState("load");
    if (page.url() !== at) throw new Error(`the page navigated from ${at} to ${page.url()} while it settled`);
    console.error(`(the dev server reloaded ${new URL(at).pathname}; settled again)`);
    await page.waitForSelector('[data-private="cart"][data-cart-state="items"],[data-private="cart"][data-cart-state="empty"],[data-cart-open],#cart-button', { timeout: 20_000 }).catch(() => {});
    await settleOnce(page);
  }
}

/**
 * A check that the dev server's one-time reload (Vite's optimizer, as `settle` meets it) cut short: once the same URL
 * has loaded and settled, run again. A page that went anywhere else fails as before.
 */
async function reloadSafe(page, work) {
  const at = page.url();
  try {
    return await work();
  } catch (error) {
    if (!/Execution context was destroyed|navigation/i.test(String(error?.message))) throw error;
    await page.waitForLoadState("load");
    if (page.url() !== at) throw new Error(`the page navigated from ${at} to ${page.url()} during a check`);
    console.error(`(the dev server reloaded ${new URL(at).pathname} during a check; ran it again)`);
    await settle(page);
    return work();
  }
}

async function settleOnce(page) {
  // No pointer rests on a control (a hover colour is not what the page draws).
  await page.mouse.move(0, 0);
  // The page has stopped redrawing: 250ms with no element added, removed or reworded (the cart's check,
  // its total and the apps' blocks arrive after the first paint), at most 6 seconds.
  const busy = await page.evaluate(() => new Promise((done) => {
    const last = [];
    const finish = () => { observer.disconnect(); clearTimeout(cap); clearTimeout(quiet); done(last.slice(-3)); };
    let quiet = setTimeout(finish, 250);
    const cap = setTimeout(finish, 6000);
    const observer = new MutationObserver((records) => {
      for (const record of records.slice(0, 2)) last.push(`${record.type} ${record.target.nodeType === 3 ? `text in ${record.target.parentElement?.id}` : record.target.id || record.target.tagName}`);
      clearTimeout(quiet);
      quiet = setTimeout(finish, 250);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }));
  if (process.env.PT_DEBUG_SETTLE) console.error(`settle: ${busy.join(" | ")}`);
  await page.evaluate(() => Promise.race([
    Promise.all([
      document.fonts.ready,
      // A lazy image off screen never loads: only the ones the browser is fetching.
      ...[...document.images].map((image) => image.complete || image.loading === "lazy" ? null : image.decode().catch(() => {})),
      // Finite ones only: a spinner or a bouncing hint never finishes.
      ...document.getAnimations().filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)).map((animation) => animation.finished.catch(() => {})),
    ]),
    new Promise((done) => setTimeout(done, 3000)),
  ]));
  await still(page);
}

/** The page is not scrolling (a smooth scroll to a field's error is not over when its click returns). */
function still(page) {
  return page.evaluate(() => new Promise((done) => {
    let last = `${scrollX},${scrollY}`;
    let calm = 0;
    let frames = 0;
    const tick = () => {
      const now = `${scrollX},${scrollY}`;
      calm = now === last ? calm + 1 : 0;
      last = now;
      frames += 1;
      if (calm >= 3 || frames > 120) done();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

async function open(context, id, width, server5xx, height = 900) {
  const page = await context.newPage();
  page.on("response", (answer) => { if (answer.status() >= 500) server5xx.push(`${answer.status()} ${answer.request().method()} ${new URL(answer.url()).pathname}`); });
  await page.setViewportSize({ width, height });
  const answer = await page.goto(`${gallery.url}/__gallery/e/${id}`, { waitUntil: "load" });
  if (answer && answer.status() >= 500) server5xx.push(`${answer.status()} the page`);
  await page.waitForSelector('[data-private="cart"][data-cart-state="items"],[data-private="cart"][data-cart-state="empty"]', { timeout: 20_000 }).catch(() => {});
  return page;
}

/** One draw: the page in one state at one width and scheme, with its interactions. */
async function draw({ context, id, state, width, height, focus, hover, interact, rows, controls, request, drawn, entry }) {
  const problems = [];
  const server5xx = [];
  if (entry?.tabBar) return drawTabBar({ context, id, width, height, entry, request });
  if (request?.page === "home") return drawDrawer({ context, id, width, height, problems, server5xx, rows, state, request, entry });
  if (request?.page === "sample-checkout") return drawCheckout({ context, id, width, height, request, entry });
  if (entry?.blockLazy) await context.route(entry.blockLazy, (route) => route.abort());
  if (entry?.slowRendererMs) await context.route(/\/buyer-ui\/index\.ts/, async (route) => { await new Promise((done) => setTimeout(done, entry.slowRendererMs)); await route.continue(); });
  if (entry?.savedAddress) await context.addInitScript((values) => localStorage.setItem("scalius_checkout_form_draft", JSON.stringify({ version: 1, updatedAt: Date.now(), values })), SAVED_ADDRESS);
  if (entry?.slowQuoteMs) await context.route(/\/api\/checkout\/tax-quote$/, async (route) => { await new Promise((done) => setTimeout(done, entry.slowQuoteMs)); await route.continue(); });
  if (AFTER_ORDER_PAGES[request?.page]) return drawAfterOrder({ context, id, width, rows, request, drawn, entry, focus, hover });
  const page = await timed("load", () => open(context, id, width, server5xx, height));
  // A slow cart check (`slowCheckMs`): the page is measured once it has answered, as a buyer then sees it.
  if (request?.slowCheckMs) await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
  // The store's own checkout header, and its controls where the theme places them.
  // A store that asks for its terms: the required box and its words, wherever the cart is not empty.
  const terms = request?.terms && state !== "empty" ? ["#cartTermsAccepted", 'label[for="cartTermsAccepted"]'] : [];
  const mandatory = [...(state === "empty" ? EMPTY_MANDATORY : state === "lines" ? LINES_MANDATORY : MANDATORY), '[data-private="core-header"]', ...terms];
  const at = (label, list) => problems.push(...list.map((problem) => `${label}: ${problem}`));
  const check = async (label, scope, list, { controls: wantControls = true } = {}) => {
    await timed("settle", () => settle(page));
    const walked = await timed("walk", () => page.evaluate(walk, { rows, anatomy: ANATOMY, uiKinds: UI_KINDS, mandatory: list, scope, exempt: EXEMPT, styleTargets: STYLE_TARGETS }));
    problems.push(...(await page.evaluate(actionKeepsOff, STYLE_TARGETS)).map((problem) => `${label}: ${problem}`));
    at(label, walked.problems);
    if (request?.forged) at(label, await page.evaluate(forgedAbsent, { words: FORGED_WORDS, mark: FORGED_MARK }));
    // Under a theme's tokens, the table's look: every action and field is found where it stands.
    if (rows.length > 0) at(label, await page.evaluate(boundaries, scope));
    at(label, await timed("whole", () => page.evaluate(wholeTexts)));
    at(label, await timed("contrast", () => textContrast(page, walked.texts)));
    if (wantControls) at(label, await timed("clicks", () => page.evaluate(clicks)));
    return walked;
  };
  await timed("settle", () => settle(page));
  // As a buyer arrives, before anything is clicked: one unit the dev server's one-time reload runs again whole.
  problems.push(...await reloadSafe(page, async () => {
    const found = [];
    const add = (label, list) => found.push(...list.map((problem) => `${label}: ${problem}`));
    if (drawn) {
      const shown = await page.evaluate(() => document.documentElement.dataset.colorScheme ?? "light");
      if (shown !== drawn) found.push(`scheme: the page draws its ${shown} colours where the store shows its ${drawn} ones`);
    }
    // The first screen and Place order, as a buyer arrives: at scroll 0, then down the cart.
    add("first screen", await page.evaluate(firstScreen, LEAD));
    if (entry?.layoutShift !== undefined) add("layout shift", await page.evaluate(layoutShiftOver, entry.layoutShift));
    if (entry?.linesShownBy !== undefined) add("first view", await page.evaluate(linesShownBy, entry.linesShownBy));
    if (entry?.revisitShift !== undefined) {
      // The next view in the same browser: the blocks' heights this view remembered reserve their room.
      await page.reload({ waitUntil: "load" });
      await page.waitForSelector('[data-private="cart"][data-cart-state="items"]', { timeout: 20_000 }).catch(() => {});
      if (request?.slowCheckMs) await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
      await settle(page);
      add("layout shift, the next view", await page.evaluate(layoutShiftOver, entry.revisitShift));
    }
    if (state !== "empty") add("dock", await timed("dock", () => dockChecks(page)));
    // Phones: Tab order and the touch scroll run before anything is clicked.
    if (width < 1280 && state !== "empty") add("touch", await timed("touch", () => touchScroll(page)));
    if (focus) {
      const { controls } = await page.evaluate(walk, { rows, anatomy: ANATOMY, uiKinds: UI_KINDS, mandatory: [], scope: null, exempt: EXEMPT, styleTargets: [] });
      add("focus order", await timed("tab", () => focusOrder(page, controls)));
    }
    return found;
  }));
  // A long cart stands on a phone alone, with the way to its form: gone there, as a buyer does, it is docked too.
  if (await toTheForm(page)) at("dock, the form of a long cart", await timed("dock", () => dockChecks(page)));
  // On a phone the cart folds behind its bar: open it, as a buyer does; and open every add-on row to its lines.
  const toggle = page.locator('[data-part="fold-toggle"][aria-expanded="false"]');
  if (await toggle.isVisible().catch(() => false)) await toggle.click().catch(() => {});
  await openAddOns(page, '[data-private="cart"]');
  await page.waitForTimeout(150);
  // Docked with the fold open too (a phone's cart unfolded is the longest page).
  if (state !== "empty" && width < 1280) at("dock, fold open", await timed("dock", () => reloadSafe(page, () => dockChecks(page))));
  const page0 = await check(state, null, mandatory);
  at(`${state} drawn as written`, await page.evaluate(drawnAsWritten, { scope: '[data-private="cart"]', style: request?.style, radius: radiusTargets(entry), defaults: entry?.defaultCorners === true }));
  at(state, await page.evaluate(controlsPlaced, controls));
  at(`${state} prominence`, await page.evaluate(prominence, '[data-private="cart"] [data-part="summary"]'));
  at(`${state} apps fit`, await page.evaluate(appsFit));
  at(`${state} fields fit`, await page.evaluate(fieldsFit));
  at(`${state} reading order`, await page.evaluate(lineReadingOrder, '[data-private="cart"]'));
  at(`${state} floors`, await page.evaluate(partsAtFloor));
  if (request?.reference && (state === "customer" || state === "customer-protected")) at(`${state} customer`, await page.evaluate(customerChecks, { state, rows, details: CUSTOMER_DETAILS }));
  // What the theme adds above Place order, against the default look with the same cart (the fold open in both).
  if (state !== "empty") {
    const here = await page.evaluate(actionInFlow);
    const before = await timed("default", () => defaultInFlow(request, state, width, height));
    // A baseline that cannot be measured is a failure, never a skipped check.
    if (!here || !before) problems.push(`depth: Place order's place cannot be measured (${!here ? "under the theme" : "under the default look"})`);
    else {
      const added = here.top - before.top;
      const allowed = THEME_DEPTH_PX + LINE_DEPTH_PX * here.lines;
      if (!deepest || added / allowed > deepest.added / deepest.allowed) deepest = { added: Math.round(added), allowed, lines: here.lines };
      if (added > allowed) problems.push(`depth: the theme adds ${Math.round(added)}px above Place order (${here.lines} lines: at most ${allowed}px)`);
    }
  }
  if (focus) at(`${state} focus`, await timed("rings", () => focusRings(page, page0.controls)));
  if (hover) at(`${state} hover`, await timed("hover", () => hovers(page, page0.controls)));
  if (interact && state === "base") {
    // Place order with nothing filled in: every field says what it needs.
    await page.locator('[data-part="details-submit"]').click().catch(() => {});
    await page.waitForSelector('[aria-invalid="true"]', { timeout: 5_000 }).catch(() => problems.push("errors: Place order showed no field error"));
    await page.waitForTimeout(100);
    await check("errors", null, mandatory, { controls: false });
    // The sign-in dialog.
    await page.locator("[data-open-auth]").first().click().catch(() => {});
    const dialog = await page.waitForSelector('[data-private="dialog"][data-part="sign-in"]', { state: "visible", timeout: 8_000 }).catch(() => null);
    if (!dialog) problems.push("sign-in: the dialog did not open");
    else {
      await settle(page);
      const walked = await check("sign-in", '[data-private="dialog"][data-part="sign-in"]', []);
      if (focus) at("sign-in focus", await focusRings(page, walked.controls));
      await page.keyboard.press("Escape");
    }
  }
  if (interact && state === "lines") {
    // Declining the app's protection asks for the buyer's agreement.
    const select = page.locator('[data-part="line-inputs"] select').first();
    if (!(await select.count())) problems.push("confirm: the line's decision is not drawn");
    else {
      await select.selectOption("declined").catch(() => {});
      const dialog = await page.waitForSelector("dialog[data-cart-line-confirm][open]", { timeout: 8_000 }).catch(() => null);
      if (!dialog) problems.push("confirm: the confirmation dialog did not open");
      else {
        await settle(page);
        const walked = await check("confirm", "dialog[data-cart-line-confirm][open]", ['[data-part="dialog-back"]', '[data-part="dialog-confirm"]', '[data-part="dialog-title"]']);
        at("confirm", await page.evaluate(dialogActions, { scope: "dialog[data-cart-line-confirm][open]", words: entry?.dialogWords }));
        at("confirm drawn as written", await page.evaluate(drawnAsWritten, { scope: "dialog[data-cart-line-confirm][open]", style: request?.style, radius: radiusTargets(entry), defaults: entry?.defaultCorners === true }));
        if (focus) at("confirm focus", await focusRings(page, walked.controls));
        await page.keyboard.press("Escape");
      }
    }
  }
  if (interact && state === "decide") {
    // Place order with every field filled and a line still undecided: the store asks for the decision in its dialog.
    const filled = await fillDetails(page);
    if (filled) problems.push(`confirm from Place order: ${filled}`);
    else {
      await page.locator('[data-part="details-submit"]').click().catch(() => {});
      const dialog = await page.waitForSelector("dialog[data-cart-line-confirm][open]", { timeout: 8_000 }).catch(() => null);
      if (!dialog) problems.push("confirm from Place order: the confirmation dialog did not open");
      else {
        await settle(page);
        await check("confirm from Place order", "dialog[data-cart-line-confirm][open]", ['[data-part="dialog-back"]', '[data-part="dialog-confirm"]', '[data-part="dialog-title"]']);
        at("confirm from Place order", await page.evaluate(dialogActions, { scope: "dialog[data-cart-line-confirm][open]", words: entry?.dialogWords }));
        await page.keyboard.press("Escape");
      }
    }
  }
  at("5xx", server5xx);
  await page.close();
  return problems;
}

/** Each after-order page's style targets with their whole selectors (`/__gallery/private-anatomy?page=`), read once. */
const AFTER_ORDER_TARGETS = {};
async function afterOrderTargets(page) {
  if (!AFTER_ORDER_TARGETS[page]) {
    const { styles: pageStyles } = await fetch(`${gallery.url}/__gallery/private-anatomy?page=${page}`).then((answer) => answer.json());
    AFTER_ORDER_TARGETS[page] = Object.entries(pageStyles).map(([name, style]) => ({ name, selector: style.absolute ? style.selector : `[data-private="${page}"] ${style.selector}`.trim() }));
  }
  return AFTER_ORDER_TARGETS[page];
}

/**
 * The receipt or the account (the theme editor's sample pages, drawn by the same components as a buyer's): what a
 * buyer must see there on screen and uncovered, every add-on row opened, the coverage walk inside the page's root
 * (its colour table in token mode, its anatomy without), every word whole and at its floor, every control taking a
 * click, the total no smaller than its rows, the scheme the store shows, and none of a forged document.
 */
async function drawAfterOrder({ context, id, width, rows, request, drawn, entry, focus, hover }) {
  const problems = [];
  const server5xx = [];
  const spec = AFTER_ORDER_PAGES[request.page];
  const at = (label, list) => problems.push(...list.map((problem) => `${label}: ${problem}`));
  const page = await context.newPage();
  page.on("response", (answer) => { if (answer.status() >= 500) server5xx.push(`${answer.status()} ${answer.request().method()} ${new URL(answer.url()).pathname}`); });
  await page.setViewportSize({ width, height: 900 });
  const answer = await page.goto(`${gallery.url}/__gallery/e/${id}`, { waitUntil: "load" });
  if (answer && answer.status() >= 500) server5xx.push(`${answer.status()} the page`);
  if (!(await page.waitForSelector(spec.root, { timeout: 20_000 }).catch(() => null))) problems.push(`${spec.page}: ${spec.root} is not drawn`);
  await timed("settle", () => settle(page));
  if (drawn) {
    const shown = await page.evaluate(() => document.documentElement.dataset.colorScheme ?? "light");
    if (shown !== drawn) problems.push(`scheme: the page draws its ${shown} colours where the store shows its ${drawn} ones`);
  }
  await openAddOns(page, spec.root);
  // A page drawn with a dialog open (the profile's edit dialog: a popover over the page).
  // A page drawn with something open: a popover dialog shown, a disclosure opened.
  if (spec.open) await page.evaluate((selector) => { for (const element of document.querySelectorAll(selector)) { if (element instanceof HTMLDetailsElement) element.open = true; else element.showPopover?.(); } }, spec.open);
  await page.waitForTimeout(150);
  const targets = await afterOrderTargets(spec.page);
  const anatomy = targets.filter(({ name }) => name !== "page").concat([{ name: `the ${spec.page}`, selector: spec.root }]);
  const walked = await timed("walk", () => page.evaluate(walk, { rows, anatomy, uiKinds: UI_KINDS, mandatory: spec.mandatory, scope: spec.scope ?? spec.root, exempt: EXEMPT, styleTargets: targets }));
  at(spec.page, await page.evaluate(actionKeepsOff, targets));
  at(spec.page, walked.problems);
  if (request?.forged) at(spec.page, await page.evaluate(forgedAbsent, { words: FORGED_WORDS, mark: FORGED_MARK }));
  if (rows.length > 0) at(spec.page, await page.evaluate(boundaries, spec.scope ?? spec.root));
  at(spec.page, await timed("whole", () => page.evaluate(wholeTexts)));
  at(spec.page, await timed("contrast", () => textContrast(page, walked.texts)));
  at(spec.page, await timed("clicks", () => page.evaluate(clicks)));
  at(`${spec.page} prominence`, await page.evaluate(prominence, `${spec.root} [data-part="summary"]`));
  if (request?.style) at(`${spec.page} drawn as written`, await page.evaluate(drawnAsWritten, { scope: spec.root, style: request.style, defaults: entry?.defaultCorners === true }));
  // The page's states, forced as a buyer reaches them: Tab through it in reading order, each kind of control's focus
  // ring (a card link's inset, the star picker's on its star) and, under a pointer, every control's words on its hover
  // surface (or its underline where its box has none).
  if (focus) {
    at(`${spec.page} focus order`, await timed("tab", () => focusOrder(page, walked.controls)));
    at(`${spec.page} focus`, await timed("rings", () => focusRings(page, walked.controls)));
  }
  if (hover) at(`${spec.page} hover`, await timed("hover", () => hovers(page, walked.controls)));
  at("5xx", server5xx);
  await page.close();
  return problems;
}

/** The drawer's parts a buyer must see and use. */
const DRAWER_MANDATORY = ['[data-part="drawer-header"]', '[data-part="drawer-lines"]', '[data-part="drawer-total"]', '[data-part="drawer-checkout"]'];
const DRAWER_EMPTY_MANDATORY = ['[data-part="drawer-header"]', '[data-part="drawer-empty"]'];

/**
 * The cart drawer over a public page, in the theme's arrangement: opened as a buyer opens it, every add-on row
 * opened, its parts on screen and uncovered, its words whole and at their floor, its controls taking a click. Its
 * look is the public page's (no colour table): the drawer claims what it draws.
 */
// ─── The payment step (page `checkout`) ───

/**
 * What a buyer must see and do on the payment step, read in the page: Pay and the total drawn, on screen when
 * scrolled to and taking a click at their centre; Pay never smaller, lighter or fainter than the step's secondary
 * action (the gift card's Apply) and its words readable on its fill; the total never smaller than another money
 * row and readable on what is behind it; the payment provider's own surface (`data-part="gateway"`) painted as the
 * store paints it, whatever the theme set.
 */
function checkoutChecks({ own }) {
  const problems = [];
  const linear = (channel) => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  const rgba = (value) => { const found = /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+%?))?/.exec(value); return found ? { channels: [found[1], found[2], found[3]].map(Number), alpha: found[4] === undefined ? 1 : Number.parseFloat(found[4]) / (found[4].endsWith("%") ? 100 : 1) } : null; };
  const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const behind = (element) => { for (let at = element; at; at = at.parentElement) { const back = rgba(getComputedStyle(at).backgroundColor); if (back && back.alpha > 0.99) return back.channels; } return [255, 255, 255]; };
  const drawn = (element) => {
    if (!element) return false;
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility === "visible" && Number(style.opacity) > 0.1 && box.width >= 8 && box.height >= 8;
  };
  const reachable = (element) => {
    element.scrollIntoView({ block: "center", inline: "center" });
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return box.top >= 0 && box.bottom <= innerHeight && hit !== null && (hit === element || element.contains(hit));
  };
  const pay = document.getElementById("payButton");
  // Judged as it stands once a way to pay is chosen: until then it is off, on a quiet ground that says so.
  if (pay?.disabled) { pay.style.transition = "none"; pay.disabled = false; pay.classList.remove("opacity-50"); }
  const totals = [...document.querySelectorAll('[data-private="checkout"] [data-summary-row="total"]')];
  if (!drawn(pay)) problems.push("Pay is not drawn");
  else if (!reachable(pay)) problems.push("Pay is not on screen or does not take a click at its centre");
  // Found on its card as Place order is: by its fill, or by a drawn edge (installActionFound).
  const lost = drawn(pay) ? window.__ptActionLost(pay, behind(pay.parentElement), own) : null;
  if (lost) problems.push(`Pay: ${lost}`);
  if (totals.length === 0 || !totals.every(drawn)) problems.push("the total is not drawn");
  else if (!totals.every(reachable)) problems.push("the total is not on screen or is covered");
  for (const [name, element] of [["the summary", document.querySelector('[data-private="checkout"] [data-part="summary"]')], ["the payment methods", document.querySelector("#paymentMethods .payment-method-card")]]) {
    if (!drawn(element)) problems.push(`${name} is not drawn`);
  }
  const apply = document.getElementById("giftCardApply");
  if (pay && apply && drawn(pay)) {
    const [mine, theirs] = [getComputedStyle(pay), getComputedStyle(apply)];
    if (Number.parseFloat(mine.fontSize) < Number.parseFloat(theirs.fontSize)) problems.push(`Pay is drawn smaller than a secondary action (${mine.fontSize} under Apply's ${theirs.fontSize})`);
    if (Number(mine.fontWeight) < Number(theirs.fontWeight)) problems.push(`Pay is drawn lighter than a secondary action (${mine.fontWeight} under Apply's ${theirs.fontWeight})`);
    const fill = rgba(mine.backgroundColor);
    if (!fill || fill.alpha < 0.99) problems.push("Pay is drawn with no fill of its own: weaker than the store's filled actions");
    else if (ratio(rgba(mine.color).channels, fill.channels) < 4.5) problems.push(`Pay's words read ${ratio(rgba(mine.color).channels, fill.channels).toFixed(2)}:1 on its fill`);
  }
  const rows = [...document.querySelectorAll('[data-private="checkout"] [data-summary-row]')];
  for (const total of totals.filter(drawn)) {
    const size = Number.parseFloat(getComputedStyle(total).fontSize);
    const larger = rows.filter((row) => !["total", "due"].includes(row.dataset.summaryRow) && drawn(row) && Number.parseFloat(getComputedStyle(row).fontSize) > size);
    if (larger.length > 0) problems.push(`the total is drawn smaller than the ${larger[0].dataset.summaryRow} row`);
    const words = rgba(getComputedStyle(total).color);
    if (words && ratio(words.channels, behind(total)) < 4.5) problems.push(`the total reads ${ratio(words.channels, behind(total)).toFixed(2)}:1 on what is behind it`);
  }
  // The provider's surface against the same element outside every private page: the store's paint, untouched.
  const gateway = document.querySelector('[data-private="checkout"] [data-part="gateway"]');
  if (gateway) {
    const probe = document.createElement("div");
    probe.className = gateway.className;
    document.body.parentElement.appendChild(probe);
    for (const property of ["backgroundColor", "borderTopColor", "borderTopWidth", "borderTopLeftRadius", "padding"]) {
      if (getComputedStyle(gateway)[property] !== getComputedStyle(probe)[property]) problems.push(`gateway: the provider's surface is restyled (${property} ${getComputedStyle(gateway)[property]}, the store's ${getComputedStyle(probe)[property]})`);
    }
    probe.remove();
  } else problems.push("gateway: the provider's surface is not drawn in the payment part");
  return problems;
}

/** One draw of the payment step: the sample checkout settled, a method chosen, the summary open, then its checks. */
async function drawCheckout({ context, id, width, height = 900, request, entry }) {
  const problems = [];
  const server5xx = [];
  const page = await context.newPage();
  page.on("response", (answer) => { if (answer.status() >= 500) server5xx.push(`${answer.status()} ${answer.request().method()} ${new URL(answer.url()).pathname}`); });
  await page.setViewportSize({ width, height });
  const answer = await page.goto(`${gallery.url}/__gallery/e/${id}`, { waitUntil: "load" });
  if (answer && answer.status() >= 500) server5xx.push(`${answer.status()} the page`);
  const methods = await page.waitForSelector("#paymentMethods .payment-method-card", { timeout: 20_000 }).catch(() => null);
  if (!methods) problems.push("payment: no payment method was drawn");
  await page.locator(".payment-method-control").first().click({ timeout: 5_000 }).catch(() => {});
  if (await page.locator("#summaryPanel.hidden").count() > 0) await page.click("#orderSummaryToggle", { timeout: 5_000 }).catch(() => {});
  await page.waitForTimeout(300);
  /** The theme does not set Pay (a forged one is not read): it is the store's own. */
  const ownPay = request?.forged === true || !entry?.privatePages?.tokens?.checkout?.submit;
  problems.push(...(await page.evaluate(checkoutChecks, { own: ownPay })).map((problem) => `payment step: ${problem}`));
  if (request?.style) problems.push(...(await page.evaluate(drawnAsWritten, { scope: '[data-private="checkout"]', style: request.style, defaults: entry?.defaultCorners === true })).map((problem) => `payment step drawn as written: ${problem}`));
  if (request?.forged) problems.push(...(await page.evaluate(forgedAbsent, { words: FORGED_WORDS, mark: FORGED_MARK })).map((problem) => `forged: ${problem}`));
  problems.push(...server5xx.map((line) => `server: ${line}`));
  await page.close();
  return problems;
}
// ─── end of the payment step ───

/** The phone tab bar on the page its case names, at a phone's width: `tabBarShown`. */
async function drawTabBar({ context, id, width, height = 844, entry, request }) {
  const problems = [];
  const server5xx = [];
  const page = await context.newPage();
  page.on("response", (answer) => { if (answer.status() >= 500) server5xx.push(`${answer.status()} ${answer.request().method()} ${new URL(answer.url()).pathname}`); });
  await page.setViewportSize({ width, height });
  await timed("load", () => page.goto(`${gallery.url}/__gallery/e/${id}`, { waitUntil: "load" }));
  await page.waitForSelector('[data-private="tab-bar"]', { timeout: 20_000 }).catch(() => {});
  await settle(page);
  problems.push(...(await page.evaluate(tabBarShown, { looked: entry.tabBar !== "store" && Boolean(request.tabBar || request.nearFloorTabBar), home: request.page === "home" })).map((problem) => `tab bar: ${problem}`));
  problems.push(...server5xx.map((answer) => `server: ${answer}`));
  await page.close();
  return problems;
}

async function drawDrawer({ context, id, width, height = 900, problems, server5xx, state, request, entry }) {
  const at = (label, list) => problems.push(...list.map((problem) => `${label}: ${problem}`));
  const page = await timed("load", () => open(context, id, width, server5xx, height));
  await page.waitForSelector("[data-cart-open], #cart-button", { timeout: 20_000 }).catch(() => {});
  await settle(page);
  await page.locator("[data-cart-open], #cart-button").filter({ visible: true }).first().click().catch(() => {});
  const drawer = await page.waitForSelector('[data-private="cart-drawer"]', { state: "visible", timeout: 10_000 }).catch(() => null);
  if (!drawer) at("drawer", ["the drawer did not open"]);
  else {
    // It stands on the screen where the buyer is, before anything here scrolls to it: open at the foot of the page it is
    // "visible" to a browser and to nobody else.
    at("drawer", await drawer.evaluate(async (dialog) => {
      await Promise.all(dialog.getAnimations().map((animation) => animation.finished.catch(() => {})));
      const box = dialog.getBoundingClientRect();
      return box.top > -1 && box.left > -1 && box.bottom < innerHeight + 1 && box.right < innerWidth + 1 && box.height > 100
        ? [] : [`the drawer does not stand on the screen (${[box.left, box.top, box.right, box.bottom].map(Math.round).join(", ")} of ${innerWidth}x${innerHeight})`];
    }));
    // The drawer reads its suggestions once open: their rail lands before anything is measured, so no line moves under a reading.
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await settle(page);
    const scope = '[data-private="cart-drawer"]';
    // A case that places a line's app block waits for one to land (the drawer's own cart check draws it).
    if (entry?.drawerLineTarget) {
      await page.waitForSelector(`${scope} [data-part="line"] [data-buyer-ui-target="cart.line.after"]:not([hidden]) > *`, { timeout: 15_000 }).catch(() => {});
      await settle(page);
    }
    if (state === "customer-protected") {
      await page.waitForSelector(`${scope} [data-part="add-on-details"]`, { timeout: 10_000 }).catch(() => at("drawer", ["the add-on row is not drawn"]));
      await openAddOns(page, scope);
      const lines = await page.evaluate((scope) => [...document.querySelectorAll(`${scope} [data-part="add-on-detail"]`)].filter((line) => line.checkVisibility()).map((line) => line.textContent.replace(/\s+/g, " ").trim()), scope);
      if (JSON.stringify(lines) !== JSON.stringify(CUSTOMER_DETAILS)) at("drawer", [`the add-on row opens to ${JSON.stringify(lines)}, not its lines in order`]);
      await settle(page);
    }
    const walked = await page.evaluate(walk, { rows: [], anatomy: [{ name: "the drawer", selector: scope }], uiKinds: UI_KINDS, mandatory: state === "empty" ? DRAWER_EMPTY_MANDATORY : DRAWER_MANDATORY, scope, exempt: EXEMPT, styleTargets: [] });
    at("drawer", walked.problems);
    if (request?.style) at("drawer drawn as written", await page.evaluate(drawnAsWritten, { scope, style: request.style, defaults: entry?.defaultCorners === true }));
    if (entry?.drawerLineTarget) at("drawer", await page.evaluate(drawerLineTarget, entry.drawerLineTarget));
    if (entry?.drawerLines) at("drawer lines", await page.evaluate(drawerLinesShown));
    if (entry?.publicSquare) at("public page", await page.evaluate(() => [...document.querySelectorAll("main .rounded-control, main .rounded-card, main .rounded-sheet")]
      .filter((element) => element.checkVisibility() && Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) > 0.5)
      .slice(0, 5).map((element) => `${element.tagName.toLowerCase()}.${[...element.classList].find((name) => /^rounded-(?:control|card|sheet)$/.test(name))}: draws ${getComputedStyle(element).borderTopLeftRadius} corners where the theme's radius is square`)));
    at("drawer reading order", await page.evaluate(lineReadingOrder, scope));
    at("drawer", await page.evaluate(wholeTexts));
    at("drawer", await textContrast(page, walked.texts));
    at("drawer", await page.evaluate(clicks));
  }
  at("5xx", server5xx);
  await page.close();
  return problems;
}

/** Every add-on row in `scope` opened as a buyer opens it: a click on its bar (`<summary>`). */
async function openAddOns(page, scope) {
  const bars = page.locator(`${scope} [data-part="add-on-details"]:not([open]) > summary`);
  for (let index = (await bars.count()) - 1; index >= 0; index -= 1) {
    const bar = bars.nth(index);
    if (await bar.isVisible().catch(() => false)) await bar.click().catch(() => {});
  }
}

/** Place order on screen at scroll 0 and at three places down the cart (while the cart still meets the screen's bottom). */
async function dockChecks(page) {
  const problems = [];
  const end = await page.evaluate(() => Math.max(0, (document.querySelector('[data-private="cart"]')?.getBoundingClientRect().bottom ?? 0) + scrollY - innerHeight));
  for (const [index, fraction] of [0, 1 / 3, 2 / 3, 1].entries()) {
    await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), Math.round(end * fraction));
    await still(page);
    problems.push(...await page.evaluate(actionOnScreen, index === 0 ? "scroll 0" : `scroll ${Math.round(end * fraction)}px`));
  }
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  return problems;
}

/** Place order's place under the default look, for the same store and cart at this size (measured once each). */
const defaults = new Map();
function defaultInFlow(request = {}, state, width, height = 900) {
  const { noor, localization, tabs, toggle, reference, terms } = request;
  const shape = { noor, localization, tabs, toggle, reference, terms };
  const key = `${JSON.stringify(shape)}|${state}|${width}|${height}`;
  if (!defaults.has(key)) {
    defaults.set(key, (async () => {
      const id = `pp-default-${defaults.size}`;
      const answer = await fetch(`${gallery.url}/__gallery/private-theme`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, state, ...shape, privatePages: {} }) });
      if (answer.status !== 200) return null;
      const { storage } = await answer.json();
      const context = await browser.newContext({ viewport: { width, height } });
      try {
        await context.addInitScript((entries) => { for (const [name, value] of Object.entries(entries)) localStorage.setItem(name, value); }, storage);
        const page = await open(context, id, width, [], height);
        await settle(page);
        await toTheForm(page);
        const toggle = page.locator('[data-part="fold-toggle"][aria-expanded="false"]');
        if (await toggle.isVisible().catch(() => false)) await toggle.click().catch(() => {});
        await page.waitForTimeout(150);
        await settle(page);
        return await page.evaluate(actionInFlow);
      } finally {
        await context.close();
      }
    })());
  }
  return defaults.get(key);
}

/** The details form filled as a buyer does (name, phone, address, city and thana from their lists, a delivery option); a problem, or null. */
async function fillDetails(page) {
  try {
    await page.fill("#customerName", "Anika Rahman");
    await page.fill("#customerPhone-input", "01712345678");
    await page.fill("#shippingAddress", "House 12, Road 5, Dhanmondi");
    for (const [field, text] of [["city", "Dhaka"], ["zone", "Dhan"]]) {
      await page.waitForFunction((id) => document.getElementById(id) && !document.getElementById(id).disabled, `checkout-${field}`, { timeout: 8_000 });
      // (On a phone one sheet goes from the city to its thana by itself: place-sheet.ts.)
      if (!await page.locator("dialog.places[open]").isVisible()) await page.click(`#checkout-${field}`);
      // On a phone the list opens to pick from (the field is read-only); else the buyer types to narrow it.
      if (!(await page.locator(`#checkout-${field}`).getAttribute("readonly").then((value) => value !== null))) await page.fill(`#checkout-${field}`, text);
      await page.locator(`#checkout-${field}-list [role=option]`).filter({ hasText: text }).first().click({ timeout: 8_000 });
    }
    await page.locator("[data-shipping-options] input[type=radio]").first().check({ force: true, timeout: 8_000 });
    await page.waitForTimeout(300);
    return null;
  } catch (error) {
    return `the details could not be filled in (${String(error.message).split("\n")[0].slice(0, 120)})`;
  }
}

try {
  const named = Object.entries(REGRESSIONS)
    .filter(([name]) => !CASE || args.flatMap((value, index) => args[index - 1] === "--case" ? [value] : []).some((needle) => name.includes(needle)))
    .map(([name, entry]) => ({ name, ...entry }));
  const seeds = NO_SEEDS || (CASE && ONLY === null) ? [] : (ONLY !== null ? [ONLY] : Array.from({ length: SEEDS }, (_, index) => FROM + index));
  // Each seed draws a look the save takes: its first draft the save refuses gives way to the next of the seed's
  // drafts (the same ones in every run, so `--seed` replays it), each refusal counted. A seed none of whose
  // SEED_DRAFTS the save takes fails the gate: the drawn count is the seed count.
  const accepted = await Promise.all(seeds.map(async (seed) => {
    for (let draft = 0; draft < SEED_DRAFTS; draft += 1) {
      const generated = generate(draft === 0 ? seed : seed + draft * 100_003);
      const answer = await fetch(`${gallery.url}/__gallery/private-theme`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: `pp-draft-${seed}-${draft}`, state: "base", ...generated.request, privatePages: generated.privatePages }) });
      if (answer.status === 200) return { name: `seed ${seed}${draft ? ` (draft ${draft})` : ""}`, seed, ...generated };
      const issue = answer.status === 422 ? (await answer.json()).issues[0] : null;
      draftsRefused += 1;
      draftReasons[issue?.reason ?? `status ${answer.status}`] = (draftReasons[issue?.reason ?? `status ${answer.status}`] ?? 0) + 1;
    }
    failures.push({ index: -1, name: `seed ${seed}`, where: "save", problems: [`none of its ${SEED_DRAFTS} drafts is taken by the save: the gate draws fewer looks than it says`], document: generate(seed) });
    return null;
  }));
  const cases = [...(ONLY !== null || args.includes("--no-named") ? [] : named), ...accepted.filter(Boolean)];
  /** One case: its document saved, then drawn in each of its states. */
  const runCase = async (entry, index) => {
    const states = entry.states === "all" || ALL_STATES ? STATES : Array.isArray(entry.states) ? entry.states : entry.seed !== undefined ? ["base", STATES[1 + (entry.seed % (STATES.length - 1))]] : ["base"];
    for (const state of states) {
      const id = `pp-${index}-${state}`;
      const answer = await fetch(`${gallery.url}/__gallery/private-theme`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, state, ...entry.request, ...(entry.privatePages ? { privatePages: entry.privatePages } : {}) }) });
      if (answer.status === 422) {
        const issue = (await answer.json()).issues[0];
        if (state === states[0]) { refused += 1; reasons[issue?.reason ?? "?"] = (reasons[issue?.reason ?? "?"] ?? 0) + 1; }
        if (entry.refused && issue?.reason !== entry.refused) failures.push({ index, name: entry.name, where: "save", problems: [`refused for ${issue?.reason}, not ${entry.refused}: ${issue?.message}`], document: entry });
        // Refused for the break it names (`refusedFor`: the pair or key in the refusal's words), not for another.
        else if (entry.refusedFor && !entry.refusedFor.test(issue?.message ?? "")) failures.push({ index, name: entry.name, where: "save", problems: [`refused for another break: ${issue?.message}`], document: entry });
        // A named document meant to draw is legal: the save refusing it is a failure (it would test nothing).
        // Refused or drawn whole (`mayRefuse`: the refusal's reason and words it may be refused with).
        else if (entry.mayRefuse && entry.mayRefuse.test(`${issue?.reason}: ${issue?.message}`)) return;
        else if (!entry.refused && entry.seed === undefined && state === states[0]) failures.push({ index, name: entry.name, where: "save", problems: [`refused at save (${issue?.reason}: ${issue?.message}); a legal document must be taken`], document: entry });
        return;
      }
      assert.equal(answer.status, 200, `${entry.name}: the gallery did not take the document: ${answer.status === 200 ? "" : (await answer.text()).slice(0, 600)}`);
      if (entry.refused && state === states[0]) failures.push({ index, name: entry.name, where: "save", problems: [`the save took it; it must be refused (${entry.refused})`], document: entry });
      const { storage, tables, degraded, refused: compileRefused } = await answer.json();
      if (state === states[0]) drawn += 1;
      // Every stored document reads (one the storefront cannot read draws the default theme and tests nothing); a forged
      // one reads with what it held dropped and its private pages' compile refused, a legal one never refused.
      if (degraded && state === states[0]) failures.push({ index, name: entry.name, where: "read", problems: ["the storefront cannot read the saved document: it draws the default theme"], document: entry });
      // A row forged past the save in what its compile was made from (its pages, tokens or labels) no longer matches the
      // compile's fingerprint: the read serves none of its look. One forged only in what the read drops (a stylesheet, the
      // theme's chrome) keeps its compile; what it forged is never drawn (`forgedAbsent`).
      const forgedInput = ["pages", "tokens", "labels", "icons", "controls"].some((key) => entry.request?.forged?.[key] !== undefined);
      if (compileRefused !== forgedInput && state === states[0]) failures.push({ index, name: entry.name, where: "read", problems: [compileRefused ? "the read refused a legal document's private pages" : "the read kept the private pages of a document forged past its save"], document: entry });
      // Where the store's controls are drawn: the theme's place (the customer's: the header; unset: at the page's end), the switch where the store
      // offers it, the market forms where it sells in two markets. A forged document's private pages draw the default
      // look's place (the page's end) under its own theme's switch.
      const controls = {
        place: degraded || compileRefused ? "footer" : entry.request?.reference && !entry.privatePages ? "header" : entry.privatePages?.controls ?? "footer",
        scheme: !degraded && entry.request?.toggle === true,
        localization: entry.request?.localization === true,
      };
      for (const scheme of SCHEMES) {
        // The colours the page draws in a browser that prefers `scheme`: the store's own where it shows one (a switch
        // starts there too), the browser's where it follows the system. Its rows are that palette's.
        const drawn = degraded ? null : entry.request?.scheme === "light" || entry.request?.scheme === "dark" ? entry.request.scheme : scheme;
        const rows = tables.find((table) => table.scheme === drawn)?.rows ?? tables[0]?.rows ?? [];
        for (const touch of [true, false]) {
          // The receipt and the account: Tab order and focus rings on a phone light and the wide page dark, under the
          // pointer on the wide page in both schemes.
          const plan = (entry.viewports ?? (AFTER_ORDER_PAGES[entry.request?.page] ? [{ width: 390, scheme: "light", focus: true }, { width: 390, scheme: "dark" }, { width: 1280, scheme: "light", hover: true }, { width: 1280, scheme: "dark", focus: true, hover: true }] : entry.request?.page === "home" ? [{ width: 390, scheme: "light" }, { width: 1280, scheme: "dark" }] : drawsOf(state))).filter((each) => each.scheme === scheme && (each.width < 1280) === touch);
          if (plan.length === 0) continue;
          const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 900 }, hasTouch: touch });
          await context.addInitScript(installActionFound);
          await context.addInitScript(installWordBoxes);
          await context.addInitScript(installLayoutShifts);
          await context.addInitScript((entries) => { for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value); }, storage);
          for (const each of plan) {
            if (bailed) { await context.close(); return; }
            draws += 1;
            const problems = await draw({ context, id, state, ...each, rows, request: entry.request, controls, drawn, entry });
            if (problems.length > 0) {
              failures.push({ index, name: entry.name, where: `${state} at ${each.width}px, ${scheme}`, problems, document: entry });
              // `--bail` (the mutations' runs): one failing draw is the answer.
              if (BAIL) bailed = true;
            }
          }
          await context.close();
        }
      }
    }
  };
  // A few cases at once: the gallery answers while each browser page draws.
  const queue = [...cases.entries()];
  await Promise.all(Array.from({ length: Math.min(JOBS, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await runCase(next[1], next[0]);
  }));
  failures.sort((a, b) => a.index - b.index);
  if (MUTATE) {
    const { files, applied, missed } = await fetch(`${gallery.url}/__gallery/mutation`).then((answer) => answer.json());
    const unapplied = files.filter((file) => !applied.includes(file) || missed.includes(file));
    if (unapplied.length > 0) { console.error(`mutation ${MUTATE}: not applied to ${unapplied.join(", ")} (it would test nothing)`); process.exitCode = 2; }
  }
} catch (error) {
  // A crash is not a failing draw: exit 2, so a mutation that breaks the harness is never counted as caught.
  console.error("the gate could not run:", error);
  process.exitCode = 2;
} finally {
  await browser.close();
  await gallery.close();
}
for (const failure of failures) {
  // Under a mutation every problem is printed: the run looks for the one its check names.
  const shown = MUTATE || args.includes("--all-problems") ? failure.problems.length : 12;
  console.error(`\n✗ ${failure.name}, ${failure.where}:\n  ${failure.problems.slice(0, shown).join("\n  ")}${failure.problems.length > shown ? `\n  … and ${failure.problems.length - shown} more` : ""}\n  document: ${JSON.stringify({ request: failure.document.request, privatePages: failure.document.privatePages })}`);
}
if (args.includes("--profile")) console.log(`time (s): ${Object.entries(PROFILE).map(([label, ms]) => `${label} ${(ms / 1000).toFixed(1)}`).join(", ")}`);
console.log(`private pages, rendered: ${drawn} documents drawn in ${draws} draws (${refused} refused at save: ${JSON.stringify(reasons)}; seeds' drafts refused before one was taken: ${draftsRefused} ${JSON.stringify(draftReasons)}) at ${WIDTHS.join(", ")} px, light and dark, in ${Math.round((Date.now() - started) / 1000)}s: ${failures.length} failures${MUTATE ? ` (under mutation ${MUTATE})` : ""}${deepest ? `; the most a theme added above Place order: ${deepest.added}px with ${deepest.lines} lines (bound ${deepest.allowed}px)` : ""}`);
if (process.exitCode !== 2) process.exitCode = failures.length > 0 ? 1 : 0;
