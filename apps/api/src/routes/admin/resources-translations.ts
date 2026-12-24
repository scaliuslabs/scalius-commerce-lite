// Translations in the stable app API (operation-registry/README.md), mounted
// at /admin/resources (/translations): a translation app syncs every
// translatable field of every translatable resource (docs/MARKETS-DESIGN.md
// D9) through the translation editor's own core reads and writes (core
// `translations`), never a second set of rules.
//
//   - `TranslationResource` is one resource's text in one language (and,
//     optionally, one market's adaptation): its source text by field, the
//     translated text by field, which translated fields are Outdated (their
//     source changed since), its localized web address and an opaque
//     `revision` (null while nothing is translated).
//   - Every translatable type is listed on its own, a product's options,
//     option values and SKUs included (the dashboard edits those with their
//     product), in id order by cursor.
//   - `translations.set` replaces the resource's translation in the language
//     (a field left out or empty falls back to the source) under the revision
//     read (`expectedRevision`; null asserts none exists); `sourceDigest`
//     from the read refuses a save whose source changed since (409).
//   - read_translations / write_translations (`translations.view`, `.edit`)
//     reach every type without the resources' own permissions; no other
//     scope reaches these operations (staff translate in the dashboard,
//     `dashboard.translations.*`, with either).
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { Context } from "hono";
import { adminRouter } from "./admin-router";
import {
  assertTranslationContext,
  deleteResourceTranslation,
  getResourceTranslations,
  listResourceTranslationsAfter,
  saveTranslations,
  type PaymentMethodSource,
  type TranslatableResource,
} from "@scalius/core/modules/translations";
import { TRANSLATABLE_RESOURCE_TYPES, type TranslatableResourceType } from "@scalius/shared/translations";
import { encodeListCursorOrNull, type ListCursorShape } from "@scalius/shared/pagination";
import { readListCursor } from "@scalius/core/utils/keyset";
import { ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { paymentMethodSources } from "./translations";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
});

const TAGS = ["App API - Translations"];
const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };
const writeResponses = { ...errorResponses, 409: conflictResponse };

/** A page stops before its JSON passes this (an app or agent result is 64 KiB). */
const PAGE_BYTE_BUDGET = 56 * 1024;
const CURSOR_SHAPE: ListCursorShape = { sort: "id", direction: "asc", kinds: [] };

const resourceTypeSchema = z.enum(TRANSLATABLE_RESOURCE_TYPES as [TranslatableResourceType, ...TranslatableResourceType[]]).openapi({
  description: "`product`, `product_option`, `product_option_value` and `product_variant` (a SKU), `collection`, `category`, `brand`, `page` (pages and articles), `menu`, `shipping_method` (a delivery rate or pickup point) or `payment_method`. The list may grow.",
});
const localeSchema = z.string().regex(/^[a-z]{2}$/u, "A two-letter language code (ISO 639-1), lower case.")
  .openapi({ description: "One of the store's languages (`languages.list`), ISO 639-1." });
const marketIdSchema = z.string().min(1).max(64)
  .openapi({ description: "A market's own adaptation (`markets.list`); omit for the translation every market shows." });
const revisionSchema = z.string().regex(/^[0-9a-f]{14}$/u);
const digestsSchema = z.record(z.string().max(120), z.string().regex(/^[0-9a-f]{14}$/u));

const TranslationResource = z.object({
  resourceType: resourceTypeSchema,
  resourceId: z.string(),
  locale: z.string(),
  marketId: z.string().nullable(),
  title: z.string().openapi({ description: "The resource's source title (a SKU's code, an option value's value), to show beside it." }),
  source: z.record(z.string(), z.string().nullable()).openapi({
    description: "The source text by field: `name`, `description`, `metaTitle`, `metaDescription`, `content`, `excerpt`, `title`, `value`, `preorderMessage`, `pickupHours`; a menu's links as `item:<link id>`. Rich text fields (`description`, `content`) are HTML.",
  }),
  sourceDigest: digestsSchema.openapi({ description: "A digest of each source field: send it back with `translations.set` to refuse a save whose source changed since." }),
  fields: z.record(z.string(), z.string()).openapi({ description: "The translated text by field; a field without one shows the source (empty when nothing is translated)." }),
  outdated: z.array(z.string()).openapi({ description: "Translated fields whose source changed since they were translated: they still show until translated again." }),
  status: z.enum(["translated", "outdated", "partial", "untranslated"]),
  sourceSlug: z.string().nullable().openapi({ description: "The source web address handle (products, categories, brands and pages)." }),
  slug: z.string().nullable().openapi({ description: "The handle in this language, or null for the source's. Every-market translations only." }),
  revision: revisionSchema.nullable().openapi({ description: "Send it as `expectedRevision` to change or delete this translation; null while nothing is translated." }),
  updatedAt: nullableIsoTimestampSchema,
}).openapi("TranslationResource");

