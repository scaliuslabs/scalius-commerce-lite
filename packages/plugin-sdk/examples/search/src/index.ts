// Search (`acme.search`): the store's search, ranked by a search service. The
// service (Acme Search) is invented; any that takes documents and answers ids
// fits in its place.
//
// Two halves, and only the second one ever meets a buyer:
//
// - The index. A document a product: its name, description, brand and
//   category ids and codes, and its text in each of the store's languages.
//   `product.*` events keep it current, the `fill` job builds it: at the
//   first activation, every night for what changed while the app was off or
//   behind (`updatedSince`), and whole when staff press the button, under a
//   new generation, after which what the old one still holds (products
//   deleted while the app was off) is dropped.
// - The search provider. It answers product ids, best first, for a buyer's
//   words, and nothing else. The store reads those products itself: prices of
//   the page's market, stock, what is published, filters, facets and pages.
//   So no price or stock number belongs in the index, and a product taken off
//   sale a moment ago is never shown, however old the index is. Use stock or
//   sales to rank, if you rank by them.
//
// The store asks once for a search and reads every page, sort and filter from
// that one answer for some minutes. It waits 800 ms; then its own search
// answers. So one request, no retry, an error at once when the service is down,
// and `declined` for words the service cannot take.

import {
  defineSearchProvider,
  definePlugin,
  PLUGIN_API_VERSION,
  ProviderError,
  ui,
  type PluginContext,
  type PluginEvent,
  type PluginManifestInput,
  type StableSchemas,
} from "@scalius/plugin-sdk";

const SERVICE = "https://api.acme-search.example/v1";
const EVERYTHING = "1970-01-01T00:00:00Z";
/** Products one step reads: a step stays far within a run's calls and time, whatever the catalogue's size. */
const PAGE = 50;

export const manifest = {
  id: "acme.search",
  name: "Acme Search",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Finds products by meaning and with typing mistakes, in every language of the store.",
  author: { name: "Acme" },
  scopes: ["read_products", "read_translations"],
  allowedHosts: ["api.acme-search.example"],
  settings: [{ key: "api_key", label: "API key", type: "secret", required: true }],
  providers: { search: [{ id: "main", name: "Acme Search", operations: ["testConnection"] }] },
  events: ["product.created", "product.updated", "product.deleted", "product.translation_changed"],
  jobs: [{ name: "fill", title: "Fill the search index" }],
  cron: [{ name: "catch_up", schedule: "0 3 * * *" }],
  routes: { admin: [{ name: "overview", methods: ["GET", "POST"], description: "The index, and a button that builds it again." }] },
} satisfies PluginManifestInput;

type Product = StableSchemas["ProductResource"];
/** What the service keeps. It merges `text` by language, so a product's languages may come one by one. */
export interface SearchDocument {
  id: string;
  /** The fill that wrote it last. */
  generation: number;
  brandId?: string | null;
  categoryId?: string | null;
  codes?: string[];
  text: Record<string, { name?: string; description?: string }>;
}

