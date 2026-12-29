// The one way a file somebody hands to an app is kept, whoever gives it and
// wherever: a buyer's answer at checkout (uploads.ts), staff's file for an
// admin form (app-uploads.ts), a proven person's on an app's own page
// (page-uploads.ts). Typed from its bytes, held to its size, stored privately
// under `private/buyer-uploads/`, and counted before it is written: what one
// person, one app and the store may hold is asked again in the batch that
// writes the row. Logs carry upload ids only, never names, bytes or links.
import { buildBatchGuard, holdNamed, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { buyerUploads } from "@scalius/database/schema";
import {
    BUYER_UPLOAD_ORPHAN_SECONDS,
    buyerUploadFilename,
    buyerUploadR2Key,
    sniffUploadType,
    type StoredUploadType,
} from "@scalius/shared/buyer-uploads";
import { storeLimits } from "@scalius/shared/capacity";
import { sha256Hex } from "@scalius/shared/hash";
import { and, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import { AppError, NotFoundError } from "../../errors";

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** `bup_` + 24 characters from 18 random bytes (144 bits). */
export function newBuyerUploadId(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    let id = "bup_";
    for (const byte of bytes) id += ID_ALPHABET[byte & 63];
    return id;
}

/** What a file is held to where it is given. */
export interface UploadBounds {
    accept: readonly StoredUploadType[];
    maxBytes: number;
}

/** Who gives it, to what, and for how long. */
export interface UploadPlace {
    appId: string;
    /** The input or the route, `<app id>.<name>`. */
    fieldKey: string;
    target: "line" | "attribute" | "admin" | "page";
    /** A line input's product. */
    productId?: string | null;
    /** A page's person: who is signed in, the order they proved, or both. */
    customerId?: string | null;
    orderId?: string | null;
    /** A keyed hash of who uploads: what they may hold is counted by it. */
    uploaderKey: string;
    ttlSeconds?: number;
    /** What somebody who holds all they may is told. */
    fullMessage: string;
}

export interface StoredUpload {
    id: string;
    filename: string;
    mediaType: StoredUploadType;
    sizeBytes: number;
    createdAt: number;
    expiresAt: number;
}

const FULL = "UPLOADS_FULL";
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The file's type, read from its bytes: never the name or the declared type. Refuses one that is too large or not taken here. */
export function checkUpload(bytes: Uint8Array, bounds: UploadBounds): StoredUploadType {
    const { accept, maxBytes } = bounds;
    if (bytes.byteLength > maxBytes) {
        throw new AppError(400, "upload_too_large", `Files must be ${Math.floor(maxBytes / 1_048_576 * 10) / 10} MB or smaller.`, { maxBytes });
    }
    const mediaType = sniffUploadType(bytes);
    if (!mediaType || !accept.includes(mediaType)) throw new AppError(400, "upload_type_not_accepted", "This file type is not accepted here.", { accept });
    return mediaType;
}

/** What may still be written: this person's files by number, and a page's by size, for the person, the app and the store. */
function room(db: Database, place: UploadPlace, sizeBytes: number, now: number): { person: SQL; store: SQL } {
    const { stagedPerVisitor, pageBytesPerPerson, pageBytesPerApp, pageBytesPerStore } = storeLimits().uploads;
    const theirs = and(eq(buyerUploads.uploaderKey, place.uploaderKey), isNull(buyerUploads.attachedAt), gt(buyerUploads.expiresAt, now))!;
    const files = sql`(SELECT count(*) FROM ${buyerUploads} WHERE ${theirs}) < ${stagedPerVisitor}`;
    if (place.target !== "page") return { person: files, store: sql`1 = 1` };
    const fits = (where: SQL, most: number) => sql`(SELECT coalesce(sum(${buyerUploads.sizeBytes}), 0) FROM ${buyerUploads} WHERE ${where}) <= ${most - sizeBytes}`;
    const onPages = and(eq(buyerUploads.target, sql.raw("'page'")), gt(buyerUploads.expiresAt, now))!;
    return {
        person: sql`${files} AND ${fits(theirs, pageBytesPerPerson)}`,
        store: sql`${fits(and(onPages, eq(buyerUploads.appId, place.appId))!, pageBytesPerApp)} AND ${fits(onPages, pageBytesPerStore)}`,
    };
}

/**
 * Keeps one file: the object first, then its row in the batch that finds room
 * for it; a refused or failed row takes the object away again.
 */
export async function storeUpload(db: Database, bucket: R2Bucket, place: UploadPlace, bounds: UploadBounds, file: { filename: string | null; bytes: Uint8Array }): Promise<StoredUpload> {
    const mediaType = checkUpload(file.bytes, bounds);
    const sizeBytes = file.bytes.byteLength;
    const now = nowSeconds();
    const free = room(db, place, sizeBytes, now);
    const refuseFull = async (): Promise<never> => {
        const left = await db.get<{ person: number }>(sql`SELECT CASE WHEN ${free.person} THEN 1 ELSE 0 END AS person`);
        // Not a rate: files stay until they are used, taken back or end.
        if (Number(left?.person) !== 1) throw new AppError(409, "uploads_pending", place.fullMessage);
        throw new AppError(409, "uploads_full", "The store cannot keep more files for this app now.");
    };
    const fits = await db.get<{ fits: number }>(sql`SELECT CASE WHEN ${free.person} AND ${free.store} THEN 1 ELSE 0 END AS fits`);
    if (Number(fits?.fits) !== 1) return refuseFull();

    const id = newBuyerUploadId();
    const r2Key = buyerUploadR2Key(id);
    const filename = buyerUploadFilename(file.filename, mediaType);
    const body = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + sizeBytes) as ArrayBuffer;
    const sha256 = await sha256Hex(body);
    const expiresAt = now + (place.ttlSeconds ?? BUYER_UPLOAD_ORPHAN_SECONDS);
    await bucket.put(r2Key, body, { httpMetadata: { contentType: mediaType } });
    try {
        await safeBatch(db, [
            // Two files on their way at once meet here: the later one counts the first.
            holdNamed(db, "caps"),
            buildBatchGuard(db, sql`${free.person} AND ${free.store}`, FULL),
            db.insert(buyerUploads).values({
                id,
                appId: place.appId,
                fieldKey: place.fieldKey,
                target: place.target,
                productId: place.productId ?? null,
                customerId: place.customerId ?? null,
                orderId: place.orderId ?? null,
                r2Key,
                mediaType,
                sizeBytes,
                filename,
                sha256,
                uploaderKey: place.uploaderKey,
                createdAt: now,
                expiresAt,
            }),
        ] as Parameters<typeof safeBatch>[1]);
    } catch (error) {
        await bucket.delete(r2Key).catch(() => undefined);
        if (isBatchGuardError(error, FULL)) return refuseFull();
        // Their data was erased while the form was on its way (`buyer_uploads_erased_owner_blocked`).
        if (isBatchGuardError(error, "CUSTOMER_ERASED")) throw new NotFoundError("This person's data was erased.");
        throw error;
    }
    return { id, filename, mediaType, sizeBytes, createdAt: now, expiresAt };
}

/** Deletes the rows a condition names, then their objects; the ids that went. An object the storage kept is only logged. */
export async function deleteUploads(db: Database, bucket: R2Bucket | undefined, which: SQL): Promise<string[]> {
    const removed = await db.delete(buyerUploads).where(which).returning({ id: buyerUploads.id, r2Key: buyerUploads.r2Key });
    for (const row of removed) {
        await bucket?.delete(row.r2Key).catch((error: unknown) => {
            console.error(`[buyer-uploads] Upload ${row.id} object not deleted:`, error instanceof Error ? error.name : "unknown error");
        });
    }
    return removed.map((row) => row.id);
}
