#!/usr/bin/env node
/**
 * Storefront render-speed check: server TTFB (edge-cache miss and hit) and
 * browser LCP/CLS on a phone (390 px, slow 4G, 4x CPU) and a desktop profile.
 *
 *   node scripts/storefront-perf.mjs --base http://localhost:4391 \
 *     --d1-explorer http://localhost:8811 [--json] [--runs 3] [--sparse]
 *
 * Hit TTFB is judged at the edge: against a remote base the round trip of
 * the edge's own /cdn-cgi/trace on the same connection is subtracted.
 * GET-only unless `--d1-explorer` points at a local Wrangler API explorer.
 * That option atomically advances the local store dependency and clock;
 * without it the first request of each page is reported as "first" (miss or
 * hit, whatever the edge had) and the rest as hits. A first request that is a
 * hit is the quiet-store case (this data center's frontier may be past its
 * stale bound, so the hit waits on a refresh) and is held to the hit budget.
 * Pages default to home, the first category and product linked from home,
 * a search, the cart and the checkout. Exit code 1 when any budget is exceeded.
 * Against a local base it first checks that the storefront renders its own
 * canonical origin, i.e. that it reached this stack's API
 * (`--media-url <origin>` also checks media; `--no-binding-check` skips it).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripJsonc } from "./check-worker-env.mjs";
import { chromeExecutable } from "./chrome-path.mjs";
import { verifyStorefrontBinding } from "./dev-ports.mjs";

/**
 * Budgets (ms) the check enforces. Miss budgets hold for a local stack. LCP
 * and CLS are the 2026-10-15 targets (docs/STOREFRONT-PERFORMANCE.md): every
 * measured page met CLS 0, phone LCP about 0.85 s and desktop LCP 80-200 ms
 * (unthrottled Chrome on loopback, so it is main-thread time plus one render
 * pass). 300 ms leaves room for a loaded host and fails a page that adds
 * main-thread work before first paint.
 */
export const DEFAULT_BUDGETS = Object.freeze({
  ttfbHitMs: 50,
  ttfbMissMs: 300,
  lcpPhoneMs: 1200,
  lcpDesktopMs: 300,
  // Every measured page has CLS 0 (checkout since 2026-10-14); 0.01 allows
  // only sub-pixel rounding.
  cls: 0.01,
});

/** Lighthouse's mobile profile: 150 ms RTT, 1.6 Mbps down, 750 kbps up, 4x CPU. */
export const PROFILES = Object.freeze({
  phone: {
    metrics: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    network: { latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 },
    cpuRate: 4,
  },
  desktop: {
    metrics: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
    userAgent: null,
    network: null,
    cpuRate: 1,
  },
});

/**
 * The storefront frontier's bounds (packages/shared/src/cache-frontier-check.ts, apps/storefront/src/lib/cache-frontier.ts):
 * a public page hit is validated against a frontier up to
 * `CACHE_FRONTIER_STALE_MS` old and refreshes it in the background once it is
 * older than Δ/2 (`CACHE_FRONTIER_DELTA_MS`, also the bound for `_sv` and the
 * cart and checkout shells). Only a frontier past its bound makes a hit wait
 * on a service-binding call to the API and one D1 statement: the first
 * request after a long pause, judged as the first hit. `--sparse` waits
 * SPARSE_HIT_GAP_MS before each of a second set of hits, so the hit budget is
 * also measured on the background-refresh path (audit R2 B7).
 */
export const CACHE_FRONTIER_DELTA_MS = 1_000;
export const CACHE_FRONTIER_STALE_MS = 15_000;
export const SPARSE_HIT_GAP_MS = 1_500;

export function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Compares one page's measurements with the budgets. A 5xx first response
 * fails; `ttfbMiss` is only judged for cacheable pages (a page that always
 * renders, such as a signed-in cart, is held to the miss budget on every hit).
 */