async function service<T>(ctx: PluginContext, path: string, body: unknown): Promise<T> {
  let response;
  try {
    response = await ctx.http.fetch(`${SERVICE}/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${String(ctx.settings.api_key)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ProviderError("retryable", "Acme Search could not be reached.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError("misconfigured", { en: "Acme Search refused the API key.", bn: "Acme Search API কী গ্রহণ করেনি।" });
  }
  // The service cannot take this very request. For a search that means these words: the store's own search answers
  // them. Never `retryable`, which says the service is down: after a few buyers the store would stop asking.
  if (response.status === 400 || response.status === 422) throw new ProviderError("declined", "Acme Search cannot take this request.");
  if (!response.ok) throw new ProviderError("retryable", `Acme Search answered HTTP ${response.status}.`);
  return JSON.parse(await response.text()) as T;
}

/** The app API's answer, or an error that ends this run: the platform delivers the event, or runs the step, again. */
async function read<T>(call: Promise<{ ok: boolean; status: number; data: T | null; error: { code: string } | null }>): Promise<T> {
  const result = await call;
  if (!result.ok || !result.data) throw new Error(`The store answered ${result.error?.code ?? result.status}.`);
  return result.data;
}

const plainText = (html: string | null | undefined) => (html ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

function documentOf(product: Product, language: string, generation: number): SearchDocument {
  return {
    id: product.id,
    generation,
    brandId: product.brandId,
    categoryId: product.categoryId,
    codes: product.variants.flatMap((variant) => [variant.sku, ...(variant.barcode ? [variant.barcode] : [])]),
    text: { [language]: { name: product.name, description: plainText(product.description) } },
  };
}

const translatedText = (fields: Record<string, string>) => ({
  ...(fields.name ? { name: fields.name } : {}),
  ...(fields.description ? { description: plainText(fields.description) } : {}),
});

/** The store's own language first, then those buyers can read it in. */
async function languagesOf(ctx: PluginContext): Promise<string[]> {
  const { languages } = await read(ctx.api.call("languages.list", {}));
  return languages.filter((language) => language.isDefault || language.published)
    .sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
    .map((language) => language.locale);
}

/** The newest fill that began: what an event writes belongs to it, or the fill's end would drop it. */
const generationOf = async (ctx: PluginContext) => (await ctx.kv.get<number>("generation")) ?? 0;

/**
 * One product as it is now, in every language. An event only says which
 * product to read: events come late, twice and in any order, and the last
 * read is right whatever came before.
 */
async function indexProduct(event: PluginEvent, ctx: PluginContext): Promise<void> {
  const id = String(event.facts.productId);
  const found = await ctx.api.call("products.get", { path: { id } });
  if (found.status === 404 || found.data?.product.status !== "active") {
    if (found.status === 404 || found.ok) return drop(event, ctx);
    throw new Error(`The store answered ${found.error?.code ?? found.status}.`);
  }
  const [own, ...others] = await languagesOf(ctx);
  const document = documentOf(found.data.product, own!, await generationOf(ctx));
  for (const locale of others) {
    const { translation } = await read(ctx.api.call("translations.get", { path: { resourceType: "product", resourceId: id }, query: { locale } }));
    // Empty too: a translation that was deleted leaves the index.
    document.text[locale] = translatedText(translation.fields);
  }
  await service(ctx, "documents", { documents: [document] });
}

async function drop(event: PluginEvent, ctx: PluginContext): Promise<void> {
  await service(ctx, "documents/delete", { ids: [String(event.facts.productId)] });
}

/** Where a fill is: the products, then one other language after the other. */
interface FillState { generation: number; languages: string[]; language: number; cursor: string | null; done: number; newest: string }
interface FillInput { since: string; whole: boolean }

export default definePlugin({
  manifest,
  providers: {
    main: defineSearchProvider({
      async search({ query, locale, marketId, limit }, ctx) {
        const { ids, total, corrected } = await service<{ ids: string[]; total: number; corrected?: string }>(ctx, "search", { query, language: locale, market: marketId, limit });
        return {
          productIds: ids,
          // The store then counts "300+" and tells buyers a filter may find less.
          hasMore: total > ids.length,
          // "Showing results for …": only when the service searched for other words.
          ...(corrected && corrected !== query ? { correctedQuery: corrected } : {}),
        };
      },
      async testConnection(_input, ctx) {
        try {
          await service(ctx, "search", { query: "test", language: "en", limit: 1 });
          return { ok: true, message: { en: "Acme Search answered.", bn: "Acme Search উত্তর দিয়েছে।" } };
        } catch (error) {
          // The service is down: that says nothing about the key.
          if (!(error instanceof ProviderError) || error.category === "retryable") throw error;
          return { ok: false, message: error.text };
        }
      },
    }),
  },
  lifecycle: {
    async activate(ctx) {
      // Events only start now: everything before them comes from the fill.
      if (await ctx.kv.get("generation") === null) await ctx.jobs.start("fill", { input: { since: EVERYTHING, whole: true }, key: "fill:first" });
    },
  },
  events: {
    "product.created": indexProduct,
    "product.updated": indexProduct,
    "product.translation_changed": indexProduct,
    "product.deleted": drop,
  },
  cron: {
    async catch_up(ctx, run) {
      const since = await ctx.kv.get<string>("synced_to");
      // The first fill still runs, or failed: the button starts it again.
      if (since) await ctx.jobs.start("fill", { input: { since, whole: false }, key: `fill:${run.scheduledAt}` });
    },
  },
  jobs: {
    async fill(ctx, job) {
      const { since, whole } = job.input as unknown as FillInput;
      let state = job.state as FillState | null;
      if (!state) {
        const generation = await generationOf(ctx) + (whole ? 1 : 0);
        await ctx.kv.set("generation", generation);
        state = { generation, languages: await languagesOf(ctx), language: 0, cursor: null, done: 0, newest: since };
      }
      const locale = state.languages[state.language]!;
      let next: string | null;
      if (state.language === 0) {
        const page = await read(ctx.api.call("products.list", { query: { status: "active", updatedSince: since, limit: PAGE, ...(state.cursor ? { cursor: state.cursor } : {}) } }));
        if (page.products.length > 0) {
          await service(ctx, "documents", { documents: page.products.map((product) => documentOf(product, locale, state.generation)) });
          state.newest = page.products.at(-1)!.updatedAt;
          state.done += page.products.length;
        }
        next = page.nextCursor;
      } else {
        const page = await read(ctx.api.call("translations.list", { query: { resourceType: "product", locale, limit: PAGE, ...(state.cursor ? { cursor: state.cursor } : {}) } }));
        const documents = page.translations.filter((translation) => translation.status !== "untranslated")
          .map((translation): SearchDocument => ({ id: translation.resourceId, generation: state.generation, text: { [locale]: translatedText(translation.fields) } }));
        if (documents.length > 0) await service(ctx, "documents", { documents });
        next = page.nextCursor;
      }
      const message = state.language === 0 ? `${state.done} products` : `${state.done} products, texts in ${locale}`;
      if (next) return { state: { ...state, cursor: next }, message };
      // A nightly run reads the products alone: a translation's own event told of it.
      if (whole && state.language + 1 < state.languages.length) return { state: { ...state, language: state.language + 1, cursor: null }, message };
      // The new index is whole: only now does what it does not hold go.
      if (whole) await service(ctx, "documents/delete", { beforeGeneration: state.generation });
      await ctx.kv.set("synced_to", state.newest);
      return { done: true, message };
    },
  },
  routes: {
    admin: {
      overview: async (request, ctx) => {
        if (request.method === "POST") {
          await ctx.jobs.start("fill", { input: { since: EVERYTHING, whole: true }, key: `fill:whole:${await generationOf(ctx)}:${new Date().toISOString().slice(0, 16)}` });
        }
        const running = (await ctx.jobs.list({ name: "fill" })).find((job) => job.status === "waiting" || job.status === "running");
        const synced = await ctx.kv.get<string>("synced_to");
        return {
          body: ui.page([
            ui.keyValue([
              { label: "Index", value: running ? running.message || "Filling now" : synced ? "Up to date" : "Not filled yet" },
              ...(synced ? [{ label: "Holds changes up to", value: synced }] : []),
            ]),
            ui.button("Build the index again", ui.route("overview", { method: "POST" }), { disabled: running !== undefined }),
          ], { title: "Search index" }),
        };
      },
    },
  },
});
