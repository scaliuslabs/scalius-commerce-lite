// Staff review moderation (Wave B §2.1, §7.2): the moderation queue, one
// review, bulk publish / reject / restore, the merchant's public reply and
// the private "Message the reviewer" thread. Staff never author or edit the
// buyer's text: the only staff writes are status, reason and reply. The queue
// shows apps' reviews too (`apps.ts`); one that names no order line is not a
// verified purchase and has no thread.
import { base64UrlToText, textToBase64Url } from "@scalius/shared/base64url";
import { nanoid } from "nanoid";
import { and, desc, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { searchMatch } from "../../search";
import type { Database } from "@scalius/database/client";
import {
  conversations,
  media,
  orders,
  productMedia,
  productReviews,
  productReviewStats,
  products,
  user,
} from "@scalius/database/schema";
import {
  isReviewRejectionReason,
  normalizeReviewBlockWords,
  normalizeReviewText,
  REVIEW_MACHINE,
  REVIEW_RATINGS,
} from "@scalius/shared/reviews";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../../errors";
import { publishedMediaObjectKey } from "../media-references";
import { reviewsDocument, type ReviewSettings } from "../settings";
import { readSettingsDocumentStrict } from "../../settings-store";
import {
  ADMIN_REVIEW_PAGE_SIZE,
  REVIEW_MODERATION_BATCH_MAX,
  type ReviewAuthorType,
  type ReviewModerationAction,
  type ReviewModerationReason,
  type ReviewStatus,
} from "./browser";
import {
  buyerLiveReviewIdSql,
  decodeCheckFlags,
  isoFromSeconds,
  notFoundReview,
  nowSeconds,
  reviewBuyerKeySql,
} from "./shared";

export interface AdminReview {
  id: string;
  status: ReviewStatus;
  rating: number;
  title: string | null;
  body: string | null;
  authorName: string;
  authorType: ReviewAuthorType;
  variantLabel: string | null;
  product: { id: string; name: string; slug: string | null; imageObjectKey: string | null };
  /** The order line's order: null for an app's review that names no line (not a verified purchase). */
  order: { id: string; orderNumber: number | null } | null;
  /** A verified purchase: on a delivered order line. */
  verified: boolean;
  /** The app that wrote it (an import or a reviews app). */
  appId: string | null;
  /** Why the automatic check held it (flags only). */
  checkFlags: string[];
  moderationReason: ReviewModerationReason | null;
  reply: { body: string; repliedAt: string; authorName: string | null } | null;
  /** The private thread with the reviewer, once staff opened it. */
  conversationId: string | null;
  createdAt: string;
  publishedAt: string | null;
  editedAt: string | null;
  updatedAt: string;
  version: number;
}

export interface AdminReviewFilters {
  status?: ReviewStatus;
  rating?: number;
  productId?: string;
  /** Title, text or reviewer name (case-insensitive). */
  q?: string;
  cursor?: string | null;
}

export interface AdminReviewPage {
  items: AdminReview[];
  nextCursor: string | null;
}

function adminReviewSelect() {
  return {
    id: productReviews.id,
    status: productReviews.status,
    rating: productReviews.rating,
    title: productReviews.title,
    body: productReviews.body,
    authorName: productReviews.authorDisplayName,
    authorType: productReviews.authorType,
    variantLabel: productReviews.variantLabel,
    productId: productReviews.productId,
    productName: sql<string>`coalesce(${products.name}, '')`,
    productSlug: products.slug,
    productImageObjectKey: sql<string | null>`(
      SELECT CASE WHEN ${media.status} IN ('ready', 'trashed') THEN ${publishedMediaObjectKey()} END
      FROM ${productMedia}
      INNER JOIN ${media} ON ${media.id} = ${productMedia.mediaId}
      WHERE ${productMedia.productId} = ${productReviews.productId}
      ORDER BY ${productMedia.isPrimary} DESC, ${productMedia.sortOrder}, ${productMedia.id}
      LIMIT 1
    )`,
    orderId: productReviews.orderId,
    orderNumber: orders.orderNumber,
    appId: productReviews.appId,
    checkFlags: productReviews.checkFlags,
    moderationReason: productReviews.moderationReason,
    replyBody: productReviews.replyBody,
    repliedAt: productReviews.repliedAt,
    replyAuthorName: user.name,
    conversationId: sql<string | null>`(
      SELECT ${conversations.id} FROM ${conversations}
      WHERE ${conversations.subjectType} = 'review' AND ${conversations.subjectId} = ${productReviews.id}
    )`,
    createdAt: productReviews.createdAt,
    publishedAt: productReviews.publishedAt,
    editedAt: productReviews.editedAt,
    updatedAt: productReviews.updatedAt,
    version: productReviews.version,
  };
}

type AdminReviewRow = {
  id: string;
  status: ReviewStatus;
  rating: number;
  title: string | null;
  body: string | null;
  authorName: string;
  authorType: ReviewAuthorType;
  variantLabel: string | null;
  productId: string;
  productName: string;
  productSlug: string | null;
  productImageObjectKey: string | null;
  orderId: string | null;
  orderNumber: number | null;
  appId: string | null;
  checkFlags: string | null;
  moderationReason: ReviewModerationReason | null;
  replyBody: string | null;
  repliedAt: number | null;
  replyAuthorName: string | null;
  conversationId: string | null;
  createdAt: number;
  publishedAt: number | null;
  editedAt: number | null;
  updatedAt: number;
  version: number;
};

function presentAdminReview(row: AdminReviewRow): AdminReview {
  return {
    id: row.id,
    status: row.status,
    rating: row.rating,
    title: row.title,
    body: row.body,
    authorName: row.authorName,
    authorType: row.authorType,
    variantLabel: row.variantLabel,
    product: { id: row.productId, name: row.productName, slug: row.productSlug, imageObjectKey: row.productImageObjectKey },
    order: row.orderId ? { id: row.orderId, orderNumber: row.orderNumber ?? null } : null,
    verified: row.orderId !== null,
    appId: row.appId,
    checkFlags: decodeCheckFlags(row.checkFlags),
    moderationReason: row.moderationReason,
    reply: row.replyBody && row.repliedAt !== null
      ? { body: row.replyBody, repliedAt: isoFromSeconds(row.repliedAt)!, authorName: row.replyAuthorName }
      : null,
    conversationId: row.conversationId,
    createdAt: isoFromSeconds(row.createdAt)!,
    publishedAt: isoFromSeconds(row.publishedAt),
    editedAt: isoFromSeconds(row.editedAt),
    updatedAt: isoFromSeconds(row.updatedAt)!,
    version: row.version,
  };
}

function adminReviewQuery(db: Database) {
  return db
    .select(adminReviewSelect())
    .from(productReviews)
    // An app's review may name no order (an import of history).
    .leftJoin(orders, eq(orders.id, productReviews.orderId))
    .leftJoin(products, eq(products.id, productReviews.productId))
    .leftJoin(user, eq(user.id, productReviews.replyUserId));
}

function encodeCursor(row: { createdAt: number; id: string }): string {
  return textToBase64Url(JSON.stringify([row.createdAt, row.id]));
}

function decodeCursor(value: string | null | undefined): { createdAt: number; id: string } | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(base64UrlToText(value));
    if (Array.isArray(parsed) && Number.isSafeInteger(parsed[0]) && typeof parsed[1] === "string" && parsed[1].length <= 80) {
      return { createdAt: parsed[0] as number, id: parsed[1] };
    }
  } catch {
    // An unreadable cursor restarts the list.
  }
  return null;
}

