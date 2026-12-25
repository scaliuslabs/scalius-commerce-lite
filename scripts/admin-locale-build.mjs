// One dashboard build per language (apps/admin-v2/vite.config.ts).
//
// Every catalog in src/i18n is written `defineMessages({ en: {…}, bn: {…} })`.
// A build for one language keeps only that language's half (`splitCatalogModule`)
// and hands `defineMessages` a loader for the other half: the same file read as
// `<file>?scalius-messages=<other>`, which keeps only the other half and exports
// it by call order. That half loads only when a screen asks for it (a buyer's
// invoice in the buyer's language, the bilingual search words: src/i18n/index.ts).
//
// `vite build` builds the first language; its plugin then builds the others into
// the same output directory. Content-hashed files that do not depend on the
// language come out byte-identical and are shared. index.html keeps the first
// build's document with the entry tags replaced by a small inline loader that
// picks the stored language's entry (`composeLocaleShell`); the API Worker hashes
// that inline script into the dashboard's policy like the others
// (packages/shared/src/http-security.ts) and prefixes its base path at runtime.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { chunkGraphOf, writeChunkGraph } from "./admin-chunk-graph.mjs";
import { planSharedChunks } from "./admin-chunk-plan.mjs";

export const DASHBOARD_LOCALES = ["en", "bn"];
export const HALF_QUERY = "scalius-messages";
/** The key src/i18n/index.ts stores the dashboard language under. */
export const LOCALE_STORAGE_KEY = "scalius.dashboard.locale";

const CATALOG_FILE = /[\\/]src[\\/]i18n[\\/](?!index\.ts$)[\w-]+\.ts$/;
const CATALOG_SPECIFIER = /^(?:\.\/|[~@]\/i18n\/)(?!index(?:\.ts)?$)[\w-]+(?:\.ts)?$/;

function halfProperties(argument) {
  if (argument?.type !== "ObjectExpression" || argument.properties.length !== 2) return null;
  const byLocale = {};
  for (const property of argument.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") return null;
    const name = property.key.type === "Identifier" ? property.key.name : property.key.value;
    if (!DASHBOARD_LOCALES.includes(name)) return null;
    byLocale[name] = property;
  }
  return DASHBOARD_LOCALES.every((locale) => byLocale[locale]) ? byLocale : null;
}

/** `defineMessages({ en, bn })` calls in source order; calls of any other shape keep both halves and are not listed. */
function splitCalls(ast) {
  const calls = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "defineMessages") {
      const halves = node.arguments.length === 1 ? halfProperties(node.arguments[0]) : null;
      if (halves) calls.push({ node, halves });
    }
    for (const key in node) if (key !== "parent" && key !== "loc" && key !== "range") visit(node[key]);
  };
  visit(ast);
  return calls.sort((a, b) => a.node.start - b.node.start);
}

