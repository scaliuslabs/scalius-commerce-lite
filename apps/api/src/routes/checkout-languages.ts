import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } from "../openapi/operation-registry";
import { adminRouter } from "./admin/admin-router";

import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  isDatabaseError,
  type Database,
} from "@scalius/database/client";
import { checkoutLanguages } from "@scalius/database/schema";
import { eq, and, isNull, or, asc, desc, ne, sql } from "drizzle-orm";
import { containsText } from "@scalius/core/utils/text-match";
import { nanoid } from "nanoid";
import {
  CHECKOUT_LANGUAGE_KEYS,
  CHECKOUT_LANGUAGE_LONG_TEXT_KEYS,
  ENGLISH_CHECKOUT_LANGUAGE_DATA,
  resolveCheckoutLanguageData,
} from "@scalius/shared/checkout-language";
import { SettingsRevisionConflictError } from "@scalius/core/settings-store";
import { deps } from "@scalius/core/cache-deps";
import { defaultLanguageFollowsCopyWrites, pageLocaleSql, storeLanguageWriteError } from "@scalius/core/modules/translations";
import { presenceLocale } from "@scalius/shared/translations";
import { publicMarketPresence } from "../utils/public-market";
import { NotFoundError, ConflictError } from "../utils/api-error";

import { ok, created, noContent } from "../utils/api-response";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  noContentResponse,
  successEnvelope,
} from "../schemas/responses";
import { optionalNullableTimestampSchema, optionalTimestampSchema } from "../schemas/timestamps";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

/** The batch guard for an update: the language still exists at the revision the editor loaded. */
const CHECKOUT_LANGUAGE_REVISION_GUARD = "CHECKOUT_LANGUAGE_REVISION_GUARD";

const publicApp = new OpenAPIHono<{ Bindings: Env }>();
const adminApp = adminRouter();

const checkoutLanguageCreateErrorResponses = {
  400: errorResponses[400],
  401: errorResponses[401],
  403: errorResponses[403],
  409: conflictResponse,
  500: errorResponses[500],
} as const;

const checkoutLanguageUpdateErrorResponses = {
  400: errorResponses[400],
  401: errorResponses[401],
  403: errorResponses[403],
  404: errorResponses[404],
  409: conflictResponse,
  500: errorResponses[500],
} as const;

const checkoutLanguageSideEffectErrorResponses = {
  401: errorResponses[401],
  403: errorResponses[403],
  404: errorResponses[404],
  500: errorResponses[500],
} as const;

const checkoutLanguageKeySet = new Set<string>(CHECKOUT_LANGUAGE_KEYS);
const checkoutLanguageDataSchema = z
  .record(z.string().max(64), z.string().min(1).max(1_000))
  .superRefine((data, context) => {
    for (const [key, value] of Object.entries(data)) {
      if (!checkoutLanguageKeySet.has(key)) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "Unknown checkout language key",
        });
        continue;
      }
      const maximumLength = CHECKOUT_LANGUAGE_LONG_TEXT_KEYS.has(
        key as (typeof CHECKOUT_LANGUAGE_KEYS)[number],
      ) ? 1_000 : 120;
      if (value.length > maximumLength) {
        context.addIssue({
          code: "too_big",
          origin: "string",
          maximum: maximumLength,
          inclusive: true,
          path: [key],
          message: `Checkout language text must contain at most ${maximumLength} characters`,
        });
      }
    }
  })
  .openapi({
    description:
      "Buyer-facing checkout copy. Responses contain the complete resolved locale; writes may include only merchant overrides.",
  });
const checkoutLanguageFieldVisibilitySchema = z.object({
  showOrderNotesField: z.boolean(),
  showAreaField: z.boolean(),
});

const checkoutLanguageSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(100),
  code: z.string().max(10),
  languageData: checkoutLanguageDataSchema,
  fieldVisibility: checkoutLanguageFieldVisibilitySchema,
  isActive: z.boolean(),
  isDefault: z.boolean(),
  /** Optimistic-concurrency revision; an update sends it back as `expectedRevision`. */
  revision: z.number().int().nonnegative(),
  createdAt: optionalTimestampSchema,
  updatedAt: optionalTimestampSchema,
  deletedAt: optionalNullableTimestampSchema,
});

