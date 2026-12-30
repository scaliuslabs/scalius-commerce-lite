// The fixture gallery as the judges use it: servers of their own, browsers
// that keep the storefront's modules, and each page's starting storage.
import { execFileSync, fork } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLS_INIT } from "../quality-shared/page-checks.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
/** What a phone's browser leaves of its screen under its address bar; a tablet's and a computer's window. */
export const HEIGHTS = { 320: 568, 360: 640, 390: 664, 768: 960, 1024: 760, 1280: 800, 1440: 900 };

/** What an Android phone draws Bangla, Arabic and signs in (Debian's and Ubuntu's `fonts-noto-core`). */
const DEVICE_FONTS = ["NotoSansBengali-Regular", "NotoSansBengali-Bold", "NotoSansArabic-Regular", "NotoSansArabic-Bold", "NotoSansSymbols-Regular", "NotoSansSymbols2-Regular"];
/** What a bare Linux draws them in instead. No buyer's device has these. */
const SERVER_FONTS = ["DejaVu Sans", "DejaVu Sans Mono", "DejaVu Serif", "FreeSans", "FreeSerif", "FreeMono", "Unifont"];

/**
 * How the judges start a browser: with the fonts a buyer's device has, for all Arabic and for Bangla until the web
 * letters arrive. macOS has its own. On Linux they are unpacked once from the system's package source beside the
 * dependencies; nothing is installed.
 */
export function browserOptions() {
  if (process.platform !== "linux") return {};
  const folder = join(ROOT, "node_modules/.cache/device-fonts");
  const config = join(folder, "fonts.conf");
  if (!existsSync(config)) {
    const unpacked = join(folder, "package");
    try {
      mkdirSync(unpacked, { recursive: true });
      const run = (command, ...args) => execFileSync(command, args, { cwd: unpacked, stdio: "pipe" });
      run("apt-get", "download", "fonts-noto-core");
      run("dpkg-deb", "-x", readdirSync(unpacked).find((name) => name.endsWith(".deb")), ".");
      for (const name of DEVICE_FONTS) copyFileSync(join(unpacked, "usr/share/fonts/truetype/noto", `${name}.ttf`), join(folder, `${name}.ttf`));
      writeFileSync(config, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><include ignore_missing="yes">/etc/fonts/fonts.conf</include><dir>${folder}</dir><selectfont><rejectfont>${SERVER_FONTS.map((name) => `<pattern><patelt name="family"><string>${name}</string></patelt></pattern>`).join("")}</rejectfont></selectfont></fontconfig>`);
    } catch (error) {
      console.warn(`Bangla and Arabic are drawn in this machine's own fonts, which no buyer's device has: fonts-noto-core could not be unpacked (${String(error.message).split("\n")[0]}).`);
      return {};
    } finally {
      rmSync(unpacked, { recursive: true, force: true });
    }
  }
  return { env: { ...process.env, FONTCONFIG_FILE: config } };
}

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
  // This browser draws no scroll bars, so the room a page keeps for one while a sheet holds it would make it narrower.
  if (!phone) await context.addInitScript(() => addEventListener("DOMContentLoaded", () => document.head.append(Object.assign(document.createElement("style"), { textContent: "html{scrollbar-gutter:auto!important}" }))));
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
