// `pnpm quality:storefront --press quick|deep` (docs/STOREFRONT-QUALITY.md):
// the shop used like a buyer. Every page of the goods (gallery/goods.ts) and
// of the setting pairs is opened on its phone or computer and used from end
// to end (buyer.mjs); each cause found is then done again on a quieter
// machine and filmed. What does not happen twice is said so, and a time that
// was only the machine's is dropped.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { buyer, installOn } from "./buyer.mjs";
import { HEIGHTS, browserOptions, seedStorage, startServer, storages, workerContext } from "./gallery.mjs";
import { groupCauses, makeFilms, writePressReport } from "./press-report.mjs";

const RUNS = {
  // `spread`: on how many pages the same part of a header or footer is used; `core`: the parts that sell.
  quick: { goods: 60, pair: 76, spread: 2, core: 60, seconds: 60, films: 1 },
  deep: { goods: Infinity, pair: Infinity, spread: 6, core: Infinity, seconds: 90, films: 2 },
};
/** A cart holds the most to use: every line, the summary and a form. */
const secondsFor = (row, seconds) => (row.page === "cart" ? seconds * 1.8 : seconds);
/** A photo's way over a buyer's line, the first time. */
const PHOTO_MS = 120;
/** Findings a busy machine makes: they count only when they happen again on a quiet one. */
const TIMED = new Set(["slow-answer", "slow-done", "late-shift", "photo-blinks", "content-blinks", "comes-uninvited"]);

/**
 * No page holds a run up: one whose browser no longer answers is closed after
 * its time, which ends whatever still waits for it.
 */
async function within(seconds, page, work) {
  let late = false;
  let timer;
  const limit = new Promise((_, fail) => { timer = setTimeout(() => { late = true; void page.close().catch(() => {}); fail(new Error(`The page did not answer for ${seconds} s and was closed.`)); }, seconds * 1000); });
  const doing = work();
  doing.catch(() => {});
  try { return await Promise.race([doing, limit]); } finally { clearTimeout(timer); if (!late) await doing.catch(() => {}); }
}

/** A page of the gallery, open, watched and ready to be used. */
async function openEntry(contexts, server, { id, row, storage }) {
  const width = Number(row.width);
  const touch = width < 1024;
  const context = touch ? contexts.phone : contexts.computer;
  await context.clearCookies();
  const page = await context.newPage();
  await page.setViewportSize({ width, height: HEIGHTS[width] });
  await installOn(page);
  await seedStorage(page, id, storage);
  const response = await page.goto(`${server.url}/__gallery/e/${id}`, { waitUntil: "load", timeout: 90_000 });
  if (!response || response.status() >= 400) { await page.close(); throw new Error(`The page answered ${response?.status() ?? 0}.`); }
  return { page, touch };
}