/** The moderation queue, newest first (keyset on `(created_at, id)`). */
export async function listAdminReviews(db: Database, filters: AdminReviewFilters = {}): Promise<AdminReviewPage> {
  const conditions: SQL[] = [];
  if (filters.status) conditions.push(eq(productReviews.status, filters.status));
  if (filters.rating !== undefined && (REVIEW_RATINGS as readonly number[]).includes(filters.rating)) {
    conditions.push(eq(productReviews.rating, filters.rating));
  }
  if (filters.productId) conditions.push(eq(productReviews.productId, filters.productId));
  const q = filters.q?.trim().slice(0, 100);
  if (q) {
    // The review's words (title, text, author) and its product's name, each
    // through the text index (FTS5 since migration 0128, the search index on
    // Turso and PostgreSQL), never a scan of every review.
    const reviewMatch = searchMatch(db, "product_reviews", q);
    const productMatch = searchMatch(db, "products", q, { column: "name" });
    const matches = [
      reviewMatch,
      productMatch
        ? sql`${productReviews.productId} IN (SELECT ${products.id} FROM ${products} WHERE ${productMatch})`
        : undefined,
    ].filter((match): match is SQL => match !== undefined);
    // A query with no searchable word matches nothing.
    conditions.push(matches.length > 0 ? or(...matches)! : sql`0 = 1`);
  }
  const cursor = decodeCursor(filters.cursor);
  if (cursor) {
    conditions.push(or(
      lt(productReviews.createdAt, cursor.createdAt),
      and(eq(productReviews.createdAt, cursor.createdAt), lt(productReviews.id, cursor.id)),
    )!);
  }
  const rows = await adminReviewQuery(db)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
    .limit(ADMIN_REVIEW_PAGE_SIZE + 1)
    .all() as AdminReviewRow[];
  const page = rows.slice(0, ADMIN_REVIEW_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    items: page.map(presentAdminReview),
    nextCursor: rows.length > ADMIN_REVIEW_PAGE_SIZE && last ? encodeCursor(last) : null,
  };
}