const publicCheckoutLanguageSchema = z.object({
  id: z.string(),
  name: z.string(),
  code: z.string(),
  languageData: checkoutLanguageDataSchema,
  fieldVisibility: checkoutLanguageFieldVisibilitySchema,
  isActive: z.boolean(),
  isDefault: z.boolean(),
}).openapi({
  description: "Buyer-facing checkout copy only: no revision or timestamps, which change without changing what a buyer sees.",
});

const defaultFieldVisibility = {
  showOrderNotesField: true,
  showAreaField: true
};

function parseStoredObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function publicCheckoutLanguageProjection(
  languageCode: unknown,
  languageData: unknown,
  fieldVisibility: unknown,
) {
  const storedFieldVisibility = parseStoredObject(fieldVisibility);
  const projectedLanguageData = resolveCheckoutLanguageData(languageCode, languageData);
  for (const key of CHECKOUT_LANGUAGE_KEYS) {
    const maximumLength = CHECKOUT_LANGUAGE_LONG_TEXT_KEYS.has(key) ? 1_000 : 120;
    projectedLanguageData[key] = projectedLanguageData[key].slice(0, maximumLength);
  }
  const projectedFieldVisibility = { ...defaultFieldVisibility };
  for (const key of Object.keys(projectedFieldVisibility) as Array<keyof typeof projectedFieldVisibility>) {
    const value = storedFieldVisibility[key];
    if (typeof value === "boolean") projectedFieldVisibility[key] = value;
  }
  return {
    languageData: projectedLanguageData,
    fieldVisibility: projectedFieldVisibility,
  };
}

const createCheckoutLanguageSchema = z.object({
  name: z.string().min(1, "Name is required").max(100).openapi({ description: "Language name" }),
  code: z.string().min(1, "Code is required").max(10).openapi({ description: "Language code" }),
  languageData: checkoutLanguageDataSchema.optional().openapi({ description: "Checkout language overrides" }),
  fieldVisibility: checkoutLanguageFieldVisibilitySchema.partial().optional().openapi({ description: "Field visibility settings" }),
  isActive: z.boolean().optional().default(false).openapi({ description: "Whether this language is active" }),
  isDefault: z.boolean().optional().default(false).openapi({ description: "Whether this is the default language" })
});

const updateCheckoutLanguageSchema = createCheckoutLanguageSchema
  .omit({ isActive: true, isDefault: true })
  .partial()
  .extend({
    isActive: z.boolean().optional().openapi({ description: "Whether this language is active" }),
    isDefault: z.boolean().optional().openapi({ description: "Whether this is the default language" }),
    expectedRevision: z.number().int().nonnegative().openapi({
      description: "The revision the editor loaded; a stale one is refused with 409 settings_revision_conflict.",
    }),
  });

function rethrowCheckoutLanguageConstraint(error: unknown): never {
  error = storeLanguageWriteError(error);
  if (isDatabaseError(error, "unique", ["checkout_languages_code_unique", "checkout_languages.code"])) {
    throw new ConflictError("A checkout language with this code already exists.");
  }
  if (isDatabaseError(error, "unique", [
    "checkout_languages_one_active_idx",
    "checkout_languages_one_default_idx",
    "checkout_languages.is_active",
    "checkout_languages.is_default",
  ])) {
    throw new ConflictError(
      "Another checkout language selection was saved at the same time. Reload and try again.",
    );
  }
  throw error;
}

// GET /checkout-languages/active — get active checkout language
const publicGetActiveRoute = createRoute({
  method: "get",
  path: "/active",
  operationId: "storefront.checkout_language.get_active",
  agent: { limits: { request: 16_384, response: CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } },
  when: "Use when reading the checkout page's wording.",
  tags: ["Checkout Languages"],
  summary: "Get active checkout language",
  responses: {
    200: jsonResponse("Active checkout language", successEnvelope(z.object({ language: publicCheckoutLanguageSchema }))),
    ...errorResponses,
  }
});

const adminGetActiveRoute = createRoute({
  method: "get",
  path: "/active",
  operationId: "dashboard.checkout_languages.active_get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { response: CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } },
  when: "Use when asked which checkout language (labels and text of the checkout page) is active.",
  tags: ["Checkout Languages"],
  summary: "Get active checkout language",
  responses: publicGetActiveRoute.responses,
});

/**
 * The checkout copy of a page's language (MARKETS-DESIGN D9): a presence's
 * locale, else the store default language (the root presence's). The chain
 * is the translations' one: the merchant's copy of that language, else its
 * built-in copy (English, Bangla), else the copy in use (the default
 * language's), else English. Field visibility is the form's, from the copy
 * in use.
 */
