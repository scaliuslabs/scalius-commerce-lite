// Buyer uploads: stage a file a buyer gives an app's `file` input (store.ts),
// let the buyer take it back, list an order's files, and sweep every upload
// that ended. An object is read only through a signed link (links.ts).
import type { Database } from "@scalius/database/client";
import { buyerUploads, orders } from "@scalius/database/schema";
import {
    BUYER_UPLOADS_PER_ORDER_MAX,
    BUYER_UPLOAD_RETENTION_DAYS,
    type BuyerFileBounds,
    type BuyerUploadType,
} from "@scalius/shared/buyer-uploads";
import { ERASURE_BLOCKING_ORDER_STATUSES } from "@scalius/shared/customer-erasure";
import { storeLimits } from "@scalius/shared/capacity";
import { and, asc, eq, gt, isNotNull, isNull, lt, lte, notInArray, sql, type SQL } from "drizzle-orm";
import { NotFoundError } from "../../errors";
import { deleteUploads, storeUpload } from "./store";

export interface StageBuyerUploadInput {
    appId: string;
    /** `<app id>.<key>`. */
    fieldKey: string;
    target: "line" | "attribute";
    /** A line input's product; null for a checkout attribute. */
    productId: string | null;
    bounds: BuyerFileBounds;
    /** The name the browser sent (cleaned; its extension follows the sniffed type). */
    filename: string | null;
    bytes: Uint8Array;
    /** A keyed hash of the visitor (`buyerUploadVisitorKey`). */
    uploaderKey: string;
}

export interface StagedBuyerUpload {
    id: string;
    filename: string;
    mediaType: BuyerUploadType;
    sizeBytes: number;
}

/** Keeps a buyer's file for the input it answers, until an order takes it. */
export async function stageBuyerUpload(db: Database, bucket: R2Bucket, input: StageBuyerUploadInput): Promise<StagedBuyerUpload> {
    const { id, filename, mediaType, sizeBytes } = await storeUpload(db, bucket, {
        appId: input.appId,
        fieldKey: input.fieldKey,
        target: input.target,
        productId: input.target === "line" ? input.productId : null,
        uploaderKey: input.uploaderKey,
        fullMessage: "You have added many files. Place your order or remove some files first.",
    }, input.bounds, input);
    return { id, filename, mediaType: mediaType as BuyerUploadType, sizeBytes };
}

/**
 * The buyer takes a file back before ordering: only the visitor who staged
 * it, only while no order holds it. Anything else is the same 404.
 */
export async function removeStagedBuyerUpload(
    db: Database,
    bucket: R2Bucket,
    input: { id: string; uploaderKey: string },
): Promise<void> {
    const removed = await deleteUploads(db, bucket, and(eq(buyerUploads.id, input.id), eq(buyerUploads.uploaderKey, input.uploaderKey), isNull(buyerUploads.attachedAt))!);
    if (removed.length === 0) throw new NotFoundError("Upload not found");
}

export interface OrderBuyerUpload {
    id: string;
    appId: string;
    fieldKey: string;
    target: "line" | "attribute";
    orderItemId: string | null;
    filename: string;
    mediaType: BuyerUploadType;
    sizeBytes: number;
    attachedAt: number;
}

/**
 * An order's files, in id order: every app's for store readers, only its own
 * for an app (`appId`). Bounded by `BUYER_UPLOADS_PER_ORDER_MAX`; `afterId`
 * continues a page.
 */
export async function listOrderBuyerUploads(
    db: Database,
    orderId: string,
    options: { appId?: string | null; afterId?: string | null; limit?: number } = {},
): Promise<OrderBuyerUpload[]> {
    const limit = Math.max(1, Math.min(options.limit ?? BUYER_UPLOADS_PER_ORDER_MAX, BUYER_UPLOADS_PER_ORDER_MAX));
    const rows = await db.select({
        id: buyerUploads.id,
        appId: buyerUploads.appId,
        fieldKey: buyerUploads.fieldKey,
        target: buyerUploads.target,
        orderItemId: buyerUploads.orderItemId,
        filename: buyerUploads.filename,
        mediaType: buyerUploads.mediaType,
        sizeBytes: buyerUploads.sizeBytes,
        attachedAt: buyerUploads.attachedAt,
    }).from(buyerUploads)
        .where(and(
            eq(buyerUploads.orderId, orderId),
            // Not what the buyer gave an app's page for this order: that is theirs and the app's.
            isNotNull(buyerUploads.attachedAt),
            options.appId ? eq(buyerUploads.appId, options.appId) : undefined,
            options.afterId ? gt(buyerUploads.id, options.afterId) : undefined,
        ))
        .orderBy(asc(buyerUploads.id))
        .limit(limit)
        .all();
    // An attached upload is a line input's or an attribute's (`buyer_uploads_attach_shape`).
    return rows.map((row) => ({ ...row, target: row.target as OrderBuyerUpload["target"], mediaType: row.mediaType as BuyerUploadType, attachedAt: row.attachedAt ?? 0 }));
}