function applyEdits(code, edits) {
  let out = code;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

const halfObject = (code, property, locale) => `{ ${locale}: ${code.slice(property.value.start, property.value.end)} }`;

/**
 * One catalog module for one language. `half: false` is the module the build
 * imports: `keep`'s half, plus a loader of `fileName?scalius-messages=<load>`.
 * `half: true` is that loaded module: `keep`'s half of each split catalog,
 * exported by call order as `default`; its catalog imports read their own
 * halves, so a catalog built from another (`...orderDetailMessages.bn`) is whole.
 * Its other exports stay, so every import of it resolves; only the halves are read.
 * Returns null when the file declares no catalog.
 */
export function splitCatalogModule(code, { parse, fileName, keep, load, half = false }) {
  if (!code.includes("defineMessages(")) return null;
  const ast = parse(code, { lang: "ts" });
  const calls = splitCalls(ast);
  if (calls.length === 0) return null;
  const edits = [];
  if (!half) {
    calls.forEach(({ node, halves }, index) => {
      const argument = node.arguments[0];
      edits.push({ start: argument.start, end: argument.end, text: `${halfObject(code, halves[keep], keep)}, __scaliusOtherHalves${index ? `, ${index}` : ""}` });
    });
    const specifier = JSON.stringify(`./${basename(fileName)}?${HALF_QUERY}=${load}`);
    return `${applyEdits(code, edits)}\nfunction __scaliusOtherHalves() { return import(${specifier}); }\n`;
  }
  calls.forEach(({ node, halves }, index) => {
    edits.push({ start: node.start, end: node.end, text: `(__scaliusHalves[${index}] = ${halfObject(code, halves[keep], keep)})` });
  });
  for (const statement of ast.body) {
    if (statement.type === "ExportDefaultDeclaration") throw new Error(`${fileName}: a catalog module has no default export (its loaded half exports the halves as default).`);
    // A catalog import reads its own half; every export stays, so any import of this module resolves.
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(statement.type) && statement.source && CATALOG_SPECIFIER.test(statement.source.value)) {
      edits.push({ start: statement.source.start, end: statement.source.end, text: JSON.stringify(`${statement.source.value}?${HALF_QUERY}=${keep}`) });
    }
  }
  return `const __scaliusHalves = [];\n${applyEdits(code, edits)}\nexport default __scaliusHalves;\n`;
}