type TranslationResourceData = z.infer<typeof TranslationResource>;

function translationResource(resource: TranslatableResource, context: { locale: string; marketId: string | null }): TranslationResourceData {
  return {
    resourceType: resource.type,
    resourceId: resource.id,
    locale: context.locale,
    marketId: context.marketId,
    title: resource.title,
    source: Object.fromEntries(Object.entries(resource.source).map(([field, value]) => [field, value ?? null])),
    sourceDigest: resource.sourceDigest,
    fields: resource.translation?.fields ?? {},
    outdated: resource.translation?.outdated ?? [],
    status: resource.status,
    sourceSlug: resource.sourceSlug,
    slug: resource.slug,
    revision: resource.revision,
    updatedAt: resource.translation?.updatedAt ? new Date(resource.translation.updatedAt).toISOString() : null,
  };
}

/** Payment methods are code: their names as checkout shows them, only for that type. */
async function paymentMethods(c: Context<{ Bindings: Env }>, type: TranslatableResourceType): Promise<PaymentMethodSource[] | undefined> {
  return type === "payment_method" ? paymentMethodSources(c) : undefined;
}

const resourceParams = z.object({ resourceType: resourceTypeSchema, resourceId: z.string().min(1).max(128) });
const contextQuery = z.object({ locale: localeSchema, marketId: marketIdSchema.optional() });
const translationEnvelope = successEnvelope(z.object({ translation: TranslationResource }));

