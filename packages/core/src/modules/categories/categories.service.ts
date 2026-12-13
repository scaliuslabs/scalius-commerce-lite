// src/modules/categories/categories.service.ts
// All DB queries and business logic for the categories domain.
// Used by both admin Hono routes and storefront Hono routes.

import { categories, products, collections } from "@scalius/database/schema";
import { sql, and, isNull, isNotNull, eq, ne, desc, asc, type SQL } from "drizzle-orm";
import { searchMatch } from "../../search";
import { insertWithDerivedHandle } from "../../utils/derived-handle";
import { sanitizeRichText } from "../../utils/rich-text";
import { nanoid } from "nanoid";
import { CATEGORY_TREE_MAX_DEPTH } from "@scalius/shared/catalog-tree";
import {
    CATEGORY_BATCH_LIMIT,
    type CreateCategoryInput,
    type CategoryRevisionClaim,
    type UpdateCategoryInput,
    type UpdateCategoryStatusInput,
} from "./categories.validation";
import {
    buildBatchGuard,
    isBatchGuardError,
    safeBatch,
    type Database,
} from "@scalius/database/client";
import { NotFoundError, ConflictError, ValidationError } from "@scalius/core/errors";
import { ownHandleCanonicalPath, type ResourceSeoPatch } from "@scalius/shared/seo-canonical";
import type { BatchItem } from "drizzle-orm/batch";
import {
    buyerResolvableCategoryProductExists,
    getCategoryPublishReadiness,
} from "./categories.publication";
import {
    buildCategoryRevisionGuard,
    CATEGORY_REVISION_CONFLICT,
    categoryClaimIdsCondition,
    categoryRevisionClaimsMatchCondition,
    normalizeCategoryRevisionClaims,
    rethrowCategoryRevisionConflict,
    assertCategoryClaimsCurrent,
} from "./categories.revision";
import {
  hasDeletingMediaReference,
  isMediaReferenceDeletingGuardError,
  MEDIA_REFERENCE_DELETING_MESSAGE,
  noDeletingMediaReferences,
} from "../media-references";
import {
    assertCategoryPlacement,
    categoriesHaveNoChildrenOutsideCondition,
    categoriesHaveNoLiveChildrenOutsideCondition,
    categoriesHaveRestorableParentsCondition,
    loadCategoryChildBlockers,
    loadCategoryTrashedParentBlockers,
    rethrowCategoryTreeRefusal,
    type CategoryTreeBlocker,
} from "./categories.tree";
import { truthfulUpdatedAt } from "../../utils/truthful-updated-at";

export const CATEGORY_TEXT_CHUNK_SIZE = 12_000;
export const categorySectionValues = ["summary", "text"] as const;
export const categoryTextFieldValues = ["description", "content"] as const;
export type CategorySection = (typeof categorySectionValues)[number];
export type CategoryTextField = (typeof categoryTextFieldValues)[number];

type SQLiteBatchItem = BatchItem<"sqlite">;

function categoryDeleteUsageGuard(
    db: Database,
    claims: readonly CategoryRevisionClaim[],
): SQLiteBatchItem {
    return buildBatchGuard(db, sql`
        NOT EXISTS (
            SELECT 1 FROM ${products}
            WHERE ${products.categoryId} IN (
                SELECT CAST(json_extract(value, '$.id') AS TEXT)
                FROM json_each(${JSON.stringify(claims)})
            )
              AND ${products.deletedAt} IS NULL
        )
    `, "category_delete_in_use");
}

function categoriesHaveNoAssignedProductsCondition(
    claims: readonly CategoryRevisionClaim[],
): SQL {
    return sql`NOT EXISTS (
        SELECT 1 FROM ${products}
        WHERE ${products.categoryId} IN (
            SELECT CAST(json_extract(value, '$.id') AS TEXT)
            FROM json_each(${JSON.stringify(claims)})
        )
          AND ${products.deletedAt} IS NULL
    )`;
}

function activeDynamicCollectionCategoryReferenceCondition(
    claims: readonly CategoryRevisionClaim[],
): SQL {
    return sql`
        ${collections.deletedAt} IS NULL
        AND ${collections.isActive} = 1
        AND CASE
            WHEN json_valid(${collections.config})
             AND json_type(${collections.config}, '$.categoryIds') = 'array'
             AND json_extract(${collections.config}, '$.source') = 'dynamic'
            THEN CASE WHEN EXISTS (
                SELECT 1
                FROM json_each(${collections.config}, '$.categoryIds') AS membership
                INNER JOIN json_each(${JSON.stringify(claims)}) AS target
                    ON CAST(membership.value AS TEXT) = CAST(json_extract(target.value, '$.id') AS TEXT)
            ) THEN 1 ELSE 0 END
            ELSE 0
        END = 1
    `;
}

function categoriesHaveNoActiveDynamicCollectionReferencesCondition(
    claims: readonly CategoryRevisionClaim[],
): SQL {
    return sql`NOT EXISTS (
        SELECT 1 FROM ${collections}
        WHERE ${activeDynamicCollectionCategoryReferenceCondition(claims)}
    )`;
}

