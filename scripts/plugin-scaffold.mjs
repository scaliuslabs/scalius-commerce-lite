// The files `pnpm plugin create` writes: a small app that touches the
// surfaces most apps need (an event, an object, an admin page and a data
// update), with a test for each, and nothing that costs a store when it does
// nothing (no checkout function runs on every checkout). `--storefront` adds
// a storefront section and its test. Copy the patterns in
// packages/plugin-sdk/docs/apps.md for the rest (settings, checkout functions, cron, webhooks).
// `--product-block` and `--theme` write a starter instead (scripts/plugin-scaffold).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_DIR } from "./plugin-host.mjs";

/** The SDK release a standalone app is scaffolded on: the host's SDK, versioned with the platform. */
export function sdkVersion() {
  return JSON.parse(readFileSync(join(SDK_DIR, "package.json"), "utf8")).version;
}

/** The SDK's own CLI, which a standalone app runs from its installed SDK. */
export const SDK_CLI = "scalius-plugin";

/**
 * Where a standalone app keeps the SDK build it installs while
 * `@scalius/plugin-sdk` is not on the npm registry: `pnpm plugin create`
 * packs this checkout's SDK into `<app>/vendor/` and the app depends on it as
 * `file:vendor/<tarball>`, a path inside the app, so a clone of the app's own
 * repository installs it too.
 */
export const SDK_VENDOR_DIR = "vendor";

/** The file `pnpm pack` writes for the SDK at `version`. */
export function sdkTarballName(version) {
  return `scalius-plugin-sdk-${version}.tgz`;
}

/** The dependency a standalone app declares on the SDK build in its vendor folder. */
export function vendoredSdkDependency(version) {
  return `file:${SDK_VENDOR_DIR}/${sdkTarballName(version)}`;
}

/**
 * The steps `create` prints for a standalone app, as [command, what it does]
 * pairs. The app runs the SDK's own CLI through its npm scripts; only adding
 * it to a store needs a Scalius checkout (`repo`, as the user types it, when
 * known). The SDK README's Quick start shows the same commands
 * (`plugins.test.mjs` keeps them equal).
 */
export function standaloneNextSteps({ repo, app, version }) {
  return [
    [`cd ${app} && npm install`, `install the SDK build (${SDK_VENDOR_DIR}/${sdkTarballName(version)}) with its ${SDK_CLI} CLI, TypeScript and Vitest`],
    ["npm test", "run its tests"],
    ["npm run typecheck", "check its types"],
    ["npm run validate", "check it the way a store loads it"],
    ["npm run preview", "render its storefront parts on a sample, an empty and another store"],
    ["npm run pack -- --key <folder>", `pack and sign the upload package (npx ${SDK_CLI} keygen <folder> makes the key, once)`],
    [`npx ${SDK_CLI} add --scalius ${repo ?? "<your Scalius checkout>"}`, "install it in your local store (a running pnpm dev reloads by itself)"],
  ];
}

/** What a test of an island runs its page in. */
const BROWSER_TEST = { "happy-dom": "^21.0.4" };

/** How a standalone app takes a newer SDK build: repack it into the vendor folder. */
export function sdkRefreshCommand({ repo, app }) {
  return `pnpm --dir ${repo}/packages/plugin-sdk pack --pack-destination ${app}/${SDK_VENDOR_DIR}`;
}

/**
 * `standalone` scaffolds an app that lives anywhere (its own repository):
 * it depends on `sdkDependency` (default the published
 * `@scalius/plugin-sdk@^<sdkVersion>`; `pnpm plugin create` passes the
 * vendored build, `vendoredSdkDependency`) and has a self-contained
 * tsconfig, no workspace protocol and no repo-relative path. Without it the
 * app is a package of this workspace (`plugins/<name>`).
 *
 * `theme` and `productBlock` scaffold a starter instead (`STARTERS`). Every app gets
 * an `AGENTS.md` (and a `CLAUDE.md` pointing to it) for AI coding agents;
 * `app` is the app folder as the user types it, for its commands.
 */
