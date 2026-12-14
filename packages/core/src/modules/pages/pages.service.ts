// src/modules/pages/pages.service.ts
// All DB queries and business logic for the CMS pages domain.

import { pages } from "@scalius/database/schema";
import { BULK_MATCHING_SLICE, matchingSliceCondition, nextMatchingCursor } from "../../utils/bulk-matching";
import { sanitizeRichText } from "../../utils/rich-text";
import {
  sql,
  asc,
  desc,
  isNull,
  isNotNull,
  and,
  or,
  lte,
  gt,
  eq,
  ne,
  getTableColumns,
  type SQL,
} from "drizzle-orm";
import { searchMatch } from "../../search";
import { insertWithDerivedHandle } from "../../utils/derived-handle";
import { nanoid } from "nanoid";
import { buildBatchGuard, safeBatch, type Database } from "@scalius/database/client";
import {
  NotFoundError,
  ConflictError,
  ForbiddenError,
  ValidationError,
} from "@scalius/core/errors";
import { sanitizeHtml } from "@scalius/shared/html-sanitize";
import { unixToDate } from "@scalius/shared/timestamps";
import {
  presentStorefrontCustomFields,
  selectStorefrontCustomFieldRows,
  type StorefrontCustomFieldRow,
} from "../custom-fields";
import {
  createPageSchema,
  updatePageSchema,
  contentEntryPath,
  isValidContentEntryPath,
  PAGE_BATCH_LIMIT,
  type ContentEntryType,
  type CreatePageInput,
  type PageRevisionClaim,
  type UpdatePageInput,
} from "./pages.validation";
import {
  buildPageRevisionGuard,
  normalizePageRevisionClaims,
  pageClaimIdsCondition,
  rethrowPageRevisionConflict,
  PageRevisionConflictError,
  PageStateConflictError,
} from "./pages.revision";
import {
  hasDeletingMediaReference,
  isMediaReferenceDeletingGuardError,
  MEDIA_REFERENCE_DELETING_MESSAGE,
  noDeletingMediaReferences,
} from "../media-references";
import { deps } from "../../cache-deps";
import {
  localizedSlugSql,
  localizedSlugsSql,
  parseLocalizedSlugs,
  translateRow,
  translateRows,
  translationColumns,
  type TranslationScope,
} from "../translations";

/** A page's or an article's translated text (MARKETS-DESIGN D9). */
const PAGE_FIELDS = { title: "title", content: "content", excerpt: "excerpt", metaTitle: "metaTitle", metaDescription: "metaDescription" } as const;

/**
 * The page or article a handle names: its source handle first, else a
 * localized handle (the page's language first, else any), so a buyer who
 * switched language on a localized URL still reaches it. A page and an
 * article may share a handle (/foo and /blog/foo), so both lookups stay
 * inside the content type.
 */
function pageIdBySlug(slug: string, translation: TranslationScope | null, contentType: ContentEntryType): SQL {
  return sql`${pages.id} = coalesce(
    (SELECT source_page.id FROM ${pages} AS source_page WHERE source_page.content_type = ${contentType} AND source_page.slug = ${slug}),
    (SELECT page_handle.resource_id FROM localized_slugs AS page_handle
     JOIN ${pages} AS handle_page ON handle_page.id = page_handle.resource_id
     WHERE page_handle.resource_type = 'page' AND page_handle.slug = ${slug} AND handle_page.content_type = ${contentType}
     ORDER BY page_handle.locale = ${sql.raw(`'${translation?.locale ?? ""}'`)} DESC, page_handle.locale LIMIT 1)
  )`;
}

/**
 * A page as every read returns it: each column but the content's search text
 * and its revision, which only the search index reads.
 */
const { contentSearchText: _contentSearchText, contentSearchRev: _contentSearchRev, ...pageReadColumns } = getTableColumns(pages);
export const PAGE_READ_COLUMNS = pageReadColumns;

/** The fold columns of a public page read: its handles in every language and, at a presence, its translation. */
function publicPageColumns(translation: TranslationScope | null) {
  return {
    ...PAGE_READ_COLUMNS,
    localizedSlugs: localizedSlugsSql("page", pages.id),
    ...translationColumns(translation, "page", pages.id),
  };
}