async function loadCategoryDeleteProductUsage(
    db: Database,
    claims: readonly CategoryRevisionClaim[],
) {
    return db
        .select({
            id: products.id,
            name: products.name,
            categoryId: products.categoryId,
            productCount: sql<number>`count(*) OVER ()`,
            categoryCount: sql<number>`(
                SELECT count(DISTINCT assigned.category_id)
                FROM products AS assigned
                WHERE assigned.category_id IN (
                    SELECT CAST(json_extract(value, '$.id') AS TEXT)
                    FROM json_each(${JSON.stringify(claims)})
                )
                  AND assigned.deleted_at IS NULL
            )`,
        })
        .from(products)
        .where(and(
            sql`${products.categoryId} IN (
                SELECT CAST(json_extract(value, '$.id') AS TEXT)
                FROM json_each(${JSON.stringify(claims)})
            )`,
            isNull(products.deletedAt),
        ))
        .limit(5)
        .all();
}

function throwCategoryDeleteProductUsage(
    referencedProducts: Awaited<ReturnType<typeof loadCategoryDeleteProductUsage>>,
): void {
    if (referencedProducts.length === 0) return;
    const categoryCount = Number(referencedProducts[0]?.categoryCount ?? 0);
    const productCount = Number(referencedProducts[0]?.productCount ?? 0);
    throw new ValidationError(
        `Cannot delete ${categoryCount === 1 ? "category" : "categories"} because ${productCount} product${productCount === 1 ? "" : "s"} ${productCount === 1 ? "is" : "are"} still assigned to ${categoryCount === 1 ? "it" : "them"}.`,
        {
            suggestion: "Please delete the products permanently or move them to another category first.",
            affectedProducts: referencedProducts.map((product) => ({
                id: product.id,
                name: product.name,
            })),
        },
    );
}

async function assertCategoriesNotUsedByActiveDynamicCollections(
    db: Database,
    claims: readonly CategoryRevisionClaim[],
): Promise<void> {
    const referencingCollections = await db
        .select({ id: collections.id, name: collections.name })
        .from(collections)
        .where(activeDynamicCollectionCategoryReferenceCondition(claims))
        .limit(5)
        .all();
    if (referencingCollections.length === 0) return;
    throw new ValidationError(
        "Remove this category from active dynamic collections or deactivate those collections before hiding it.",
        { referencingCollections },
    );
}

function allCategoriesTrashedCondition(
    claims: readonly CategoryRevisionClaim[],
): SQL {
    return sql`(
        SELECT count(*) FROM ${categories}
        WHERE ${categories.id} IN (
            SELECT CAST(json_extract(value, '$.id') AS TEXT)
            FROM json_each(${JSON.stringify(claims)})
        )
          AND ${categories.deletedAt} IS NOT NULL
    ) = ${claims.length}`;
}

function throwCategoryChildBlockers(blockers: readonly CategoryTreeBlocker[], permanent: boolean): void {
    if (blockers.length === 0) return;
    throw new ValidationError(
        permanent
            ? "A category with sub-categories (including sub-categories in trash) cannot be deleted permanently."
            : "A category with sub-categories cannot be moved to trash.",
        {
            suggestion: permanent
                ? "Delete its sub-categories permanently in the same selection, or move them to another parent first."
                : "Move its sub-categories to another parent, or trash them in the same selection.",
            subcategories: blockers.map(({ id, name }) => ({ id, name })),
        },
    );
}

function throwCategoryTrashedParentBlockers(blockers: readonly CategoryTreeBlocker[]): void {
    if (blockers.length === 0) return;
    throw new ValidationError(
        "A sub-category cannot be restored while its parent category is in trash.",
        {
            suggestion: "Restore the parent category in the same selection, or restore it first.",
            categories: blockers.map(({ id, name, parentId }) => ({ id, name, parentId })),
        },
    );
}

function noClaimedCategoryIsLiveCondition(
    claims: readonly CategoryRevisionClaim[],
): SQL {
    return sql`NOT EXISTS (
        SELECT 1 FROM categories AS claimed
        WHERE claimed.id IN (
            SELECT CAST(json_extract(value, '$.id') AS TEXT)
            FROM json_each(${JSON.stringify(claims)})
        )
          AND claimed.deleted_at IS NULL
    )`;
}

function isCategorySlugConstraintError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /categories(?:_slug_idx|\.slug)|UNIQUE constraint failed: categories\.slug/i.test(message);
}

// ─────────────────────────────────────────
// Admin queries
// ─────────────────────────────────────────

/**
 * Returns a paginated, searchable list of categories for the admin dashboard.
 * Includes a product count per category.
 */
export function categoryAssignedProductCountProjection(): SQL<number> {
    return sql<number>`(
        SELECT count(*)
        FROM ${products}
        WHERE ${sql.raw('"products"."category_id"')} = ${sql.raw('"categories"."id"')}
          AND ${sql.raw('"products"."deleted_at"')} IS NULL
    )`;
}