export function evaluateBudgets(row, budgets = DEFAULT_BUDGETS) {
  const failures = [...(row.measurementFailures ?? [])];
  const over = (label, value, limit) => {
    if (Number.isFinite(value) && value > limit) failures.push(`${row.path}: ${label} ${value} > ${limit}`);
  };
  if (row.status >= 500) failures.push(`${row.path}: first response status ${row.status}`);
  if (row.cacheable) {
    over("ttfb hit ms", row.ttfbHit, budgets.ttfbHitMs);
    // The first request after a pause: a hit that may have waited on a frontier refresh.
    over("ttfb first hit ms", row.ttfbFirstHit, budgets.ttfbHitMs);
    // A sparse hit is still a hit: the frontier refresh it pays is held to the hit budget.
    over("ttfb sparse hit ms", row.ttfbSparseHit, budgets.ttfbHitMs);
    over("ttfb miss ms", row.ttfbMiss, budgets.ttfbMissMs);
  } else {
    over("ttfb (uncached) ms", row.ttfbHit, budgets.ttfbMissMs);
  }
  over("phone LCP ms", row.phone?.lcp, budgets.lcpPhoneMs);
  over("desktop LCP ms", row.desktop?.lcp, budgets.lcpDesktopMs);
  over("phone CLS", row.phone?.cls, budgets.cls);
  over("desktop CLS", row.desktop?.cls, budgets.cls);
  return failures;
}

/** First category and product links on the home page, plus search and the cart and checkout shells. */
export function discoverPaths(homeHtml) {
  const first = (pattern) => homeHtml.match(pattern)?.[1] ?? null;
  const category = first(/href="(\/categories\/[^"?#]+)/);
  const product = first(/href="(\/products\/[^"?#]+)/);
  return ["/", category, product, "/search?q=a", "/cart", "/checkout"].filter(Boolean);
}

export function parseArgs(argv) {
  const args = { base: "http://localhost:4391", runs: 3, json: false, profiles: ["phone", "desktop"], paths: null, d1Explorer: null, cdpPort: 9395, budgets: { ...DEFAULT_BUDGETS }, noBrowser: false, mediaUrl: null, bindingCheck: true, sparseMs: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => argv[++i];
    if (flag === "--base") args.base = next().replace(/\/$/, "");
    else if (flag === "--runs") args.runs = Math.max(1, Number(next()) || 3);
    else if (flag === "--json") args.json = true;
    else if (flag === "--no-browser") args.noBrowser = true;
    else if (flag === "--media-url") args.mediaUrl = next().replace(/\/$/, "");
    else if (flag === "--no-binding-check") args.bindingCheck = false;
    else if (flag === "--profiles") args.profiles = next().split(",").filter((p) => p in PROFILES);
    else if (flag === "--paths") args.paths = next().split(",").filter(Boolean);
    else if (flag === "--d1-explorer") args.d1Explorer = next().replace(/\/$/, "");
    else if (flag === "--kv-explorer") throw new Error("--kv-explorer is retired: use --d1-explorer for the local dependency cache");
    else if (flag === "--cdp-port") args.cdpPort = Number(next());
    else if (flag === "--sparse") args.sparseMs = SPARSE_HIT_GAP_MS;
    else if (flag === "--sparse-ms") {
      const gap = Number(next());
      if (!Number.isInteger(gap) || gap <= CACHE_FRONTIER_DELTA_MS) throw new Error(`--sparse-ms must be an integer above ${CACHE_FRONTIER_DELTA_MS} (the frontier's freshness bound)`);
      args.sparseMs = gap;
    }
    else if (flag.startsWith("--budget-")) {
      const key = flag.slice("--budget-".length).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (!(key in args.budgets)) throw new Error(`Unknown budget ${flag}`);
      args.budgets[key] = Number(next());
    } else throw new Error(`Unknown argument ${flag}`);
  }
  return args;
}

/** Refuse remote origins, credentials, paths and redirects before any write. */
export function assertLocalInvalidation(base, explorer) {
  if (!isLocalBase(base) || !isLocalBase(explorer)) {
    throw new Error("--d1-explorer requires loopback-only storefront and explorer origins");
  }
}

export function localDatabaseId() {
  const config = JSON.parse(stripJsonc(readFileSync(new URL("../apps/api/wrangler.local.jsonc", import.meta.url), "utf8")));
  const id = config.d1_databases?.find((db) => db.binding === "DB")?.database_id;
  if (!id) throw new Error("Local API config has no DB database_id");
  return id;
}

// The cache_dep clock triggers advance cache_clock in the SAME statement.
// Explorer's `batch` is a sequential loop, not an atomic D1 batch.
export const FORCE_MISS_SQL = `INSERT INTO cache_dep (dep, seq)
SELECT 'store', seq + 1 FROM cache_clock WHERE id = 1
ON CONFLICT (dep) DO UPDATE SET seq = excluded.seq RETURNING seq`;

export async function forceMiss(base, explorer, fetcher = fetch) {
  assertLocalInvalidation(base, explorer);
  const url = `${explorer}/cdn-cgi/local/explorer/api/d1/database/${encodeURIComponent(localDatabaseId())}/raw`;
  const response = await fetcher(url, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: FORCE_MISS_SQL }),
  });
  if (!response.ok) throw new Error(`Could not advance the local store dependency (${response.status})`);
  const payload = await response.json();
  const result = payload.result?.[0];
  const column = result?.results?.columns?.indexOf("seq") ?? -1;
  const seq = result?.results?.rows?.[0]?.[column];
  if (payload.success !== true || result?.success !== true || !Number.isSafeInteger(seq) || seq < 1) {
    throw new Error("Local dependency invalidation returned no valid commit sequence");
  }
  return seq;
}