export function scaffoldFiles(id, name, { standalone = false, sdkVersion: version = sdkVersion(), sdkDependency = `^${version}`, theme = false, productBlock = false, storefront = false, app } = {}) {
  // The app's own name comes from its id, never the folder it was made in
  // (`--dir ./acme-engrave` for acme.engrave is still "acme-engrave", not "acme-acme-engrave").
  const [vendor, appName] = id.split(".");
  const title = appName.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  const project = standalone
    ? {
      "package.json": `${JSON.stringify({
        name: `${vendor}-${appName}`,
        version: "0.1.0",
        private: true,
        type: "module",
        license: "UNLICENSED",
        exports: { ".": "./src/index.ts" },
        scripts: {
          test: "vitest run",
          typecheck: "tsc --noEmit",
          validate: `${SDK_CLI} validate`,
          build: `${SDK_CLI} build`,
          preview: `${SDK_CLI} preview`,
          dev: `${SDK_CLI} dev`,
          pack: `${SDK_CLI} pack`,
          verify: `${SDK_CLI} verify`,
        },
        dependencies: { "@scalius/plugin-sdk": sdkDependency },
        devDependencies: { ...(productBlock ? BROWSER_TEST : {}), typescript: "^6.0.3", vitest: "^5.1.2" },
      }, null, 2)}\n`,
      "tsconfig.json": `${JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2022", "DOM"],
          types: [],
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          isolatedModules: true,
          verbatimModuleSyntax: true,
          jsx: "react-jsx",
          jsxImportSource: "@scalius/plugin-sdk/storefront",
          noEmit: true,
        },
        include: ["src/**/*"],
      }, null, 2)}\n`,
      ".gitignore": "node_modules/\ndist/\n# Signing keys never belong in a repository.\n*.pem\n",
    }
    : {
      "package.json": `${JSON.stringify({
        name: `@scalius/plugin-${name}`,
        version: "0.1.0",
        private: true,
        type: "module",
        license: "AGPL-3.0-only",
        exports: { ".": "./src/index.ts" },
        scripts: { test: "vitest run", typecheck: "../../node_modules/typescript7/bin/tsc --build" },
        dependencies: { "@scalius/plugin-sdk": "workspace:*" },
        devDependencies: { "@scalius/tsconfig": "workspace:*", ...(productBlock ? BROWSER_TEST : {}), vitest: "catalog:" },
      }, null, 2)}\n`,
      "tsconfig.json": `${JSON.stringify({
        extends: "@scalius/tsconfig/base.json",
        compilerOptions: {
          types: [],
          lib: ["ES2022", "DOM"],
          jsx: "react-jsx",
          jsxImportSource: "@scalius/plugin-sdk/storefront",
          paths: { "@scalius/shared/*": ["../../packages/shared/src/*"] },
          noEmit: true,
          incremental: true,
          tsBuildInfoFile: `../../node_modules/.cache/tsbuild/plugin-${name}.tsbuildinfo`,
        },
        include: ["src/**/*"],
        references: [{ path: "../../packages/shared" }, { path: "../../packages/plugin-sdk" }],
      }, null, 2)}\n`,
    };
  const guide = agentGuideFiles({ id, title, theme, standalone, app: app ?? (standalone ? "." : `plugins/${name}`) });
  if (theme || productBlock) return { ...project, ...guide, ...starterFiles(theme ? "theme" : "product-block", { id, appName, title, vendor }) };
  return {
    ...project,
    ...guide,
    "src/index.ts": `import { defineManifest, definePlugin, PLUGIN_API_VERSION, ui } from "@scalius/plugin-sdk";

// The manifest declares everything the app does. The platform refuses a
// handler that is not declared here, and shows the merchant what the app
// asks for before they turn it on. \`pnpm plugin validate\` checks this file.
// defineManifest keeps its literal types: handlers get \`ctx.objects.notes\`
// typed by its fields, and a mistake is reported at the key that is wrong.
export const manifest = defineManifest({
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(title)},
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Describe what ${title} does for the merchant.",
  author: { name: ${JSON.stringify(vendor)} },
  tagline: "One line that sells ${title}",
  categories: ["marketing"],
  scopes: ["read_orders"],
  events: ["order.created"],
  objects: {
    notes: {
      name: "App notes",
      fields: [{ key: "value", name: "Value", type: "single_line_text", required: true }],
    },
  },
  routes: {
    admin: [{ name: "overview", methods: ["GET"], description: "The app's page in the dashboard." }],
    public: [],
    webhooks: [],
  },
  // Runs once after an install or an update, in order. Add new versions at
  // the end; never change or remove one that has shipped.
  migrations: [{ version: 1, description: "Write the install note" }],
  admin: {
    pages: [{ id: "overview", title: ${JSON.stringify(title)}, route: "overview" }],
  },
${storefront ? `  storefront: {
    sections: [{
      type: "banner",
      name: "Banner",
      description: "A short message for the store.",
      settings: [
        { key: "heading", label: "Heading", type: "text", default: "New arrivals are in", maxLength: 120 },
        { key: "text", label: "Text", type: "textarea", default: "", maxLength: 500 },
      ],
    }],
  },
` : ""}});

export default definePlugin({
  manifest,

  events: {
    // Delivery is at least once: keep a handler safe to run twice for the same event.
    "order.created": async (event, ctx) => {
      await ctx.objects.notes.put("last_order", { value: event.resource.id });
      ctx.log.info("Order created", { orderId: event.resource.id });
    },
  },

  routes: {
    admin: {
      overview: async (_request, ctx) => ({
        body: ui.page([
          ui.card("At a glance", [
            ui.keyValue([
              { label: "Latest order", value: (await ctx.objects.notes.get("last_order"))?.value ?? "None yet" },
              { label: "Install note", value: (await ctx.objects.notes.get("install_note"))?.value ?? "Not written" },
            ]),
          ]),
        ], { title: ${JSON.stringify(title)}, description: "What this app did for the store." }),
      }),
    },
  },

  migrations: {
    // Idempotent: it may run again after a crash, so it keeps what is there.
    "1": async (ctx) => {
      if ((await ctx.objects.notes.get("install_note")) === null) {
        await ctx.objects.notes.put("install_note", { value: "Installed" }, { expectedRevision: null });
      }
    },
  },
});
`,
    ...(storefront ? {
    "src/storefront.tsx": `// The app's storefront section. An app that draws nothing on the storefront
// deletes this file, src/storefront.test.ts and \`storefront\` in the manifest.
import type { StorefrontSettingsOf } from "@scalius/plugin-sdk";
import { defineStorefront, type SectionProps } from "@scalius/plugin-sdk/storefront";
import type { manifest } from "./index";

// Components receive resolved settings (typed from the manifest) and escape text automatically.
function Banner({ settings }: SectionProps<StorefrontSettingsOf<typeof manifest, "section", "banner">>) {
  const heading = settings.heading.trim();
  const text = settings.text.trim();
  if (!heading && !text) return null;
  return (
    <section class="mx-auto max-w-7xl p-6 text-center">
      {heading && <h2 class="text-xl font-bold">{heading}</h2>}
      {text && <p class="mt-2 text-muted-foreground">{text}</p>}
    </section>
  );
}

export default defineStorefront({ sections: { banner: Banner } });
`,
    "src/storefront.test.ts": `// The storefront section on its own, so an app without one deletes this file with it.
import { describe, expect, it } from "vitest";
import { renderSection } from "@scalius/plugin-sdk/storefront/testing";
import storefront from "./storefront";

describe("the banner section", () => {
  it("draws from its settings and escapes them", () => {
    const html = renderSection(storefront, "banner", { heading: "Sale <now>", text: "" });
    expect(html).toContain("Sale &lt;now&gt;");
    expect(html).not.toContain("<now>");
    expect(renderSection(storefront, "banner", { heading: "", text: "" })).toBe("");
  });
});
`,
    } : {}),
    "src/index.test.ts": `// Unit tests with the SDK's test harness: the platform's own runtime over an
// in-memory bridge. Run them with \`${standalone ? "npm" : "pnpm"} test\`.
import { describe, expect, it } from "vitest";
import { createPluginTestHarness, fixtures, parsePluginUiDocument } from "@scalius/plugin-sdk/testing";
import plugin from "./index";

describe(${JSON.stringify(id)}, () => {
  it("remembers the latest order", async () => {
    const harness = createPluginTestHarness(plugin);
    const result = await harness.deliver(fixtures.event("order.created", { resource: { type: "order", id: "o1" } }));
    expect(result.ok).toBe(true);
    expect(harness.records.get("notes")?.get("last_order")).toEqual({ value: "o1" });
  });

  it("writes its install note once, however often the migration runs", async () => {
    const harness = createPluginTestHarness(plugin);
    expect((await harness.runMigrations()).ok).toBe(true);
    harness.records.get("notes")!.set("install_note", { value: "Changed by the merchant" });
    expect((await harness.runMigrations()).ok).toBe(true);
    expect(harness.records.get("notes")?.get("install_note")).toEqual({ value: "Changed by the merchant" });
  });

  it("answers its admin page with a valid UI document", async () => {
    const harness = createPluginTestHarness(plugin);
    await harness.runMigrations();
    const result = await harness.route("admin", "overview", fixtures.adminRouteRequest());
    const page = parsePluginUiDocument((result.value as { body: unknown }).body);
    expect(page.ok).toBe(true);
    expect(JSON.stringify(page)).toContain("Installed");
  });
});
`,
  };
}

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), "plugin-scaffold");

