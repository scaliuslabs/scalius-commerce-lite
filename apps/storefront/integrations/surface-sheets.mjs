import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The store's own surfaces an app theme can draw instead (its skins): each
 * surface's component styles are one sheet, linked only on a page where the
 * store draws that surface (src/lib/surface-sheets.ts). Astro links the CSS
 * of every component a page imports, drawn or not, so a page a theme draws
 * carried the store's whole header, footer, section and card CSS.
 *
 * A file belongs to a surface only when nothing outside that surface draws
 * it (surface-sheets.test.ts checks every importer); shared parts (Container,
 * Button, Price, the mobile tab bar) stay page CSS. Paths are relative to the
 * storefront's `src/`.
 */
export const SURFACE_SHEET_FILES = Object.freeze({
  header: Object.freeze([
    "components/header/CoreHeader.astro",
    "components/header/CascadingNav.astro",
    "components/header/CategoryBar.astro",
    "components/header/DepartmentsRail.astro",
    "components/header/DesktopNav.astro",
    "components/header/DrawerTrigger.astro",
    "components/header/DrillDrawer.astro",
    "components/header/FlyoutList.astro",
    "components/header/HeaderLayout.astro",
    "components/header/HeaderSearch.astro",
    "components/header/MegaMenuPanel.astro",
    "components/header/MobileMenu.astro",
    "components/header/PillNav.astro",
    "components/header/RecursiveDesktopNav.astro",
    "components/header/TopBar.astro",
    "components/header/variants/ComposedHeader.astro",
  ]),
  footer: Object.freeze([
    "components/CoreFooter.astro",
    "components/RecursiveFooterLink.astro",
    "components/footer/DirectoryFooter.astro",
    "components/footer/FooterBottom.astro",
    "components/footer/FooterMenus.astro",
    "components/footer/NewsletterFooter.astro",
  ]),
  sections: Object.freeze([
    "components/hero.astro",
    "components/homepage/CategoryMonogram.astro",
    "components/homepage/CategoryTiles.astro",
    "components/homepage/DealBlock.astro",
    "components/homepage/ProductGridSection.astro",
    "components/homepage/ProductRail.astro",
    "components/homepage/ProductTabs.astro",
    "components/homepage/UspStrip.astro",
    "components/sliders/CustomCarousel.astro",
    "components/sliders/HeroCopy.astro",
    "components/ui/SectionHeader.astro",
  ]),
  card: Object.freeze([
    "components/cards/product-card.css",
  ]),
});

/** The sheet's file name in the build's asset directory (the directory is per build, so no content hash). */
export function surfaceSheetFileName(surface) {
  return `surface-${surface}.css`;
}

const STYLE_QUERY = /\?astro&type=style&index=(\d+)&lang\.css$/;

/** The surface a module's CSS belongs to: an `.astro` file's `<style>` blocks, or a plain stylesheet it imports. */
export function surfaceOfModule(id, srcDir) {
  const [path, query = ""] = id.split("?");
  const rel = relative(srcDir, path).split("\\").join("/");
  const isStyle = query === "" ? path.endsWith(".css") : STYLE_QUERY.test(`?${query}`);
  if (!isStyle) return null;
  for (const [surface, files] of Object.entries(SURFACE_SHEET_FILES)) {
    if (files.includes(rel)) return surface;
  }
  return null;
}

/**
 * Builds only: the surfaces' styles leave the page CSS and are written as
 * `surface-<name>.css` beside the build's other assets, in the order the
 * server bundle runs their components (the order the page CSS had them).
 * `astro dev` and tests keep every style as page CSS.
 */
export default function surfaceSheets() {
  /** @type {Map<string, string>} module id -> CSS */
  const collected = new Map();
  /** Module ids in server-bundle order. */
  const order = [];
  let srcDir = "";
  let assetsDir = "";
  let cssTargets = {};

  return {
    name: "@scalius/surface-sheets",
    hooks: {
      "astro:config:setup": ({ config, command, updateConfig }) => {
        srcDir = fileURLToPath(config.srcDir);
        assetsDir = config.build.assets;
        if (command !== "build") return;
        updateConfig({
          vite: {
            plugins: [{
              name: "scalius-surface-sheets",
              enforce: "pre",
              applyToEnvironment: (environment) => environment.name === "ssr" || environment.name === "prerender",
              configResolved(resolved) {
                cssTargets = viteCssTargets(resolved.build.cssTarget);
              },
              transform(code, id) {
                const surface = surfaceOfModule(id, srcDir);
                if (!surface) return undefined;
                collected.set(id, code);
                return { code: "", map: null };
              },
              generateBundle(_options, bundle) {
                for (const chunk of Object.values(bundle)) {
                  if (chunk.type !== "chunk") continue;
                  for (const id of Object.keys(chunk.modules)) if (collected.has(id) && !order.includes(id)) order.push(id);
                }
                // A chunk whose CSS was only surface styles is left blank: no page links or inlines it.
                for (const [fileName, asset] of Object.entries(bundle)) {
                  if (asset.type !== "asset" || !fileName.endsWith(".css") || String(asset.source).trim() !== "") continue;
                  delete bundle[fileName];
                  for (const chunk of Object.values(bundle)) if (chunk.type === "chunk") chunk.viteMetadata?.importedCss?.delete(fileName);
                }
              },
            }],
          },
        });
      },
      "astro:build:done": ({ dir }) => {
        const outDir = join(fileURLToPath(dir), assetsDir);
        mkdirSync(outDir, { recursive: true });
        const ids = [...order, ...[...collected.keys()].filter((id) => !order.includes(id)).sort()];
        for (const surface of Object.keys(SURFACE_SHEET_FILES)) {
          const css = ids.filter((id) => surfaceOfModule(id, srcDir) === surface).map((id) => collected.get(id)).join("\n");
          writeFileSync(join(outDir, surfaceSheetFileName(surface)), minifyCss(css, cssTargets, surface));
        }
      },
    },
  };
}

/** lightningcss from Vite's own dependencies: the minifier and target lowering the page CSS gets. */
function minifyCss(css, targets, surface) {
  if (!css) return "";
  const vite = createRequire(import.meta.url).resolve("vite");
  const { transform } = createRequire(vite)("lightningcss");
  const result = transform({ filename: `surface-${surface}.css`, code: Buffer.from(css), minify: true, targets });
  return Buffer.from(result.code).toString("utf8");
}

const BROWSERS = { chrome: "chrome", edge: "edge", firefox: "firefox", ios: "ios_saf", opera: "opera", safari: "safari" };

/** Vite's `build.cssTarget` (`["chrome111", "safari16.4", …]`) as lightningcss targets. */
function viteCssTargets(target) {
  const targets = {};
  for (const entry of Array.isArray(target) ? target : target ? [target] : []) {
    const match = /^([a-z]+)(\d+)(?:\.(\d+))?/.exec(entry);
    const browser = match && BROWSERS[match[1]];
    if (!browser) continue;
    const version = (Number(match[2]) << 16) | (Number(match[3] ?? 0) << 8);
    if (!targets[browser] || version < targets[browser]) targets[browser] = version;
  }
  return targets;
}

