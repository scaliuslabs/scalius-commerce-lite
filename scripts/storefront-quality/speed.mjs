// `pnpm quality:storefront --speed` (docs/STOREFRONT-QUALITY.md): Lighthouse
// on the pages a buyer goes through, in every built-in theme, phone profile,
// the median of three. The pages come from the built Worker (`pnpm build`
// first) in the platform's own runtime, over the gallery's fixture API; photos
// are real WebP files of a photo's weight. The least scores are in limits.mjs.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompressSync, constants } from "node:zlib";
import { builtWorker } from "../check-worker-boot.mjs";
import { browserOptions, startServer } from "./gallery.mjs";
import { LIMITS } from "./limits.mjs";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const LIGHTHOUSE = require.resolve("lighthouse/cli/index.js");
const KINDS = Object.keys(LIMITS.speed);
const PAGES = ["home", "listing", "search", "product-colours", "cart", "checkout"];
/** Lighthouse's own profiles: a middling phone on a slow line, a computer. */
const PROFILES = { phone: [], computer: ["--preset=desktop"] };
const TEXT = /^(?:text\/|application\/(?:json|javascript|manifest\+json)|image\/svg)/;

/** Photos as a shop has them: the gallery's drawing with a photo's grain, so a file weighs what a photo of its size weighs. */
function photoMaker(gallery) {
  const sharp = createRequire(require.resolve("miniflare"))("sharp");
  const made = new Map();
  return (path) => {
    if (!made.has(path)) made.set(path, (async () => {
      const width = Math.min(1600, Number(/\/(\d+)\.webp$/.exec(path)?.[1] ?? 1600));
      const drawing = Buffer.from(await (await fetch(`${gallery}${path}`)).arrayBuffer());
      const flat = await sharp(drawing).resize({ width }).removeAlpha().png().toBuffer({ resolveWithObject: true });
      const { width: w, height: h } = flat.info;
      const grain = await sharp({ create: { width: Math.ceil(w / 2), height: Math.ceil(h / 2), channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 14 } } }).resize(w, h, { fit: "fill" }).png().toBuffer();
      return sharp(flat.data).composite([{ input: grain, blend: "soft-light" }]).webp({ quality: 75 }).toBuffer();
    })());
    return made.get(path);
  };
}