app.openapi(createRoute({
  operationId: "dashboard.resources.translations.list",
  // The stable app API's translations (resources-translations.ts): the
  // translation permissions only (read_translations, write_translations), so
  // no other scope reaches them; staff translate in the dashboard above.
  permission: PERMISSIONS.TRANSLATIONS_VIEW,
  // Translations (routes/admin/resources-translations.ts, read_translations /
  // write_translations): a resource's text in a language; a list page stops
  // at its byte budget.
  when: "Use when an app lists products, pages or other text with their translation status in a store language, to sync or find what is missing.",
  method: "get",
  path: "/translations",
  tags: TAGS,
  summary: "List one kind of resource with its translation in a language",
  description: "Every live resource of `resourceType` in id order, each with its source text, its translation in `locale` (and `marketId`'s adaptation), its status and revision. Walk `nextCursor` to the end to sync a language; a page holds fewer than `limit` to stay within the response budget.",
  request: {
    query: contextQuery.extend({
      resourceType: resourceTypeSchema,
      cursor: z.string().max(1024).optional().openapi({ description: "The `nextCursor` of the page before; leave it out for the first page." }),
      limit: z.coerce.number().int().min(1).max(100).default(50).openapi({ description: "At most this many resources (default 50)." }),
    }),
  },
  responses: {
    200: jsonResponse("A page of translations", successEnvelope(z.object({ translations: z.array(TranslationResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const context = { locale: query.locale, marketId: query.marketId ?? null };
  await assertTranslationContext(db, context);
  const afterId = query.cursor ? readListCursor(query.cursor, CURSOR_SHAPE).id : undefined;
  const page = await listResourceTranslationsAfter(db, query.resourceType, {
    ...context,
    afterId,
    limit: query.limit,
    paymentMethods: await paymentMethods(c, query.resourceType),
  });
  const kept: TranslationResourceData[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const item of page.items.map((resource) => translationResource(resource, context))) {
    const size = encoder.encode(JSON.stringify(item)).byteLength + 1;
    if (kept.length > 0 && bytes + size > PAGE_BYTE_BUDGET) break;
    kept.push(item);
    bytes += size;
  }
  const last = kept.at(-1);
  const more = page.more || kept.length < page.items.length;
  return ok(c, {
    translations: kept,
    nextCursor: more && last ? encodeListCursorOrNull({ sort: CURSOR_SHAPE.sort, direction: CURSOR_SHAPE.direction, values: [], id: last.resourceId }) : null,
  });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.translations.get",
  permission: PERMISSIONS.TRANSLATIONS_VIEW,
  when: "Use when an app reads one product's, page's or menu's source text and its translation in a language.",
  method: "get",
  path: "/translations/{resourceType}/{resourceId}",
  tags: TAGS,
  summary: "Get one resource's translation in a language",
  description: "Its source text, its translation in `locale` (and `marketId`'s adaptation), the Outdated fields, its web address handle in the language and the revision to change it at.",
  request: { params: resourceParams, query: contextQuery },
  responses: { 200: jsonResponse("The translation", translationEnvelope), ...readResponses },
}), async (c) => {
  const db = c.get("db");
  const { resourceType, resourceId } = c.req.valid("param");
  const query = c.req.valid("query");
  const context = { locale: query.locale, marketId: query.marketId ?? null };
  await assertTranslationContext(db, context);
  const view = await getResourceTranslations(db, resourceType, resourceId, { ...context, paymentMethods: await paymentMethods(c, resourceType) });
  return ok(c, { translation: translationResource(view.resource, context) });
});

const setBody = z.object({
  locale: localeSchema,
  marketId: marketIdSchema.nullable().optional(),
  expectedRevision: revisionSchema.nullable().openapi({
    description: "The translation's `revision` you read; null asserts it has none yet. A translation or handle changed since is refused with 409 and nothing is saved.",
  }),
  fields: z.record(z.string().max(120), z.string().max(200_000)).openapi({
    description: "The whole translation by field (the keys of `source`): a field left out or empty shows the source. Rich text fields are HTML, sanitized as the editor's. An unknown field or one over its limit is refused with 400.",
  }),
  sourceDigest: digestsSchema.optional().openapi({
    description: "The `sourceDigest` you read: a translated field whose source changed since is refused with 409 (translate it again from the new source).",
  }),
  slug: z.string().max(100).nullable().optional().openapi({
    description: "The web address handle in this language (lowercase letters, digits and single dashes); null or empty keeps the source's. Products, categories, brands and pages, every-market translations only. A handle another resource of the kind uses is refused with 409.",
  }),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.translations.set",
  permission: PERMISSIONS.TRANSLATIONS_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app saves a translation of a product, collection, page, menu or delivery method in a store language.",
  method: "put",
  path: "/translations/{resourceType}/{resourceId}",
  tags: TAGS,
  summary: "Set one resource's translation in a language under the revision you read",
  description: "Replaces the resource's translation in `locale` (and `marketId`'s adaptation) in one write; buyers read it at once. Each field records the source it was translated from, so a later source edit marks it Outdated. Empty `fields` with no `slug` removes the translation.",
  request: { params: resourceParams, headers: idempotencyKeyHeaderSchema, body: jsonBody(setBody) },
  responses: { 200: jsonResponse("The translation", translationEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { resourceType, resourceId } = c.req.valid("param");
  const body = c.req.valid("json");
  const context = { locale: body.locale, marketId: body.marketId ?? null };
  const methods = await paymentMethods(c, resourceType);
  await saveTranslations(db, {
    ...context,
    paymentMethods: methods,
    entries: [{
      type: resourceType,
      id: resourceId,
      fields: body.fields,
      revision: body.expectedRevision,
      ...(body.sourceDigest ? { sourceDigest: body.sourceDigest } : {}),
      ...(body.slug !== undefined ? { slug: body.slug } : {}),
    }],
  });
  const view = await getResourceTranslations(db, resourceType, resourceId, { ...context, paymentMethods: methods });
  return ok(c, { translation: translationResource(view.resource, context) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.translations.delete",
  permission: PERMISSIONS.TRANSLATIONS_EDIT,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app removes a resource's translation in a language so buyers read the original text.",
  method: "delete",
  path: "/translations/{resourceType}/{resourceId}",
  tags: TAGS,
  summary: "Delete one resource's translation in a language",
  description: "Buyers then read the source text in that language (and market); an every-market deletion also removes the language's web address handle. Refused with 409 when the translation changed since you read it, 404 when there is none.",
  request: {
    params: resourceParams,
    headers: idempotencyKeyHeaderSchema,
    query: contextQuery.extend({
      expectedRevision: revisionSchema.openapi({ description: "The translation's `revision` you read." }),
    }),
  },
  responses: {
    200: jsonResponse("Deleted", successEnvelope(z.object({
      resourceType: resourceTypeSchema,
      resourceId: z.string(),
      locale: z.string(),
      marketId: z.string().nullable(),
      deleted: z.literal(true),
    }))),
    ...writeResponses,
  },
}), async (c) => {
  const { resourceType, resourceId } = c.req.valid("param");
  const query = c.req.valid("query");
  const marketId = query.marketId ?? null;
  await deleteResourceTranslation(c.get("db"), resourceType, resourceId, { locale: query.locale, marketId, expectedRevision: query.expectedRevision });
  return ok(c, { resourceType, resourceId, locale: query.locale, marketId, deleted: true as const });
});

export { app as adminResourceTranslationRoutes };