export async function getAdminReview(db: Database, reviewId: string): Promise<AdminReview> {
  const row = await adminReviewQuery(db).where(eq(productReviews.id, reviewId)).get() as AdminReviewRow | undefined;
  if (!row) throw notFoundReview();
  return presentAdminReview(row);
}

export interface ProductReviewStatsSummary {
  productId: string;
  productName: string;
  /** Published reviews only (the stats projection). */
  count: number;
  average: number;
  histogram: Array<{ rating: number; count: number }>;
}

export interface AdminReviewSummary {
  pending: number;
  published: number;
  rejected: number;
  /** The product's published-review stats when the summary is for one product. */
  product: ProductReviewStatsSummary | null;
}

/** Counts per status (the Pending badge and tabs), and a product's rating stats when asked. */
export async function getAdminReviewSummary(db: Database, options: { productId?: string } = {}): Promise<AdminReviewSummary> {
  const counts = await db
    .select({ status: productReviews.status, count: sql<number>`count(*)` })
    .from(productReviews)
    .where(options.productId ? eq(productReviews.productId, options.productId) : undefined)
    .groupBy(productReviews.status)
    .all();
  const count = (status: ReviewStatus) => Number(counts.find((row) => row.status === status)?.count ?? 0);
  let product: ProductReviewStatsSummary | null = null;
  if (options.productId) {
    const row = await db
      .select({
        productId: products.id,
        productName: products.name,
        reviewCount: productReviewStats.reviewCount,
        ratingAvgCenti: productReviewStats.ratingAvgCenti,
        count1: productReviewStats.count1,
        count2: productReviewStats.count2,
        count3: productReviewStats.count3,
        count4: productReviewStats.count4,
        count5: productReviewStats.count5,
      })
      .from(products)
      .leftJoin(productReviewStats, eq(productReviewStats.productId, products.id))
      .where(eq(products.id, options.productId))
      .get();
    if (!row) throw new NotFoundError("Product not found");
    product = {
      productId: row.productId,
      productName: row.productName,
      count: row.reviewCount ?? 0,
      average: (row.ratingAvgCenti ?? 0) / 100,
      histogram: [
        { rating: 5, count: row.count5 ?? 0 },
        { rating: 4, count: row.count4 ?? 0 },
        { rating: 3, count: row.count3 ?? 0 },
        { rating: 2, count: row.count2 ?? 0 },
        { rating: 1, count: row.count1 ?? 0 },
      ],
    };
  }
  return { pending: count("pending"), published: count("published"), rejected: count("rejected"), product };
}

// ─────────────────────────────────────────
// Moderation
// ─────────────────────────────────────────

export interface ModerateReviewsInput {
  /** Each review with the version staff were shown: a review changed since then is skipped. */
  reviews: ReadonlyArray<{ id: string; version: number }>;
  action: ReviewModerationAction;
  /** Required to reject: a content reason, never the rating. */
  reason?: string | null;
}

export interface ModerateReviewsResult {
  /** Reviews this request moved, with the status each had before and its new version (for undo). */
  updated: Array<{ id: string; previousStatus: ReviewStatus; version: number }>;
  /** Ids not moved: not in a status the action applies to, changed since staff saw them, or missing. */
  skipped: string[];
  /** The skipped ones a restore left rejected because their buyer has a newer live review, with that review. */
  replaced: Array<{ id: string; liveReviewId: string }>;
  /** Whether a published review appeared or disappeared (the route bumps the cache). */
  publicChange: boolean;
}