/** A page row in the presence's language, with its handles by language when it has any. */
function presentTranslatedPage<T extends { id: string; slug: string; localizedSlugs?: string | null; trRows?: string | null; trSlug?: string | null }>(
  translation: TranslationScope | null,
  row: T,
) {
  const { localizedSlugs: localizedSlugsText, ...page } = translateRow(translation, "page", row, PAGE_FIELDS)!;
  deps.resourceHandles(translation !== null, "page", page.id);
  const alternateSlugs = parseLocalizedSlugs(localizedSlugsText);
  return Object.keys(alternateSlugs).length > 0 ? { ...page, localizedSlugs: alternateSlugs, sourceSlug: row.slug } : page;
}
import { truthfulUpdatedAt } from "../../utils/truthful-updated-at";
import { sitemapPageBounds, sitemapPagination, type SitemapPageOptions } from "@scalius/shared/sitemap-pagination";

export {
  createPageSchema,
  updatePageSchema,
  type CreatePageInput,
  type UpdatePageInput,
};

export interface PageLifecycleAuthority {
  canPublish?: boolean;
  /**
   * Page slugs the storefront reserves at request time, such as the first
   * segment of a dashboard served below the storefront host
   * (`https://shop.example.com/dashboard` reserves `dashboard`). Static
   * reservations stay in `@scalius/shared/seo-canonical`.
   */
  reservedSlugs?: ReadonlySet<string>;
}

function assertSlugNotReservedByDashboard(
  contentType: ContentEntryType,
  slug: string,
  authority: PageLifecycleAuthority,
): void {
  if (contentType !== "page" || !authority.reservedSlugs?.has(slug.toLowerCase())) return;
  throw new ValidationError(
    "This slug is reserved for the dashboard on this host. Choose another page URL.",
  );
}

export type AdminPageStatus = "draft" | "scheduled" | "published";

export function adminPageStatusCondition(
  status?: AdminPageStatus,
): SQL | undefined {
  if (status === "draft") return eq(pages.isPublished, false);
  if (status === "scheduled") {
    return and(
      eq(pages.isPublished, true),
      gt(pages.publishedAt, sql`unixepoch()`),
    ) as SQL;
  }
  if (status === "published") {
    return and(
      eq(pages.isPublished, true),
      or(isNull(pages.publishedAt), lte(pages.publishedAt, sql`unixepoch()`)),
    ) as SQL;
  }
  return undefined;
}

function assertPageLifecycleAuthority(
  requestedPublished: boolean,
  currentPublished: boolean,
  authority: PageLifecycleAuthority,
) {
  if (
    requestedPublished !== currentPublished &&
    authority.canPublish !== true
  ) {
    throw new ForbiddenError(
      "Publishing or unpublishing pages requires pages.publish permission.",
    );
  }
}

function pagePublicationTimestamp(
  value: Date | string | number | null | undefined,
) {
  return unixToDate(value)?.getTime() ?? null;
}

function assertPageScheduleAuthority(
  requestedPublishedAt: Date | string | null | undefined,
  currentPublishedAt: Date | string | number | null | undefined,
  authority: PageLifecycleAuthority,
) {
  if (
    pagePublicationTimestamp(requestedPublishedAt) !==
      pagePublicationTimestamp(currentPublishedAt) &&
    authority.canPublish !== true
  ) {
    throw new ForbiddenError(
      "Scheduling page publication requires pages.publish permission.",
    );
  }
}

export function publicPageVisibilityCondition(
  contentType?: ContentEntryType,
): SQL {
  return and(
    isNull(pages.deletedAt),
    contentType ? eq(pages.contentType, contentType) : undefined,
    eq(pages.isPublished, true),
    or(isNull(pages.publishedAt), lte(pages.publishedAt, sql`unixepoch()`)),
  ) as SQL;
}

/** An error's message and its causes' (a driver error arrives wrapped in the query error). */
function errorChainText(error: unknown, depth = 0): string {
  if (!(error instanceof Error) || depth > 4) return String(error ?? "");
  return `${error.message} ${errorChainText((error as { cause?: unknown }).cause, depth + 1)}`;
}

/**
 * The slug's unique index (per content type, trash included) refused the
 * write, or a localized handle of the same type holds it (LOCALIZED_SLUG_TAKEN).
 */
function isPageSlugConstraintError(error: unknown): boolean {
  return /pages_content_type_slug_idx|UNIQUE constraint failed: pages\.content_type, pages\.slug|LOCALIZED_SLUG_TAKEN/i.test(errorChainText(error));
}

/** The slug is taken by another row of the same content type, live or in trash. */
function pageSlugTaken(contentType: ContentEntryType): ConflictError {
  return new ConflictError(
    `${contentType === "article" ? "An article" : "A page"} with this slug already exists, including in trash.`,
  );
}

// ─────────────────────────────────────────
// Queries
// ─────────────────────────────────────────

