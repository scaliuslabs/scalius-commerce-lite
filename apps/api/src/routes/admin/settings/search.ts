// Who answers the store's search: built-in search, or an installed app's
// search provider (`<plugin id>:<provider id>`), and how many times a day the
// store may ask that app. Both live in the `catalog` settings document; the
// app's keys are its own settings. The apps to choose from, with their
// readiness, are `GET /settings/providers?kind=search`.
import { z } from "@hono/zod-openapi";
import { answeringSearchApp, readStoreSearchApps, searchAppAsksReleased, searchAppAsksToday, searchAppPaused } from "@scalius/core/modules/catalog";
import { BUILTIN_SEARCH_PROVIDER, catalogDocument, SEARCH_APP_DAILY_ASKS } from "@scalius/core/modules/settings";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { resolveAppProvider } from "@scalius/core/integrations/provider-port";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { appTextIn, type AppText } from "@scalius/shared/plugins/reader-text";
import { createRoute } from "../../../openapi/route";
import { assertAppProviderInstalled, requestAppProviders } from "../../../plugins/providers/app-providers";
import { staffLanguage } from "../../../plugins/providers/runtime";
import { searchAppProviderId } from "../../../plugins/providers/search-ranking";
import { jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { ok } from "../../../utils/api-response";
import { adminRouter } from "../admin-router";

const app = adminRouter();
const TAGS = ["Admin - Settings"];

const providerChoiceSchema = z.union([z.literal(BUILTIN_SEARCH_PROVIDER), z.string().max(160).refine(isQualifiedProviderId, "Name an app provider as <plugin id>:<provider id>.")]);
const dailyAsksSchema = z.number().int().min(SEARCH_APP_DAILY_ASKS.min).max(SEARCH_APP_DAILY_ASKS.max).openapi({
  description: "The most questions a day (UTC) the store puts to a search app. One answer serves every page, sort and filter of a search for five minutes, so this counts new searches, not visitors. A tenth is there at midnight and the rest is released through the day; when it is used up built-in search answers.",
});

const searchSettingsSchema = z.object({
  provider: providerChoiceSchema.nullable().openapi({ description: "The merchant's choice: `builtin`, an app's provider, or null while nothing is chosen (the search app that is on answers, the one installed first of several; without one, built-in search)." }),
  answers: z.string().max(160).openapi({ description: "Who answers now: `builtin` or an app's provider." }),
  issue: z.string().max(1_000).nullable().openapi({ description: "Why the app does not answer at the moment, in the reader's language; built-in search answers meanwhile. Null when all is well." }),
  dailyAsks: dailyAsksSchema,
  asksToday: z.number().int().nonnegative().openapi({ description: "Questions put to the answering app today (UTC), more than `dailyAsks` after the limit was lowered." }),
  revision: z.number().int().nonnegative(),
});

type SearchContext = Parameters<Parameters<typeof app.openapi>[1]>[0];

async function readSearchSettings(c: SearchContext): Promise<z.infer<typeof searchSettingsSchema>> {
  const db = c.get("db");
  const [{ value, revision }, store] = await Promise.all([catalogDocument.readDetailed(db), readStoreSearchApps(db)]);
  const answering = answeringSearchApp(store);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const say = (text: AppText) => appTextIn(text, staffLanguage(c.req.raw));
  const asksToday = answering ? searchAppAsksToday(answering, nowSeconds) : 0;
  const id = answering && await searchAppProviderId(db, answering);
  // The chosen app's own reason first; an app that is off is no answering app, and its choice still says why.
  const asked = id ?? (isQualifiedProviderId(value.searchProvider) ? value.searchProvider : null);
  const notReady = asked ? (await resolveAppProvider(requestAppProviders(c), "search", asked)).issue : null;
  const issue = notReady ?? (answering && searchAppPaused(answering, nowSeconds)
    ? say({ en: "The app failed several buyers in a row. The store asks it again in a few minutes.", bn: "অ্যাপটি পরপর কয়েকজন কাস্টমারের সার্চে উত্তর দিতে পারেনি। স্টোর কয়েক মিনিট পর আবার চেষ্টা করবে।" })
    : answering && asksToday >= searchAppAsksReleased(value, nowSeconds)
      ? say({ en: "The searches the app may be sent by this time of day are used up. More are released through the day.", bn: "দিনের এই সময় পর্যন্ত অ্যাপে যত সার্চ পাঠানো যায় তা শেষ। দিন এগোলে আরও পাঠানো যাবে।" })
      : null);
  return {
    provider: value.searchProvider ? value.searchProvider as z.infer<typeof providerChoiceSchema> : null,
    answers: issue || !id ? BUILTIN_SEARCH_PROVIDER : id,
    issue,
    dailyAsks: value.searchAppDailyAsks,
    asksToday,
    revision,
  };
}

app.openapi(createRoute({
  method: "get",
  path: "/search",
  operationId: "dashboard.settings_search.get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when asked who answers the store's search: built-in search or a search app, and whether that app is working.",
  tags: TAGS,
  summary: "Get who answers the store's search",
  responses: { 200: jsonResponse("Search settings", successEnvelope(searchSettingsSchema)) },
}), async (c) => ok(c, await readSearchSettings(c)));

app.openapi(createRoute({
  method: "post",
  path: "/search",
  operationId: "dashboard.settings_search.update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { revision: "required", limits: { request: 16_384, response: 8192 } },
  when: "Use when choosing which search app answers the store's search, or built-in search, or how often a day the app may be asked.",
  tags: TAGS,
  summary: "Choose who answers the store's search",
  description: "Every search of the store follows the choice: the results page, a category's, brand's or collection's own search, the suggestions and agents. Built-in search always steps in while the app is off, slow or failing.",
  request: {
    body: jsonBody(z.object({
      expectedRevision: z.number().int().nonnegative(),
      provider: providerChoiceSchema.nullable().optional().openapi({ description: "Null takes the choice back: the search app that is on answers." }),
      dailyAsks: dailyAsksSchema.optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("Search settings saved", successEnvelope(searchSettingsSchema)) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { expectedRevision, provider, dailyAsks } = c.req.valid("json");
  if (provider && provider !== BUILTIN_SEARCH_PROVIDER) await assertAppProviderInstalled(db, "search", provider);
  await catalogDocument.write(db, {
    ...(provider === undefined ? {} : { searchProvider: provider ?? "" }),
    ...(dailyAsks === undefined ? {} : { searchAppDailyAsks: dailyAsks }),
  }, {}, { expectedRevision });
  return ok(c, await readSearchSettings(c));
});

export { app as searchSettingsRoutes };