export async function listCategories(
    db: Database,
    options: {
        page?: number;
        limit?: number;
        search?: string;
        status?: "draft" | "published" | "internal";
        showTrashed?: boolean;
        sort?: "name" | "status" | "createdAt" | "updatedAt" | "tree";
        order?: "asc" | "desc";
    } = {},
) {
    const {
        page: rawPage = 1,
        limit: rawLimit = 10,
        search = "",
        status,
        showTrashed = false,
        sort = "updatedAt",
        order = "desc",
    } = options;
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit = Number.isSafeInteger(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 500)
        : 10;

    const whereConditions: (SQL | undefined)[] = [];

    if (showTrashed) {
        whereConditions.push(isNotNull(categories.deletedAt));
    } else {
        whereConditions.push(isNull(categories.deletedAt));
    }

    if (search) {
        const cond = searchMatch(db, "categories", search);
        if (cond) whereConditions.push(cond);
    }
    if (status) whereConditions.push(eq(categories.status, status));

    const offset = (page - 1) * limit;
    const whereClause = whereConditions.length > 0 ? and(...whereConditions) : undefined;

    const countQuery = db
        .select({ count: sql<number>`count(*)` })
        .from(categories)
        .where(whereClause);

    const sortField = (() => {
        switch (sort) {
            case "name": return categories.name;
            case "status": return categories.status;
            case "createdAt": return categories.createdAt;
            // The stored id path keeps a parent directly before its children.
            case "tree": return categories.path;
            default: return categories.updatedAt;
        }
    })();

    const resultsQuery = db
        .select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
            description: categories.description,
            imageUrl: categories.imageUrl,
            metaTitle: categories.metaTitle,
            metaDescription: categories.metaDescription,
            canonicalPath: categories.canonicalPath,
            noIndex: categories.noIndex,
            excludeFromSitemap: categories.excludeFromSitemap,
            status: categories.status,
            revision: categories.revision,
            parentId: categories.parentId,
            depth: categories.depth,
            createdAt: sql<number>`CAST(${categories.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${categories.updatedAt} AS INTEGER)`,
            deletedAt: sql<number>`CAST(${categories.deletedAt} AS INTEGER)`,
            productCount: categoryAssignedProductCountProjection(),
            publishReady: sql<number>`CASE
                WHEN ${buyerResolvableCategoryProductExists(categories.id)} THEN 1
                ELSE 0
            END`,
        })
        .from(categories)
        .where(whereClause)
        .limit(limit)
        .offset(offset)
        .orderBy(order === "asc" ? asc(sortField) : desc(sortField));

    const [countArr, results] = await db.batch([
        countQuery,
        resultsQuery,
    ]);
    const count = countArr[0]?.count ?? 0;

    const formattedCategories = results.map((category) => ({
        ...category,
        createdAt: category.createdAt ? new Date(category.createdAt * 1000).toISOString() : null,
        updatedAt: category.updatedAt ? new Date(category.updatedAt * 1000).toISOString() : null,
        deletedAt: category.deletedAt ? new Date(category.deletedAt * 1000).toISOString() : null,
        productCount: Number(category.productCount ?? 0),
        publishReady: Boolean(category.publishReady),
    }));

    return {
        categories: formattedCategories,
        pagination: {
            total: count,
            page,
            limit,
            totalPages: Math.ceil(count / limit),
        },
    };
}

export async function listCategoryAgentSummaries(
    db: Database,
    options: {
        page?: number;
        limit?: number;
        search?: string;
        status?: "draft" | "published" | "internal";
        showTrashed?: boolean;
        sort?: "name" | "status" | "createdAt" | "updatedAt";
        order?: "asc" | "desc";
    } = {},
) {
    const {
        page: rawPage = 1,
        limit: rawLimit = 20,
        search = "",
        status,
        showTrashed = false,
        sort = "updatedAt",
        order = "desc",
    } = options;
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit = Number.isSafeInteger(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 50)
        : 20;
    const conditions: (SQL | undefined)[] = [
        showTrashed ? isNotNull(categories.deletedAt) : isNull(categories.deletedAt),
    ];
    if (search) conditions.push(searchMatch(db, "categories", search));
    if (status) conditions.push(eq(categories.status, status));
    const where = and(...conditions);
    const sortField = sort === "name"
        ? categories.name
        : sort === "status"
            ? categories.status
            : sort === "createdAt"
                ? categories.createdAt
                : categories.updatedAt;
    const [counts, rows] = await db.batch([
        db.select({ count: sql<number>`count(*)` }).from(categories).where(where),
        db.select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
            status: categories.status,
            revision: categories.revision,
            productCount: categoryAssignedProductCountProjection(),
            publishReady: sql<number>`CASE
                WHEN ${buyerResolvableCategoryProductExists(categories.id)} THEN 1
                ELSE 0
            END`,
        })
            .from(categories)
            .where(where)
            .limit(limit)
            .offset((page - 1) * limit)
            .orderBy(order === "asc" ? asc(sortField) : desc(sortField)),
    ]);
    const total = Number(counts[0]?.count ?? 0);
    return {
        categories: rows.map((category) => ({
            id: category.id,
            name: category.name.slice(0, 100),
            slug: category.slug.slice(0, 100),
            status: category.status,
            revision: category.revision,
            productCount: Number(category.productCount ?? 0),
            publishReady: Boolean(category.publishReady),
        })),
        pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
}