export async function runPress(args) {
  const { chromium } = await import("playwright");
  const run = RUNS[args.press];
  const cores = availableParallelism();
  const pages = args.pages ?? Math.max(2, Math.min(170, Math.floor(cores * 2.5)));
  const serverCount = args.servers ?? Math.max(1, Math.min(28, Math.round(pages / 6)));
  const out = args.out;
  for (const folder of ["films"]) { rmSync(join(out, folder), { recursive: true, force: true }); mkdirSync(join(out, folder), { recursive: true }); }
  const began = Date.now();
  const since = () => `${Math.round((Date.now() - began) / 1000)}s`;
  const first = await startServer({ photoMs: PHOTO_MS });
  const servers = [first];
  // Several browsers: one process that draws every page would be the narrow place.
  const browsers = await Promise.all(Array.from({ length: Math.max(1, Math.ceil(pages / 8)) }, () => chromium.launch(browserOptions())));
  const stop = async () => { await Promise.all(browsers.map((browser) => browser.close().catch(() => {}))); for (const server of servers) server.stop(); };
  process.once("SIGINT", () => void stop().then(() => process.exit(130)));
  const contextsOf = async (browser, server) => ({ phone: await workerContext(browser, server.url, true, "no-preference"), computer: await workerContext(browser, server.url, false, "no-preference") });
  try {
    const jobs = [];
    const sets = {};
    for (const set of ["goods", "pair"]) {
      sets[set] = await (await fetch(`${first.url}/__gallery/pairs.json?set=${set}&seed=${args.seed}`)).json();
      let own = sets[set].rows.map((row, index) => ({ id: `${set}-${args.seed}-${index}`, index, row }))
        // Paper and a browser without scripts have nothing to press; a state is what the buyer's own presses lead to.
        .filter(({ row }) => !["print", "scriptless"].includes(row.state));
      if (args.only.length) own = own.filter(({ id, row }) => args.only.every((part) => (/^(?:goods|pair)-\d+-\d+$/.test(part) ? args.only.includes(id) : part.split("|").some((each) => `${Object.entries(row).map(([key, value]) => `${key}=${value}`).join(",")},`.includes(`${each},`)))));
      else own = own.slice(0, args.rows ?? run[set]);
      const known = await storages(first.url, set, args.seed, own.map(({ index }) => index));
      jobs.push(...own.map((job) => ({ ...job, storage: known.get(job.id).storage })));
    }
    if (jobs.length === 0) throw new Error("No page matches --only: nothing was pressed.");
    // One page of each kind first, alone: Vite finds every dependency, and the shared module cache is written once.
    const warm = await contextsOf(browsers[0], first);
    for (const kind of ["product", "cart", "category", "home", "sample-checkout"]) {
      const job = jobs.find(({ row }) => row.page === kind);
      if (!job) continue;
      const opened = await openEntry(warm, first, job).catch(() => null);
      await opened?.page.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => {});
      await opened?.page.close();
    }
    servers.push(...await Promise.all(Array.from({ length: Math.min(serverCount, jobs.length) - 1 }, () => startServer({ photoMs: PHOTO_MS }))));
    console.log(`${jobs.length} pages to use (${jobs.filter(({ id }) => id.startsWith("goods")).length} of ${sets.goods.rows.length} goods, ${jobs.filter(({ id }) => id.startsWith("pair")).length} of ${sets.pair.rows.length} pairs, seed ${args.seed}), ${pages} at once over ${servers.length} servers; ready after ${since()}`);

    // The same part of the shop on the same kind of device is used on a few pages, the buying part on every one.
    const taken = new Map();
    const keyFor = (row, name, core) => `${name}|${row.look}|${Number(row.width) < 1024 ? "phone" : "computer"}${core ? "" : `|${row.locale === "ar" ? "rtl" : ""}`}`;
    const takeFor = (row) => (name, core) => {
      const key = keyFor(row, name, core);
      const count = taken.get(key) ?? 0;
      if (count >= (core ? run.core : run.spread)) return false;
      taken.set(key, count + 1);
      return true;
    };
    const work = async (list, width, task) => {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(width, list.length) }, async (_, worker) => {
        const server = servers[worker % servers.length];
        const contexts = await contextsOf(browsers[worker % browsers.length], server);
        while (next < list.length) await task(list[next++], contexts, server);
        await Promise.all([contexts.phone.close(), contexts.computer.close()]);
      }));
    };
    const results = [];
    await work(jobs, pages, async (job, contexts, server) => {
      const result = { id: job.id, row: job.row, findings: [], uses: 0, left: [], error: null, ms: 0 };
      const at = Date.now();
      let page = null;
      try {
        const opened = await openEntry(contexts, server, job);
        page = opened.page;
        const visitor = await buyer(page, { touch: opened.touch, row: job.row, deep: args.press === "deep", take: takeFor(job.row), until: Date.now() + secondsFor(job.row, run.seconds) * 1000 });
        try { await within(secondsFor(job.row, run.seconds) * 2 + 60, page, () => visitor.usePage()); } finally { result.findings = visitor.found; result.uses = visitor.done.uses; result.left = visitor.done.left; result.spent = visitor.done.spent; }
      } catch (error) {
        result.error = String(error?.message ?? error).split("\n")[0].slice(0, 300);
      } finally { await page?.close().catch(() => {}); }
      result.ms = Date.now() - at;
      results.push(result);
      if (results.length % 50 === 0) console.log(`  ${results.length}/${jobs.length} (${since()})`);
    });
    const used = since();

    // Each cause again, on a quieter machine, on film.
    const causes = groupCauses(results);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const retakes = causes.flatMap((cause) => cause.examples.slice(0, TIMED.has(cause.rule) ? 2 : run.films).filter((example) => example.trail.length > 0).map((example) => ({ cause, example })));
    const again = async (list, width) => work(list, width, async ({ cause, example }, contexts, server) => {
      if (TIMED.has(cause.rule) && cause.seen === true && example.frames) return;
      let page = null;
      try {
        const opened = await openEntry(contexts, server, byId.get(example.id));
        page = opened.page;
        const visitor = await buyer(page, { touch: opened.touch, row: byId.get(example.id).row });
        const film = await filmOf(page);
        const outcome = await within(60, page, () => visitor.follow(example.trail, cause.rule, film));
        const same = visitor.found.find((finding) => finding.rule === cause.rule && finding.at === cause.at);
        cause.seen = cause.seen === true || Boolean(same);
        if (same || !TIMED.has(cause.rule)) example.frames = film.frames(outcome, same ?? example);
        if (same) { example.message = same.message; example.photo = same.photo; }
        if (outcome?.second !== undefined && outcome.second !== null) example.message += outcome.second <= 100 ? ` The second time ${outcome.second} ms: its code comes with the press.` : ` The second time ${outcome.second} ms.`;
      } catch { cause.seen ??= null; } finally { await page?.close().catch(() => {}); }
    });
    const slow = retakes.filter(({ cause }) => TIMED.has(cause.rule));
    await again(retakes.filter((each) => !slow.includes(each)), Math.min(pages, Math.ceil(cores * 0.75)));
    await again(slow, Math.max(2, Math.floor(cores / 4)));
    const films = await browsers[0].newPage();
    await makeFilms(films, out, causes);
    // A photo that was never blank on film was only late to say it is there.
    const kept = causes.filter((cause) => !(TIMED.has(cause.rule) && cause.seen !== true) && !(cause.rule === "photo-blinks" && cause.blank === false));
    // What a second visit did not show again is kept apart: a chance of the machine more often than a fault of the shop.
    const [once, sure] = [kept.filter((cause) => cause.seen === false), kept.filter((cause) => cause.seen !== false)];
    // Out of time on every page that has them: nobody has pressed these, on this look and kind of device.
    const never = [...new Set(results.flatMap((result) => result.left.map(([name, core]) => keyFor(result.row, name, core))))].filter((key) => !taken.has(key)).sort();
    const report = {
      seed: args.seed, mode: args.press, pages: results.length, uses: results.reduce((sum, result) => sum + result.uses, 0), never,
      seconds: Math.round((Date.now() - began) / 1000), used, errors: results.filter((result) => result.error).map(({ id, error }) => ({ id, error })), dropped: causes.length - kept.length, causes: sure, once,
      spent: Object.fromEntries(Object.entries(results.flatMap((result) => Object.entries(result.spent ?? {})).reduce((sum, [name, ms]) => ({ ...sum, [name]: (sum[name] ?? 0) + ms }), {})).toSorted((a, b) => b[1] - a[1]).map(([name, ms]) => [name, Math.round(ms / 1000)])),
      slowest: results.toSorted((a, b) => b.ms - a.ms).slice(0, 5).map(({ id, ms, uses }) => ({ id, ms, uses })),
    };
    const file = writePressReport(out, report);
    console.log(`\n${report.pages} pages, ${report.uses} uses, ${sure.length} causes (${once.length} more seen once, ${report.dropped} only while the machine was busy), ${report.errors.length} errors, ${never.length} of ${never.length + taken.size} kinds of control never used for want of time; used after ${used}, done after ${since()}`);
    for (const [rule, own] of Object.entries(Object.groupBy(sure, (cause) => cause.rule))) console.log(`  ${rule.padEnd(16)} ${String(own.length).padStart(4)} causes on ${new Set(own.flatMap((cause) => cause.ids)).size} pages`);
    for (const { id, error } of report.errors.slice(0, 6)) console.log(`  error ${id}: ${error}`);
    console.log(`Seconds by what was done: ${Object.entries(report.spent).map(([name, seconds]) => `${name} ${seconds}`).join(", ")}; the slowest page ${report.slowest[0]?.id} ${Math.round((report.slowest[0]?.ms ?? 0) / 1000)}s`);
    console.log(`Report: ${file}`);
    return sure.length > 0 || report.errors.length > 0 ? 1 : 0;
  } finally {
    await stop();
  }
}