/** One theme's shop at an address of its own: the built Worker, its API answered by the gallery's fixtures, everything compressed as at the edge. */
export async function openShop({ miniflare: { Miniflare, convertV4MiniflareOptions, Log, LogLevel }, workerOptions }, gallery, photo, entry) {
  let origin = "";
  const api = `${gallery}/__gallery/api/${entry.id}`;
  const own = (text) => text.replaceAll(gallery, origin);
  const askApi = async (path, method, headers, body) => {
    const response = await fetch(`${api}${path}`, { method, headers: { "content-type": headers["content-type"] ?? "application/json" }, body: method === "GET" || method === "HEAD" ? undefined : body });
    return { status: response.status, type: response.headers.get("content-type") ?? "application/json", text: own(await response.text()) };
  };
  const worker = new Miniflare(convertV4MiniflareOptions({
    ...workerOptions, log: new Log(LogLevel.ERROR),
    serviceBindings: { ...workerOptions.serviceBindings, BACKEND_API: async (request) => {
      const url = new URL(request.url);
      const answer = await askApi(`${url.pathname}${url.search}`, request.method, Object.fromEntries(request.headers), await request.text());
      return new Response(answer.text, { status: answer.status, headers: { "content-type": answer.type } });
    } },
  }));
  await worker.ready;
  const server = createServer((request, response) => void (async () => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const send = (status, headers, content) => {
      const compress = TEXT.test(headers["content-type"] ?? "") && /\bbr\b/.test(request.headers["accept-encoding"] ?? "") && content.length > 200;
      const { "content-length": _length, "content-encoding": _encoding, "transfer-encoding": _transfer, ...rest } = headers;
      response.writeHead(status, { ...rest, ...(compress ? { "content-encoding": "br", vary: "accept-encoding" } : {}) });
      response.end(compress ? brotliCompressSync(content, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }) : content);
    };
    const path = request.url ?? "/";
    if (path.startsWith("/__gallery/media/")) return send(200, { "content-type": "image/webp", "cache-control": "public, max-age=31536000, immutable" }, await photo(path));
    if (path.startsWith("/api/v1/")) {
      const answer = await askApi(path, request.method, request.headers, body);
      return send(answer.status, { "content-type": answer.type, "cache-control": "no-store" }, Buffer.from(answer.text));
    }
    const answer = await worker.dispatchFetch(`${origin}${path}`, { method: request.method, headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => !["host", "connection", "accept-encoding"].includes(name))), body: ["GET", "HEAD"].includes(request.method) ? undefined : body, redirect: "manual" });
    let content = Buffer.from(await answer.arrayBuffer());
    const headers = Object.fromEntries(answer.headers);
    // What the browser holds when it gets here: the payment step's hand-off from the cart.
    if (/text\/html/.test(headers["content-type"] ?? "") && entry.before) {
      const [, script] = /^<script>([\s\S]*)<\/script>$/.exec(own(entry.before)) ?? [];
      content = Buffer.from(content.toString().replace(/<meta charset=[^>]*>/i, (charset) => `${charset}<script>${script}</script>`));
      // The page's own rule for scripts, with this one named in it.
      const allowed = `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
      for (const name of ["content-security-policy", "content-security-policy-report-only"]) if (headers[name]) headers[name] = headers[name].replace(/script-src(-elem)? /g, (rule) => `${rule}${allowed} `);
    }
    return send(answer.status, headers, content);
  })().catch((error) => { response.writeHead(500); response.end(String(error)); }));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: async () => { server.closeAllConnections(); server.close(); await worker.dispose().catch(() => {}); } };
}

const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

export async function runSpeed(args) {
  const { chromium } = await import("playwright");
  const out = args.out;
  rmSync(join(out, "speed"), { recursive: true, force: true });
  mkdirSync(join(out, "speed"), { recursive: true });
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "scalius-speed-")));
  const gallery = await startServer();
  const results = [];
  try {
    const built = await builtWorker("storefront", {}, scratch);
    const photo = photoMaker(gallery.url);
    const { entries } = await (await fetch(`${gallery.url}/__gallery/themes.json`)).json();
    const jobs = entries.filter(({ page }) => PAGES.includes(page)).flatMap((entry) => Object.keys(PROFILES).map((profile) => ({ ...entry, profile })))
      .filter(({ id, profile }) => args.only.length === 0 || args.only.every((part) => part.split("|").some((each) => `${id}-${profile}`.includes(each))));
    // Few at once: a score is a time, and a busy processor is not a phone.
    const width = Math.max(1, Math.min(8, args.pages ?? Math.floor(availableParallelism() / 8)));
    await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const shop = await openShop(built, gallery.url, photo, job);
        const port = 20_000 + Math.floor(Math.random() * 20_000);
        const folder = mkdtempSync(join(scratch, "profile-"));
        const browser = await chromium.launchPersistentContext(folder, { ...browserOptions(), args: [`--remote-debugging-port=${port}`] });
        try {
          const page = await browser.newPage();
          await page.goto(`${shop.origin}/health`);
          await page.evaluate((storage) => { for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value); }, JSON.parse(JSON.stringify(job.storage).replaceAll(gallery.url, shop.origin)));
          // Once before it counts: a shop's page is not the first one its Worker ever draws.
          await page.goto(`${shop.origin}${job.path}`, { waitUntil: "load" });
          await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
          await page.close();
          const runs = [];
          for (let run = 0; run < 3; run += 1) {
            // A process of its own: two runs in one would share their clock's marks.
            const file = join(scratch, `${job.id}-${job.profile}-${run}`);
const once = () => execute(process.execPath, [LIGHTHOUSE, `${shop.origin}${job.path}`, `--port=${port}`, ...PROFILES[job.profile], "--quiet", "--output=json", "--output=html", `--output-path=${file}`, `--only-categories=${KINDS.join(",")}`], { maxBuffer: 1 << 26 });
            // Its own browser protocol gives up now and then: once more, then it is this page's fault.
            await once().catch(once);
            runs.push({ lhr: JSON.parse(readFileSync(`${file}.report.json`, "utf8")), report: `${file}.report.html` });
          }
          const scores = Object.fromEntries(KINDS.map((kind) => [kind, Math.round(median(runs.map(({ lhr }) => lhr.categories[kind]?.score ?? 0)) * 100)]));
          const middle = runs.toSorted((a, b) => a.lhr.categories.performance.score - b.lhr.categories.performance.score)[1];
          copyFileSync(middle.report, join(out, "speed", `${job.id}-${job.profile}.html`));
          // What costs points: every weighed audit that is not full, by what it takes away.
          const costs = KINDS.flatMap((kind) => {
            const refs = middle.lhr.categories[kind].auditRefs;
            const total = refs.reduce((sum, ref) => sum + ref.weight, 0);
            return refs.filter((ref) => ref.weight > 0 && middle.lhr.audits[ref.id].score !== null && middle.lhr.audits[ref.id].score < 0.995).map((ref) => {
              const audit = middle.lhr.audits[ref.id];
              return { kind, id: ref.id, title: audit.title, value: audit.displayValue ?? "", points: Math.round((ref.weight / total) * (1 - audit.score) * 1000) / 10, nodes: (audit.details?.items ?? []).slice(0, 4).map((item) => item.node?.selector ?? item.url ?? item.source ?? item.description ?? "").filter(Boolean).map((each) => String(each).slice(0, 140)) };
            });
          }).toSorted((a, b) => b.points - a.points);
          const helps = Object.values(middle.lhr.audits).filter((audit) => audit.score !== null && audit.score < 0.9 && (audit.metricSavings?.LCP > 50 || audit.metricSavings?.TBT > 50 || audit.metricSavings?.FCP > 50)).map((audit) => `${audit.title} (${Object.entries(audit.metricSavings).filter(([, value]) => value > 0).map(([name, value]) => `${name} ${Math.round(value)}`).join(", ")})`);
          const metric = (id) => Math.round((middle.lhr.audits[id]?.numericValue ?? 0) * 100) / 100;
          results.push({ id: job.id, look: job.look, page: job.page, profile: job.profile, scores, lcp: metric("largest-contentful-paint"), tbt: metric("total-blocking-time"), cls: metric("cumulative-layout-shift"), url: middle.lhr.finalDisplayedUrl.replace(shop.origin, ""), costs, helps, bytes: middle.lhr.audits["total-byte-weight"]?.numericValue ?? null });
          console.log(`  ${job.id} ${job.profile}: ${KINDS.map((kind) => scores[kind]).join(" / ")}`);
        } catch (error) {
          results.push({ id: job.id, look: job.look, page: job.page, profile: job.profile, error: String(error?.message ?? error).split("\n")[0] });
          console.log(`  ${job.id} ${job.profile}: ${String(error?.message ?? error).split("\n")[0]}`);
        } finally {
          await browser.close().catch(() => {});
          await shop.close();
        }
      }
    }));
  } finally {
    gallery.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
  results.sort((a, b) => b.profile.localeCompare(a.profile) || a.look.localeCompare(b.look) || PAGES.indexOf(a.page) - PAGES.indexOf(b.page));
  const PRIVATE = ["search", "cart", "checkout"];
  const judged = (page, kind) => kind !== "seo" || !PRIVATE.includes(page);
  const low = (result) => KINDS.filter((kind) => judged(result.page, kind) && result.scores && result.scores[kind] < LIMITS.speed[kind]);
  const lines = results.map((result) => (result.error ? `${result.id} ${result.profile}: ${result.error}` : [
    `${result.profile.padEnd(9)} ${result.look.padEnd(19)} ${result.page.padEnd(16)} ${KINDS.map((kind) => `${kind} ${String(result.scores[kind]).padStart(3)}${low(result).includes(kind) ? "!" : " "}`).join("  ")}  ${result.bytes ? `${Math.round(result.bytes / 1024)} KB` : ""}`,
    ...result.costs.filter((cost) => judged(result.page, cost.kind)).slice(0, 6).map((cost) => `    -${cost.points} ${cost.kind}: ${cost.title}${cost.value ? ` (${cost.value})` : ""}${cost.nodes.length ? `: ${cost.nodes.join(" | ")}` : ""}`),
    ...(result.helps.length ? [`    would help: ${result.helps.slice(0, 5).join("; ")}`] : []),
  ].join("\n")));
  writeFileSync(join(out, "speed.json"), `${JSON.stringify(results, null, 1)}\n`);
  writeFileSync(join(out, "speed.txt"), `${lines.join("\n")}\n`);
  console.log(`${lines.join("\n")}\nReport: ${join(out, "speed.txt")}, each page's own in ${join(out, "speed")}`);
  return results.some((result) => result.error || low(result).length > 0) ? 1 : 0;
}