/** Bounded category editor projection for the two 100k text fields. */
export async function getCategorySection(
    db: Database,
    id: string,
    section: CategorySection,
    options: { field?: CategoryTextField; offset?: number } = {},
) {
    if (section === "summary") {
        const category = await db
            .select({
                id: categories.id,
                name: categories.name,
                slug: categories.slug,
                imageUrl: categories.imageUrl,
                metaTitle: categories.metaTitle,
                metaDescription: categories.metaDescription,
                canonicalPath: categories.canonicalPath,
                noIndex: categories.noIndex,
                excludeFromSitemap: categories.excludeFromSitemap,
                status: categories.status,
                revision: categories.revision,
                descriptionCharacters: sql<number>`length(coalesce(${categories.description}, ''))`,
                contentCharacters: sql<number>`length(coalesce(${categories.content}, ''))`,
            })
            .from(categories)
            .where(and(eq(categories.id, id), isNull(categories.deletedAt)))
            .get();
        if (!category) return null;
        return {
            section,
            category: {
                ...category,
                descriptionCharacters: Number(category.descriptionCharacters ?? 0),
                contentCharacters: Number(category.contentCharacters ?? 0),
            },
        };
    }

    const field = options.field ?? "description";
    const offset = options.offset ?? 0;
    const column = field === "content" ? categories.content : categories.description;
    const category = await db
        .select({
            value: sql<string>`substr(coalesce(${column}, ''), ${offset + 1}, ${CATEGORY_TEXT_CHUNK_SIZE})`,
            totalCharacters: sql<number>`length(coalesce(${column}, ''))`,
            isNull: sql<number>`CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END`,
        })
        .from(categories)
        .where(and(eq(categories.id, id), isNull(categories.deletedAt)))
        .get();
    if (!category) return null;
    const totalCharacters = Number(category.totalCharacters ?? 0);
    const value = category.value ?? "";
    return {
        section,
        field,
        value,
        totalCharacters,
        offset,
        nextOffset: offset + value.length < totalCharacters ? offset + value.length : null,
        isNull: Boolean(category.isNull),
    };
}

/**
 * Returns a single category by slug (public storefront).
 */
export async function getCategoryBySlug(db: Database, slug: string) {
    return db
        .select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
            description: categories.description,
            content: categories.content,
            imageUrl: categories.imageUrl,
            metaTitle: categories.metaTitle,
            metaDescription: categories.metaDescription,
            canonicalPath: categories.canonicalPath,
            noIndex: categories.noIndex,
            excludeFromSitemap: categories.excludeFromSitemap,
            createdAt: sql<number>`CAST(${categories.createdAt} AS INTEGER)`,
        })
        .from(categories)
        .where(and(eq(categories.slug, slug), isNull(categories.deletedAt)))
        .get();
}

/**
 * Returns a single category by ID.
 */
export async function getCategoryById(db: Database, id: string) {
    const category = await db
        .select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
            description: categories.description,
            content: categories.content,
            imageUrl: categories.imageUrl,
            metaTitle: categories.metaTitle,
            metaDescription: categories.metaDescription,
            canonicalPath: categories.canonicalPath,
            noIndex: categories.noIndex,
            excludeFromSitemap: categories.excludeFromSitemap,
            status: categories.status,
            revision: categories.revision,
            parentId: categories.parentId,
            depth: categories.depth,
            listingTemplate: categories.listingTemplate,
            deletedAt: sql<number | null>`CAST(${categories.deletedAt} AS INTEGER)`,
            createdAt: sql<number>`CAST(${categories.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${categories.updatedAt} AS INTEGER)`,
        })
        .from(categories)
        .where(eq(categories.id, id))
        .get();
    if (!category) return undefined;
    const publishReadiness = await getCategoryPublishReadiness(db, id);
    if (!publishReadiness) {
        throw new Error("Category publication readiness could not be resolved.");
    }
    return {
        ...category,
        publishReadiness,
    };
}

// ─────────────────────────────────────────
// Admin mutations
// ─────────────────────────────────────────

/**
 * Creates a new category. A typed slug that is already in use is refused; an
 * omitted one is derived from the name and suffixed until it is free.
 */