/** Which of these reviews, at the version staff saw, stay rejected because their buyer has another live one. */
async function replacedReviews(db: Database, ids: readonly string[], seen: ReadonlyMap<string, number>): Promise<ModerateReviewsResult["replaced"]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: productReviews.id, version: productReviews.version, liveReviewId: buyerLiveReviewIdSql(productReviews.productId, reviewBuyerKeySql()) })
    .from(productReviews)
    .where(and(inArray(productReviews.id, [...ids]), inArray(productReviews.status, [...REVIEW_MACHINE.moves.restore.from])))
    .all();
  return rows.flatMap(({ id, version, liveReviewId }) => liveReviewId && version === seen.get(id) ? [{ id, liveReviewId }] : []);
}

/**
 * Publish, reject or restore up to 90 reviews in one statement (the stats
 * triggers run per row). Each moves only from the version staff saw, so a
 * buyer edit made since then stays out of public view until staff moderate
 * it. Idempotent: a repeat finds the reviews already moved and skips them.
 */
export async function moderateReviews(db: Database, input: ModerateReviewsInput): Promise<ModerateReviewsResult> {
  const seen = new Map<string, number>();
  for (const review of input.reviews) {
    const id = review.id.trim();
    if (id) seen.set(id, review.version);
  }
  const ids = [...seen.keys()];
  if (ids.length === 0) throw new ValidationError("Choose at least one review.");
  if (ids.length > REVIEW_MODERATION_BATCH_MAX) {
    throw new ValidationError(`Moderate at most ${REVIEW_MODERATION_BATCH_MAX} reviews at a time.`);
  }
  let reason: ReviewModerationReason | null = null;
  if (input.action === "reject") {
    if (!isReviewRejectionReason(input.reason)) {
      throw new ValidationError("Choose why the review is rejected.", { field: "reason" });
    }
    reason = input.reason;
  }
  // A moderation action is the review machine's move of the same name.
  const { from, to: toStatus } = REVIEW_MACHINE.moves[input.action];
  // A buyer who wrote again after a rejection keeps that review: the old one stays rejected
  // (skipped), and two of theirs in one batch restore one.
  const noOtherLive = input.action === "restore" ? sql`${buyerLiveReviewIdSql(productReviews.productId, reviewBuyerKeySql())} IS NULL` : undefined;
  const restoring = new Set<string>();
  const before = (await db
    .select({
      id: productReviews.id, status: productReviews.status, version: productReviews.version,
      productId: productReviews.productId, buyerKey: reviewBuyerKeySql(),
    })
    .from(productReviews)
    .where(and(inArray(productReviews.id, ids), inArray(productReviews.status, [...from]), noOtherLive))
    .all())
    .filter((row) => row.version === seen.get(row.id))
    .filter((row) => {
      if (input.action !== "restore") return true;
      const slot = `${row.productId}\u0000${row.buyerKey}`;
      return !restoring.has(slot) && Boolean(restoring.add(slot));
    });
  const leftBehind = async (skipped: string[]) => ({
    skipped,
    replaced: input.action === "restore" ? await replacedReviews(db, skipped, seen) : [],
  });
  if (before.length === 0) return { updated: [], ...await leftBehind(ids), publicChange: false };

  const claims = JSON.stringify(before.map(({ id, version }) => ({ id, version })));
  const now = nowSeconds();
  const moved = await db.update(productReviews)
    .set({
      status: toStatus,
      moderationReason: reason,
      ...(toStatus === "published" ? { publishedAt: sql`coalesce(${productReviews.publishedAt}, ${now})` } : {}),
      version: sql`${productReviews.version} + 1`,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      inArray(productReviews.id, before.map((row) => row.id)),
      inArray(productReviews.status, [...from]),
      noOtherLive,
      // The version staff saw, also against a buyer edit between the read and this write.
      sql`${productReviews.version} = (
        SELECT CAST(json_extract(claim.value, '$.version') AS INTEGER) FROM json_each(${claims}) AS claim
        WHERE json_extract(claim.value, '$.id') = ${productReviews.id}
      )`,
    ))
    .returning({ id: productReviews.id, version: productReviews.version });
  const movedVersions = new Map(moved.map((row) => [row.id, row.version]));
  const previous = new Map(before.map((row) => [row.id, row.status]));
  // In the order the ids were given.
  const updated = ids
    .filter((id) => movedVersions.has(id))
    .map((id) => ({ id, previousStatus: previous.get(id)!, version: movedVersions.get(id)! }));
  return {
    updated,
    ...await leftBehind(ids.filter((id) => !movedVersions.has(id))),
    publicChange: updated.some((row) => row.previousStatus === "published" || toStatus === "published"),
  };
}