/** The pages and blog posts list's filters, shared by the list and its "all matching" bulk actions. */
export interface PageListFilter {
  search?: string;
  showTrashed?: boolean;
  status?: AdminPageStatus;
  contentType?: ContentEntryType;
}

/** The list's WHERE conditions: the same rows for the list and for an "all matching" bulk action. */
export function pageListConditions(db: Database, filter: PageListFilter): (SQL | undefined)[] {
  const { search = "", showTrashed = false, status, contentType = "page" } = filter;
  const conditions: (SQL | undefined)[] = [];
  conditions.push(eq(pages.contentType, contentType));
  if (search) {
    const cond = searchMatch(db, "pages", search);
    if (cond) conditions.push(cond);
  }
  if (showTrashed) {
    conditions.push(isNotNull(pages.deletedAt));
  } else {
    conditions.push(isNull(pages.deletedAt));
    conditions.push(adminPageStatusCondition(status));
  }
  return conditions;
}

/**
 * One slice of an "all matching" bulk action (`utils/bulk-matching.ts`): the
 * next `limit` pages the filter matches after `cursor`, in id order, with the
 * revision each write claims.
 */
export async function listMatchingPageClaims(
  db: Database,
  filter: PageListFilter,
  cursor: string | undefined,
  limit: number = BULK_MATCHING_SLICE,
): Promise<{ claims: PageRevisionClaim[]; next: string | null }> {
  const after = matchingSliceCondition(pages.id, cursor);
  const rows = await db
    .select({ id: pages.id, revision: pages.revision })
    .from(pages)
    .where(and(...pageListConditions(db, filter), ...(after ? [after] : [])))
    .orderBy(asc(pages.id))
    .limit(limit);
  return {
    claims: rows.map((row) => ({ id: row.id, expectedRevision: row.revision })),
    next: nextMatchingCursor(rows, limit),
  };
}

