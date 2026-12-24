// Translations (docs/MARKETS-DESIGN.md D9; Shopify's Translate & Adapt),
// mounted at /admin/translations: every translatable resource with its source
// text and its translation in a store language (every market, or one
// market's adaptation), the Outdated fields, the localized web address, and
// machine translation through an app's translation provider (no built-in
// one). A save replaces the resource's translation in one batch; triggers
// advance the resource's `tr:` cache key.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
  deleteResourceTranslation,
  getResourceTranslations,
  listTranslatableResources,
  readDefaultStoreLanguage,
  saveTranslations,
  type PaymentMethodSource,
  type TranslatableResource,
} from "@scalius/core/modules/translations";
import { listActiveProviderPlugins } from "@scalius/core/modules/plugins";
import { resolveAppProvider } from "@scalius/core/integrations/provider-port";
import { COD_LABEL, COD_PAYMENT_METHOD } from "@scalius/core/modules/payments";
import { mayTranslate } from "@scalius/core/auth/rbac/translation-permissions";
import {
  ProviderError,
  providerErrorOf,
  qualifiedProviderId,
} from "@scalius/shared/plugins/providers";
import type { TranslatableResourceType } from "@scalius/shared/translations";
import { ok } from "../../utils/api-response";
import { ForbiddenError, ValidationError } from "../../utils/api-error";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import {
  TRANSLATION_EDITOR_TYPES,
  listTranslatableResourcesQuerySchema,
  machineTranslateSchema,
  saveTranslationSchema,
  translatableResourceSchema,
  translationContextQuerySchema,
} from "../../schemas/translations";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { TRANSLATION_EDIT, TRANSLATION_VIEW } from "@scalius/core/auth/rbac/route-permissions/shared";

const app = adminRouter();

const TAG = "Admin - Translations";
const resourceParam = z.object({ type: z.enum(TRANSLATION_EDITOR_TYPES), id: z.string().min(1).max(128) });
const writeResponses = { ...errorResponses, 409: conflictResponse };


function noStore(c: Context) {
  c.header("Cache-Control", "private, no-store");
}

/**
 * The caller's own authority for this kind of resource: the request's
 * permissions (staff's fresh grants, an agent's or an app's grant), never the
 * account an app or agent call runs as.
 */
async function assertMay(c: Context<{ Bindings: Env }>, type: (typeof TRANSLATION_EDITOR_TYPES)[number], action: "view" | "edit"): Promise<void> {
  // Who may translate what: translations.view/edit, or the resource's own edit permission (and view to read it), one table with the dashboard's tabs.
  const permissions = c.get("adminPermissions") as ReadonlySet<string> | undefined;
  if (!mayTranslate((permission) => permissions?.has(permission) === true, type, action)) {
    throw new ForbiddenError(action === "view" ? "You don't have permission to see this kind of resource." : "You don't have permission to edit this kind of resource.");
  }
}

/** Payment methods are code: their names as checkout shows them (built-in gateways, cash on delivery, active apps). */
export async function paymentMethodSources(c: Context<{ Bindings: Env }>): Promise<PaymentMethodSource[]> {
  const providers = await requestPaymentProviders(c);
  return providers.methodIds().map((id) => ({
    id,
    name: id === COD_PAYMENT_METHOD ? COD_LABEL : providers.get(id)?.checkoutName ?? providers.label(id),
  }));
}

function presentResource(resource: TranslatableResource) {
  return {
    ...resource,
    source: Object.fromEntries(Object.entries(resource.source).map(([field, value]) => [field, value ?? null])) as Record<string, string | null>,
    translation: resource.translation
      ? { ...resource.translation, updatedAt: resource.translation.updatedAt ? new Date(resource.translation.updatedAt).toISOString() : null }
      : null,
  };
}