export async function createCategory(
    db: Database,
    input: CreateCategoryInput,
    /** `id`: the new category's id when the caller derives one (a batch item's retry key); otherwise a fresh one. */
    options: { id?: string } = {},
): Promise<{ id: string; revision: number; status: CreateCategoryInput["status"] }> {
    const { html, searchText } = await sanitizeRichText({ description: input.description, content: input.content });
    const data = { ...input, ...html };
    if (data.slug) {
        const existing = await db
            .select({ id: categories.id, deletedAt: categories.deletedAt })
            .from(categories)
            .where(eq(categories.slug, data.slug))
            .get();

        if (existing) {
            throw new ConflictError(
                existing.deletedAt
                    ? "A category with this slug already exists in trash. Restore it or choose another slug."
                    : "A category with this slug already exists.",
            );
        }
    }

    const parentId = data.parentId ?? null;
    await assertCategoryPlacement(db, null, parentId);

    const categoryId = options.id ?? "cat_" + nanoid();
    const imageUrl = data.image?.url || null;
    const mediaGuard = noDeletingMediaReferences(`${data.content}\u0000${imageUrl ?? ""}`);
    const insertWithSlug = async (slug: string) => {
        const insert = db.insert(categories).values({
                id: categoryId,
                name: data.name,
                description: data.description,
                // Search reads this, not the markup (sanitizeRichText).
                descriptionSearchText: searchText.description,
                content: data.content,
                slug,
                imageUrl,
                metaTitle: data.metaTitle,
                metaDescription: data.metaDescription,
                canonicalPath: data.canonicalPath ?? null,
                noIndex: data.noIndex ?? false,
                excludeFromSitemap: data.excludeFromSitemap ?? false,
                status: data.status,
                revision: 1,
                parentId,
                listingTemplate: data.listingTemplate ?? null,
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
                deletedAt: null,
            });
        if (mediaGuard) {
            await safeBatch(db, [
                buildBatchGuard(
                    db,
                    mediaGuard,
                    "MEDIA_REFERENCE_DELETING",
                ),
                insert,
            ] as never);
        } else {
            await insert;
        }
    };

    try {
        if (data.slug) await insertWithSlug(data.slug);
        else {
            await insertWithDerivedHandle(
                { db, table: categories, column: categories.slug, isHandleConflict: isCategorySlugConstraintError },
                data.name,
                "category",
                insertWithSlug,
            );
        }
    } catch (error) {
        if (isMediaReferenceDeletingGuardError(error)) {
            throw new ConflictError(MEDIA_REFERENCE_DELETING_MESSAGE);
        }
        if (isCategorySlugConstraintError(error)) {
            throw new ConflictError("A category with this slug already exists.");
        }
        rethrowCategoryTreeRefusal(error, null, parentId);
    }

    return { id: categoryId, revision: 1, status: data.status };
}

/**
 * Publishing needs no products (an empty category page is valid, as in
 * Shopify). Leaving "published" is refused while an active automatic
 * collection uses the category: checked up front for the message, and again
 * inside the write for concurrent collection edits.
 */
async function unpublishLifecycleCondition(
    db: Database,
    status: UpdateCategoryInput["status"],
    claims: readonly CategoryRevisionClaim[],
): Promise<SQL | undefined> {
    if (status === "published") return undefined;
    await assertCategoriesNotUsedByActiveDynamicCollections(db, claims);
    return categoriesHaveNoActiveDynamicCollectionReferencesCondition(claims);
}

/**
 * Changes only a category's search engine fields (the app API's
 * `seo_fields.update`, write_seo) under the revision read: a field left out
 * keeps its value; the revision advances once. The canonical override is the
 * category's own route or blank, as the editor checks it.
 */
export async function updateCategorySeo(
    db: Database,
    id: string,
    patch: ResourceSeoPatch,
    expectedRevision: number,
): Promise<{ revision: number }> {
    const existing = await db
        .select({ slug: categories.slug, deletedAt: categories.deletedAt })
        .from(categories)
        .where(eq(categories.id, id))
        .get();
    if (!existing) throw new NotFoundError("Category not found");
    if (existing.deletedAt) throw new ConflictError("Restore this category before editing it.");
    let canonicalPath: string | null | undefined;
    try {
        canonicalPath = patch.canonicalPath === undefined ? undefined : ownHandleCanonicalPath("category", existing.slug, patch.canonicalPath);
    } catch (error) {
        throw new ValidationError((error as Error).message, { field: "canonicalPath" });
    }
    const updated = await db
        .update(categories)
        .set(truthfulUpdatedAt(categories, {
            ...(patch.metaTitle !== undefined ? { metaTitle: patch.metaTitle?.trim() || null } : {}),
            ...(patch.metaDescription !== undefined ? { metaDescription: patch.metaDescription?.trim() || null } : {}),
            ...(canonicalPath !== undefined ? { canonicalPath } : {}),
            ...(patch.noIndex !== undefined ? { noIndex: patch.noIndex } : {}),
            ...(patch.excludeFromSitemap !== undefined ? { excludeFromSitemap: patch.excludeFromSitemap } : {}),
            revision: sql`${categories.revision} + 1`,
            updatedAt: sql`unixepoch()`,
        }))
        .where(and(eq(categories.id, id), eq(categories.revision, expectedRevision), isNull(categories.deletedAt)))
        .returning({ revision: categories.revision })
        .get();
    if (!updated) {
        await assertCategoryClaimsCurrent(db, [{ id, expectedRevision }], "active");
        throw new ConflictError("Category could not be updated. Reload and try again.");
    }
    return { revision: updated.revision };
}

/**
 * Updates a category. Throws if not found, or if slug is taken by another category.
 */