/**
 * The starters kept as whole files (`plugin-scaffold/<starter>/<name>.txt`),
 * by the app file each one writes. Both validate with no warning
 * (plugins.test.mjs).
 *
 * `theme` (`--theme`): a template, one section, header, footer and card skins
 * that draw the store's own identity, an island, a stylesheet, neutral
 * placeholder art and tests on the three fixture stores.
 *
 * `product-block` (`--product-block`): a block on the product page, with the
 * records the merchant writes for it, an island that follows the buy form, a
 * stylesheet, a test of both halves and the preview's records.
 */
const STARTERS = {
  theme: {
    "src/index.ts": "index.ts",
    "src/storefront.tsx": "storefront.tsx",
    "src/storefront.test.ts": "storefront.test.ts",
    "src/islands/menu.ts": "menu.ts",
    "src/storefront.css": "storefront.css",
    "public/placeholder.svg": "placeholder.svg",
    "assets/icon.svg": "icon.svg",
  },
  "product-block": {
    "src/index.ts": "index.ts",
    "src/storefront.tsx": "storefront.tsx",
    "src/storefront.test.ts": "storefront.test.ts",
    "src/islands/tips.ts": "island.ts",
    "src/storefront.css": "storefront.css",
    "preview.json": "preview.json",
  },
};

