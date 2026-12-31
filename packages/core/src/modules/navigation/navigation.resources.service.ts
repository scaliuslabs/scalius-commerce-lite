import { categories, collections, pages, productMedia, productOptionDefinitions, products } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import type { NavigationResourceType } from "@scalius/shared/navigation-target";
import { contentEntryPath, normalizeResourceCanonicalPath } from "@scalius/shared/seo-canonical";
import { and, asc, desc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { ValidationError } from "@scalius/core/errors";
import { searchMatch } from "../../search";
import { categoryAssignedProductCountProjection, publicCategoryConditions } from "../categories";
import { publicProductBaseConditions, publicProductSql } from "../products";

const DEFAULT_RESOURCE_PAGE_SIZE = 20;
const MAX_RESOURCE_PAGE_SIZE = 100;

export interface NavigationResourceCursor {
  name: string;
  id: string;
}

export interface NavigationResourceOption {
  id: string;
  name: string;
  type: NavigationResourceType;
  url: string;
  available: boolean;
  /** Set on pages: a blog post is an "article", the rest are "page". */
  contentType?: "page" | "article";
}

export interface NavigationResourcePage {
  items: NavigationResourceOption[];
  selected: NavigationResourceOption | null;
  nextCursor: NavigationResourceCursor | null;
}

export interface ListNavigationResourcesInput {
  type: NavigationResourceType;
  /** Of pages, only the blog's posts ("article") or only the rest ("page"). */
  contentType?: "page" | "article";
  query?: string;
  cursor?: NavigationResourceCursor;
  limit?: number;
  selectedId?: string;
  /**
   * The one a page is best shown with, first and alone: the category with subcategories, then the one with most products; of the newest
   * products the one with photos and options. Pages and collections keep their order by name.
   */
  best?: boolean;
}

function normalizeResourceLimit(value: number | undefined): number {
  if (value == null) return DEFAULT_RESOURCE_PAGE_SIZE;
  if (!Number.isInteger(value) || value < 1 || value > MAX_RESOURCE_PAGE_SIZE) {
    throw new ValidationError(
      `Navigation resource pages contain between 1 and ${MAX_RESOURCE_PAGE_SIZE} items.`,
    );
  }
  return value;
}

function afterResourceCursor(
  nameColumn: AnySQLiteColumn,
  idColumn: AnySQLiteColumn,
  cursor: NavigationResourceCursor | undefined,
): SQL | undefined {
  if (!cursor) return undefined;
  return or(
    gt(nameColumn, cursor.name),
    and(eq(nameColumn, cursor.name), gt(idColumn, cursor.id)),
  );
}

function pageFromRows(
  rows: NavigationResourceOption[],
  limit: number,
): Pick<NavigationResourcePage, "items" | "nextCursor"> {
  const items = rows.slice(0, limit);
  const last = rows.length > limit ? items.at(-1) : undefined;
  return {
    items,
    nextCursor: last ? { name: last.name, id: last.id } : null,
  };
}

/** A category with products and, from three subcategories on, the row or the pictures of them. */
const categoryShows = sql<number>`(
  CASE WHEN ${categoryAssignedProductCountProjection()} > 0
    AND (SELECT count(*) FROM ${categories} AS children WHERE children.parent_id = ${sql.raw('"categories"."id"')} AND children.status = 'published' AND children.deleted_at IS NULL) >= 3 THEN 1 ELSE 0 END
)`;

/** Products looked at for the best one: a shop may have a hundred thousand. */
const BEST_PRODUCT_CANDIDATES = 100;

/** What a product shows of its page: more than one photo, and an option to choose. */
const productShows = sql<number>`(
  CASE WHEN (SELECT count(*) FROM ${productMedia} WHERE ${productMedia.productId} = ${products.id}) > 1 THEN 1 ELSE 0 END
  + CASE WHEN EXISTS (SELECT 1 FROM ${productOptionDefinitions} WHERE ${productOptionDefinitions.productId} = ${products.id} AND ${productOptionDefinitions.deletedAt} IS NULL) THEN 1 ELSE 0 END
  + CASE WHEN EXISTS (SELECT 1 FROM ${productOptionDefinitions} WHERE ${productOptionDefinitions.productId} = ${products.id} AND ${productOptionDefinitions.deletedAt} IS NULL AND ${productOptionDefinitions.standardMapping} = 'color') THEN 1 ELSE 0 END
)`;

function pageRoute(row: {
  contentType: "page" | "article";
  slug: string;
  canonicalPath: string | null;
}): string {
  return normalizeResourceCanonicalPath(row.contentType, row.canonicalPath)
    ?? contentEntryPath(row.contentType, row.slug);
}

async function listReadyResources(
  db: Database,
  input: ListNavigationResourcesInput,
  limit: number,
): Promise<Pick<NavigationResourcePage, "items" | "nextCursor">> {
  const query = input.query?.trim().slice(0, 100) ?? "";
  const rowLimit = limit + 1;

  if (input.type === "category") {
    const rows = await db
      .select({
        id: categories.id,
        name: categories.name,
        slug: categories.slug,
        canonicalPath: categories.canonicalPath,
      })
      .from(categories)
      .where(and(
        ...publicCategoryConditions(),
        afterResourceCursor(categories.name, categories.id, input.cursor),
        query ? searchMatch(db, "categories", query) : undefined,
      ))
      .orderBy(...(input.best ? [desc(categoryShows), desc(categoryAssignedProductCountProjection())] : []), asc(categories.name), asc(categories.id))
      .limit(rowLimit);
    return pageFromRows(rows.map((row) => ({
      id: row.id,
      name: row.name,
      type: "category",
      url: normalizeResourceCanonicalPath("category", row.canonicalPath)
        ?? `/categories/${row.slug}`,
      available: true,
    })), limit);
  }

  if (input.type === "page") {
    const rows = await db
      .select({
        id: pages.id,
        name: pages.title,
        slug: pages.slug,
        contentType: pages.contentType,
        canonicalPath: pages.canonicalPath,
      })
      .from(pages)
      .where(and(
        isNull(pages.deletedAt),
        eq(pages.isPublished, true),
        input.contentType ? eq(pages.contentType, input.contentType) : undefined,
        afterResourceCursor(pages.title, pages.id, input.cursor),
        query ? searchMatch(db, "pages", query) : undefined,
      ))
      .orderBy(asc(pages.title), asc(pages.id))
      .limit(rowLimit);
    return pageFromRows(rows.map((row) => ({
      id: row.id,
      name: row.name,
      type: "page",
      url: pageRoute(row),
      available: true,
      contentType: row.contentType,
    })), limit);
  }

  if (input.type === "product") {
    const rows = await db
      .select({
        id: products.id,
        name: products.name,
        slug: products.slug,
        canonicalPath: products.canonicalPath,
      })
      .from(products)
      .where(and(
        ...publicProductBaseConditions(),
        input.best ? inArray(products.id, db.select({ id: products.id }).from(products).where(and(...publicProductBaseConditions())).orderBy(desc(products.createdAt)).limit(BEST_PRODUCT_CANDIDATES)) : undefined,
        afterResourceCursor(products.name, products.id, input.cursor),
        query ? searchMatch(db, "products", query) : undefined,
      ))
      .orderBy(...(input.best ? [desc(productShows)] : []), asc(products.name), asc(products.id))
      .limit(rowLimit);
    return pageFromRows(rows.map((row) => ({
      id: row.id,
      name: row.name,
      type: "product",
      url: normalizeResourceCanonicalPath("product", row.canonicalPath)
        ?? `/products/${row.slug}`,
      available: true,
    })), limit);
  }

  const rows = await db
    .select({
      id: collections.id,
      name: collections.name,
      canonicalPath: collections.canonicalPath,
    })
    .from(collections)
    .where(and(
      isNull(collections.deletedAt),
      eq(collections.isActive, true),
      afterResourceCursor(collections.name, collections.id, input.cursor),
      query
        ? sql`instr(lower(${collections.name}), lower(${query})) > 0`
        : undefined,
    ))
    .orderBy(asc(collections.name), asc(collections.id))
    .limit(rowLimit);
  return pageFromRows(rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: "collection",
    url: normalizeResourceCanonicalPath("collection", row.canonicalPath)
      ?? `/collections/${row.id}`,
    available: true,
  })), limit);
}