export async function updateCategory(
    db: Database,
    id: string,
    input: UpdateCategoryInput,
): Promise<{ revision: number; status: UpdateCategoryInput["status"] }> {
    const { html, searchText } = await sanitizeRichText({ description: input.description, content: input.content }, () => db
        .select({ description: sql<number | null>`length(${categories.description})`, content: sql<number | null>`length(${categories.content})` })
        .from(categories).where(eq(categories.id, id)).get().then((row) => row ?? {}));
    const data = { ...input, ...html };
    const existing = await db
        .select({
            id: categories.id,
            deletedAt: categories.deletedAt,
            revision: categories.revision,
            parentId: categories.parentId,
        })
        .from(categories)
        .where(eq(categories.id, id))
        .get();

    if (!existing) throw new NotFoundError("Category not found");
    if (existing.deletedAt) {
        throw new ConflictError("Restore this category before editing it.");
    }
    if (existing.revision !== data.expectedRevision) {
        await rethrowCategoryRevisionConflict(
            db,
            [{ id, expectedRevision: data.expectedRevision }],
            new Error(CATEGORY_REVISION_CONFLICT),
            "active",
        );
    }

    const slugConflict = await db
        .select({ id: categories.id })
        .from(categories)
        .where(and(eq(categories.slug, data.slug), ne(categories.id, id)))
        .get();

    if (slugConflict) {
        throw new ConflictError("A category with this slug already exists, including in trash.");
    }

    const claims = [{ id, expectedRevision: data.expectedRevision }];
    const lifecycleCondition = await unpublishLifecycleCondition(db, data.status, claims);
    const parentChanges = data.parentId !== undefined && data.parentId !== existing.parentId;
    if (parentChanges) await assertCategoryPlacement(db, id, data.parentId ?? null);
    const updateMediaGuard = noDeletingMediaReferences(`${data.content}\u0000${data.image?.url || ""}`);

    try {
        const updated = await db
            .update(categories)
            .set(truthfulUpdatedAt(categories, {
                name: data.name,
                description: data.description,
                descriptionSearchText: searchText.description,
                // The revision moves with the search text: the stale trigger keeps it.
                descriptionSearchRev: searchText.description === undefined ? undefined : sql`${categories.descriptionSearchRev} + 1`,
                content: data.content,
                slug: data.slug,
                imageUrl: data.image?.url || null,
                metaTitle: data.metaTitle,
                metaDescription: data.metaDescription,
                canonicalPath: data.canonicalPath ?? null,
                noIndex: data.noIndex ?? false,
                excludeFromSitemap: data.excludeFromSitemap ?? false,
                status: data.status,
                ...(parentChanges ? { parentId: data.parentId ?? null } : {}),
                ...(data.listingTemplate !== undefined ? { listingTemplate: data.listingTemplate } : {}),
                revision: sql`${categories.revision} + 1`,
                updatedAt: sql`unixepoch()`,
            }))
            .where(and(
                eq(categories.id, id),
                eq(categories.revision, data.expectedRevision),
                isNull(categories.deletedAt),
                lifecycleCondition,
                ...(updateMediaGuard ? [updateMediaGuard] : []),
            ))
        .returning({ revision: categories.revision })
        .get();
        if (!updated) {
            await assertCategoryClaimsCurrent(db, claims, "active");
            if (updateMediaGuard && await hasDeletingMediaReference(
                db,
                `${data.content}\u0000${data.image?.url || ""}`,
            )) {
                throw new ConflictError(MEDIA_REFERENCE_DELETING_MESSAGE);
            }
            await assertCategoriesNotUsedByActiveDynamicCollections(db, claims);
            throw new ConflictError("Category could not be updated. Reload and try again.");
        }
        return { revision: updated.revision, status: data.status };
    } catch (error) {
        if (isMediaReferenceDeletingGuardError(error)) {
            throw new ConflictError(MEDIA_REFERENCE_DELETING_MESSAGE);
        }
        if (isCategorySlugConstraintError(error)) {
            throw new ConflictError("A category with this slug already exists.");
        }
        rethrowCategoryTreeRefusal(error, id, data.parentId ?? null);
    }
}

export async function updateCategoryStatus(
    db: Database,
    id: string,
    data: UpdateCategoryStatusInput,
): Promise<{ revision: number; status: UpdateCategoryStatusInput["status"] }> {
    const category = await db
        .select({
            id: categories.id,
            revision: categories.revision,
            deletedAt: categories.deletedAt,
        })
        .from(categories)
        .where(eq(categories.id, id))
        .get();
    if (!category) throw new NotFoundError("Category not found");
    if (category.deletedAt) throw new ConflictError("Restore this category before changing its status.");
    const claims = [{ id, expectedRevision: data.expectedRevision }];
    const lifecycleCondition = await unpublishLifecycleCondition(db, data.status, claims);

    const updated = await db.update(categories)
        .set(truthfulUpdatedAt(categories, {
            status: data.status,
            revision: sql`${categories.revision} + 1`,
            updatedAt: sql`unixepoch()`,
        }))
        .where(and(
            eq(categories.id, id),
            eq(categories.revision, data.expectedRevision),
            isNull(categories.deletedAt),
            lifecycleCondition,
        ))
        .returning({ revision: categories.revision })
        .get();
    if (!updated) {
        await assertCategoryClaimsCurrent(db, claims, "active");
        await assertCategoriesNotUsedByActiveDynamicCollections(db, claims);
        throw new ConflictError("Category status could not be updated. Reload and try again.");
    }
    return { revision: updated.revision, status: data.status };
}