async function getActiveCheckoutLanguage(db: Database, presence: string | null = null) {
  deps.checkoutLanguages();
  const locale = presenceLocale(presence);
  const pageLocale = pageLocaleSql(locale);
  const ownLanguage = sql`lower(substr(${checkoutLanguages.code}, 1, 2)) = ${pageLocale}`;
  if (locale === null) deps.translationLocales();
  const rows = await db
    .select({
      id: checkoutLanguages.id,
      name: checkoutLanguages.name,
      code: checkoutLanguages.code,
      languageData: checkoutLanguages.languageData,
      fieldVisibility: checkoutLanguages.fieldVisibility,
      isActive: checkoutLanguages.isActive,
      isDefault: checkoutLanguages.isDefault,
      ownLanguage: sql<number>`${ownLanguage}`.as("own_language"),
    })
    .from(checkoutLanguages)
    .where(and(
      isNull(checkoutLanguages.deletedAt),
      or(ownLanguage, eq(checkoutLanguages.isActive, true), eq(checkoutLanguages.isDefault, true)),
    ))
    .orderBy(sql`${ownLanguage} DESC`, desc(checkoutLanguages.isActive), desc(checkoutLanguages.isDefault), asc(checkoutLanguages.id))
    .limit(3);
  const own = rows.find((row) => Boolean(Number(row.ownLanguage)));
  const inUse = rows.find((row) => !Number(row.ownLanguage)) ?? rows[0];
  if (!own && locale && hasBuiltInCheckoutCopy(locale)) {
    // A presence's language without a merchant copy: its built-in copy, with
    // the form of the copy in use.
    return {
      language: {
        id: `builtin:${locale}`,
        name: locale,
        code: locale,
        isActive: false,
        isDefault: false,
        ...publicCheckoutLanguageProjection(locale, null, inUse?.fieldVisibility ?? null),
      },
    };
  }
  const language = own ?? inUse;
  if (!language) {
    // No copy at all: English (the platform's own copy), as before languages existed.
    return {
      language: {
        id: "fallback",
        name: "English (Fallback)",
        code: "en",
        languageData: ENGLISH_CHECKOUT_LANGUAGE_DATA,
        fieldVisibility: { showOrderNotesField: true, showAreaField: true },
        isActive: true,
        isDefault: true,
      },
    };
  }

  return {
    language: {
      id: language.id,
      name: language.name,
      code: language.code,
      isActive: language.isActive,
      isDefault: language.isDefault,
      ...publicCheckoutLanguageProjection(language.code, language.languageData, language.fieldVisibility),
    },
  };
}

/** The built-in copies (`CHECKOUT_LANGUAGE_PRESETS`). */
function hasBuiltInCheckoutCopy(locale: string): boolean {
  return locale === "en" || locale === "bn";
}

publicApp.openapi(publicGetActiveRoute, async (c) =>
  ok(c, await getActiveCheckoutLanguage(c.get("db"), publicMarketPresence(c) || null)));
adminApp.openapi(adminGetActiveRoute, async (c) =>
  ok(c, await getActiveCheckoutLanguage(c.get("db"))));

// GET /checkout-languages — list all checkout languages
const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.checkout_languages.list",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } },
  when: "Use when listing the checkout page wording sets.",
  tags: ["Checkout Languages"],
  summary: "List all checkout languages with pagination",
  request: {
    query: z.object({
      page: z.coerce.number().int().min(1).max(1_000_000).optional().default(1).openapi({ description: "Page number" }),
      limit: z.coerce.number().int().min(1).max(10).optional().default(10).openapi({ description: "Items per page" }),
      search: z.string().max(100).optional().default("").openapi({ description: "Search query" }),
      sort: z.enum(["name", "code", "isActive", "isDefault", "createdAt", "updatedAt"]).optional().default("name").openapi({ description: "Sort field" }),
      order: z.enum(["asc", "desc"]).optional().default("asc").openapi({ description: "Sort order" }),
      trashed: z.enum(["true", "false"]).optional().default("false").openapi({ description: "Show trashed items" })
    })
  },
  responses: {
    200: jsonResponse("Checkout language list with pagination", successEnvelope(z.object({ languages: z.array(checkoutLanguageSchema).max(10), pagination: z.object({ page: z.number(), limit: z.number(), total: z.number(), totalPages: z.number(), hasNextPage: z.boolean(), hasPrevPage: z.boolean() }) }))),
    ...errorResponses,
  }
});

