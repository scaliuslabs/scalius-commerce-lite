#!/usr/bin/env node
/**
 * The storefront section gallery server (dev and test only; `pnpm gallery:storefront`).
 *
 * It loads the real storefront pages through Vite in middleware mode (the
 * same way the render tests do), answers every API read from the fixture
 * store in apps/storefront/src/gallery, and serves:
 *
 *   /__gallery/            the index of every entry (HTML)
 *   /__gallery/index.json  the entries as data (the quality audit reads it)
 *   /__gallery/e/<id>      one entry: a real page rendered with its theme
 *   /__gallery/media/<id>  the fixture images (generated SVG)
 *   /__gallery/pairs.json?seed=1&set=pair  setting combinations, or the difficult goods with set=goods (gallery/combinations.ts)
 *
 * No secrets, no API, no Wrangler: it never runs in a deployed Worker and
 * nothing in the production build imports it (docs/STOREFRONT-QUALITY.md).
 *
 *   pnpm gallery:storefront [--port 4799] [--quiet]
 */
import { createServer as createHttpServer } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanGalleryUrl, galleryContextId, galleryNavigationRedirect, galleryHistoryScript } from "../src/gallery/navigation.mjs";

const STOREFRONT_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const GALLERY_PREFIX = "/__gallery";
export const DEFAULT_GALLERY_PORT = 4799;
/** The fixture API path segment that means "the entry of the page that asked". */
const REFERER_ENTRY = "__referer";

// The Worker module the Cloudflare adapter provides (the gallery renders in Node).
const VIRTUAL_MODULES = {
  "cloudflare:workers": "export const env = {}; export class WorkerEntrypoint {};",
};

const CSS_MODULE = /\.(css|scss|sass|less|styl|pcss|postcss)($|\?)|[?&]lang\.css($|&)/;

/**
 * Every stylesheet a page imports from its script graph, as Vite URLs, in
 * import order: what Astro's dev server links for a route. A stylesheet's
 * own @imports are compiled into it, so they are not followed.
 */
function collectStyles(server, entryId) {
  const graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph;
  const seen = new Set();
  const styles = [];
  const visit = (mod) => {
    if (!mod || seen.has(mod)) return;
    seen.add(mod);
    for (const imported of mod.importedModules) {
      const id = imported.id ?? imported.url ?? "";
      if (CSS_MODULE.test(id)) {
        if (!/[?&](inline|raw|url)\b/.test(id) && !styles.includes(imported.url)) styles.push(imported.url);
        continue;
      }
      visit(imported);
    }
  };
  visit(graph.getModuleById(entryId));
  return styles;
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

/** What Vite serves: modules, dependencies, files by path and the public folder. */
function isDevAsset(pathname) {
  if (["/@", "/src/", "/node_modules/", "/~partytown/"].some((prefix) => pathname.startsWith(prefix))) return true;
  if (pathname.startsWith(`${REPO_ROOT}/`)) return true;
  const file = join(STOREFRONT_ROOT, "public", decodeURIComponent(pathname));
  return pathname !== "/" && existsSync(file) && statSync(file).isFile();
}

/** Every storefront route as [pattern, module, param names], static routes first (Astro's priority, simplified). */
function storefrontRoutes() {
  const pagesDir = join(STOREFRONT_ROOT, "src/pages");
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(astro|ts)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) files.push(path.slice(pagesDir.length).replace(/\\/g, "/"));
    }
  };
  walk(pagesDir);
  return files
    .map(storefrontRoute)
    .sort((left, right) => left.dynamic - right.dynamic);
}

/** Compile Astro route placeholders; every other filename character is literal. */
export function storefrontRoute(file) {
  const names = [];
  const route = file.replace(/\.(astro|ts)$/, "").replace(/\/index$/, "") || "/";
  const source = route.split("/").map((segment) => {
    const rest = /^\[\.\.\.(\w+)\]$/.exec(segment);
    if (rest) { names.push(rest[1]); return "(.*)"; }
    let literalAndParams = "";
    let cursor = 0;
    for (const match of segment.matchAll(/\[(\w+)\]/g)) {
      literalAndParams += RegExp.escape(segment.slice(cursor, match.index)) + "([^/]+)";
      names.push(match[1]);
      cursor = match.index + match[0].length;
    }
    return literalAndParams + RegExp.escape(segment.slice(cursor));
  }).join("/");
  return { pattern: new RegExp(`^${source || "/"}/?$`), module: `/src/pages${file}`, names, dynamic: names.length };
}

/** The storefront page or endpoint for a path (`/navigation/panels`, `/api/reviews/<id>/mine`), or null. */
function routeModule(routes, pathname) {
  for (const route of routes) {
    const match = route.pattern.exec(pathname);
    if (match) return { module: route.module, params: Object.fromEntries(route.names.map((name, index) => [name, decodeURIComponent(match[index + 1] ?? "")])) };
  }
  return null;
}