/** Only the first timed request carries the hint; the shared key stays canonical. */
export function withSeenSeq(url, seq) {
  const hinted = new URL(url);
  hinted.searchParams.set("_sv", String(seq));
  return hinted.href;
}

/**
 * Never mix a render into hit latency or infer a miss from the requested
 * action. A first response that is a hit is judged on its own (`ttfbFirstHit`,
 * less `firstRtt`, the round trip measured just before it): it is the one
 * sample that can include a blocking frontier refresh.
 */
export function classifyTimings(path, first, samples, forced, rtt = 0, firstRtt = rtt) {
  const isMiss = (sample) => sample.cache === "MISS" || sample.cache === "REFRESH";
  const hits = samples.filter((sample) => sample.cache === "HIT" && sample.status === 200);
  const cacheable = hits.length > 0 || isMiss(first) || first.cache === "HIT";
  const failures = [];
  if (forced && (cacheable || !/^(BYPASS(?:_|$)|NO_CACHE$)/.test(first.cache)) && !isMiss(first)) {
    failures.push(`${path}: forced miss returned ${first.cache || "no cache header"} (${first.status})`);
  }
  if (cacheable && !hits.length) failures.push(`${path}: no verified HIT samples`);
  for (const sample of samples) if (sample.status >= 400) failures.push(`${path}: sample status ${sample.status}`);
  const measured = cacheable ? hits : samples;
  const client = median(measured.map((sample) => sample.ttfb));
  return {
    cacheable, measurementFailures: failures,
    ttfbMiss: isMiss(first) && first.status === 200 ? first.ttfb : null,
    ttfbFirstHit: first.cache === "HIT" && first.status === 200 ? Math.max(0, first.ttfb - firstRtt) : null,
    ttfbHitClient: client,
    ttfbHit: client === null ? null : Math.max(0, client - rtt),
  };
}

export function isLocalBase(base) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(base);
}

export async function timeFetch(url) {
  const started = performance.now();
  const response = await fetch(url, { redirect: "manual", headers: { "User-Agent": "scalius-storefront-perf" } });
  const ttfb = Math.round(performance.now() - started);
  await response.arrayBuffer();
  // X-Cache-Status is the lane, then any wait: `HIT; frontier-wait=183ms`.
  const [lane = "", ...waits] = (response.headers.get("x-cache-status") ?? "").split(";").map((part) => part.trim());
  const frontierWait = waits.map((part) => /^frontier-wait=(\d+)ms$/.exec(part)?.[1]).find(Boolean);
  return { ttfb, status: response.status, cache: lane, frontierWaitMs: frontierWait ? Number(frontierWait) : null };
}

// ---------------------------------------------------------------------------
// Minimal CDP client (headless Chrome, no Playwright).
// ---------------------------------------------------------------------------

export async function launchChrome(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
    if (r.ok) return null;
  } catch {}
  const profile = mkdtempSync(join(tmpdir(), "storefront-perf-"));
  const child = spawn(chromeExecutable(), [
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--headless=new",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-gpu",
  ], { stdio: "ignore" });
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break; } catch {}
  }
  // Chrome may still be writing its profile as it exits: retry, and never let
  // cleanup of a temp dir throw away the measurements.
  return () => {
    child.kill("SIGTERM");
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  };
}