app.openapi(createRoute({
  operationId: "dashboard.translations.list",
  // =============================================
  // Translations (MARKETS-DESIGN D9): the translation permission or each
  // resource type's own, checked again by the handler for the type it names.
  // =============================================
  permission: { anyOf: TRANSLATION_VIEW },
  when: "Use when listing what is translated or missing in a language.",
  method: "get",
  path: "/resources",
  tags: [TAG],
  summary: "One page of a resource type with its translation status in a language",
  description: "Products, collections, categories, brands, pages (and articles), menus, delivery rates or payment methods, by title, with each one's status in the language (and market): translated, outdated (its source changed since), partial or untranslated.",
  request: { query: listTranslatableResourcesQuerySchema },
  responses: {
    200: jsonResponse("The page", successEnvelope(z.object({
      items: z.array(translatableResourceSchema),
      total: z.number().int(),
      page: z.number().int(),
      limit: z.number().int(),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  noStore(c);
  const query = c.req.valid("query");
  await assertMay(c, query.type, "view");
  const result = await listTranslatableResources(c.get("db"), query.type, {
    ...query,
    paymentMethods: query.type === "payment_method" ? await paymentMethodSources(c) : undefined,
  });
  return ok(c, { ...result, items: result.items.map(presentResource) });
});

app.openapi(createRoute({
  operationId: "dashboard.translations.providers",
  permission: { anyOf: TRANSLATION_EDIT },
  when: "Use when asked which machine translation providers are available.",
  method: "get",
  path: "/providers",
  tags: [TAG],
  summary: "The machine translation providers of active apps",
  description: "Scalius has no built-in translation provider: an app provides one (`translate`). Empty when no active app does.",
  responses: {
    200: jsonResponse("Providers", successEnvelope(z.object({
      items: z.array(z.object({ id: z.string(), name: z.string(), appName: z.string() })),
      defaultLocale: z.string(),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  noStore(c);
  const db = c.get("db");
  const [installations, defaultLocale] = await Promise.all([
    listActiveProviderPlugins(db, "translation"),
    readDefaultStoreLanguage(db),
  ]);
  const items = installations.flatMap((installation) => installation.manifest.providers
    .filter((provider) => provider.kind === "translation")
    .map((provider) => ({ id: qualifiedProviderId(installation.pluginId, provider.id), name: provider.name, appName: installation.manifest.name })));
  return ok(c, { items, defaultLocale });
});

app.openapi(createRoute({
  operationId: "dashboard.translations.machine_translate",
  permission: { anyOf: TRANSLATION_EDIT },
  agent: { openWorld: true },
  when: "Use when machine-translating store text with an app's translation provider.",
  method: "post",
  path: "/machine",
  tags: [TAG],
  summary: "Translate text with an app's translation provider",
  description: "Sends up to 100 texts in the store default language to the provider and returns its translations into `locale`. Nothing is saved: the editor fills the fields for the merchant to review and save.",
  request: { body: jsonBody(machineTranslateSchema) },
  responses: {
    200: jsonResponse("The translations", successEnvelope(z.object({ texts: z.array(z.object({ key: z.string(), text: z.string() })) }))),
    ...writeResponses,
  },
}), async (c) => {
  noStore(c);
  const input = c.req.valid("json");
  const db = c.get("db");
  const choice = await resolveAppProvider(requestAppProviders(c), "translation", input.providerId);
  if (!choice.provider) throw new ValidationError(choice.issue);
  const sourceLocale = await readDefaultStoreLanguage(db);
  if (sourceLocale === input.locale) throw new ValidationError("Choose a language other than the default language: it is the source text.");
  try {
    const result = await choice.provider.translate({ sourceLocale, targetLocale: input.locale, texts: input.texts }, {});
    return ok(c, { texts: result.texts });
  } catch (error) {
    const providerError = providerErrorOf(error);
    if (providerError) throw new ValidationError(`${choice.provider.label}: ${providerError.message}`);
    throw new ValidationError(`${choice.provider.label} could not translate the text. Try again.`, error instanceof ProviderError ? { code: error.code } : undefined);
  }
});

app.openapi(createRoute({
  operationId: "dashboard.translations.get",
  permission: { anyOf: TRANSLATION_VIEW },
  when: "Use when reading a product, page or collection's translation in a language.",
  method: "get",
  path: "/{type}/{id}",
  tags: [TAG],
  summary: "A resource's source text and its translation in a language",
  description: "With the Outdated fields and the localized web address; a product with its options and option values (`parts`).",
  request: { params: resourceParam, query: translationContextQuerySchema },
  responses: {
    200: jsonResponse("The resource", successEnvelope(z.object({ resource: translatableResourceSchema, parts: z.array(translatableResourceSchema) }))),
    ...errorResponses,
  },
}), async (c) => {
  noStore(c);
  const { type, id } = c.req.valid("param");
  await assertMay(c, type, "view");
  const view = await getResourceTranslations(c.get("db"), type, id, {
    ...c.req.valid("query"),
    paymentMethods: type === "payment_method" ? await paymentMethodSources(c) : undefined,
  });
  return ok(c, { resource: presentResource(view.resource), parts: view.parts.map(presentResource) });
});

app.openapi(createRoute({
  operationId: "dashboard.translations.save",
  permission: { anyOf: TRANSLATION_EDIT },
  when: "Use when saving a product, page or collection's translation in a language.",
  method: "put",
  path: "/{type}/{id}",
  tags: [TAG],
  summary: "Save a resource's translation in a language",
  description: "Replaces the translation of the resource (and a product's options and option values in `parts`) in the language and market: fields left out or empty fall back to the source. Each field records the source it was translated from, so a later source edit marks it Outdated. Send the sourceDigest and revision returned by the read: stale source or a competing translation/handle edit refuses the whole save (409). These preconditions are optional for legacy clients. `slug` sets the localized web address (every-market translations only); a handle another page of the type uses is refused (409).",
  request: { params: resourceParam, body: jsonBody(saveTranslationSchema) },
  responses: {
    200: jsonResponse("The saved resource", successEnvelope(z.object({ resource: translatableResourceSchema, parts: z.array(translatableResourceSchema) }))),
    ...writeResponses,
  },
}), async (c) => {
  noStore(c);
  const { type, id } = c.req.valid("param");
  await assertMay(c, type, "edit");
  const body = c.req.valid("json");
  if (body.parts?.length && type !== "product") throw new ValidationError("Only a product has parts to translate with it.");
  const db = c.get("db");
  const paymentMethods = type === "payment_method" ? await paymentMethodSources(c) : undefined;
  const committedRevisions = await saveTranslations(db, {
    locale: body.locale,
    marketId: body.marketId ?? null,
    paymentMethods,
    entries: [
      { type: type as TranslatableResourceType, id, fields: body.fields, sourceDigest: body.sourceDigest, revision: body.revision, ...(body.slug !== undefined ? { slug: body.slug } : {}) },
      ...(body.parts ?? []).map((part) => ({ type: part.type as TranslatableResourceType, id: part.id, fields: part.fields, sourceDigest: part.sourceDigest, revision: part.revision })),
    ],
  });
  const view = await getResourceTranslations(db, type, id, { locale: body.locale, marketId: body.marketId ?? null, paymentMethods });
  const presentSaved = (resource: TranslatableResource) => {
    const key = `${resource.type}:${resource.id}`;
    return { ...presentResource(resource), ...(Object.hasOwn(committedRevisions, key) ? { committedRevision: committedRevisions[key] } : {}) };
  };
  return ok(c, { resource: presentSaved(view.resource), parts: view.parts.map(presentSaved) });
});

app.openapi(createRoute({
  operationId: "dashboard.translations.delete",
  permission: { anyOf: TRANSLATION_EDIT },
  // Theme: commands answer revisions only; whole documents reach agents as a JSON artifact.
  // Translations (MARKETS-DESIGN D9): a resource's text in a store language
  // and market; machine translation through an app's provider fills, never saves.
  agent: { risk: "destructive" },
  when: "Use when deleting a resource's translation in a language.",
  method: "delete",
  path: "/{type}/{id}",
  tags: [TAG],
  summary: "Delete a resource's translation in a language",
  description: "Buyers then read the source text in that language (and market). An every-market deletion also removes the localized web address.",
  request: { params: resourceParam, query: translationContextQuerySchema },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ type: z.string(), id: z.string() }))), ...writeResponses },
}), async (c) => {
  noStore(c);
  const { type, id } = c.req.valid("param");
  await assertMay(c, type, "edit");
  await deleteResourceTranslation(c.get("db"), type, id, c.req.valid("query"));
  return ok(c, { type, id });
});

export { app as adminTranslationRoutes };