/** Every picture the browser draws between `start` and `stop`, with its time. */
async function filmOf(page) {
  const session = await page.context().newCDPSession(page);
  const shots = [];
  session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    shots.push({ data, at: metadata.timestamp * 1000 });
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  return {
    start: () => session.send("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 }),
    stop: async () => { await session.send("Page.stopScreencast").catch(() => {}); await session.detach().catch(() => {}); },
    /** Three to five of them: before, the first answer, the worst moment, the end. */
    frames: (outcome, finding) => {
      if (shots.length === 0) return null;
      const t0 = outcome?.t0 ?? shots[0].at;
      const timed = shots.map(({ data, at }) => ({ data, t: Math.round(at - t0) }));
      const before = timed.findLast(({ t }) => t <= 0) ?? timed[0];
      const after = timed.filter(({ t }) => t > 0);
      const near = (t) => after.toSorted((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
      const picked = [before, after[0], ...(finding?.t ? [near(finding.t)] : []), after[Math.floor(after.length / 2)], after.at(-1)].filter(Boolean);
      const boxAt = (t) => outcome?.frames?.toSorted((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0]?.box ?? outcome?.spot?.box ?? null;
      return [...new Set(picked)].toSorted((a, b) => a.t - b.t).slice(0, 5).map((shot) => ({ ...shot, label: shot === before ? "before" : `${shot.t} ms`, box: boxAt(Math.max(0, shot.t)) }));
    },
  };
}