adminApp.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const q = c.req.valid("query");
  const page = q.page;
  const limit = q.limit;
  const search = q.search;
  const sortField = (q.sort || "name") as keyof typeof checkoutLanguages._.columns;
  const sortOrder = q.order;
  const showTrashed = q.trashed === "true";

  const offset = (page - 1) * limit;
  const whereConditions = [];

  if (showTrashed) {
    whereConditions.push(sql`${checkoutLanguages.deletedAt} IS NOT NULL`);
  } else {
    whereConditions.push(sql`${checkoutLanguages.deletedAt} IS NULL`);
  }

  if (search) {
    whereConditions.push(
      or(
        containsText(checkoutLanguages.name, search),
        containsText(checkoutLanguages.code, search),
      ),
    );
  }

  const combinedWhereClause = whereConditions.length > 0 ? and(...whereConditions) : undefined;

  const results = await db
    .select()
    .from(checkoutLanguages)
    .where(combinedWhereClause)
    .orderBy(sortOrder === "asc" ? asc(checkoutLanguages[sortField]) : desc(checkoutLanguages[sortField]))
    .limit(limit)
    .offset(offset);

  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(checkoutLanguages)
    .where(combinedWhereClause)
    .get();

  const total = countResult?.count || 0;
  return ok(c, {
    languages: results.map((language) => ({
      ...language,
      ...publicCheckoutLanguageProjection(
        language.code,
        language.languageData,
        language.fieldVisibility,
      ),
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page < Math.ceil(total / limit),
      hasPrevPage: page > 1
    }
  });
});

// POST /checkout-languages — create a new checkout language
const createRoute2 = createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.checkout_languages.create",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { limits: { request: 65_536, response: CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } },
  when: "Use when adding custom checkout page wording (field labels, buttons) in another language.",
  tags: ["Checkout Languages"],
  summary: "Create a new checkout language",
  request: { body: jsonBody(createCheckoutLanguageSchema) },
  responses: {
    201: jsonResponse("Created checkout language", successEnvelope(z.object({ language: checkoutLanguageSchema.optional() }))),
    ...checkoutLanguageCreateErrorResponses,
  }
});

adminApp.openapi(createRoute2, async (c) => {
  const db = c.get("db");
  const data = c.req.valid("json");

  const existingLanguage = await db.select().from(checkoutLanguages).where(and(eq(checkoutLanguages.code, data.code), isNull(checkoutLanguages.deletedAt))).get();
  if (existingLanguage) {
    throw new ConflictError("A checkout language with this code already exists.");
  }

  const newLanguageId = "cl_" + nanoid();
  const insertStatement = db.insert(checkoutLanguages).values({
    id: newLanguageId,
    name: data.name,
    code: data.code,
    languageData: JSON.stringify(resolveCheckoutLanguageData(data.code, data.languageData)),
    fieldVisibility: JSON.stringify(data.fieldVisibility || defaultFieldVisibility),
    isActive: data.isActive || false,
    isDefault: data.isDefault || false,
    createdAt: sql`(cast(strftime('%s','now') as int))`,
    updatedAt: sql`(cast(strftime('%s','now') as int))`
  }).returning();

  let insertedLanguage: typeof checkoutLanguages.$inferSelect | undefined;
  try {
    if (data.isActive || data.isDefault) {
      const resetValues: Partial<typeof checkoutLanguages.$inferInsert> = {};
      const resetConditions = [];
      if (data.isActive) {
        resetValues.isActive = false;
        resetConditions.push(eq(checkoutLanguages.isActive, true));
      }
      if (data.isDefault) {
        resetValues.isDefault = false;
        resetConditions.push(eq(checkoutLanguages.isDefault, true));
      }
      const [, insertedRows] = await safeBatch(db, [
        db.update(checkoutLanguages)
          .set(resetValues)
          .where(or(...resetConditions)),
        insertStatement,
        // The copy in use is the default language's: its language becomes the default (MARKETS-DESIGN D9).
        ...(data.isActive ? defaultLanguageFollowsCopyWrites(db, data.code) : []),
      ] as const);
      insertedLanguage = insertedRows[0];
    } else {
      [insertedLanguage] = await insertStatement;
    }
  } catch (error) {
    rethrowCheckoutLanguageConstraint(error);
  }

  return created(c, {
    language: insertedLanguage
      ? {
          ...insertedLanguage,
          ...publicCheckoutLanguageProjection(
            insertedLanguage.code,
            insertedLanguage.languageData,
            insertedLanguage.fieldVisibility,
          ),
        }
      : undefined,
  });
});

