#!/usr/bin/env node
/**
 * pnpm theme:pictures: the still pictures of the ready looks that the theme
 * page and the customizer show (apps/admin-v2/src/assets/theme-looks). Each is
 * the real storefront drawn with a sample shop's goods, once as a computer
 * (1200 x 900) and once as a phone (390 x 780) shows it. Two looks that stand
 * side by side stand in different shops, so no photo is seen twice in a row.
 *
 *   pnpm theme:pictures [look...]
 *   pnpm theme:pictures --check      fails when a look, a style or a part of the page is newer than its picture
 *
 * theme-pictures.photos.json names the photos: all are from Scalius's own demo
 * shops and may be given on with this repository. Never add a game cover, a
 * brand's logo or another shop's product photo. Noor's two pictures go into its
 * own app (`plugins/noor/assets`), as every theme app brings its own. Without
 * pictures the dashboard draws each look from its colours, corners and letters.
 */
import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FOLDER = join(ROOT, "apps/admin-v2/src/assets/theme-looks");
const RECORD = join(FOLDER, "pictures.json");
const PHOTOS = join(ROOT, "scripts/theme-pictures.photos.json");
/** A theme app's pictures lie in the app. */
const NOOR = join(ROOT, "plugins/noor/assets");
const DEVICES = { computer: [1200, 900], phone: [390, 780] };

/** Look -> its theme and the sample shop it stands in. */
export const LOOK_SHOPS = {
  bazaar: ["bazaar", "table"], studio: ["studio", "clothes"], nest: ["nest", "home"], volt: ["volt", "maker"],
  fresh: ["bazaar", "table"], street: ["studio", "shoes"], glow: ["nest", "home"], day: ["volt", "clothes"],
  shelf: ["bazaar", "electronics"], atelier: ["studio", "home"], pantry: ["nest", "table"], arcade: ["volt", "maker"],
};

/** What a home page's picture is made of. */
const SOURCES = [
  "packages/shared/src/storefront-theme/blocks.ts", "packages/shared/src/storefront-theme/product-grid.ts", "packages/shared/src/storefront-theme/starts.ts",
  "packages/shared/src/storefront-theme/templates.ts", "packages/shared/src/storefront-theme/tokens.ts", "packages/shared/src/fonts",
  "apps/storefront/src/styles", "apps/storefront/src/components/cards", "apps/storefront/src/components/header", "apps/storefront/src/components/homepage",
];

const filesOf = (path) => (statSync(path).isDirectory()
  ? readdirSync(path).sort().flatMap((name) => filesOf(join(path, name))) : /\.test\.|\.(txt|py)$/.test(path) ? [] : [path]);

export function pictureSources(root = ROOT) {
  const hash = createHash("sha256");
  for (const source of SOURCES) for (const file of filesOf(join(root, source))) hash.update(relative(root, file)).update("\0").update(readFileSync(file)).update("\0");
  hash.update(JSON.stringify(LOOK_SHOPS));
  return hash.digest("hex").slice(0, 16);
}

/** Null when the stored pictures are today's (or none are stored); else what is wrong. */
export function pictureProblem(root = ROOT) {
  const folder = join(root, relative(ROOT, FOLDER));
  const record = join(folder, "pictures.json");
  if (!existsSync(record)) return null;
  const { sources } = JSON.parse(readFileSync(record, "utf8"));
  const missing = Object.keys(LOOK_SHOPS).flatMap((look) => Object.keys(DEVICES).map((device) => `${look}-${device}.webp`)).filter((file) => !existsSync(join(folder, file)));
  if (missing.length > 0) return `Missing: ${missing.join(", ")}`;
  return sources === pictureSources(root) ? null : "A look, a style or a part of the home page is newer than the stored pictures.";
}

async function draw(only) {
  const { chromium } = createRequire(join(ROOT, "package.json"))("playwright");
  const sharp = createRequire(join(ROOT, "apps/storefront/package.json"))("sharp");
  const looks = only.length > 0 ? only : [...Object.keys(LOOK_SHOPS), "noor"];
  const unknown = looks.filter((look) => look !== "noor" && !Object.hasOwn(LOOK_SHOPS, look));
  if (unknown.length > 0) throw new Error(`No look is named ${unknown.join(", ")}.`);
  mkdirSync(FOLDER, { recursive: true });
  const server = fork(join(ROOT, "apps/storefront/scripts/gallery-server.mjs"), ["--port", "0", "--quiet", "--audit"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, SCALIUS_GALLERY_PHOTOS: process.env.SCALIUS_GALLERY_PHOTOS ?? PHOTOS } });
  const browser = await chromium.launch();
  try {
    const origin = await new Promise((done, fail) => {
      server.once("message", ({ url }) => done(url));
      server.once("exit", (code) => fail(new Error(`The gallery stopped (${code}).`)));
    });
    const queue = looks.flatMap((look) => Object.keys(DEVICES).map((device) => [look, device]));
    const work = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const [look, device] = job;
        const [width, height] = DEVICES[device];
        const [theme, shop] = LOOK_SHOPS[look] ?? ["noor", "craft"];
        const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce", ...(device === "phone" ? { isMobile: true, hasTouch: true } : {}) });
        const address = `${origin}/__gallery/e/try-${Buffer.from(JSON.stringify({ look: theme, ...(look === "noor" ? {} : { start: look }), shop, page: "home" })).toString("hex")}`;
        let response = await page.goto(address, { waitUntil: "load", timeout: 60_000 });
        // The first request finds the server still reading the storefront.
        for (let again = 0; again < 6 && response.status() === 503; again += 1) {
          await page.waitForTimeout(1_200);
          response = await page.goto(address, { waitUntil: "load", timeout: 60_000 });
        }
        if (response.status() !== 200) throw new Error(`${look} ${device}: ${response.status()}`);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
        await sharp(await page.screenshot({ type: "png" })).webp({ quality: 80 }).toFile(look === "noor" ? join(NOOR, `theme-${device}.webp`) : join(FOLDER, `${look}-${device}.webp`));
        await page.close();
      }
    };
    await Promise.all([work(), work(), work()]);
  } finally {
    await browser.close();
    server.kill();
  }
  if (only.length === 0) writeFileSync(RECORD, `${JSON.stringify({ sources: pictureSources() }, null, 2)}\n`);
  const size = readdirSync(FOLDER).filter((name) => name.endsWith(".webp")).reduce((sum, name) => sum + statSync(join(FOLDER, name)).size, 0);
  console.log(`${looks.length} looks drawn, ${Math.round(size / 1024)} KB in ${relative(ROOT, FOLDER)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const problem = pictureProblem();
    if (problem) console.error(`${problem}\nRun: pnpm theme:pictures`);
    process.exitCode = problem ? 1 : 0;
  } else await draw(args);
}