export async function listPages(
  db: Database,
  options: {
    page?: number;
    limit?: number;
    search?: string;
    showTrashed?: boolean;
    status?: AdminPageStatus;
    contentType?: ContentEntryType;
    sort?: "title" | "createdAt" | "updatedAt";
    order?: "asc" | "desc";
  } = {},
) {
  const {
    page = 1,
    limit = 10,
    search = "",
    showTrashed = false,
    status,
    contentType = "page",
    sort = "updatedAt",
    order = "desc",
  } = options;

  const conditions = pageListConditions(db, { search, showTrashed, status, contentType });

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const offset = (page - 1) * limit;

  const total =
    (
      await db
        .select({ count: sql<number>`count(*)` })
        .from(pages)
        .where(whereClause)
        .get()
    )?.count || 0;

  const sortField = (() => {
    switch (sort) {
      case "title":
        return pages.title;
      case "createdAt":
        return pages.createdAt;
      default:
        return pages.updatedAt;
    }
  })();

  const results = await db
    .select(PAGE_READ_COLUMNS)
    .from(pages)
    .where(whereClause)
    .orderBy(order === "asc" ? asc(sortField) : desc(sortField))
    .limit(limit)
    .offset(offset);

  return {
    pages: results,
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

export async function getPageById(
  db: Database,
  id: string,
  contentType?: ContentEntryType,
) {
  return (
    db
      .select(PAGE_READ_COLUMNS)
      .from(pages)
      .where(
        and(
          eq(pages.id, id),
          contentType ? eq(pages.contentType, contentType) : undefined,
          isNull(pages.deletedAt),
        ),
      )
      .get() ?? null
  );
}

export async function getPageBySlug(
  db: Database,
  slug: string,
  contentType: ContentEntryType = "page",
) {
  return (
    db
      .select(PAGE_READ_COLUMNS)
      .from(pages)
      .where(
        and(
          eq(pages.slug, slug),
          eq(pages.contentType, contentType),
          isNull(pages.deletedAt),
        ),
      )
      .get() ?? null
  );
}

// ─────────────────────────────────────────
// Public Queries
// ─────────────────────────────────────────

/** WIRE: api-app should call this from routes/pages.ts (getPageByIdRoute handler)
 *  replacing the inline 14-column SELECT at lines 140-167.
 *  Swap: `const page = await getPublicPageById(db, id);`
 *  then `if (!page) throw new NotFoundError("Page not found");` + `return ok(c, { page });`
 *  This also eliminates unused imports: pages, isNull, eq, and, SQL from drizzle-orm. */
/** A public page and its storefront-visible custom fields, in one round trip. */
async function readPublicPage(db: Database, where: SQL, translation: TranslationScope | null = null) {
  const [rows, customFieldRows] = await db.batch([
    db.select(publicPageColumns(translation)).from(pages).where(where).limit(1),
    selectStorefrontCustomFieldRows(db, "page", sql`(SELECT ${pages.id} FROM ${pages} WHERE ${where} LIMIT 1)`),
  ]);
  const read = rows[0];
  const page = read ? presentTranslatedPage(translation, read) : null;
  return page ? { page, customFields: presentStorefrontCustomFields(customFieldRows as StorefrontCustomFieldRow[]) } : null;
}

function toPublicPageWithFields(read: NonNullable<Awaited<ReturnType<typeof readPublicPage>>>) {
  return { ...toPublicPage(read.page), customFields: read.customFields };
}

export async function getPublicPageById(db: Database, id: string, translation: TranslationScope | null = null) {
  const read = await readPublicPage(db, and(eq(pages.id, id), publicPageVisibilityCondition("page"))!, translation);

  // A page's id never moves to another row: its own key covers every answer.
  deps.page(id);
  if (!read) await declareNextPagePublication(db, and(eq(pages.id, id), eq(pages.contentType, "page")));
  return read ? toPublicPageWithFields(read) : null;
}

export async function getPublicPageBySlug(db: Database, slug: string, translation: TranslationScope | null = null) {
  const read = await readPublicPage(db, and(pageIdBySlug(slug, translation, "page"), publicPageVisibilityCondition("page"))!, translation);
  const page = read?.page ?? null;

  if (page) {
    // Slugs are unique per content type: another page can take this one only
    // after this row's slug, status or existence changes, which advances its own key.
    deps.page(page.id);
    // Found by a localized handle: another page can take that handle in the page's language.
    if ("sourceSlug" in page && page.sourceSlug !== slug) deps.localizedSlugSpace("page");
  } else {
    // Any page may be renamed to, created with or scheduled into this slug,
    // or a localized handle may name one.
    deps.anyPage();
    deps.localizedSlugSpace("page");
    await declareNextPagePublication(db, and(eq(pages.slug, slug), eq(pages.contentType, "page")));
  }
  return read ? toPublicPageWithFields(read) : null;
}

export async function getPublicPages(
  db: Database,
  options: {
    page?: number;
    limit?: number;
    sort?: "title" | "createdAt" | "-title" | "-createdAt";
    translation?: TranslationScope | null;
  } = {},
) {
  const { page = 1, limit = 10, sort = "title" } = options;
  const translation = options.translation ?? null;

  const whereClause = publicPageVisibilityCondition("page");
  const sortField = sort.startsWith("-") ? sort.substring(1) : sort;
  const sortDirection = sort.startsWith("-") ? "desc" : "asc";
  const orderCol = sortField === "title" ? pages.title : pages.createdAt;
  const orderBy = sortDirection === "asc" ? asc(orderCol) : desc(orderCol);

  const { total, results } = await readPublicPageList(
    db,
    whereClause,
    db
      .select({ ...PAGE_READ_COLUMNS, ...translationColumns(translation, "page", pages.id) })
      .from(pages)
      .where(whereClause)
      .orderBy(orderBy)
      .limit(limit)
      .offset((page - 1) * limit),
    eq(pages.contentType, "page"),
  );
  return {
    pages: translateRows(translation, "page", results, PAGE_FIELDS).map(toPublicPage),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

/**
 * A public list in one round trip: its total, its rows and, inside a
 * dependency scope, the next scheduled publication among `publication`.
 */
async function readPublicPageList<R>(
  db: Database,
  where: SQL | undefined,
  rows: PromiseLike<R[]>,
  publication: SQL | undefined,
): Promise<{ total: number; results: R[] }> {
  deps.anyPage();
  const next = deps.active() ? selectNextPagePublication(db, publication) : null;
  const [countRows, results, nextRows] = (await db.batch([
    db.select({ count: sql<number>`count(*)` }).from(pages).where(where),
    rows,
    ...(next ? [next] : []),
  ] as never)) as unknown as [Array<{ count: number }>, R[], Array<{ next: number | null }>?];
  if (nextRows) declareNextPublicationRow(nextRows[0]);
  return { total: Number(countRows[0]?.count ?? 0), results };
}

/**
 * Public pages and articles omit the editor revision. `updatedAt` stays for
 * sitemap lastmod and article dateModified; truthfulUpdatedAt leaves no-op
 * saves unchanged, and the registry's lastmod rule covers real changes.
 */
function toPublicPage<T extends { revision: number; content?: string | null }>(row: T): Omit<T, "revision"> {
  const { revision: _revision, ...page } = row;
  // Rows written before sanitize-on-write may still hold raw HTML, and API readers (apps, agents,
  // headless themes) do not all render through the storefront's sanitizer: clean on the way out
  // until a one-time backfill has rewritten every stored page.
  return typeof page.content === "string" ? { ...page, content: sanitizeHtml(page.content) } : page;
}

/**
 * Public visibility switches on at `published_at` without a row change
 * (publicPageVisibilityCondition). Inside a dependency scope the next such
 * switch among the rows `where` selects bounds the entry (`deps.validUntil`).
 * Outside a scope nothing is read.
 */
function selectNextPagePublication(db: Database, where: SQL | undefined) {
  return db
    .select({ next: sql<number | null>`min(${pages.publishedAt})` })
    .from(pages)
    .where(and(
      where,
      isNull(pages.deletedAt),
      eq(pages.isPublished, true),
      sql`${pages.publishedAt} > unixepoch()`,
    ));
}

function declareNextPublicationRow(row: { next: number | null } | undefined): void {
  const next = Number(row?.next);
  if (row?.next != null && Number.isFinite(next)) deps.validUntil(next * 1000);
}

async function declareNextPagePublication(db: Database, where: SQL | undefined): Promise<void> {
  if (!deps.active()) return;
  declareNextPublicationRow(await selectNextPagePublication(db, where).get());
}

/**
 * What a read of these pages by id depends on, as statements for the
 * caller's batch: each page's own key now and, inside a dependency scope,
 * the statement whose result `declare` turns into the next scheduled
 * publication among them.
 */
export function planPublicPagesByIdDeclaration(db: Database, ids: readonly string[]) {
  deps.pages(ids);
  const statement = ids.length > 0 && deps.active()
    ? selectNextPagePublication(
      db,
      sql`${pages.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`,
    )
    : null;
  return {
    statements: statement ? [statement] : [],
    declare(results: readonly unknown[], offset: number): void {
      if (statement) declareNextPublicationRow((results[offset] as Array<{ next: number | null }>)[0]);
    },
  };
}

export async function getPublicArticleBySlug(db: Database, slug: string, translation: TranslationScope | null = null) {
  const read =
    (await db
      .select(publicPageColumns(translation))
      .from(pages)
      .where(
        and(pageIdBySlug(slug, translation, "article"), publicPageVisibilityCondition("article")),
      )
      .get()) ?? null;
  const article = read ? presentTranslatedPage(translation, read) : null;

  if (article) {
    deps.page(article.id);
    if (read!.slug !== slug) deps.localizedSlugSpace("page");
  } else {
    deps.anyPage();
    deps.localizedSlugSpace("page");
    await declareNextPagePublication(db, and(eq(pages.slug, slug), eq(pages.contentType, "article")));
  }
  return article ? toPublicPage(article) : null;
}

export async function getPublicArticles(
  db: Database,
  options: {
    page?: number;
    limit?: number;
    tag?: string;
    translation?: TranslationScope | null;
  } = {},
) {
  const { page = 1, limit = 12, tag } = options;
  const translation = options.translation ?? null;
  const normalizedTag = tag?.trim().toLocaleLowerCase("en-US") || null;
  const tagCondition = normalizedTag
    ? sql`EXISTS (
            SELECT 1
            FROM json_each(${pages.tags}) AS article_tag
            WHERE lower(trim(CAST(article_tag.value AS TEXT))) = ${normalizedTag}
        )`
    : undefined;
  const whereClause = and(
    publicPageVisibilityCondition("article"),
    tagCondition,
  );
  const { total, results } = await readPublicPageList(
    db,
    whereClause,
    db
      .select({ ...PAGE_READ_COLUMNS, ...translationColumns(translation, "page", pages.id) })
      .from(pages)
      .where(whereClause)
      .orderBy(desc(pages.publishedAt), desc(pages.createdAt), desc(pages.id))
      .limit(limit)
      .offset((page - 1) * limit),
    and(eq(pages.contentType, "article"), tagCondition),
  );
  return {
    articles: translateRows(translation, "page", results, PAGE_FIELDS).map(toPublicPage),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

/**
 * CMS page or blog article URLs for XML discovery: public, not `noIndex` and
 * not `excludeFromSitemap`, filtered before the limit, oldest first with the
 * id as tie-breaker, at most one sitemap document (`SITEMAP_PAGE_SIZE`) a
 * read, with the complete filtered count so the index lists every document.
 * `updatedAt` is the row's own last change; an article also gives its
 * publication time for lastmod.
 */
export async function getPublicContentSitemapEntries(
  db: Database,
  contentType: ContentEntryType,
  params: SitemapPageOptions = {},
  /** A presence's sitemap names each page at its handle in the presence's language. */
  translation: TranslationScope | null = null,
) {
  const { page, limit, offset } = sitemapPageBounds(params);
  const conditions = and(
    publicPageVisibilityCondition(contentType),
    eq(pages.noIndex, false),
    eq(pages.excludeFromSitemap, false),
  );
  const { total, results: rows } = await readPublicPageList(
    db,
    conditions,
    db
      .select({
        slug: pages.slug,
        ...(translation ? { trSlug: localizedSlugSql(translation, "page", pages.id) } : {}),
        canonicalPath: pages.canonicalPath,
        updatedAt: sql<number | null>`CAST(${pages.updatedAt} AS INTEGER)`,
        publishedAt: sql<number | null>`CAST(${pages.publishedAt} AS INTEGER)`,
      })
      .from(pages)
      .where(conditions)
      .orderBy(asc(pages.createdAt), asc(pages.id))
      .limit(limit)
      .offset(offset),
    eq(pages.contentType, contentType),
  );
  if (translation) deps.localizedSlugs("page", translation.locale);
  const iso = (seconds: number | null) => (seconds === null ? null : unixToDate(Number(seconds))?.toISOString() ?? null);
  return {
    pagination: sitemapPagination(page, limit, total),
    entries: rows.map((row) => ({
      slug: (row as { trSlug?: string | null }).trSlug || row.slug,
      canonicalPath: row.canonicalPath,
      updatedAt: iso(row.updatedAt),
      publishedAt: iso(row.publishedAt),
    })),
  };
}

// ─────────────────────────────────────────
// Mutations
// ─────────────────────────────────────────

export async function createPage(
  db: Database,
  data: CreatePageInput,
  authority: PageLifecycleAuthority = {},
): Promise<{ id: string; revision: number }> {
  assertPageLifecycleAuthority(data.isPublished, false, authority);
  assertPageScheduleAuthority(data.publishedAt, null, authority);
  if (data.slug) {
    assertSlugNotReservedByDashboard(data.contentType, data.slug, authority);
    const existing = await db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.contentType, data.contentType), eq(pages.slug, data.slug)))
      .get();

    if (existing) throw pageSlugTaken(data.contentType);
  }

  const publishedAt = data.isPublished
    ? (data.publishedAt ?? new Date())
    : null;

  const pageId = `${data.contentType === "article" ? "article" : "page"}_${nanoid()}`;
  const content = await sanitizeRichText({ content: data.content });
  const serializedContent = content.html.content ?? "";
  const serializedFeaturedImage = data.featuredImage ?? null;
  const mediaGuard = noDeletingMediaReferences(`${serializedContent}\u0000${JSON.stringify(serializedFeaturedImage)}`);
  const insertWithSlug = async (slug: string) => {
    const insert = db.insert(pages).values({
        id: pageId,
        contentType: data.contentType,
        title: data.title,
        content: serializedContent,
        // Search reads this, not the markup (sanitizeRichText).
        contentSearchText: content.searchText.content ?? "",
        excerpt: data.contentType === "article" ? data.excerpt || null : null,
        author: data.contentType === "article" ? data.author || null : null,
        tags: data.contentType === "article" ? data.tags : [],
        slug,
        metaTitle: data.metaTitle || null,
        metaDescription: data.metaDescription || null,
        canonicalPath: data.canonicalPath ?? null,
        noIndex: data.noIndex ?? false,
        excludeFromSitemap: data.excludeFromSitemap ?? false,
        isPublished: data.isPublished,
        publishedAt,
        sortOrder: 0,
        hideHeader: data.hideHeader,
        hideFooter: data.hideFooter,
        hideTitle: data.hideTitle,
        featuredImage: serializedFeaturedImage,
        revision: 1,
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
        {
          db,
          table: pages,
          column: pages.slug,
          scope: eq(pages.contentType, data.contentType),
          isReserved: (slug) =>
            !isValidContentEntryPath(data.contentType, contentEntryPath(data.contentType, slug)) ||
            (data.contentType === "page" && Boolean(authority.reservedSlugs?.has(slug))),
          isHandleConflict: isPageSlugConstraintError,
        },
        data.title,
        data.contentType === "article" ? "post" : "page",
        insertWithSlug,
      );
    }
  } catch (error) {
    if (isMediaReferenceDeletingGuardError(error)) {
      throw new ConflictError(MEDIA_REFERENCE_DELETING_MESSAGE);
    }
    if (isPageSlugConstraintError(error)) throw pageSlugTaken(data.contentType);
    throw error;
  }

  return { id: pageId, revision: 1 };
}

export async function updatePage(
  db: Database,
  id: string,
  data: UpdatePageInput,
  authority: PageLifecycleAuthority = {},
): Promise<{ revision: number }> {
  const existing =
    (await db.select().from(pages).where(eq(pages.id, id)).get()) ?? null;
  if (!existing) throw new NotFoundError("Page not found");
  if (existing.deletedAt) {
    throw new ConflictError("Restore this page before editing it.");
  }

  const claims = [{ id, expectedRevision: data.expectedRevision }];
  if (existing.revision !== data.expectedRevision) {
    await rethrowPageRevisionConflict(
      db,
      claims,
      new Error("page_revision_conflict"),
      "active",
    );
  }

  if (data.isPublished !== undefined) {
    assertPageLifecycleAuthority(
      data.isPublished,
      existing.isPublished,
      authority,
    );
  }
  if (data.publishedAt !== undefined) {
    assertPageScheduleAuthority(
      data.publishedAt,
      existing.publishedAt,
      authority,
    );
  }

  if (data.slug && data.slug !== existing.slug) {
    const slugConflict = await db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.contentType, existing.contentType), eq(pages.slug, data.slug), ne(pages.id, id)))
      .get();
    if (slugConflict) throw pageSlugTaken(existing.contentType);
  }

  // A saved page keeps its address when a route later claims it: only a new or
  // changed slug is checked, so the page stays editable.
  const slugChanges = data.slug !== undefined && data.slug !== existing.slug;
  const nextSlug = data.slug ?? existing.slug;
  if (slugChanges) {
    assertSlugNotReservedByDashboard(existing.contentType, nextSlug, authority);
  }
  if (
    slugChanges &&
    !isValidContentEntryPath(
      existing.contentType,
      contentEntryPath(existing.contentType, nextSlug),
    )
  ) {
    throw new ValidationError(
      existing.contentType === "article"
        ? "Choose a valid article URL."
        : "This slug is reserved by the storefront. Choose another page URL.",
    );
  }
  if (
    data.canonicalPath !== undefined &&
    data.canonicalPath !== null &&
    data.canonicalPath !== existing.canonicalPath &&
    !isValidContentEntryPath(existing.contentType, data.canonicalPath)
  ) {
    throw new ValidationError(
      existing.contentType === "article"
        ? "Canonical path must be an article route such as /blog/running-shoe-guide."
        : "Canonical path must be a single page route such as /returns.",
    );
  }
  if (
    existing.contentType === "page" &&
    (data.excerpt !== undefined ||
      data.author !== undefined ||
      data.tags !== undefined)
  ) {
    throw new ValidationError("Static pages cannot contain article metadata.");
  }

  const { expectedRevision: _, ...updateData } = data;
  const content = updateData.content === undefined
    ? undefined
    : await sanitizeRichText({ content: updateData.content }, () => ({ content: existing.content.length }));
  if (content) updateData.content = content.html.content ?? "";
  if (updateData.excerpt !== undefined) updateData.excerpt ||= null;
  if (updateData.author !== undefined) updateData.author ||= null;

  const nextPublished = data.isPublished ?? existing.isPublished;
  const nextPublishedAt = nextPublished
    ? data.publishedAt !== undefined
      ? (data.publishedAt ?? new Date())
      : existing.isPublished
        ? existing.publishedAt
        : new Date()
    : null;
  const writesMediaReference = updateData.content !== undefined || updateData.featuredImage !== undefined;
  const updateMediaGuard = writesMediaReference
    ? noDeletingMediaReferences(`${updateData.content ?? ""}\u0000${JSON.stringify(updateData.featuredImage ?? null)}`)
    : undefined;

  let updated: { revision: number } | undefined;
  try {
    updated = await db
      .update(pages)
      .set(truthfulUpdatedAt(pages, {
        ...updateData,
        // The revision moves with the search text: the stale trigger keeps it (pages.content_search_rev).
        ...(content ? { contentSearchText: content.searchText.content ?? "", contentSearchRev: sql`${pages.contentSearchRev} + 1` } : {}),
        publishedAt: nextPublishedAt,
        revision: sql`${pages.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }))
      .where(
        and(
          eq(pages.id, id),
          eq(pages.revision, data.expectedRevision),
          isNull(pages.deletedAt),
          ...(updateMediaGuard ? [updateMediaGuard] : []),
        ),
      )
      .returning({ revision: pages.revision })
      .get();
  } catch (error) {
    if (isPageSlugConstraintError(error)) throw pageSlugTaken(existing.contentType);
    throw error;
  }
  if (!updated) {
    const latest = await db
      .select({ revision: pages.revision, deletedAt: pages.deletedAt })
      .from(pages)
      .where(eq(pages.id, id))
      .get();
    if (latest?.revision !== data.expectedRevision) {
      throw new PageRevisionConflictError(id, data.expectedRevision, latest?.revision ?? null);
    }
    if (latest.deletedAt !== null) {
      throw new PageStateConflictError(id, "active");
    }
    if (updateMediaGuard && await hasDeletingMediaReference(
      db,
      `${updateData.content ?? ""}\u0000${JSON.stringify(updateData.featuredImage ?? null)}`,
    )) {
      throw new ConflictError(MEDIA_REFERENCE_DELETING_MESSAGE);
    }
    await rethrowPageRevisionConflict(
      db,
      claims,
      new Error("page_revision_conflict"),
      "active",
    );
  }
  return { revision: updated.revision };
}

export async function deletePage(
  db: Database,
  id: string,
  expectedRevision: number,
): Promise<void> {
  await bulkDeletePages(db, [{ id, expectedRevision }], false);
}

async function runPageLifecycleBatch(
  db: Database,
  claims: readonly PageRevisionClaim[],
  requiredState: "active" | "trashed",
  statement: Parameters<typeof safeBatch>[1][number],
): Promise<void> {
  try {
    await safeBatch(db, [
      buildPageRevisionGuard(db, claims, requiredState),
      statement,
    ] as never);
  } catch (error) {
    await rethrowPageRevisionConflict(db, claims, error, requiredState);
  }
}

export async function bulkDeletePages(
  db: Database,
  revisionClaims: PageRevisionClaim[],
  permanent = false,
): Promise<void> {
  const claims = normalizePageRevisionClaims(revisionClaims, PAGE_BATCH_LIMIT);
  if (permanent) {
    await runPageLifecycleBatch(
      db,
      claims,
      "trashed",
      db
        .delete(pages)
        .where(and(pageClaimIdsCondition(claims), isNotNull(pages.deletedAt))),
    );
    return;
  }

  await runPageLifecycleBatch(
    db,
    claims,
    "active",
    db
      .update(pages)
      .set(truthfulUpdatedAt(pages, {
        isPublished: false,
        publishedAt: null,
        revision: sql`${pages.revision} + 1`,
        deletedAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      }))
      .where(and(pageClaimIdsCondition(claims), isNull(pages.deletedAt))),
  );
}

export async function bulkPublishPages(
  db: Database,
  revisionClaims: PageRevisionClaim[],
): Promise<void> {
  const claims = normalizePageRevisionClaims(revisionClaims, PAGE_BATCH_LIMIT);
  await runPageLifecycleBatch(
    db,
    claims,
    "active",
    db
      .update(pages)
      .set(truthfulUpdatedAt(pages, {
        isPublished: true,
        publishedAt: sql`unixepoch()`,
        revision: sql`${pages.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }))
      .where(and(pageClaimIdsCondition(claims), isNull(pages.deletedAt))),
  );
}

export async function bulkUnpublishPages(
  db: Database,
  revisionClaims: PageRevisionClaim[],
): Promise<void> {
  const claims = normalizePageRevisionClaims(revisionClaims, PAGE_BATCH_LIMIT);
  await runPageLifecycleBatch(
    db,
    claims,
    "active",
    db
      .update(pages)
      .set(truthfulUpdatedAt(pages, {
        isPublished: false,
        publishedAt: null,
        revision: sql`${pages.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }))
      .where(and(pageClaimIdsCondition(claims), isNull(pages.deletedAt))),
  );
}

export async function restorePages(
  db: Database,
  revisionClaims: PageRevisionClaim[],
): Promise<void> {
  const claims = normalizePageRevisionClaims(revisionClaims, PAGE_BATCH_LIMIT);
  await runPageLifecycleBatch(
    db,
    claims,
    "trashed",
    db
      .update(pages)
      .set(truthfulUpdatedAt(pages, {
        isPublished: false,
        publishedAt: null,
        revision: sql`${pages.revision} + 1`,
        deletedAt: null,
        updatedAt: sql`unixepoch()`,
      }))
      .where(and(pageClaimIdsCondition(claims), isNotNull(pages.deletedAt))),
  );
}