async function openTarget(port) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    id += 1;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const close = async () => {
    ws.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
  };
  return { send, close };
}

const COLLECT_METRICS = `new Promise((resolve) => {
  let lcp = null; let cls = 0;
  new PerformanceObserver((l) => { for (const e of l.getEntries()) lcp = e; }).observe({ type: "largest-contentful-paint", buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) cls += e.value; }).observe({ type: "layout-shift", buffered: true });
  setTimeout(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    resolve({
      ttfb: nav ? Math.round(nav.responseStart - nav.startTime) : null,
      lcp: lcp ? Math.round(lcp.startTime) : null,
      lcpElement: lcp?.element ? (lcp.element.tagName + (lcp.url ? " " + lcp.url.split("/").slice(-2).join("/") : "")) : null,
      cls: Math.round(cls * 1000) / 1000,
      transferKb: Math.round(performance.getEntriesByType("resource").reduce((n, r) => n + (r.transferSize || 0), nav?.transferSize || 0) / 1024),
    });
  }, 1500);
})`;

/**
 * Sizes the browser window like the emulated viewport. Chrome's preload
 * scanner reads a preload's `media` and `imagesizes` against the window, not
 * the emulated viewport: in the default 800 px headless window a phone run
 * also fetched the desktop hero and the heading font (about 200 ms of phone
 * LCP on slow 4G), and a desktop run the phone ones. Chrome keeps a window at
 * least 500 px wide, still a phone to every breakpoint from 640 px. Waits
 * until the page sees the new width; the caller emulates the viewport after.
 */
