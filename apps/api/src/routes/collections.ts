import { sitemapQuerySchema } from "../schemas/sitemap";
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { collections } from "@scalius/database/schema";
import { eq, isNull, and } from "drizzle-orm";
import { NotFoundError } from "../utils/api-error";
import {
  jsonResponse,
  LISTING_SORT_DESCRIPTION,
  listingCursorQuerySchema,
  listingPageInfoSchema,
  listingPaginationSchema,
  listingReadSortField,
  paginationSchema,
  searchSortSchema,
  successEnvelope,
} from "../schemas/responses";
import { ok } from "../utils/api-response";
import { getPublicCollectionCatalog, getPublicCollectionSitemapEntries, listPublicCollectionDirectory } from "@scalius/core/modules/catalog";
import { marketPresenceQueryField } from "../schemas/markets";
import { publicMarketPresence, publicMarketPricing, publicTranslation } from "../utils/public-market";
import { storeSearchRanking } from "../plugins/providers/search-ranking";
import { NAME_FIELDS, translateRows, translationColumns } from "@scalius/core/modules/translations";
import { deps } from "@scalius/core/cache-deps";
import { resolvePublicAttributeFilters } from "@scalius/core/modules/catalog";
import { productFacetSchema } from "../schemas/catalog-facets";
import { publicCollectionConfig } from "@scalius/core/modules/collections/browser";
import { toIsoTimestamp } from "../utils/timestamps";
import {
  normalizePublicListingSearchParam,
  readRepeatedPublicQueryValues,
} from "../utils/public-search-query";
import { optionalProductCardFacts } from "../schemas/product-card-facts";
import { storefrontCustomFieldsSchema, storefrontCardFieldsSchema } from "../schemas/custom-fields";
import { PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import { majorMoney } from "@scalius/shared/money-field";

// Create an OpenAPIHono app for collection routes
const app = new OpenAPIHono<{ Bindings: Env }>();

// Helper to safely format timestamp
const formatTimestamp = (
  timestamp: unknown,
  collectionId: string,
  fieldName: string,
): string | null => {
  const formatted = toIsoTimestamp(timestamp);
  if (timestamp !== null && timestamp !== undefined && formatted === null) {
    console.warn(
      `Invalid ${fieldName} timestamp for collection ${collectionId}`,
    );
  }
  return formatted;
};

const storefrontCollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  presentation: z.enum(["grid", "carousel"]),
  config: z.object({
    maxProducts: z.number().int().min(1).max(24),
    title: z.string(),
    subtitle: z.string(),
  }),
  sortOrder: z.number(),
  isActive: z.boolean(),
  canonicalPath: z.string().nullable(),
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

// No updatedAt or version: internal row facts, never shown to buyers.
const storefrontCollectionDetailSchema = storefrontCollectionSchema.omit({ updatedAt: true }).extend({
  /** The listing template id from the theme; null renders the theme's default collection listing. */
  layout: z.string().nullable(),
  description: z.string().nullable(),
  content: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  customFields: storefrontCustomFieldsSchema,
});

// Review ratings on listing cards and the "N★ & up" facet (Wave B §2.4).
const cardRatingSchema = z.object({
  average: z.number().min(1).max(5).openapi({ description: "Average of the published reviews, two decimals truncated (4.66)." }),
  count: z.number().int().min(1).openapi({ description: "Published reviews." }),
}).nullable().openapi({ description: "Published-review rating; null when the product has no published review." });

const collectionProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: z.number(),
  slug: z.string(),
  discountType: z.string().nullable(),
  discountPercentage: z.number().nullable(),
  discountAmount: z.number().nullable(),
  imageUrl: z.string().nullable(),
  imageMediaId: z.string().nullable(),
  imageAlt: z.string().nullable(),
  secondaryImageUrl: z.string().nullable(),
  imageAspect: z.number().nullable(),
  chosenVariantId: z.string().optional().openapi({
    description: "Only where a colour is asked for, by a filter or in the search's words: a SKU in that colour, whose photo the card shows.",
  }),
  chosenValue: z.string().optional().openapi({
    description: "That colour, as the product's option keeps it: what the card's link opens the product on.",
  }),
  productCondition: z.enum(PRODUCT_CONDITION_VALUES).nullable(),
  cardFacts: optionalProductCardFacts,
  fields: storefrontCardFieldsSchema.optional(),
  discountedPrice: z.number(),
  priceVaries: z.boolean(),
  availableForSale: z.boolean(),
  quickAddEligible: z.boolean(),
  freeDelivery: z.boolean(),
  categoryId: z.string().nullable(),
  hasVariants: z.boolean(),
  rating: cardRatingSchema,
});