/**
 * Sets or removes the merchant's public reply ("Response from <store>"),
 * guarded by the review's version. Returns whether the reply is public now
 * (the review is published), so the route bumps the cache only then.
 */
export async function setReviewReply(
  db: Database,
  input: { reviewId: string; body: unknown; version: number; userId: string },
): Promise<{ review: AdminReview; publicChange: boolean }> {
  const text = normalizeReviewText(input.body, "reply");
  if (!text.ok) {
    throw new ValidationError(text.reason === "too_long" ? "The reply is too long." : "The reply has characters we can't accept.", { field: "body" });
  }
  const now = nowSeconds();
  const updated = await db.update(productReviews)
    .set({
      replyBody: text.value,
      replyUserId: text.value === null ? null : input.userId,
      repliedAt: text.value === null ? null : now,
      version: input.version + 1,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(eq(productReviews.id, input.reviewId), eq(productReviews.version, input.version)))
    .returning({ id: productReviews.id, status: productReviews.status });
  if (updated.length === 0) {
    const exists = await db.select({ id: productReviews.id }).from(productReviews).where(eq(productReviews.id, input.reviewId)).get();
    if (!exists) throw notFoundReview();
    throw new ConflictError("This review changed since you opened it. Reload and try again.");
  }
  return { review: await getAdminReview(db, input.reviewId), publicChange: updated[0]!.status === "published" };
}

/**
 * The private thread with the reviewer ("Message the reviewer"): one per
 * review (`subject_type = 'review'`), on the review's order, so buyer access
 * derives from the order like every order-scoped thread. Creating it never
 * touches the order or the review.
 */
export async function openReviewThread(db: Database, reviewId: string): Promise<{ conversationId: string }> {
  const review = await db
    .select({ id: productReviews.id, orderId: productReviews.orderId, productName: products.name })
    .from(productReviews)
    .leftJoin(products, eq(products.id, productReviews.productId))
    .where(eq(productReviews.id, reviewId))
    .get();
  if (!review) throw notFoundReview();
  // The thread lives on the review's order: an app's imported review has none, so no buyer could read it.
  const orderId = review.orderId;
  if (!orderId) throw new AppError(409, "review_has_no_order", "This review was imported without an order, so its writer cannot be messaged.");
  const existing = () => db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.subjectType, "review"), eq(conversations.subjectId, review.id)))
    .get();
  const found = await existing();
  if (found) return { conversationId: found.id };
  const now = nowSeconds();
  const subject = Array.from(`Your review of ${review.productName ?? "your order"}`).slice(0, 120).join("");
  await db.insert(conversations).values({
    id: `cnv_${nanoid(20)}`,
    subjectType: "review",
    subjectId: review.id,
    orderId,
    subject,
    status: "open",
    createdAt: now,
    updatedAt: sql`unixepoch()`,
  }).onConflictDoNothing();
  const created = await existing();
  if (!created) throw new ConflictError("The conversation could not be started. Please try again.");
  return { conversationId: created.id };
}

// ─────────────────────────────────────────
// Settings
// ─────────────────────────────────────────

export interface ReviewSettingsView extends ReviewSettings {
  revision: number;
}

/** The reviews settings for the dashboard (a 503 when the stored document is unreadable). */
export async function getReviewSettingsForAdmin(db: Database): Promise<ReviewSettingsView> {
  const read = await readSettingsDocumentStrict(reviewsDocument, db);
  if (!read.ok) throw new AppError(503, "review_settings_unreadable", "Review settings could not be read. Save them again to repair them.");
  return { ...read.value, revision: read.revision };
}

/**
 * Saves the reviews settings against the revision the editor loaded. Block
 * words are cleaned by the same rule the content check uses.
 */
export async function saveReviewSettings(
  db: Database,
  patch: Partial<ReviewSettings>,
  expectedRevision: number,
): Promise<ReviewSettingsView> {
  const clean: Partial<ReviewSettings> = { ...patch };
  if (patch.blockWords) clean.blockWords = normalizeReviewBlockWords(patch.blockWords);
  const saved = await reviewsDocument.write(db, clean, undefined, { expectedRevision });
  return { ...saved.value, revision: saved.revision };
}
