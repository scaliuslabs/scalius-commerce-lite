// src/modules/navigation/navigation.service.ts
// All DB queries and business logic for the navigation domain.

import { collections } from "@scalius/database/schema";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { NotFoundError } from "@scalius/core/errors";
import { normalizeResourceCanonicalPath } from "@scalius/shared/seo-canonical";
import { deps } from "../../cache-deps";
import { getPublicCategoryById } from "../categories";
import { getStorefrontProducts, resolvePublicAttributeFilters } from "../catalog";
import { translateRows, translationColumns, type TranslationScope } from "../translations";
import type { ResolvedNavigationItem } from "@scalius/shared/navigation-target";

// ─────────────────────────────────────────
// Types
// ─────────────────────────────────────────

export type NavigationItem = ResolvedNavigationItem;

export interface NavigationPreviewProductCountInput {
    categoryId: string;
    search?: string;
    minPrice?: number;
    maxPrice?: number;
    freeDelivery?: "true" | "false";
    hasDiscount?: "true" | "false";
    attributeFilters?: { slug: string; value: string }[];
}

// ─────────────────────────────────────────
// Admin Queries
// ─────────────────────────────────────────

export async function getNavigationPreviewProductCount(
    db: Database,
    input: NavigationPreviewProductCountInput,
) {
    const category = await getPublicCategoryById(db, input.categoryId);
    if (!category) {
        throw new NotFoundError("Category not found");
    }

    // The preview filters as the storefront link would: slug=value pairs
    // resolved to typed facet filters.
    const filterValues: Record<string, string[]> = {};
    for (const filter of input.attributeFilters ?? []) {
        (filterValues[filter.slug] ??= []).push(filter.value);
    }
    const attributeFilters = await resolvePublicAttributeFilters(db, filterValues, []);
    const result = await getStorefrontProducts(db, {
        category: input.categoryId,
        search: input.search,
        minPrice: input.minPrice,
        maxPrice: input.maxPrice,
        freeDelivery: input.freeDelivery,
        hasDiscount: input.hasDiscount,
        page: 1,
        limit: 1,
        sort: "newest",
        attributeFilters,
    });

    // The listing counts to the store's cap: past it `count` is a lower bound.
    return { count: result.pagination.total, countIsCapped: result.pagination.totalIsCapped };
}

// ─────────────────────────────────────────
// The header before the store has a menu
// ─────────────────────────────────────────

/** Collections a header without a menu links to: one row of links. */
export const DEFAULT_HEADER_COLLECTIONS = 8;

/**
 * The header's links while the store has neither a header menu nor a
 * category to list: its active collections, in their own order. Read only by
 * such a store (`getLayoutData`), so a buyer always has a way to the products.
 */
export function planDefaultHeaderCollections(db: Database, translation: TranslationScope | null = null) {
    // Which collections there are, and in what order, is the answer.
    deps.table("collections");
    const statement = db.select({
        id: collections.id,
        name: collections.name,
        canonicalPath: collections.canonicalPath,
        ...translationColumns(translation, "collection", collections.id, { slug: false }),
    }).from(collections)
        .where(and(eq(collections.isActive, true), isNull(collections.deletedAt)))
        .orderBy(collections.sortOrder, collections.id)
        .limit(DEFAULT_HEADER_COLLECTIONS);
    return {
        statement,
        items: (rows: unknown) => translateRows(translation, "collection", rows as Awaited<typeof statement>, { name: "name" }).map((row) => ({
            id: `collection_${row.id}`,
            title: row.name,
            href: normalizeResourceCanonicalPath("collection", row.canonicalPath) ?? `/collections/${row.id}`,
        })),
    };
}
