// `pnpm quality:storefront --sheets` (docs/STOREFRONT-QUALITY.md): no page of
// the finished shop draws a part whose styles it does not link. The built
// Worker takes the styles of the header, the footer, the sections and the
// cards out of the pages' own sheets (integrations/surface-sheets.mjs), so a
// part drawn where nobody links its sheet stands bare, and only there: the dev
// server and the tests keep every style on the page.
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtWorker } from "../check-worker-boot.mjs";
import { startServer } from "./gallery.mjs";
import { openShop } from "./speed.mjs";

const ASSETS = fileURLToPath(new URL("../../apps/storefront/dist/client/_astro/", import.meta.url));
/** The pages no look has an entry for: nothing found (the gallery's word for it), an address that is gone, the lists of lists, and forms. */
const EMPTY = "data-catalog-empty-state";
const MORE = [["/search?q=zzz-nothing", EMPTY], ["/no/such/page", EMPTY], ["/categories"], ["/collections"], ["/compare"], ["/blog"], ["/newsletter"], ["/gift-card-balance"]];

/** A selector list or a selector cut at `mark`, never inside brackets. */
function cut(text, mark) {
  const parts = [""];
  let depth = 0;
  for (let at = 0; at < text.length; at += 1) {
    const sign = text[at];
    if (sign === "\\") { parts[parts.length - 1] += sign + (text[at += 1] ?? ""); continue; }
    if ("([".includes(sign)) depth += 1;
    if (")]".includes(sign)) depth -= 1;
    if (depth === 0 && mark.test(sign)) parts.push("");
    else parts[parts.length - 1] += sign;
  }
  return parts.filter(Boolean);
}

/**
 * The class names a stylesheet has a rule about: those of each selector's last part that has any. A class that only
 * says where (`.page .lens` is about the lens) is not styled by the rule.
 */
export function classesOfSheet(css) {
  const names = new Set();
  for (const [, prelude] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{};]+)\{/g)) {
    if (prelude.trim().startsWith("@")) continue;
    for (const selector of cut(prelude, /,/)) {
      const own = cut(selector, /[\s>+~]/).map((part) => [...part.matchAll(/\.((?:\\.|[A-Za-z_-])(?:\\.|[\w-])*)/g)]).findLast((found) => found.length > 0) ?? [];
      for (const [, name] of own) names.add(name.replace(/\\(.)/g, "$1"));
    }
  }
  return names;
}

/** The classes a page draws that the build styles, in no sheet of this page: each with the sheets that hold it. `sheets`: the build's, by file name. */
export function unstyledClasses(html, sheets) {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/g, "");
  const linked = [...html.matchAll(/<link\b[^>]*\brel="?stylesheet"?[^>]*>/g)].map(([tag]) => /\bhref="?([^"\s>]+)/.exec(tag)?.[1].split("/").pop());
  const styled = new Set([...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].flatMap(([, css]) => [...classesOfSheet(css)]));
  for (const name of linked) for (const each of sheets.get(name) ?? []) styled.add(each);
  const drawn = new Set([...markup.matchAll(/\bclass="([^"]*)"/g)].flatMap(([, names]) => names.split(/\s+/).filter(Boolean)));
  return [...drawn].filter((name) => !styled.has(name)).flatMap((name) => {
    const holders = [...sheets].filter(([, names]) => names.has(name)).map(([file]) => file);
    return holders.length > 0 ? [{ name, sheets: holders }] : [];
  });
}

export async function runSheets(args) {
  const sheets = new Map(readdirSync(ASSETS).filter((file) => file.endsWith(".css")).map((file) => [file, classesOfSheet(readFileSync(join(ASSETS, file), "utf8"))]));
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "scalius-sheets-")));
  const gallery = await startServer();
  const found = [];
  const wrong = [];
  let pages = 0;
  try {
    const built = await builtWorker("storefront", {}, scratch);
    const { entries } = await (await fetch(`${gallery.url}/__gallery/themes.json`)).json();
    const jobs = entries.filter(({ id }) => args.only.length === 0 || args.only.some((part) => id.includes(part)));
    const noPhoto = async () => Buffer.alloc(0);
    await Promise.all(Array.from({ length: Math.min(jobs.length, Math.max(1, Math.floor(availableParallelism() / 4))) }, async () => {
      for (let entry = jobs.shift(); entry; entry = jobs.shift()) {
        const shop = await openShop(built, gallery.url, noPhoto, entry);
        try {
          for (const [path, mark] of [[entry.path], ...(entry.page === "home" ? MORE : [])]) {
            // As a browser goes: a shop of one product sends its home on to it.
            const response = await fetch(`${shop.origin}${path}`);
            const html = await response.text();
            // A page that is not the one asked for would pass for the wrong reason.
            if (!/text\/html/.test(response.headers.get("content-type") ?? "") || response.status >= 500 || (mark && !html.includes(mark))) {
              wrong.push(`${path} (${entry.look}): answered ${response.status}${mark ? `, without ${mark}` : ""}`);
              continue;
            }
            pages += 1;
            for (const { name, sheets: files } of unstyledClasses(html, sheets)) found.push({ look: entry.look, path, name, files });
          }
        } finally {
          await shop.close();
        }
      }
    }));
  } finally {
    gallery.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
  // One line a class: a part that is bare is bare in many looks.
  const byClass = Map.groupBy(found, ({ name, files }) => `${name}  (styled in ${files.join(", ")})`);
  for (const [line, places] of byClass) console.log(`${line}\n    drawn without it: ${[...new Set(places.map(({ path }) => path))].slice(0, 4).join(", ")} in ${new Set(places.map(({ look }) => look)).size} looks`);
  for (const line of wrong.slice(0, 10)) console.log(`not the page asked for: ${line}`);
  console.log(`${pages} pages of the built shop: ${byClass.size === 0 ? "each links the styles of what it draws" : `${byClass.size} classes drawn without their styles`}.`);
  return pages === 0 || wrong.length > 0 || byClass.size > 0 ? 1 : 0;
}