// GET /checkout-languages/:id — get checkout language by ID
const getByIdRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "dashboard.checkout_languages.get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } },
  when: "Use when reading one checkout wording set.",
  tags: ["Checkout Languages"],
  summary: "Get checkout language by ID",
  request: {
    params: z.object({
      id: z.string().max(64),
    }),
  },
  responses: { 200: jsonResponse("Checkout language details", successEnvelope(checkoutLanguageSchema)), ...errorResponses }
});

adminApp.openapi(getByIdRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const language = await db.select().from(checkoutLanguages).where(eq(checkoutLanguages.id, id)).get();
  if (!language) throw new NotFoundError("Not found");
  return ok(c, {
    ...language,
    ...publicCheckoutLanguageProjection(
      language.code,
      language.languageData,
      language.fieldVisibility,
    ),
  });
});

// PUT /checkout-languages/:id — update a checkout language
const updateRoute = createRoute({
  method: "put",
  path: "/{id}",
  operationId: "dashboard.checkout_languages.update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { revision: "required", limits: { request: 65_536, response: CHECKOUT_LANGUAGE_RESPONSE_MAX_BYTES } },
  when: "Use when changing checkout page labels, placeholders or button text.",
  tags: ["Checkout Languages"],
  summary: "Update a checkout language",
  request: {
    params: z.object({
      id: z.string().max(64),
    }),
    body: jsonBody(updateCheckoutLanguageSchema)
  },
  responses: {
    200: jsonResponse("Updated checkout language", successEnvelope(z.object({ language: checkoutLanguageSchema.optional() }))),
    ...checkoutLanguageUpdateErrorResponses,
  }
});

adminApp.openapi(updateRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");

  const existing = await db.select().from(checkoutLanguages).where(eq(checkoutLanguages.id, id)).get();
  if (!existing) throw new NotFoundError("Not found");
  const conflict = (currentRevision: number) =>
    new SettingsRevisionConflictError("checkout_language", data.expectedRevision, currentRevision);
  if (existing.revision !== data.expectedRevision) throw conflict(existing.revision);

  if (data.code && data.code !== existing.code) {
    const conflict = await db.select().from(checkoutLanguages).where(and(eq(checkoutLanguages.code, data.code), sql`${checkoutLanguages.id} != ${id}`)).get();
    if (conflict) throw new ConflictError("A checkout language with this code already exists.");
  }

  const updateData: Record<string, unknown> = {
    updatedAt: sql`(cast(strftime('%s','now') as int))`,
    revision: sql`${checkoutLanguages.revision} + 1`,
  };
  if (data.name !== undefined) updateData.name = data.name;
  if (data.code !== undefined) updateData.code = data.code;
  if (data.languageData !== undefined) {
    updateData.languageData = JSON.stringify(resolveCheckoutLanguageData(
      data.code ?? existing.code,
      data.languageData,
    ));
  }
  if (data.fieldVisibility !== undefined) updateData.fieldVisibility = JSON.stringify(data.fieldVisibility);
  if (data.isActive !== undefined) updateData.isActive = data.isActive;
  if (data.isDefault !== undefined) updateData.isDefault = data.isDefault;

  // Compare-and-swap: a save based on an older revision never overwrites a newer one.
  const updateStatement = db.update(checkoutLanguages)
    .set(updateData)
    .where(and(eq(checkoutLanguages.id, id), eq(checkoutLanguages.revision, data.expectedRevision)))
    .returning();
  let updated: typeof checkoutLanguages.$inferSelect | undefined;
  try {
    if (data.isActive || data.isDefault) {
      const resetValues: Partial<typeof checkoutLanguages.$inferInsert> = {};
      const resetConditions = [];
      if (data.isActive) {
        resetValues.isActive = false;
        resetConditions.push(eq(checkoutLanguages.isActive, true));
      }
      if (data.isDefault) {
        resetValues.isDefault = false;
        resetConditions.push(eq(checkoutLanguages.isDefault, true));
      }
      const [, , updatedRows] = await safeBatch(db, [
        buildBatchGuard(
          db,
          sql`EXISTS (SELECT 1 FROM ${checkoutLanguages} WHERE ${checkoutLanguages.id} = ${id} AND ${checkoutLanguages.revision} = ${data.expectedRevision})`,
          CHECKOUT_LANGUAGE_REVISION_GUARD,
        ),
        db.update(checkoutLanguages)
          .set(resetValues)
          .where(and(
            ne(checkoutLanguages.id, id),
            or(...resetConditions),
          )),
        updateStatement,
        // The copy in use is the default language's: its language becomes the default (MARKETS-DESIGN D9).
        ...(data.isActive ? defaultLanguageFollowsCopyWrites(db, data.code ?? existing.code) : []),
      ] as const);
      updated = updatedRows[0];
    } else {
      [updated] = await updateStatement;
    }
  } catch (error) {
    if (!isBatchGuardError(error, CHECKOUT_LANGUAGE_REVISION_GUARD)) rethrowCheckoutLanguageConstraint(error);
  }
  if (!updated) {
    // Deleted meanwhile, or saved by someone else since this editor loaded it.
    const current = await db.select({ revision: checkoutLanguages.revision })
      .from(checkoutLanguages)
      .where(eq(checkoutLanguages.id, id))
      .get();
    if (!current) throw new NotFoundError("Not found");
    throw conflict(current.revision);
  }

  return ok(c, {
    language: {
      ...updated,
      ...publicCheckoutLanguageProjection(
        updated.code,
        updated.languageData,
        updated.fieldVisibility,
      ),
    },
  });
});