/** The entry script, preloads and stylesheets Vite wrote into one build's index.html. */
export function shellTags(html) {
  const entry = [...html.matchAll(/<script type="module" crossorigin src="([^"]+)"><\/script>/g)];
  if (entry.length !== 1) throw new Error(`index.html: expected one module entry script, found ${entry.length}.`);
  return {
    entryTag: entry[0][0],
    entry: entry[0][1],
    preloads: [...html.matchAll(/<link rel="modulepreload" crossorigin href="([^"]+)">/g)].map((match) => match[1]),
    preloadTags: [...html.matchAll(/\s*<link rel="modulepreload" crossorigin href="[^"]+">/g)].map((match) => match[0]),
    stylesheets: [...html.matchAll(/<link rel="stylesheet" crossorigin href="([^"]+)">/g)].map((match) => match[1]),
  };
}

/**
 * The one index.html for every language build: the first build's document, its
 * entry script and preloads replaced by an inline loader that starts the stored
 * language's entry and preloads. Every build shares the stylesheet, which stays a
 * plain tag (the API Worker prefixes its URL with the base path; the loader
 * prefixes its own from the base-path meta tag).
 */
export function composeLocaleShell(htmlByLocale, locales = DASHBOARD_LOCALES) {
  const [first] = locales;
  const tags = Object.fromEntries(locales.map((locale) => [locale, shellTags(htmlByLocale[locale])]));
  for (const locale of locales) {
    if (JSON.stringify(tags[locale].stylesheets) !== JSON.stringify(tags[first].stylesheets)) {
      throw new Error(`The ${locale} dashboard build has another stylesheet than the ${first} build; the shell links one for all.`);
    }
  }
  const files = Object.fromEntries(locales.map((locale) => [locale, [tags[locale].entry, ...tags[locale].preloads]]));
  // First file: the entry script; the rest: its module preloads.
  const loader = `<script>(function(){var f=${JSON.stringify(files)},l=null;try{l=localStorage.getItem(${JSON.stringify(LOCALE_STORAGE_KEY)})}catch(e){}var b=document.querySelector('meta[name="scalius-dashboard-base-path"]').content,h=document.head;(f[l]||f[${JSON.stringify(first)}]).forEach(function(s,i){var e=document.createElement(i?"link":"script");if(i){e.rel="modulepreload";e.href=b+s}else{e.type="module";e.src=b+s}e.crossOrigin="";h.appendChild(e)})})()</script>`;
  let html = htmlByLocale[first];
  for (const tag of tags[first].preloadTags) html = html.replace(tag, "");
  return html.replace(tags[first].entryTag, loader);
}

/**
 * The plugin of one language's build. `configFor(locale, overrides)` returns the
 * inline config of another build. The first language's build first runs itself
 * without writing, only to plan which shared modules go into one file
 * (`shared.fileOf`, scripts/admin-chunk-plan.mjs); it runs the other languages'
 * after its own and then writes index.html and the chunk graph for all.
 */
export function adminLocaleBuild({ locale, locales = DASHBOARD_LOCALES, parse, build, configFor, planning = false, shared = { html: {}, graphs: {}, fileOf: null } }) {
  const [first] = locales;
  const other = locales.find((entry) => entry !== locale);
  let root = process.cwd();
  let outDir;
  let logLevel;
  return {
    name: "scalius-admin-locale-build",
    apply: "build",
    enforce: "pre",
    async config(config) {
      if (locale === first && !planning) {
        await build(configFor(first, { root: config.root, logLevel: config.logLevel, planning: true, shared }));
        if (!shared.fileOf) throw new Error("The planning build of the dashboard made no plan.");
      }
      return { define: { __SCALIUS_DASHBOARD_LOCALE__: JSON.stringify(locale) } };
    },
    configResolved(config) {
      root = config.root;
      outDir = resolve(config.root, config.build.outDir);
      logLevel = config.logLevel;
    },
    transform: {
      filter: { id: /[\\/]src[\\/]i18n[\\/][\w-]+\.ts(?:\?scalius-messages=\w+)?$/ },
      handler(code, id) {
        const [file, query] = id.split("?");
        if (!CATALOG_FILE.test(file)) return null;
        const halfLocale = query ? new URLSearchParams(query).get(HALF_QUERY) : null;
        const result = halfLocale
          ? splitCatalogModule(code, { parse, fileName: file, keep: halfLocale, half: true })
          : splitCatalogModule(code, { parse, fileName: file, keep: locale, load: other });
        return result === null ? null : { code: result, map: null };
      },
    },
    // After Vite's own HTML plugin has written index.html into the bundle.
    generateBundle: { order: "post", handler(_options, bundle) {
      if (planning) {
        const chunks = Object.values(bundle).filter((item) => item.type === "chunk");
        shared.fileOf = planSharedChunks({
          chunks: chunks.map((chunk) => ({ fileName: chunk.fileName, isEntry: chunk.isEntry, isDynamicEntry: chunk.isDynamicEntry, imports: chunk.imports, moduleIds: chunk.moduleIds, bytes: Buffer.byteLength(chunk.code) })),
          routesDir: join(root, "src/routes"),
          routeTree: readFileSync(join(root, "src/routeTree.gen.ts"), "utf8"),
        });
        return;
      }
      const index = bundle["index.html"];
      if (!index) this.error("The dashboard build wrote no index.html.");
      shared.html[locale] = String(index.source);
      shared.graphs[locale] = chunkGraphOf(bundle);
      if (locale === first) return;
      // One index.html for every language: the first build writes it.
      delete bundle["index.html"];
      for (const item of Object.values(bundle)) {
        const path = join(outDir, item.fileName);
        if (!existsSync(path)) continue;
        const bytes = Buffer.from(item.type === "chunk" ? item.code : item.source);
        if (!readFileSync(path).equals(bytes)) this.error(`${item.fileName}: the ${locale} build wrote other bytes under a name the ${first} build used.`);
      }
    } },
    async closeBundle() {
      if (planning || locale !== first || !shared.graphs[first]) return;
      for (const next of locales.slice(1)) {
        await build(configFor(next, { root, logLevel, outDir, shared }));
        if (!shared.graphs[next]) throw new Error(`The ${next} dashboard build wrote nothing.`);
      }
      const html = composeLocaleShell(shared.html, locales);
      writeFileSync(join(outDir, "index.html"), html);
      writeChunkGraph(root, outDir, { indexHtml: html, locales: shared.graphs });
    },
  };
}