function starterFiles(starter, { id, appName, title, vendor }) {
  const fill = (file) => readFileSync(join(TEMPLATES, starter, `${file}.txt`), "utf8")
    .replaceAll("__ID__", id)
    .replaceAll("__TITLE__", title)
    .replaceAll("__VENDOR__", vendor)
    .replaceAll("__TEMPLATE__", appName.replaceAll("-", "_"))
    .replaceAll("__P__", appName);
  return Object.fromEntries(Object.entries(STARTERS[starter]).map(([path, file]) => [path, fill(file)]));
}

/** Where the SDK's guides are, from the app: the SDK it installed (standalone) or this checkout's. */
const SDK_DOCS_URL = "https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/packages/plugin-sdk/docs";

/**
 * `AGENTS.md` for AI coding agents working in the app (and `CLAUDE.md`, which
 * points to it): the rules first, short, with the commands to run before
 * packing and links to the full guides.
 */
export function agentGuideFiles({ id, title, theme, standalone, app }) {
  const docs = standalone ? "node_modules/@scalius/plugin-sdk/docs" : "../../packages/plugin-sdk/docs";
  const examples = standalone ? "node_modules/@scalius/plugin-sdk/examples" : "../../packages/plugin-sdk/examples";
  const scalius = standalone ? `npx ${SDK_CLI}` : "pnpm plugin";
  const target = standalone ? "." : app;
  const install = standalone ? `npx ${SDK_CLI} add --scalius <your Scalius checkout>` : `pnpm plugin add ${app}`;
  const test = standalone ? "npm test" : `pnpm --dir ${app} test`;
  const agents = `# ${title} (${id}): rules for AI agents

This folder is a Scalius app${theme ? " (a theme)" : ""}. It runs inside many merchants' stores, so everything here must work on a store you have never seen. Follow these rules; when one blocks you, say so instead of working around it.

## Rules

1. **Declare everything in the manifest** (\`src/index.ts\`). The platform refuses a handler, scope, route, section or skin the manifest does not declare. The API only grows: never rely on something undocumented.
2. **Draw the store, not your demo.** The store's name and logo come from \`data.store\` (header and footer skins); links come from \`data.menu\`, \`data.routes\` and each product's own \`url\`. Never write a store name, a wordmark or your app's name as shop copy.
3. **No literal catalogue or page links.** Never write \`/products/<slug>\`, \`/categories/<slug>\`, \`/collections/<id>\` or a page path such as \`/about\`. Use product sources (\`{ "kind": "newest" }\`, a \`products\` setting) and, inside template sections only, handle links (\`/categories/@<handle>\`). Leave link defaults empty for the merchant.
4. **Never depend on \`custom.*\` fields.** They belong to the merchant and no other store has them. Declare your own field in \`customFields\` (it is named \`${id}.<key>\`) and write its values with \`ctx.customFields\`.
5. **Expect an empty store**: no products, categories, menu, logo, policies or contact details. A part with nothing to show returns \`null\`; never draw an empty shell or invent content.
6. **Ship only artwork you made or hold a licence to redistribute.** No game covers, console, publisher or brand logos. Use neutral placeholders; merchants add their own images through image settings.
7. **Real links and buttons that work without JavaScript.** A control that goes somewhere is an \`<a href>\`; one that acts on the page is a \`<button>\`. The product page buys only through \`<BuyForm />\`. An island improves markup that already works.
8. **Every language and logical CSS.** Every word through \`t(context, { en, … })\`, English plus each language you ship; numbers, money and dates through the SDK's \`formatNumber\`, \`formatMoney\`, \`formatDate\`; CSS sides as \`margin-inline\`, \`padding-inline-start\`, \`inset-inline-start\`, \`text-align: start\`.
9. **Money is integer minor units** (\`amountMinor\`) beside an ISO \`currency\`; never floats.
10. **No secrets or buyer data** in code, logs, URLs or test fixtures.
11. **Answer \`ctx.api\` in tests from the contract.** Use \`createContractApi({ handlers })\` and build each answer with \`sample("order", { …only the fields the test is about })\` from \`@scalius/plugin-sdk/testing\`. Never type out a whole resource: the next field the platform adds would break it.

## Before you pack

Run each and fix every \`✗\` (a failure) and every \`!\` (a warning that says the fix):

\`\`\`sh
${test}
${scalius} validate ${target}
${scalius} preview ${target}     # open dist/preview.html: check the sample, empty and other store
\`\`\`

Then \`${scalius} pack ${target} --key <folder>\`. Verify the composed pages in a local store too: \`${install}\` installs it in the store \`pnpm dev\` runs (it reloads by itself); activate it on the dashboard's Apps page.

## Docs

- Build a theme (the portability rules, with examples): ${docs}/themes.md
- Every token and block of a theme template, with its values: ${docs}/theme-template.md
- Apps (manifest, lifecycle, storage, routes): ${docs}/apps.md
- Storefront reference (sections, skins, islands, budgets): ${docs}/storefront.md
- Commerce hooks (scopes, events, checkout functions, the stable API): ${docs}/commerce-hooks.md
- Every stable API operation with its scopes, request and response: ${docs}/operations.md
- Every event topic and its facts: ${docs}/events.md
- Complete example apps with their tests (point of sale, reviews, cart recovery, delivery slots, a pixel, a chat provider, a marketplace with payouts): ${examples}
- One-page index for AI tools: ${docs}/llms.txt
- Online: ${SDK_DOCS_URL}
`;
  return {
    "AGENTS.md": agents,
    "CLAUDE.md": "# Claude Code\n\nEvery rule for this app is in [AGENTS.md](AGENTS.md). Read it first.\n\n@AGENTS.md\n",
  };
}