async function getNavigationResourceById(
  db: Database,
  type: NavigationResourceType,
  id: string,
): Promise<NavigationResourceOption | null> {
  if (type === "category") {
    const [row] = await db.select({
      id: categories.id,
      name: categories.name,
      slug: categories.slug,
      canonicalPath: categories.canonicalPath,
      status: categories.status,
      deletedAt: categories.deletedAt,
    }).from(categories).where(eq(categories.id, id)).limit(1);
    return row ? {
      id: row.id,
      name: row.name,
      type,
      url: normalizeResourceCanonicalPath("category", row.canonicalPath)
        ?? `/categories/${row.slug}`,
      available: !row.deletedAt && row.status === "published",
    } : null;
  }

  if (type === "page") {
    const [row] = await db.select({
      id: pages.id,
      name: pages.title,
      slug: pages.slug,
      contentType: pages.contentType,
      canonicalPath: pages.canonicalPath,
      isPublished: pages.isPublished,
      deletedAt: pages.deletedAt,
    }).from(pages).where(eq(pages.id, id)).limit(1);
    return row ? {
      id: row.id,
      name: row.name,
      type,
      url: pageRoute(row),
      available: !row.deletedAt && row.isPublished,
      contentType: row.contentType,
    } : null;
  }

  if (type === "product") {
    const [row] = await db.select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      canonicalPath: products.canonicalPath,
      isPublic: publicProductSql(),
    }).from(products).where(eq(products.id, id)).limit(1);
    return row ? {
      id: row.id,
      name: row.name,
      type,
      url: normalizeResourceCanonicalPath("product", row.canonicalPath)
        ?? `/products/${row.slug}`,
      available: Boolean(row.isPublic),
    } : null;
  }

  const [row] = await db.select({
    id: collections.id,
    name: collections.name,
    canonicalPath: collections.canonicalPath,
    isActive: collections.isActive,
    deletedAt: collections.deletedAt,
  }).from(collections).where(eq(collections.id, id)).limit(1);
  return row ? {
    id: row.id,
    name: row.name,
    type,
    url: normalizeResourceCanonicalPath("collection", row.canonicalPath)
      ?? `/collections/${row.id}`,
    available: !row.deletedAt && row.isActive,
  } : null;
}

export async function listNavigationResources(
  db: Database,
  input: ListNavigationResourcesInput,
): Promise<NavigationResourcePage> {
  const limit = input.best ? 1 : normalizeResourceLimit(input.limit);
  const page = await listReadyResources(db, input, limit);
  const selectedFromPage = input.selectedId
    ? page.items.find((item) => item.id === input.selectedId) ?? null
    : null;
  const selected = selectedFromPage ?? (
    input.selectedId
      ? await getNavigationResourceById(db, input.type, input.selectedId)
      : null
  );

  return { ...page, selected };
}