/**
 * Soft-deletes a category. Throws if products are still assigned to it.
 */
export async function deleteCategory(
    db: Database,
    id: string,
    expectedRevision: number,
): Promise<void> {
    await bulkDeleteCategories(db, [{ id, expectedRevision }], false);
}

/**
 * Bulk soft-delete or permanent-delete categories.
 * Permanent delete also cleans up collection configs.
 */
export async function bulkDeleteCategories(
    db: Database,
    revisionClaims: CategoryRevisionClaim[],
    permanent = false,
): Promise<void> {
    const claims = normalizeCategoryRevisionClaims(revisionClaims, CATEGORY_BATCH_LIMIT);
    const targetCategoryIds = new Set(claims.map((claim) => claim.id));
    const claimsJson = JSON.stringify(claims);

    throwCategoryDeleteProductUsage(await loadCategoryDeleteProductUsage(db, claims));
    throwCategoryChildBlockers(
        await loadCategoryChildBlockers(db, claimsJson, { liveOnly: !permanent }),
        permanent,
    );

    if (permanent) {
        const categoryStates = await db
            .select({ id: categories.id, deletedAt: categories.deletedAt })
            .from(categories)
            .where(categoryClaimIdsCondition(claims))
            .all();
        if (
            categoryStates.length !== claims.length ||
            categoryStates.some((category) => !category.deletedAt)
        ) {
            throw new ConflictError(
                "Only categories already in trash can be permanently deleted.",
            );
        }

        const affectedCollections = await db
            .select({
                id: collections.id,
                name: collections.name,
                config: collections.config,
                isActive: collections.isActive,
                deletedAt: collections.deletedAt,
            })
            .from(collections)
            .where(sql`
                CASE
                    WHEN NOT json_valid(${collections.config}) THEN 1
                    WHEN json_type(${collections.config}, '$.categoryIds') IS NOT NULL
                         AND json_type(${collections.config}, '$.categoryIds') <> 'array'
                    THEN 1
                    ELSE CASE WHEN EXISTS (
                        SELECT 1
                        FROM json_each(${collections.config}, '$.categoryIds') AS membership
                        INNER JOIN json_each(${JSON.stringify(claims)}) AS target
                            ON CAST(membership.value AS TEXT) = CAST(json_extract(target.value, '$.id') AS TEXT)
                    ) THEN 1 ELSE 0 END
                END = 1
            `)
            .all();

        const statements: SQLiteBatchItem[] = [
            buildCategoryRevisionGuard(db, claims, "trashed"),
            categoryDeleteUsageGuard(db, claims),
            buildBatchGuard(db, categoriesHaveNoChildrenOutsideCondition(claimsJson), "CATEGORY_DELETE_HAS_CHILDREN"),
            db.update(products)
                .set({
                    aggregateRevision: sql`${products.aggregateRevision} + 1`,
                    updatedAt: sql`unixepoch()`,
                })
                .where(and(
                    sql`${products.categoryId} IN (
                        SELECT CAST(json_extract(value, '$.id') AS TEXT)
                        FROM json_each(${JSON.stringify(claims)})
                    )`,
                    allCategoriesTrashedCondition(claims),
                )),
        ];
        for (const collection of affectedCollections) {
            let config: Record<string, unknown>;
            try {
                const parsed = JSON.parse(collection.config) as unknown;
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new Error("invalid collection config");
                }
                config = parsed as Record<string, unknown>;
            } catch {
                throw new ConflictError(
                    `Collection ${collection.id} has invalid configuration. Repair it before permanently deleting categories.`,
                );
            }
            if (config.categoryIds === undefined) continue;
            if (!Array.isArray(config.categoryIds)) {
                throw new ConflictError(
                    `Collection ${collection.id} has invalid category membership. Repair it before permanently deleting categories.`,
                );
            }
            if (config.categoryIds.some((categoryId) => typeof categoryId !== "string")) {
                throw new ConflictError(
                    `Collection ${collection.id} has invalid category membership. Repair it before permanently deleting categories.`,
                );
            }

            const membershipCategoryIds = config.categoryIds.filter(
                (categoryId): categoryId is string => typeof categoryId === "string",
            );
            const updated = membershipCategoryIds.filter(
                (categoryId) => !targetCategoryIds.has(categoryId),
            );
            if (updated.length === membershipCategoryIds.length) continue;
            if (
                collection.deletedAt == null &&
                collection.isActive &&
                config.source === "dynamic" &&
                updated.length === 0
            ) {
                throw new ValidationError(
                    `Category deletion would leave active collection “${collection.name}” without a source.`,
                    {
                        suggestion:
                            "Add another category to the collection or deactivate it before deleting this category permanently.",
                    },
                );
            }
            config.categoryIds = updated;
            statements.push(
                db
                    .update(collections)
                    .set({
                        config: JSON.stringify(config),
                        version: sql`${collections.version} + 1`,
                        updatedAt: sql`unixepoch()`,
                    })
                    .where(and(
                        eq(collections.id, collection.id),
                        allCategoriesTrashedCondition(claims),
                    )),
            );
        }

        // Deepest first: `parent_id` is ON DELETE RESTRICT, which SQLite checks
        // row by row, so a parent is deleted only after its claimed children.
        for (let depth = CATEGORY_TREE_MAX_DEPTH; depth >= 0; depth -= 1) {
            statements.push(
                db.delete(categories)
                    .where(and(
                        categoryClaimIdsCondition(claims),
                        eq(categories.depth, depth),
                        isNotNull(categories.deletedAt),
                        // Deeper claimed rows are already gone here, so
                        // "every claim is trashed" reads as "none is live".
                        noClaimedCategoryIsLiveCondition(claims),
                    ))
                    .returning({ id: categories.id }),
            );
        }
        try {
            const results = await safeBatch(db, statements as never) as unknown[][];
            const deletedRows = results.slice(-(CATEGORY_TREE_MAX_DEPTH + 1)).flat();
            if (deletedRows.length !== claims.length) {
                throw new ConflictError(
                    "Only categories already in trash can be permanently deleted.",
                );
            }
        } catch (error) {
            try {
                await rethrowCategoryRevisionConflict(db, claims, error, "trashed");
            } catch (translated) {
                if (translated !== error) throw translated;
            }
            if (isBatchGuardError(error, "CATEGORY_DELETE_HAS_CHILDREN")) {
                throwCategoryChildBlockers(await loadCategoryChildBlockers(db, claimsJson, { liveOnly: false }), true);
            }
            if (isBatchGuardError(error, "category_delete_in_use")) {
                throw new ValidationError(
                    "Cannot delete categories while active products are still assigned to them.",
                    {
                        suggestion:
                            "Move the products to another category or permanently delete them first.",
                    },
                );
            }
            throw error;
        }
    } else {
        await assertCategoriesNotUsedByActiveDynamicCollections(db, claims);
        const updated = await db
            .update(categories)
            .set(truthfulUpdatedAt(categories, {
                status: "draft",
                revision: sql`${categories.revision} + 1`,
                deletedAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
            }))
            .where(and(
                categoryClaimIdsCondition(claims),
                isNull(categories.deletedAt),
                categoryRevisionClaimsMatchCondition(claims, "active"),
                categoriesHaveNoActiveDynamicCollectionReferencesCondition(claims),
                categoriesHaveNoAssignedProductsCondition(claims),
                categoriesHaveNoLiveChildrenOutsideCondition(claimsJson),
            ))
            .returning({ id: categories.id })
            .all();
        if (updated.length !== claims.length) {
            const revisionSentinel = new Error(CATEGORY_REVISION_CONFLICT);
            try {
                await rethrowCategoryRevisionConflict(
                    db,
                    claims,
                    revisionSentinel,
                    "active",
                );
            } catch (translated) {
                if (translated !== revisionSentinel) throw translated;
            }
            await assertCategoriesNotUsedByActiveDynamicCollections(db, claims);
            throwCategoryDeleteProductUsage(await loadCategoryDeleteProductUsage(db, claims));
            throwCategoryChildBlockers(await loadCategoryChildBlockers(db, claimsJson, { liveOnly: true }), false);
            throw new ConflictError(
                "No categories were moved to trash. Reload the category list and try again.",
            );
        }
    }
}