const ratingFacetSchema = z.array(z.object({
  min: z.number().int().min(1).max(4).openapi({ description: "Whole stars: products averaging at least this (`minRating`)." }),
  count: z.number().int().min(0).openapi({ description: "Products matching the other selections and this threshold." }),
})).max(4).openapi({
  description: "\"N★ & up\" rating facet, highest first: empty when no product in scope has a published review, otherwise 4, 3, 2 (plus a selected `minRating`), counts may be 0.",
});
const minRatingQuerySchema = z.coerce.number().int().min(1).max(4).optional().openapi({
  description: "Only products whose published-review average is at least this many whole stars (1-4).",
});

const collectionCatalogQuerySchema = z.object({
  presence: marketPresenceQueryField,
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  ...listingCursorQuerySchema,
  // A collection search ranks by relevance, so `relevance` is one of its orders.
  sort: searchSortSchema.optional().openapi({ description: LISTING_SORT_DESCRIPTION }),
  minRating: minRatingQuerySchema,
  search: z.string().optional(),
  minPrice: majorMoney(z.coerce.number().min(0)).optional(),
  maxPrice: majorMoney(z.coerce.number().min(0)).optional(),
  freeDelivery: z.enum(["true", "false"]).optional(),
  hasDiscount: z.enum(["true", "false"]).optional(),
  inStock: z.enum(["true"]).optional(),
}).superRefine((value, ctx) => {
  if (
    value.minPrice !== undefined &&
    value.maxPrice !== undefined &&
    value.minPrice > value.maxPrice
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["maxPrice"],
      message: "Maximum price must be greater than or equal to minimum price",
    });
  }
});

// GET /collections — list all active collections
const listCollectionsRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "storefront.collections.list",
  agent: { limits: { request: 16_384 } },
  when: "Use when listing active collections.",
  tags: ["Collections"],
  summary: "List all active collections",
  responses: {
    200: jsonResponse("Collection list", successEnvelope(z.object({
      collections: z.array(storefrontCollectionSchema),
    }))),
  },
  onlyErrors: [500],
});

app.openapi(listCollectionsRoute, async (c) => {
  const db = c.get("db");
  // Every active collection row, in the page's language (MARKETS-DESIGN D9).
  deps.anyCollection();
  const translation = publicTranslation(c);
  const readCollections = await db
    .select({
      ...translationColumns(translation, "collection", collections.id, { slug: false }),
      id: collections.id,
      name: collections.name,
      presentation: collections.presentation,
      config: collections.config,
      sortOrder: collections.sortOrder,
      isActive: collections.isActive,
      canonicalPath: collections.canonicalPath,
      noIndex: collections.noIndex,
      excludeFromSitemap: collections.excludeFromSitemap,
      createdAt: collections.createdAt,
      updatedAt: collections.updatedAt
    })
    .from(collections)
    .where(and(eq(collections.isActive, true), isNull(collections.deletedAt)))
    .orderBy(collections.sortOrder);
  const activeCollections = translateRows(translation, "collection", readCollections, NAME_FIELDS);

  const formattedCollections = activeCollections.map((collection) => ({
    ...collection,
    config: publicCollectionConfig(collection.config),
    createdAt: formatTimestamp(
      collection.createdAt,
      collection.id,
      "createdAt",
    ),
    updatedAt: formatTimestamp(
      collection.updatedAt,
      collection.id,
      "updatedAt",
    )
  }));

  return ok(c, { collections: formattedCollections });
});

// GET /collections/directory — the /collections page (before /:id)
const collectionDirectoryRoute = createRoute({
  method: "get",
  path: "/directory",
  operationId: "storefront.collections.directory",
  agent: { limits: { request: 16_384 } },
  when: "Use when listing the collections a buyer can shop, with product counts.",
  tags: ["Collections"],
  summary: "Active collections a buyer can shop, with their product count and a photo",
  responses: {
    200: jsonResponse("Collection directory", successEnvelope(z.object({
      collections: z.array(z.object({
        id: z.string(),
        name: z.string(),
        canonicalPath: z.string().nullable(),
        productCount: z.number().int(),
        imageUrl: z.string().nullable(),
        imageAlt: z.string().nullable(),
      })),
    }))),
  },
  onlyErrors: [500],
});