export async function sizeWindow(send, width, height) {
  // An emulated viewport hides the window's own width from the page.
  await send("Emulation.clearDeviceMetricsOverride");
  const { windowId } = await send("Browser.getWindowForTarget");
  await send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
  const { bounds } = await send("Browser.getWindowBounds", { windowId });
  for (let i = 0; i < 100; i += 1) {
    const { result } = await send("Runtime.evaluate", { expression: "outerWidth", returnByValue: true });
    if (result.value === bounds.width) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the browser window did not resize to ${bounds.width} px`);
}

export async function measureInBrowser(port, url, profileName) {
  const profile = PROFILES[profileName];
  const { send, close } = await openTarget(port);
  try {
    await sizeWindow(send, profile.metrics.width, profile.metrics.height);
    await send("Page.enable");
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Emulation.setDeviceMetricsOverride", profile.metrics);
    if (profile.userAgent) await send("Emulation.setUserAgentOverride", { userAgent: profile.userAgent });
    await send("Emulation.setCPUThrottlingRate", { rate: profile.cpuRate });
    if (profile.network) {
      await send("Network.emulateNetworkConditions", { offline: false, ...profile.network });
    }
    await send("Page.navigate", { url });
    for (let i = 0; i < 120; i += 1) {
      const { result } = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
      if (result.value === "complete") break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const { result } = await send("Runtime.evaluate", { expression: COLLECT_METRICS, awaitPromise: true, returnByValue: true });
    return result.value;
  } finally {
    await close();
  }
}

/**
 * What the local binding check compares, or null when it does not apply: a
 * local storefront must render its own canonical origin (and, with
 * --media-url, that media origin). Wrangler's dev registry is machine-wide,
 * so a built storefront can otherwise be measuring another stack's API
 * (scripts/dev-ports.mjs verifyStorefrontBinding).
 */
export function bindingCheckTarget({ base, mediaUrl = null, bindingCheck = true }) {
  if (!bindingCheck || !isLocalBase(base)) return null;
  return { storefrontUrl: base, ...(mediaUrl ? { mediaUrl } : {}) };
}

export async function runStorefrontPerf(options) {
  const { base, runs, d1Explorer, cdpPort, profiles, noBrowser } = options;
  if (options.kvExplorer) throw new Error("kvExplorer is retired; use d1Explorer");
  if (d1Explorer) assertLocalInvalidation(base, d1Explorer);
  const target = bindingCheckTarget(options);
  if (target) await verifyStorefrontBinding(target);
  const paths = options.paths ?? discoverPaths(await (await fetch(`${base}/`)).text());
  const stopChrome = noBrowser ? null : await launchChrome(cdpPort);
  const rows = [];
  try {
    for (const path of paths) {
      const url = `${base}${path}`;
      const seq = d1Explorer ? await forceMiss(base, d1Explorer) : null;
      // Against a remote base the edge's own answer warms the connection the
      // first request uses and gives its round trip, so a first hit is judged
      // on its wait at the edge, not on a TLS handshake.
      const firstRtt = isLocalBase(base) ? 0 : (await timeFetch(`${base}/cdn-cgi/trace`)).ttfb;
      const first = await timeFetch(seq === null ? url : withSeenSeq(url, seq));
      const hits = [];
      const edgeRtts = [];
      for (let i = 0; i < runs; i += 1) {
        // The edge answers /cdn-cgi/trace itself; its TTFB on the same
        // connection is the network round trip to subtract from a hit.
        if (!isLocalBase(base)) edgeRtts.push((await timeFetch(`${base}/cdn-cgi/trace`)).ttfb);
        hits.push(await timeFetch(url));
      }
      const rtt = median(edgeRtts) ?? 0;
      const row = {
        path,
        status: first.status,
        firstCache: first.cache,
        ...classifyTimings(path, first, hits, Boolean(d1Explorer), rtt, firstRtt),
        ttfbFirst: first.ttfb,
        edgeRtt: rtt,
      };
      if (options.sparseMs > 0 && row.cacheable) {
        const sparse = [];
        for (let i = 0; i < runs; i += 1) {
          await new Promise((resolveWait) => setTimeout(resolveWait, options.sparseMs));
          sparse.push(await timeFetch(url));
        }
        const timed = classifyTimings(path, first, sparse, false, rtt);
        row.ttfbSparseHit = timed.ttfbHit;
        row.measurementFailures.push(...timed.measurementFailures.map((failure) => `${failure} (sparse)`));
      }
      for (const profileName of noBrowser ? [] : profiles) {
        const samples = [];
        for (let i = 0; i < runs; i += 1) samples.push(await measureInBrowser(cdpPort, url, profileName));
        row[profileName] = {
          lcp: median(samples.map((s) => s.lcp)),
          cls: Math.max(...samples.map((s) => s.cls ?? 0)),
          ttfb: median(samples.map((s) => s.ttfb)),
          transferKb: median(samples.map((s) => s.transferKb)),
          lcpElement: samples.at(-1)?.lcpElement ?? null,
        };
      }
      rows.push(row);
    }
  } finally {
    stopChrome?.();
  }
  const failures = rows.flatMap((row) => evaluateBudgets(row, options.budgets));
  return { base, rows, failures };
}

function printTable({ rows, failures }) {
  const fmt = (v) => (v === null || v === undefined ? "-" : String(v));
  console.log("path | status | first(cache) | miss ttfb | first hit ttfb at edge | hit ttfb at edge (client, rtt) | sparse hit ttfb | phone LCP / CLS / KB | desktop LCP / CLS / KB");
  for (const r of rows) {
    console.log([
      r.path, r.status, `${r.ttfbFirst} (${r.firstCache || "-"})`, fmt(r.ttfbMiss), fmt(r.ttfbFirstHit), `${fmt(r.ttfbHit)} (${fmt(r.ttfbHitClient)}, ${fmt(r.edgeRtt)})`, fmt(r.ttfbSparseHit),
      r.phone ? `${fmt(r.phone.lcp)} / ${r.phone.cls} / ${r.phone.transferKb} [${r.phone.lcpElement ?? "-"}]` : "-",
      r.desktop ? `${fmt(r.desktop.lcp)} / ${r.desktop.cls} / ${r.desktop.transferKb} [${r.desktop.lcpElement ?? "-"}]` : "-",
    ].join(" | "));
  }
  console.log(failures.length ? `\nFAIL\n${failures.join("\n")}` : "\nPASS");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const options = parseArgs(process.argv.slice(2));
  const result = await runStorefrontPerf(options);
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else printTable(result);
  process.exit(result.failures.length ? 1 : 0);
}