/** An attached upload's object, for the signed link route. Unattached or unknown: null. */
export async function readAttachedBuyerUpload(
    db: Database,
    id: string,
): Promise<{ r2Key: string; mediaType: BuyerUploadType; sizeBytes: number; filename: string } | null> {
    const row = await db.select({
        r2Key: buyerUploads.r2Key,
        mediaType: buyerUploads.mediaType,
        sizeBytes: buyerUploads.sizeBytes,
        filename: buyerUploads.filename,
    }).from(buyerUploads)
        .where(and(eq(buyerUploads.id, id), isNotNull(buyerUploads.attachedAt)))
        .get();
    return row ? { ...row, mediaType: row.mediaType as BuyerUploadType } : null;
}

/** An upload no order took whose time is over. */
const ended = (cutoff: SQL | number) => and(isNull(buyerUploads.attachedAt), lte(buyerUploads.expiresAt, cutoff))!;

/** The upload sweep's condition for an ordered upload past retention: its order is settled or gone. */
function pastRetention(cutoff: SQL | number): SQL {
    return sql`${buyerUploads.attachedAt} IS NOT NULL AND ${buyerUploads.attachedAt} < ${cutoff}
        AND (${orders.id} IS NULL OR ${notInArray(orders.status, [...ERASURE_BLOCKING_ORDER_STATUSES])})`;
}

/**
 * Whether the upload sweep has work, as the cron's one due-work statement
 * asks it (a column beside the other drains'): an upload no order took that
 * ended, or one past retention whose order is settled. Each is a
 * one-row walk of a partial index, the second joined to its order by key,
 * exactly the sweep's own conditions; an idle store reads no row and pays no
 * query of its own.
 */
export function buyerUploadDueProbes(db: Database) {
    return [
        db.select({ id: buyerUploads.id }).from(buyerUploads).where(ended(sql`unixepoch()`)).limit(1),
        db.select({ id: buyerUploads.id }).from(buyerUploads)
            .leftJoin(orders, eq(orders.id, buyerUploads.orderId))
            .where(pastRetention(sql`unixepoch() - ${BUYER_UPLOAD_RETENTION_DAYS * 86_400}`))
            .limit(1),
    ];
}

/**
 * The upload sweep (a background drain the due-work probe runs only when
 * `buyerUploadDueProbes` finds work): uploads that ended without an order,
 * then order retention, uploads attached a year ago whose order is settled
 * or gone. Oldest first on partial indexes, the retention read driven from
 * the uploads and joined to their orders by key. Each row goes under the
 * condition that made it due, so an upload an order took meanwhile keeps its
 * row and object. At most `limit` deletions a run.
 */
export async function sweepBuyerUploads(
    db: Database,
    bucket: R2Bucket | undefined,
    options: { now?: number; limit?: number } = {},
): Promise<{ orphans: number; retained: number }> {
    if (!bucket) return { orphans: 0, retained: 0 };
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const limit = Math.max(1, options.limit ?? storeLimits().uploads.sweepPerRun);
    const remove = async (rows: readonly { id: string }[], stillDue: SQL): Promise<number> => {
        let deleted = 0;
        for (const { id } of rows) deleted += (await deleteUploads(db, bucket, and(eq(buyerUploads.id, id), stillDue)!).catch(() => [])).length;
        return deleted;
    };
    const orphanRows = await db.select({ id: buyerUploads.id }).from(buyerUploads)
        .where(ended(now))
        .orderBy(asc(buyerUploads.expiresAt))
        .limit(limit)
        .all();
    const orphans = await remove(orphanRows, ended(now));

    const room = limit - orphanRows.length;
    if (room <= 0) return { orphans, retained: 0 };
    const retentionCutoff = now - BUYER_UPLOAD_RETENTION_DAYS * 86_400;
    // A LEFT JOIN keeps the uploads the outer loop: the read follows the due
    // uploads, never the order history; an order still in progress keeps its files.
    const retainedRows = await db.select({ id: buyerUploads.id }).from(buyerUploads)
        .leftJoin(orders, eq(orders.id, buyerUploads.orderId))
        .where(pastRetention(retentionCutoff))
        .orderBy(asc(buyerUploads.attachedAt))
        .limit(room)
        .all();
    const retained = await remove(retainedRows, and(isNotNull(buyerUploads.attachedAt), lt(buyerUploads.attachedAt, retentionCutoff))!);
    return { orphans, retained };
}