/** Vite asks the browser to ask again for every module; an audit's browser keeps them. */
function keepAssets(request, response) {
  delete request.headers["if-none-match"];
  const setHeader = response.setHeader.bind(response);
  response.setHeader = (name, value) => setHeader(name, name.toLowerCase() === "cache-control" ? "max-age=86400, immutable" : value);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

/** The cart page's colour table per palette, as the save resolved it: each row's key, selector, kind, paint and words' colours, and the scheme. */
function galleryTables(shared, privatePages, context, page = "cart") {
  // The payment step with tokens and no arrangement is drawn on the arrangement its block chose (context.defaults).
  const arrangement = shared.privatePageArrangement(privatePages, page) ?? context.defaults?.[page];
  const spec = shared.PRIVATE_PAGES[page];
  // A page in token mode with no tokens of its own (the theme's page paint put it there) has the default rows.
  const compiled = shared.compilePrivateTokens(page, privatePages.tokens[page] ?? {}, {
    layout: arrangement?.layout ?? spec.layout,
    items: Object.fromEntries(Object.keys(spec.items).map((item) => [item, arrangement?.items?.[item] ?? spec.items[item].layout])),
    palettes: context.palettes,
  });
  return compiled.tables.map((table) => ({ scheme: table.palette.scheme, rows: table.rows.map((row) => ({ key: row.key, selector: row.selector, kind: row.kind, paint: row.paint, gradient: row.gradient, text: row.text, muted: row.muted, link: row.link, error: row.error, writes: row.writes })) }));
}

/**
 * Starts the gallery server. Resolves to `{ url, close }`. Refuses to run
 * with NODE_ENV=production: the gallery is never part of a deployment.
 * `audit`: every element names the source line it is written on (Astro's own
 * marks for its toolbar), and the browser keeps the modules it loaded, since
 * no file changes during an audit. `photoMs`: a photo takes this long the
 * first time, as on a buyer's line, so one that is taken away too early shows.
 */
export async function startStorefrontGallery({ port = DEFAULT_GALLERY_PORT, host = "127.0.0.1", quiet = false, audit = false, photoMs = 0 } = {}) {
  if (process.env.NODE_ENV === "production") {
    throw new Error("The storefront gallery is dev and test only; it does not run with NODE_ENV=production.");
  }
  // The private pages' gate tests itself (test-support/private-pages.mutations.mjs): a named
  // mutation rewrites one source file as Vite serves it, so the gate must fail. Test only.
  const mutation = process.env.SCALIUS_GALLERY_MUTATION
    ? await import("../test-support/private-pages.mutations.mjs").then((module) => module.galleryMutation(process.env.SCALIUS_GALLERY_MUTATION))
    : null;
  // The HTTP server comes first: Vite's client connects its socket to it.
  let handle = (_request, response) => {
    response.writeHead(503);
    response.end();
  };
  const http = createHttpServer((request, response) => handle(request, response));
  // Never closes an idle connection: rendering blocks this process for seconds, and one it closes late resets the request
  // a gate has just sent on it (ECONNRESET, "fetch failed").
  http.keepAliveTimeout = 0;
  await new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, resolve);
  });
  const address = http.address();
  const origin = `http://${host}:${typeof address === "object" && address ? address.port : port}`;

  // Pages import the generated src/config/build-id.ts, which a fresh checkout has only after a
  // build, typecheck or `pnpm dev`: write it as the tests' setup does.
  (await import("./test-build-id-setup.mjs")).default();
  const { getViteConfig } = await import("astro/config");
  const { createServer } = await import("vite");
  // The storefront's own Astro config (integrations, Tailwind, Vite settings)
  // without the Cloudflare adapter: the gallery renders in Node.
  const { default: storefrontConfig } = await import("../astro.config.mjs");
  const { adapter: _adapter, server: _server, ...astroConfig } = storefrontConfig;
  // Browser code without a page API URL falls back to the dev API origin:
  // here, the fixture API of the page that asked (its Referer).
  astroConfig.vite = {
    ...astroConfig.vite,
    define: { ...astroConfig.vite?.define, __SCALIUS_DEV_API_ORIGIN__: JSON.stringify(`${origin}${GALLERY_PREFIX}/api/${REFERER_ENTRY}`) },
  };
  const configure = getViteConfig(
    {
      root: STOREFRONT_ROOT,
      logLevel: quiet ? "error" : "warn",
      server: { middlewareMode: true, hmr: { server: http }, watch: null },
      appType: "custom",
      plugins: [
        ...(mutation ? [mutation.plugin] : []),
        {
          name: "storefront-gallery-virtual-modules",
          resolveId: (id) => (id in VIRTUAL_MODULES ? `\0storefront-gallery:${id}` : undefined),
          load: (id) => (id.startsWith("\0storefront-gallery:") ? VIRTUAL_MODULES[id.slice("\0storefront-gallery:".length)] : undefined),
        },
      ],
    },
    { ...astroConfig, configFile: false, root: STOREFRONT_ROOT, logLevel: "error", devToolbar: { enabled: audit } },
  );
  const vite = await createServer({ ...(await configure({ mode: "development", command: "serve" })), configFile: false });
  const { experimental_AstroContainer } = await vite.ssrLoadModule("astro/container");
  const reactRenderer = (await vite.ssrLoadModule("@astrojs/react/server.js")).default;
  const container = await experimental_AstroContainer.create();
  container.addServerRenderer({ name: "@astrojs/react", renderer: reactRenderer });
  container.addClientRenderer({ name: "@astrojs/react", entrypoint: "@astrojs/react/client.js" });
  const gallery = await vite.ssrLoadModule("/src/gallery/server.ts");
  const runtimeModule = await vite.ssrLoadModule("/src/lib/api/runtime.ts");
  const { serveExtensionFile } = await vite.ssrLoadModule("/src/lib/extensions/files.ts");
  const routes = storefrontRoutes();
  // Every API read of a render is answered by the entry's fixture API; any
  // other request leaves nothing (the gallery is hermetic).
  const currentEntry = new AsyncLocalStorage();
  const apiPrefix = `${origin}${gallery.GALLERY_API_PREFIX}`;
  const apiRoot = `${origin}/api/v1/`;
  /** The entry a fixture API URL names (`/__gallery/api/<id>/...`), or the Referer's entry. */
  const apiEntry = (url, referer) => {
    const named = decodeURIComponent(url.slice(apiPrefix.length).split("/")[0] ?? "");
    const id = named === REFERER_ENTRY ? galleryContextId(new URL(url), referer, (id) => Boolean(gallery.galleryEntry(id))) : named;
    return id ? gallery.galleryEntry(id) : null;
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const rendering = currentEntry.getStore();
    if (request.url.startsWith(apiPrefix)) {
      const entry = apiEntry(request.url, null) ?? rendering;
      return entry ? gallery.answerFixtureApi(entry, request) : new Response("{}", { status: 404 });
    }
    // The layout names the origin as the API (Platform settings take an origin
    // only): a render's own read of `<origin>/api/v1/...` is its entry's fixture.
    if (request.url.startsWith(apiRoot) && rendering) {
      return gallery.answerFixtureApi(rendering, new Request(`${apiPrefix}${encodeURIComponent(rendering.id)}${request.url.slice(origin.length)}`, request));
    }
    if (rendering) return new Response("{}", { status: 404 });
    return realFetch(input, init);
  };

  async function finalizeHtml(source, modulePath, fixtureApiUrl, entryId) {
    if (!source.includes("</head>")) return source;
    // The page is built with no platform origin; its browser calls (address
    // suggestions) reach this entry's fixture API.
    let html = source.replace('window.__API_BASE_URL__="";', `window.__API_BASE_URL__=${JSON.stringify(fixtureApiUrl)};`);
    const resolved = await vite.moduleGraph.getModuleByUrl(modulePath, true);
    const styles = collectStyles(vite, resolved?.id ?? modulePath);
    // Inline, like the production build: a linked sheet can arrive after the
    // first paint in the dev server and shift the page (a CLS the shop never has).
    const sheets = await Promise.all(styles.map(async (href) => {
      const transformed = await vite.transformRequest(`${href}${href.includes("?") ? "&" : "?"}direct`);
      return transformed?.code ?? "";
    }));
    const links = sheets.map((css) => `<style data-gallery-css>${css.replaceAll("</style", "<\\/style")}</style>`).join("");
    // A gate mutation that undoes a rule of the store's stylesheet (`css`, test only): after the store's sheets, as its own.
    const undone = mutation?.css ? `<style data-gallery-mutation>${mutation.css}</style>` : "";
    html = html.includes("</head>") ? html.replace("</head>", `${links}${undone}</head>`) : `${links}${undone}${html}`;
    // The dev page is large (every component sheet inline, unminified), so the
    // browser may paint it half parsed: the footer grows as its markup arrives,
    // a layout shift no shopper sees. Hold the first paint until the whole page
    // is parsed, as the production page's single small chunk is.
    html = html.replace("</head>", '<link rel="expect" href="#gallery-page-end" blocking="render"></head>').replace("</body>", '<span id="gallery-page-end" hidden></span></body>');
    return html.replace("</head>", `${galleryHistoryScript(entryId)}</head>`);
  }

  handle = (request, response) => void (async () => {
    const url = new URL(request.url ?? "/", origin);
    if (audit && request.method === "GET" && isDevAsset(url.pathname)) keepAssets(request, response);
    try {
      // Production's gateway owns this route before Astro. Use its real
      // bundled-file handler so packed CSS and islands run in the gallery.
      if (url.pathname.startsWith("/_x/") || url.pathname.startsWith("/_buyer-chrome/")) {
        // The private pages' rendered tests name theme files (an icon): the gallery draws them.
        const fixture = /^\/_x\/[a-z0-9.-]+\/[A-Za-z0-9_-]+\/public\/pp\/([a-z0-9-]+)\.svg$/.exec(url.pathname);
        if (fixture) {
          response.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
          return response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="12" fill="#7c3aed"/><circle cx="48" cy="44" r="22" fill="#f4f1ff"/></svg>`);
        }
        const asset = await serveExtensionFile(new Request(url.href, { method: request.method }), {});
        response.writeHead(asset.status, Object.fromEntries(asset.headers));
        return response.end(Buffer.from(await asset.arrayBuffer()));
      }
      if (url.href.startsWith(apiPrefix)) {
        // A browser read of the fixture API (the cart, recommendations, suggestions).
        const entry = apiEntry(url.href, request.headers.referer);
        if (!entry) return sendJson(response, 404, { error: "unknown entry" });
        const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
        const answered = await gallery.answerFixtureApi(entry, new Request(cleanGalleryUrl(url).href, { method: request.method, body, headers: { "content-type": String(request.headers["content-type"] ?? "") } }));
        response.writeHead(answered.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return response.end(Buffer.from(await answered.arrayBuffer()));
      }
      if (url.pathname.startsWith("/api/v1/")) {
        // A browser read of the API the layout names (the origin): the Referer's entry answers.
        const entry = apiEntry(`${apiPrefix}${REFERER_ENTRY}`, request.headers.referer);
        if (!entry) return sendJson(response, 404, { error: "unknown entry" });
        const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
        const target = `${apiPrefix}${encodeURIComponent(entry.id)}${url.pathname}${cleanGalleryUrl(url).search}`;
        const answered = await gallery.answerFixtureApi(entry, new Request(target, { method: request.method, body, headers: { "content-type": String(request.headers["content-type"] ?? "") } }));
        response.writeHead(answered.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return response.end(Buffer.from(await answered.arrayBuffer()));
      }
      // The private pages' rendered property tests: a generated theme compiled with the store's own
      // compiler (a refusal answers its issues, as a save would) and drawn on the buyer UI cart entry in
      // one of its states, under a palette, colour scheme and page paint, with Noor installed (`noor`: the
      // theme's own app, whose files an icon may name), a store of two markets (`localization`), a look an
      // older checker compiled (`stale`), the phone tab bar setting (`tabs`), the homepage, where the cart
      // drawer opens (`page: "home"`), a colour set saved at version 14 (`saved`), and the customer's
      // reference look (`reference`: its release's colours, theme tokens and phone bar, and its privatePages unless the body names others).
      // `forged` is written onto the stored document past the compiler, as a row edited by hand would be.
      // The answer carries the colour table of the page as the storefront reads the document (each row's
      // key, selector, kind and paint) for the coverage walk, whether that read fell back to the store's
      // default theme (`degraded`), and whether it refused the private pages' compile (`refused`: a stored
      // document holding what a theme cannot set reads, its private pages drawing the default look).
      if (url.pathname === `${GALLERY_PREFIX}/private-theme` && request.method === "POST") {
        const body = JSON.parse(await readBody(request) || "{}");
        const shared = await vite.ssrLoadModule("@scalius/shared/storefront-theme");
        const reference = body.reference === true ? await vite.ssrLoadModule(`${REPO_ROOT}/packages/shared/src/storefront-theme/private-reference.fixture.ts`) : null;
        const { entryId: makeId, registerPrivatePagesEntry, galleryEntry: findEntry } = await vite.ssrLoadModule("/src/gallery/entries.ts");
        const { noorTheme } = await vite.ssrLoadModule("/src/gallery/noor.ts");
        const found = findEntry(makeId("app", "buyer-ui")).theme;
        const base = body.noor ? noorTheme(structuredClone(found)) : found;
        const colors = reference ? { ...reference.REFERENCE_LIGHT_PALETTE } : body.palette && shared.STOREFRONT_THEME_PALETTES[body.palette] ? { ...shared.STOREFRONT_THEME_PALETTES[body.palette] } : base.tokens.colors;
        const darkColors = reference ? { ...reference.REFERENCE_PALETTE } : shared.storefrontDarkPalette(colors);
        // `style`: the theme's Style corners (Theme -> Style: `radius` for surfaces and fields, `buttonShape` for buttons).
        // The reference's other theme tokens (its page paint, Style corners and type) as its release ships them; the case's scheme rules.
        // Its release wrote them at version 16: read as the store reads that document.
        const { colorScheme: _scheme, colorSchemeToggle: _toggle, ...referenceTokens } = reference ? shared.upgradeStorefrontThemeDocument({ version: 16, tokens: { ...reference.REFERENCE_THEME_TOKENS } }).tokens : {};
        let tokens = { ...base.tokens, ...structuredClone(referenceTokens), colors, colorScheme: body.scheme ?? "system", colorSchemeToggle: body.toggle === true, darkColors, ...(body.paint ? { pagePaint: body.paint } : {}), ...(body.style?.radius ? { radius: body.style.radius } : {}), ...(body.style?.buttonShape ? { buttonShape: body.style.buttonShape } : {}) };
        // A colour set a store saved at version 14 (`saved`): its colours and made dark colours kept the action
        // colour as their focus ring. Read as the store reads a stored document.
        if (body.saved === true) {
          const { privatePages: _privatePages, ...document } = structuredClone({ ...base, tokens });
          const read = shared.readStoredStorefrontThemeDocument({
            ...document, version: 14, blocks: { ...document.blocks, cart: { summary: "side" }, cartDrawer: { width: "standard", recommendations: "shown" } },
            tokens: { ...tokens, colors: { ...tokens.colors, ring: tokens.colors.primary }, darkColors: { ...tokens.darkColors, ring: tokens.darkColors.primary } },
          });
          if (!read.ok) return sendJson(response, 400, { error: "The saved colour set did not read." });
          tokens = read.document.tokens;
        }
        // A page paint the palette cannot read on is dropped by a save: a case that asks for one names a readable paint.
        if (body.paint && !shared.storefrontTokensWithReadablePaint(tokens).pagePaint) return sendJson(response, 400, { error: "The page paint does not read on this palette." });
        // The phone tab bar (`tabs`: the theme's bottom-tabs phone navigation; the reference's own under `reference`).
        // The reference's own bar where it has one: the real theme's tabs and words.
        const mobileNav = reference?.REFERENCE_MOBILE_NAV ? structuredClone(reference.REFERENCE_MOBILE_NAV) : body.tabs === true ? { variant: "bottom-tabs", settings: { tabs: [{ kind: "home" }, { kind: "categories" }, { kind: "offers" }, { kind: "account" }], drawer: "accordion" } } : null;
        const theme = { ...base, tokens, ...(mobileNav ? { blocks: { ...base.blocks, mobileNav } } : {}) };
        // Saved as the store saves it (site-settings.service.ts): read by the document's schema (a refusal naming its
        // reason, as `not_available`, answers it), then compiled.
        // `nearFloor`: the account's look generated just above every floor against this palette (src/gallery/near-floor.ts).
        if (body.nearFloor === true) {
          const { nearFloorAccountTokens } = await vite.ssrLoadModule("/src/gallery/near-floor.ts");
          body.privatePages = { tokens: { account: nearFloorAccountTokens({ ...shared.privatePagesContextOf(theme), themeApp: null }) } };
        }
        // The phone tab bar's look (`tabBar`, or `nearFloorTabBar`: generated just above every floor), beside the rest.
        const source = structuredClone(body.privatePages ?? reference?.REFERENCE_PRIVATE_PAGES ?? {});
        if (body.nearFloorTabBar === true) {
          const { nearFloorTabBarTokens } = await vite.ssrLoadModule("/src/gallery/near-floor.ts");
          body.tabBar = nearFloorTabBarTokens({ ...shared.privatePagesContextOf(theme), themeApp: null });
        }
        if (body.tabBar) source.tokens = { ...source.tokens, tabBar: structuredClone(body.tabBar) };
        // `tabBar: null`: the store's own bar, whatever look the reference release sets for it.
        else if (body.tabBar === null && source.tokens) delete source.tokens.tabBar;
        const parsed = shared.storefrontPrivatePagesSchema.safeParse({ ...shared.storefrontPrivatePagesDefault(), ...source });
        if (!parsed.success) {
          const named = parsed.error.issues.find((issue) => typeof issue.params?.reason === "string") ?? parsed.error.issues[0];
          return sendJson(response, 422, { issues: [{ path: named.path, reason: named.params?.reason ?? "schema", message: named.message }] });
        }
        const document = parsed.data;
        // Compiled against the palettes the store reads from the saved theme (the save compiles the parsed document).
        const read = shared.storefrontThemeDocumentSchema.safeParse(theme);
        if (!read.success) return sendJson(response, 400, { error: `The store's theme does not read: ${read.error.issues[0]?.path.join(".")}` });
        const context = shared.privatePagesContextOf(read.data);
        const compiled = mutation?.compile ? mutation.compile(shared, document, context) : shared.compileStorefrontPrivatePages(document, context);
        if (!compiled.ok) return sendJson(response, 422, { issues: compiled.issues.slice(0, 5) });
        // A look an older checker compiled (`stale`: between a deploy and the maintenance compile): the page serves the default look.
        if (body.stale === true) compiled.value.compiled = { ...compiled.value.compiled, sanitizer: 0 };
        // Stamped with the compile's fingerprint as the save stamps it (save.ts), then, for a forged row, edited by hand past
        // it: the read serves no look whose fingerprint no longer matches what it was made from.
        const signed = shared.withPrivatePagesDigest({ ...theme, privatePages: compiled.value });
        const stored = body.forged ? { ...signed, privatePages: { ...signed.privatePages, ...structuredClone(body.forged) } } : signed;
        // The stored document as the store reads it (storefront.service.ts, `readStoredStorefrontThemeDocument`): one it
        // cannot read serves the default theme whole; the storefront draws what that read served.
        const reread = shared.readStoredStorefrontThemeDocument(JSON.stringify(stored));
        const served = reread.ok ? reread.document : shared.DEFAULT_STOREFRONT_THEME;
        // The receipt and the account (`page: "sample-receipt" | "sample-account"`): the theme editor's sample pages, drawn
        // through the same components as the buyer's receipt and account, with the entry's theme as the draft. The payment
        // step: the editor's sample checkout, drawn as buyers get it.
        // The account's own pages (`account-thread`, `account-profile`, …, `warranty-claim`): drawn as a signed-in buyer gets them.
        const drawnPage = { "sample-receipt": "receipt", "sample-account": "account", "sample-checkout": "checkout" }[body.page] ?? (/^account-|^warranty-claim$/.test(String(body.page)) ? "account" : "cart");
        const entry = registerPrivatePagesEntry(String(body.id), served, body.state ?? "base", { noor: body.noor === true, localization: body.localization === true, abroad: body.abroad === true, terms: body.terms === true, ...(typeof body.slowCheckMs === "number" ? { slowCheckMs: body.slowCheckMs } : {}), ...(body.page === "home" || drawnPage !== "cart" ? { page: body.page } : {}) });
        const tables = shared.privatePageTokenMode(served.privatePages, drawnPage) ? galleryTables(shared, served.privatePages, shared.privatePagesContextOf(served), drawnPage) : [];
        return sendJson(response, 200, { id: entry.id, storage: entry.scenario.storage ?? {}, tables, degraded: !reread.ok, refused: Boolean(served.privatePages.compiled.refused?.[drawnPage]) || (shared.privatePagesCompiledCurrent(compiled.value) && !shared.privatePagesCompiledCurrent(served.privatePages)) });
      }
      // A theme's chrome on the buyer's account (test-support/buyer-chrome.browser.mjs): the gallery's theme app for
      // buyer pages with a theme's stylesheet (`theme`) or a hostile one (`forged`), or the store's own chrome (`none`).
      if (url.pathname === `${GALLERY_PREFIX}/buyer-chrome` && request.method === "GET") {
        const { INERT_MARKUP, inertMarkupProblems } = await vite.ssrLoadModule("@scalius/shared/plugins/inert-html");
        const probes = await vite.ssrLoadModule("/src/gallery/chrome-app-extension.ts");
        return sendJson(response, 200, {
          problems: inertMarkupProblems.toString(), markup: INERT_MARKUP,
          refused: probes.GALLERY_REFUSED_SHEETS, drawn: probes.GALLERY_DRAWN_PROBES, colours: probes.GALLERY_FORGED_COLOURS,
          utf16: Buffer.from(probes.galleryUtf16Sheet(":host-context(body) .gc-logo{background-image:url(/apps/forged.chrome/leak?utf16)}")).toString("base64"),
        });
      }
      if (url.pathname === `${GALLERY_PREFIX}/buyer-chrome` && request.method === "POST") {
        const body = JSON.parse(await readBody(request) || "{}");
        const { registerBuyerChromeEntry } = await vite.ssrLoadModule("/src/gallery/entries.ts");
        const chrome = ["theme", "forged", "none"].includes(body.chrome) ? body.chrome : "none";
        // A probe sheet of its own (`sheet`: text, or `sheetBase64`: bytes), drawn by a theme app installed for it.
        let probe = null;
        if (typeof body.sheet === "string" || typeof body.sheetBase64 === "string") {
          const { installGalleryProbeChromeApp } = await vite.ssrLoadModule("/src/gallery/chrome-app-extension.ts");
          probe = installGalleryProbeChromeApp(String(body.id), typeof body.sheet === "string" ? body.sheet : new Uint8Array(Buffer.from(body.sheetBase64, "base64"))).pluginId;
        }
        const page = ["account", "account-order", "account-order-paid"].includes(body.page) ? body.page : "account";
        return sendJson(response, 200, { id: registerBuyerChromeEntry(String(body.id), probe ? "forged" : chrome, probe, page).id });
      }
      // The cart page's style targets (the rendered tests' coverage walk claims by them with no tokens), and the
      // app node kinds that have rows (their selectors inside a block).
      if (url.pathname === `${GALLERY_PREFIX}/private-anatomy`) {
        const shared = await vite.ssrLoadModule("@scalius/shared/storefront-theme");
        // `?page=checkout|receipt|account`: that page's style targets (the cart's by default).
        const anatomyPage = ["checkout", "receipt", "account"].includes(url.searchParams.get("page")) ? url.searchParams.get("page") : "cart";
        return sendJson(response, 200, {
          styles: shared.PRIVATE_PAGES[anatomyPage].styles,
          ui: Object.values(shared.PRIVATE_BUYER_UI_STYLES).filter((style) => style.style).map((style) => style.kind),
        });
      }
      // Whether the mutation this gallery runs under was applied to a module it served.
      if (url.pathname === `${GALLERY_PREFIX}/mutation`) {
        return sendJson(response, 200, { name: mutation?.name ?? null, files: mutation?.files ?? [], applied: mutation ? [...mutation.applied] : [], missed: mutation ? [...mutation.missed] : [] });
      }
      if (url.pathname === `${GALLERY_PREFIX}/index.json`) {
        return sendJson(response, 200, { entries: gallery.galleryIndex(origin) });
      }
      if (url.pathname === `${GALLERY_PREFIX}/pairs.json`) {
        const { combinations, singleChanges } = await vite.ssrLoadModule("/src/gallery/combinations.ts");
        if (url.searchParams.has("singles")) return sendJson(response, 200, { singles: singleChanges().map((single) => ({ ...single, storage: gallery.galleryStorage(single.id, origin) })) });
        return sendJson(response, 200, combinations(Number(url.searchParams.get("seed") ?? 1), url.searchParams.get("set") ?? "pair"));
      }
      // Every built-in theme on the pages a buyer goes through, each with its starting storage and what the page is told before its scripts.
      if (url.pathname === `${GALLERY_PREFIX}/themes.json`) {
        const { lookDocuments, THEME_ENTRIES } = await vite.ssrLoadModule("/src/gallery/themes.ts");
        if (url.searchParams.has("documents")) return sendJson(response, 200, { looks: lookDocuments() });
        return sendJson(response, 200, { entries: THEME_ENTRIES.map((entry) => {
          const plan = gallery.galleryRenderPlan(entry.id, origin);
          return { ...entry, path: `${new URL(plan.url).pathname}${new URL(plan.url).search}`, before: plan.before, storage: gallery.galleryStorage(entry.id, origin) };
        }) });
      }
      if (url.pathname === `${GALLERY_PREFIX}/pairs-storage.json`) {
        const ids = (url.searchParams.get("rows") ?? "").split(",").map((row) => `${url.searchParams.get("set") ?? "pair"}-${Number(url.searchParams.get("seed") ?? 1)}-${row}`);
        return sendJson(response, 200, { entries: ids.map((id) => ({ id, storage: gallery.galleryStorage(id, origin) })) });
      }
      if (url.pathname === GALLERY_PREFIX || url.pathname === `${GALLERY_PREFIX}/`) {
        const html = gallery.galleryIndexHtml();
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return response.end(html);
      }
      if (url.pathname.startsWith(`${GALLERY_PREFIX}/media/`)) {
        const media = gallery.galleryMedia(decodeURIComponent(url.pathname.slice(`${GALLERY_PREFIX}/media/`.length)));
        if (!media) return sendJson(response, 404, { error: "unknown media" });
        if (photoMs) await new Promise((done) => setTimeout(done, photoMs));
        response.writeHead(200, { "Content-Type": media.contentType, "Cache-Control": "public, max-age=3600" });
        return response.end(media.body);
      }
      if (url.pathname.startsWith(`${GALLERY_PREFIX}/e/`)) {
        const id = decodeURIComponent(url.pathname.slice(`${GALLERY_PREFIX}/e/`.length));
        const plan = gallery.galleryRenderPlan(id, origin);
        if (!plan) return sendJson(response, 404, { error: `unknown entry ${id}` });
        const pageModule = await vite.ssrLoadModule(plan.page);
        // A theme's chrome on the account renders for the browser's own session cookie (signed in or not), as the
        // store renders a buyer's page: the gate reads the server's sign-in hint with scripts off.
        if (plan.entry.family === "buyer-chrome" && request.headers.cookie) plan.headers = { ...plan.headers, cookie: String(request.headers.cookie) };
        // Read before the render: the layout payload resets the request's platform origins.
        const fixtureApiUrl = plan.runtime.PUBLIC_API_URL;
        const rendered = await currentEntry.run(plan.entry, () =>
          runtimeModule.requestRuntime.run(plan.runtime, () =>
            container.renderToResponse(pageModule.default, {
              request: plan.body === null
                ? new Request(plan.url, { headers: plan.headers })
                : new Request(plan.url, { method: "POST", body: plan.body, headers: { ...plan.headers, "content-type": "application/x-www-form-urlencoded" } }),
              params: plan.params,
              locals: {},
            }),
          ),
        );
        // A page that answers with another (a one-product homepage) sends the browser there, in the same entry.
        const elsewhere = rendered.status >= 300 && rendered.status < 400 ? rendered.headers.get("location") : null;
        if (elsewhere) {
          const target = new URL(elsewhere, origin);
          response.writeHead(302, { Location: `${target.pathname}${target.search}${target.search ? "&" : "?"}__gallery_entry=${encodeURIComponent(id)}`, "Cache-Control": "no-store" });
          return response.end();
        }
        const html = (await finalizeHtml(await rendered.text(), plan.page, fixtureApiUrl, id)).replace("</head>", `${plan.before}</head>`);
        response.writeHead(rendered.status === 200 ? 200 : rendered.status, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Gallery-Entry": id,
          "Referrer-Policy": "same-origin",
        });
        return response.end(html);
      }
      if (isDevAsset(url.pathname)) {
        return vite.middlewares(request, response, () => sendJson(response, 404, { error: "not found" }));
      }
      // A same-origin storefront route a gallery page calls from the browser
      // (the lazy menu panels, a fragment endpoint): rendered with the fixtures
      // of the entry named by this navigation or its same-origin Referer.
      // Prefetch stays disabled so it cannot alter journey evidence.
      if (String(request.headers["sec-purpose"] ?? request.headers.purpose ?? "").includes("prefetch")) {
        response.writeHead(204, { "Cache-Control": "no-store" });
        return response.end();
      }
      const entryId = galleryContextId(url, request.headers.referer, (id) => Boolean(gallery.galleryEntry(id)));
      const plan = entryId ? gallery.galleryRenderPlan(entryId, origin) : null;
      const cleanUrl = cleanGalleryUrl(url);
      const presence = plan?.runtime.MARKET_PRESENCE;
      const routePath = presence && cleanUrl.pathname === `/${presence}` ? "/"
        : presence && cleanUrl.pathname.startsWith(`/${presence}/`) ? cleanUrl.pathname.slice(String(presence).length + 1) : cleanUrl.pathname;
      const route = plan ? routeModule(routes, routePath) : null;
      if (!plan || !route) return sendJson(response, 404, { error: "No fixture context or route. Open a case from /__gallery/." });
      const redirect = galleryNavigationRedirect(url, entryId, request.headers, route.module.endsWith(".astro"));
      if (redirect) {
        response.writeHead(307, { Location: redirect, "Cache-Control": "no-store", "Referrer-Policy": "same-origin" });
        return response.end();
      }
      const fixtureApiUrl = plan.runtime.PUBLIC_API_URL;
      const modulePath = route.module;
      const loaded = await vite.ssrLoadModule(modulePath);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
      const rendered = await currentEntry.run(plan.entry, () =>
        runtimeModule.requestRuntime.run(plan.runtime, () =>
          container.renderToResponse(modulePath.endsWith(".ts") ? loaded : loaded.default, {
            request: new Request(cleanUrl.href, { method: request.method, headers: { cookie: String(request.headers.cookie ?? ""), "content-type": String(request.headers["content-type"] ?? "") }, body }),
            params: route.params,
            locals: {},
            ...(modulePath.endsWith(".ts") ? { routeType: "endpoint" } : {}),
          }),
        ),
      );
      const headers = Object.fromEntries(rendered.headers);
      const html = headers["content-type"]?.includes("text/html")
        ? await finalizeHtml(await rendered.text(), modulePath, fixtureApiUrl, entryId) : null;
      if (html !== null) { delete headers["content-length"]; delete headers.etag; }
      response.writeHead(rendered.status, { ...headers, "Cache-Control": "no-store", "X-Gallery-Entry": entryId, "Referrer-Policy": "same-origin" });
      return response.end(html ?? Buffer.from(await rendered.arrayBuffer()));
    } catch (error) {
      if (!quiet) console.error(`[gallery] ${url.pathname}:`, error);
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      response.end("Unable to render gallery page.");
    }
  })();
  return {
    url: origin,
    async close() {
      globalThis.fetch = realFetch;
      await new Promise((resolve) => http.close(() => resolve()));
      http.closeAllConnections?.();
      await vite.close();
    },
  };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const portIndex = process.argv.indexOf("--port");
  const port = portIndex > 0 ? Number(process.argv[portIndex + 1]) : DEFAULT_GALLERY_PORT;
  const photoIndex = process.argv.indexOf("--photo-ms");
  const { url, close } = await startStorefrontGallery({ port, photoMs: photoIndex > 0 ? Number(process.argv[photoIndex + 1]) : 0, quiet: process.argv.includes("--quiet"), audit: process.argv.includes("--audit") });
  // The audit runs several of these as children: it reads each one's address here.
  process.send?.({ url });
  console.log(`Storefront gallery: ${url}${GALLERY_PREFIX}/`);
  const stop = async () => {
    await close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}