/**
 * Restores soft-deleted categories.
 */
export async function restoreCategories(
    db: Database,
    revisionClaims: CategoryRevisionClaim[],
): Promise<void> {
    const claims = normalizeCategoryRevisionClaims(revisionClaims, CATEGORY_BATCH_LIMIT);
    const claimsJson = JSON.stringify(claims);
    throwCategoryTrashedParentBlockers(await loadCategoryTrashedParentBlockers(db, claimsJson));

    try {
        await safeBatch(db, [
            buildCategoryRevisionGuard(db, claims, "trashed"),
            buildBatchGuard(db, categoriesHaveRestorableParentsCondition(claimsJson), "CATEGORY_RESTORE_PARENT_TRASHED"),
            db
                .update(categories)
                .set(truthfulUpdatedAt(categories, {
                    status: "draft",
                    revision: sql`${categories.revision} + 1`,
                    deletedAt: null,
                    updatedAt: sql`unixepoch()`,
                }))
                .where(and(
                    categoryClaimIdsCondition(claims),
                    isNotNull(categories.deletedAt),
                )),
        ] as never);
    } catch (error) {
        try {
            await rethrowCategoryRevisionConflict(db, claims, error, "trashed");
        } catch (translated) {
            if (translated !== error) throw translated;
        }
        if (isBatchGuardError(error, "CATEGORY_RESTORE_PARENT_TRASHED")) {
            throwCategoryTrashedParentBlockers(await loadCategoryTrashedParentBlockers(db, claimsJson));
        }
        throw error;
    }
}

/**
 * Permanently deletes a single category.
 * Throws ConflictError if products still reference this category.
 */
export async function permanentlyDeleteCategory(
    db: Database,
    id: string,
    expectedRevision: number,
): Promise<void> {
    await bulkDeleteCategories(db, [{ id, expectedRevision }], true);
}