app.openapi(collectionDirectoryRoute, async (c) =>
  ok(c, { collections: await listPublicCollectionDirectory(c.get("db"), publicTranslation(c)) }));

// GET /collections/:id — get collection by ID
// GET /collections/sitemap — collection pages for XML discovery (registered before /{id})
const collectionSitemapRoute = createRoute({
  method: "get",
  path: "/sitemap",
  operationId: "storefront.collections.sitemap",
  agent: {
    exposure: "excluded",
    limits: { request: 16_384 },
    reason: "XML discovery source of up to 5,000 collection URLs for the storefront sitemap; use storefront.collections.list.",
  },
  tags: ["Collections"],
  summary: "List collection pages for the XML sitemap",
  description: "Active collections without noIndex or a sitemap exclusion, filtered before the limit, with each page's last change.",
  request: { query: sitemapQuerySchema },
  responses: {
    200: jsonResponse("Collection sitemap entries", successEnvelope(z.object({
      collections: z.array(z.object({
        id: z.string(),
        canonicalPath: z.string().nullable(),
        updatedAt: z.string().nullable(),
      })),
      pagination: paginationSchema,
    }))),
  },
  onlyErrors: [400, 500],
});

app.openapi(collectionSitemapRoute, async (c) => {
  const { presence: _presence, ...params } = c.req.valid("query");
  return ok(c, await getPublicCollectionSitemapEntries(c.get("db"), params));
});

const getCollectionByIdRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "storefront.collections.get",
  agent: { limits: { request: 16_384 } },
  when: "Use when reading one collection with its products.",
  tags: ["Collections"],
  summary: "Get collection by ID with resolved products",
  request: {
    params: z.object({
      id: z.string(),
    }),
    query: collectionCatalogQuerySchema,
  },
  responses: {
    200: jsonResponse("Collection details with resolved products", successEnvelope(z.object({
      collection: storefrontCollectionDetailSchema,
      categories: z.array(z.object({ id: z.string(), name: z.string(), slug: z.string() })),
      products: z.array(collectionProductSchema),
      featuredProduct: collectionProductSchema.optional(),
      pagination: listingPaginationSchema,
      pageInfo: listingPageInfoSchema,
      priceRange: z.object({ min: z.number().min(0), max: z.number().min(0) }),
      facets: z.array(productFacetSchema),
      ratingFacet: ratingFacetSchema,
      ...listingReadSortField,
    }))),
  },
  onlyErrors: [404, 500],
});

app.openapi(getCollectionByIdRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const params = c.req.valid("query");
  const search = normalizePublicListingSearchParam(params.search);
  const [attributeFilters, ranked] = await Promise.all([
    resolvePublicAttributeFilters(
      db,
      readRepeatedPublicQueryValues(c.req.url),
      Object.keys(params),
    ),
    storeSearchRanking(c, search, publicMarketPresence(c)),
  ]);
  const { presence: _presence, ...filters } = params;
  // Without `sort`, the collection read applies the store's default order (in its first batch).
  const result = await getPublicCollectionCatalog(db, id, {
    ...filters,
    search,
    ...ranked,
    attributeFilters,
  }, publicMarketPricing(c));

  if (!result) {
    throw new NotFoundError("Collection not found");
  }

  const { collection, categories, products, featuredProduct, pagination, pageInfo, priceRange, facets, ratingFacet } = result;
  const { version: _version, updatedAt: _updatedAt, deletedAt: _deletedAt, ...publicCollection } = collection;

  // Keep the recursive custom-field codec behind the public JSON schema.
  const response: z.infer<typeof getCollectionByIdRoute.responses[200]["content"]["application/json"]["schema"]>["data"] = {
    collection: {
      ...publicCollection,
      config: publicCollectionConfig(collection.config),
      createdAt: formatTimestamp(
        collection.createdAt,
        collection.id,
        "createdAt",
      ),
    },
    categories,
    products,
    ...(featuredProduct && { featuredProduct }),
    pagination,
    pageInfo,
    priceRange,
    facets,
    ratingFacet,
    sort: result.sort,
  };
  return ok(c, response);
});

// Export the collection routes
export { app as collectionRoutes };