// PATCH /checkout-languages/:id — soft delete a checkout language
const softDeleteRoute = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "dashboard.checkout_languages.trash",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { risk: "destructive", limits: { request: 16_384, response: 8192 } },
  when: "Use when moving a checkout wording set to trash.",
  tags: ["Checkout Languages"],
  summary: "Soft delete a checkout language",
  request: {
    params: z.object({
      id: z.string().max(64),
    }),
  },
  responses: { 200: jsonResponse("Success", successEnvelope(z.object({}))), ...checkoutLanguageSideEffectErrorResponses }
});

adminApp.openapi(softDeleteRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const [trashed] = await db.update(checkoutLanguages)
    .set({ deletedAt: sql`(cast(strftime('%s','now') as int))` })
    .where(eq(checkoutLanguages.id, id))
    .returning({ id: checkoutLanguages.id });
  if (!trashed) throw new NotFoundError("Not found");

  return ok(c, {});
});

// DELETE /checkout-languages/:id — hard delete a checkout language
const hardDeleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "dashboard.checkout_languages.delete_permanently",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { risk: "destructive", batch: "forbidden", limits: { request: 16_384, response: 8192 } },
  when: "Use when a checkout wording set must be deleted for good.",
  tags: ["Checkout Languages"],
  summary: "Hard delete a checkout language",
  request: {
    params: z.object({
      id: z.string().max(64),
    }),
  },
  responses: { 204: noContentResponse, ...checkoutLanguageSideEffectErrorResponses }
});

adminApp.openapi(hardDeleteRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const [deleted] = await db.delete(checkoutLanguages)
    .where(eq(checkoutLanguages.id, id))
    .returning({ id: checkoutLanguages.id });
  if (!deleted) throw new NotFoundError("Not found");

  return noContent(c);
});

// POST /checkout-languages/:id/restore — restore a soft-deleted checkout language
const restoreRoute = createRoute({
  method: "post",
  path: "/{id}/restore",
  operationId: "dashboard.checkout_languages.restore",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when bringing a trashed checkout wording set back.",
  tags: ["Checkout Languages"],
  summary: "Restore a soft-deleted checkout language",
  request: {
    params: z.object({
      id: z.string().max(64),
    }),
  },
  responses: { 200: jsonResponse("Success", successEnvelope(z.object({}))), ...checkoutLanguageSideEffectErrorResponses }
});

adminApp.openapi(restoreRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const [restored] = await db.update(checkoutLanguages)
    .set({ deletedAt: null })
    .where(eq(checkoutLanguages.id, id))
    .returning({ id: checkoutLanguages.id });
  if (!restored) throw new NotFoundError("Not found");

  return ok(c, {});
});

export {
  adminApp as checkoutLanguageRoutes,
  publicApp as publicCheckoutLanguageRoutes,
};
