// apps/api/src/schemas/responses.ts
// Shared OpenAPI response schema utilities.
// Used by all route files to define typed response schemas for createRoute().

import { z } from "@hono/zod-openapi";
import { STOREFRONT_LISTING_SORTS, STOREFRONT_SEARCH_SORTS } from "@scalius/shared/listing-sorts";

// ─────────────────────────────────────────
// Envelope helpers
// ─────────────────────────────────────────

/**
 * A schema a shared package built, named as one contract component
 * (`.openapi(name)`). Where a test runner loads the shared package with a
 * second copy of zod that the OpenAPI extension never reached, the schema
 * stays unnamed: only the contract's generation reads names, never
 * validation.
 */
export function namedSharedSchema<Schema extends z.ZodType>(schema: Schema, name: string): Schema {
  return typeof (schema as { openapi?: unknown }).openapi === "function" ? schema.openapi(name) : schema;
}

/** A JSON response of a route: `responses: { 200: jsonResponse("The brand", brandEnvelope), ...errorResponses }`. */
export const jsonResponse = <S extends z.ZodTypeAny>(description: string, schema: S) =>
  ({ description, content: { "application/json": { schema } } });

/** A JSON request body: `request: { body: jsonBody(createBrandSchema) }`. */
export const jsonBody = <S extends z.ZodTypeAny>(schema: S) =>
  ({ content: { "application/json": { schema } } });

/** Wraps any data schema in the standard { success: true, data: T } envelope. */
export const successEnvelope = <T extends z.ZodTypeAny>(dataSchema: T) =>
  z.object({ success: z.literal(true), data: dataSchema });

/** On a settings document's read: its fields that are not the merchant's to change. */
export const fixedByHostSchema = z.array(z.string().max(100)).max(100).openapi({
  description: "The fields whoever hosts the store fixes: the values here are theirs, and a save that would change one is a 400 `settings_fixed_by_host`.",
});

/** Pagination metadata shape — shared across all paginated endpoints. */
export const paginationSchema = z.object({
  page: z.number(),
  limit: z.number(),
  total: z.number(),
  totalPages: z.number(),
});

/**
 * Paginated response envelope.
 * Returns { success: true, data: { [itemsKey]: items[], pagination } }.
 */
export const paginatedEnvelope = (itemsKey: string, itemSchema: z.ZodTypeAny) =>
  successEnvelope(
    z.object({
      [itemsKey]: z.array(itemSchema),
      pagination: paginationSchema,
    }),
  );

// ─────────────────────────────────────────
// Keyset (cursor) pagination for large lists
// ─────────────────────────────────────────

/** How a keyset-paged list is walked, repeated on its schemas so SDK and agent docs carry it. */
const KEYSET_PAGINATION_NOTE =
  "Large lists are walked with opaque cursors: pass pageInfo.endCursor as `after` for the next page and pageInfo.startCursor as `before` for the previous one. "
  + "`page` still works for the first rows, up to the store's limit. `total` is exact up to 1,000 rows and a lower bound above that, or for a search that matches thousands of rows (see totalIsCapped).";

/** The cursors and flags of one page of a keyset-paged list. */
const pageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  hasPreviousPage: z.boolean(),
  startCursor: z.string().nullable().openapi({ description: "Cursor of the first row; pass as `before` for the previous page. Null for an empty page." }),
  endCursor: z.string().nullable().openapi({ description: "Cursor of the last row; pass as `after` for the next page. Null for an empty page." }),
}).openapi({ description: KEYSET_PAGINATION_NOTE });

/** Pagination counts of a keyset-paged list: `total` is capped, `offset` may be unknown. */
export const cappedPaginationSchema = paginationSchema.extend({
  total: z.number().openapi({ description: "Matching rows: exact, or a lower bound with totalIsCapped true." }),
  totalIsCapped: z.boolean().openapi({ description: "More rows match than `total` counts (show \"1,000+\")." }),
  page: z.number().openapi({ description: "Page number of this page; 0 for a cursor page deeper than the count cap." }),
  offset: z.number().int().nullable().openapi({ description: "Zero-based index of the first row of this page; null deeper than the count cap." }),
});

/**
 * Envelope of a keyset-paged list: the items, the capped `pagination` counts
 * and the `pageInfo` cursors. Additive to `paginatedEnvelope`.
 */
export const keysetPaginatedEnvelope = (itemsKey: string, itemSchema: z.ZodTypeAny, extra: z.ZodRawShape = {}) =>
  successEnvelope(
    z.object({
      [itemsKey]: z.array(itemSchema),
      pagination: cappedPaginationSchema,
      pageInfo: pageInfoSchema,
      ...extra,
    }),
  );

