// The fixture gallery as the judges use it: servers of their own, browsers
// that keep the storefront's modules, and each page's starting storage.
import { fork } from "node:child_process";
import { join, resolve } from "node:path";
import { CLS_INIT } from "../quality-shared/page-checks.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
/** What a phone's browser leaves of its screen under its address bar; a tablet's and a computer's window. */
export const HEIGHTS = { 320: 568, 360: 640, 390: 664, 768: 960, 1024: 760, 1280: 800, 1440: 900 };

/** A gallery server on a free port; `photoMs`: a photo takes this long the first time. */
export function startServer({ photoMs = 0 } = {}) {
  return new Promise((done, fail) => {
    const child = fork(join(ROOT, "apps/storefront/scripts/gallery-server.mjs"), ["--port", "0", "--quiet", "--audit", "--photo-ms", String(photoMs)], { cwd: ROOT, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child.once("message", ({ url }) => done({ url, stop: () => child.kill("SIGTERM") }));
    child.once("exit", (code) => fail(new Error(`A gallery server stopped (${code}).`)));
  });
}

/** One context per worker: its cache keeps the storefront's modules; the row's own storage is written before its first page only. */
export async function workerContext(browser, url, phone = false, reducedMotion = "reduce") {
  // A phone is a finger, not a mouse: the page's touch sizes and hover rules follow it.
  const context = await browser.newContext({ reducedMotion, deviceScaleFactor: 1, viewport: { width: 390, height: 740 }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
  await context.addInitScript(CLS_INIT);
  await context.route((target) => !target.href.startsWith(url), (route) => route.abort());
  return context;
}

/** The storage a page starts with, written once: a journey's later pages keep what the buyer did. */
export const seedStorage = (page, id, storage) => page.addInitScript(({ id: rowId, storage: saved }) => {
  try {
    if (sessionStorage.getItem("audit-row") === rowId) return;
    localStorage.clear(); sessionStorage.clear();
    sessionStorage.setItem("audit-row", rowId);
    for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
  } catch { /* storage is off */ }
}, { id, storage });

/** The browser storage each combination starts with (its cart, what the buyer viewed), by its id. */
export async function storages(url, set, seed, indexes) {
  const { entries } = await (await fetch(`${url}/__gallery/pairs-storage.json?set=${set}&seed=${seed}&rows=${indexes.join(",")}`)).json();
  return new Map(entries.map((entry) => [entry.id, entry]));
}