/** Pagination counts of a buyer-facing listing: `total` is capped (`lists.countCap`). */
export const listingPaginationSchema = paginationSchema.extend({
  total: z.number().openapi({ description: "Matching products: exact up to the store's count cap, otherwise the cap with totalIsCapped true." }),
  totalIsCapped: z.boolean().openapi({ description: "More products match than `total` counts (show \"1,000+\")." }),
  coversEveryMatch: z.boolean().openapi({ description: "The total, the facets with their counts, the price range and every filter always read one set of products. True: all that match. False: a search's best matches only (a very common word, or a search app that has more than it names), so a filter may find fewer products than the store sells." }),
  page: z.number().openapi({ description: "Page number; 0 for a page read with `cursor`. Numbered pages reach the products `total` counts exactly: deeper ones are empty." }),
});

/** Where a listing continues: `endCursor` goes back as `cursor` (newest, price-asc and price-desc only). */
export const listingPageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable().openapi({
    description: "Pass as `cursor` for the next page of the newest, price-asc and price-desc orders; null for other orders and for an empty page.",
  }),
  rankingId: z.string().optional().openapi({
    description: "Only for a search in a store whose search an app ranks: send it back as `rankingId` with every later page, sort and filter of this search, and they read the list this page read, for half an hour.",
  }),
});

/** The `cursor` query parameter shared by every buyer-facing product listing. */
export const listingCursorQuerySchema = {
  cursor: z.string().max(1024).optional().openapi({
    description: "Continue after the last product of the previous page (its pageInfo.endCursor): newest, price-asc, price-desc and popular only, not with `page` beyond 1. Walks a large catalogue without OFFSET. Without `sort` the cursor continues in its own order (a changed store default does not break it); a cursor for another `sort` is rejected with invalid_cursor.",
  }),
  rankingId: z.string().max(16).regex(/^[0-9a-z]+$/).optional().openapi({
    description: "A search's ranking, from the `pageInfo.rankingId` of its first page: the later pages then never mix two orders. Without it a page reads the newest one.",
  }),
};

/** A buyer listing's orders (`@scalius/shared/listing-sorts`). */
export const listingSortSchema = z.enum(STOREFRONT_LISTING_SORTS);
/** A search's orders: `relevance`, then every listing order. */
export const searchSortSchema = z.enum(STOREFRONT_SEARCH_SORTS);
/** What each listing order means, for the `sort` parameter's description. */
export const LISTING_SORT_DESCRIPTION = "Sort order. `rating`: the Bayesian review rank, unreviewed products last. `popular`: best selling first (2 or more units sold in the last 30 days, net of returns, refreshed nightly), then newest. Omitted: a `cursor` continues in its own order; otherwise the listing's own order (a collection with picked products) or the store's default listing order (`newest` or `popular`, Online store -> Preferences). The response's `sort` says which.";

/** Every listing response's one name for the order it was read in. */
export const listingReadSortField = {
  sort: searchSortSchema.openapi({
    description: "The order this page was read in: the `sort` asked for, a cursor's own order, best match (`relevance`) for a search with words where the listing ranks by it, the listing's own order, else the store's default listing order.",
  }),
};

/** The `after`/`before` query parameters shared by every keyset-paged list. */
export const keysetQuerySchema = {
  after: z.string().max(1024).optional().openapi({
    description: "Rows after this cursor (pageInfo.endCursor of the previous page). Not with `before` or a `page` beyond 1; a cursor from another sort or direction is rejected with invalid_cursor.",
  }),
  before: z.string().max(1024).optional().openapi({
    description: "Rows before this cursor (pageInfo.startCursor of the next page). Not with `after`.",
  }),
};

// ─────────────────────────────────────────
// Error response
// ─────────────────────────────────────────

/**
 * The error envelope, one named component: every route's error responses
 * refer to it instead of repeating it (about 4,000 times in the contract).
 */
export const errorResponseSchema = z.object({
  success: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
}).openapi("ErrorResponse");

export const serviceUnavailableResponse = {
  description: "Service unavailable",
  content: { "application/json": { schema: errorResponseSchema } },
} as const;

export const conflictResponse = {
  description: "Conflict",
  content: { "application/json": { schema: errorResponseSchema } },
} as const;

/** Reusable error response definitions for createRoute() responses block. */
export const errorResponses = {
  400: {
    description: "Validation error",
    content: { "application/json": { schema: errorResponseSchema } },
  },
  401: {
    description: "Unauthorized",
    content: { "application/json": { schema: errorResponseSchema } },
  },
  403: {
    description: "Forbidden",
    content: { "application/json": { schema: errorResponseSchema } },
  },
  404: {
    description: "Not found",
    content: { "application/json": { schema: errorResponseSchema } },
  },
  429: {
    description: "Rate limit exceeded",
    content: { "application/json": { schema: errorResponseSchema } },
  },
  500: {
    description: "Server error",
    content: { "application/json": { schema: errorResponseSchema } },
  },
} as const;

// ─────────────────────────────────────────
// Common success response shapes
// ─────────────────────────────────────────

/** { success: true, data: { message: string } } */
export const messageResponse = successEnvelope(z.object({ message: z.string() }));

/** { success: true, data: { id: string } } — for create/update returning an ID. */
export const idResponse = successEnvelope(z.object({ id: z.string() }));

/** 204 No Content (no body). */
export const noContentResponse = { description: "No content" } as const;
