// The one way a file somebody hands to an app is kept, whoever gives it and
// wherever: a buyer's answer at checkout (uploads.ts), staff's file for an
// admin form (app-uploads.ts), a proven person's on an app's own page
// (page-uploads.ts). Typed from its bytes, held to its size, stored privately
// under `private/buyer-uploads/`, and counted in the batch that writes its row:
// what one person, one app and the store may hold. The row comes before the
// object and goes after it, so the storage holds nothing that no row finds.
// Logs carry upload ids only, never names, bytes or links.
import { buildBatchGuard, holdNamed, holdRow, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { buyerUploads, pluginInstallations } from "@scalius/database/schema";
import {
    BUYER_UPLOAD_ORPHAN_SECONDS,
    buyerUploadFilename,
    buyerUploadR2Key,
    sniffUploadType,
    type StoredUploadType,
} from "@scalius/shared/buyer-uploads";
import { storeLimits } from "@scalius/shared/capacity";
import { sha256Hex } from "@scalius/shared/hash";
import { and, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";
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

const PERSON_FULL = "UPLOADS_PERSON_FULL";
const STORE_FULL = "UPLOADS_STORE_FULL";
const APP_GONE = "UPLOAD_APP_GONE";
/** Longer than any request that stores a file lives: past it a row whose object never came is over. */
const STORING_SECONDS = 15 * 60;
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
    // An order needs no account, so guests can be many: they share half, and signed-in people always have the rest.
    const guest = !place.customerId;
    const onPages = and(eq(buyerUploads.target, sql.raw("'page'")), gt(buyerUploads.expiresAt, now))!;
    const ofApp = and(onPages, eq(buyerUploads.appId, place.appId))!;
    const together = sql`${fits(ofApp, pageBytesPerApp)} AND ${fits(onPages, pageBytesPerStore)}`;
    return {
        person: sql`${files} AND ${fits(theirs, pageBytesPerPerson)}`,
        store: !guest ? together : sql`${together} AND ${fits(and(ofApp, isNull(buyerUploads.customerId))!, pageBytesPerApp / 2)} AND ${fits(and(onPages, isNull(buyerUploads.customerId))!, pageBytesPerStore / 2)}`,
    };
}

/** The app still takes files: stopped or removed meanwhile, nothing more is kept for it. */
const appRuns = (appId: string) => sql`EXISTS (SELECT 1 FROM ${pluginInstallations} WHERE ${pluginInstallations.pluginId} = ${appId} AND ${pluginInstallations.status} = 'active')`;

/**
 * Keeps one file: its row, where there is room for it; its bytes; then the row
 * says that they are there. Whatever stops it in between, the row finds the
 * object: it ends by itself within `STORING_SECONDS`, and nobody reads it.
 */
export async function storeUpload(db: Database, bucket: R2Bucket, place: UploadPlace, bounds: UploadBounds, file: { filename: string | null; bytes: Uint8Array }): Promise<StoredUpload> {
    const mediaType = checkUpload(file.bytes, bounds);
    const sizeBytes = file.bytes.byteLength;
    const now = nowSeconds();
    const free = room(db, place, sizeBytes, now);
    const id = newBuyerUploadId();
    const r2Key = buyerUploadR2Key(id);
    const filename = buyerUploadFilename(file.filename, mediaType);
    const body = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + sizeBytes) as ArrayBuffer;
    const sha256 = await sha256Hex(body);
    const expiresAt = now + (place.ttlSeconds ?? BUYER_UPLOAD_ORPHAN_SECONDS);
    try {
        await safeBatch(db, [
            // Two files on their way at once meet here: the later one counts the first.
            holdNamed(db, "caps"),
            // Not a rate: files stay until they are used, taken back or end.
            buildBatchGuard(db, free.person, PERSON_FULL),
            buildBatchGuard(db, free.store, STORE_FULL),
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
                expiresAt: now + STORING_SECONDS,
            }),
        ] as Parameters<typeof safeBatch>[1]);
    } catch (error) {
        if (isBatchGuardError(error, PERSON_FULL)) throw new AppError(409, "uploads_pending", place.fullMessage);
        if (isBatchGuardError(error, STORE_FULL)) throw new AppError(409, "uploads_full", "The store cannot keep more files for this app now.");
        // Their data was erased, or they were deleted, while the form was on its way (`buyer_uploads_erased_owner_blocked`).
        if (isBatchGuardError(error, "CUSTOMER_ERASED")) throw gone();
        throw error;
    }
    try {
        await bucket.put(r2Key, body, { httpMetadata: { contentType: mediaType } });
        const [, , stored] = await safeBatch(db, [
            // Whoever stops the app, or deletes its data, writes this row too.
            holdRow(db, pluginInstallations, eq(pluginInstallations.pluginId, place.appId)),
            buildBatchGuard(db, appRuns(place.appId), APP_GONE),
            db.update(buyerUploads).set({ storedAt: now, expiresAt }).where(and(eq(buyerUploads.id, id), isNull(buyerUploads.storedAt))).returning({ id: buyerUploads.id }),
        ] as Parameters<typeof safeBatch>[1]) as unknown as [unknown, unknown, Array<{ id: string }>];
        // No row any more: its giver was erased meanwhile.
        if (stored.length === 0) throw gone();
    } catch (error) {
        // The object too when its row went: erasure's own task for it waits, in case it lands after this.
        await bucket.delete(r2Key).then(() => db.delete(buyerUploads).where(eq(buyerUploads.id, id))).catch(logged(id));
        if (isBatchGuardError(error, APP_GONE)) throw gone();
        throw error;
    }
    return { id, filename, mediaType, sizeBytes, createdAt: now, expiresAt };
}

const gone = () => new NotFoundError("There is nobody left to keep this file for.");
const logged = (what: string) => (error: unknown) => {
    console.error(`[buyer-uploads] ${what} not deleted from storage, the sweep tries again:`, error instanceof Error ? error.name : "unknown error");
};

/**
 * Deletes the uploads a condition names: nobody reads them from now on, then
 * their objects go, then the rows that found them. When the storage refuses,
 * the rows stay, ended, and the sweep tries again.
 */
export async function deleteUploads(db: Database, bucket: R2Bucket | undefined, which: SQL): Promise<{ ended: string[]; removed: number }> {
    const rows = await db.update(buyerUploads)
        .set({ expiresAt: sql`CASE WHEN ${buyerUploads.expiresAt} > unixepoch() THEN unixepoch() ELSE ${buyerUploads.expiresAt} END` })
        .where(which).returning({ id: buyerUploads.id, r2Key: buyerUploads.r2Key });
    const ended = rows.map(({ id }) => id);
    if (rows.length === 0 || !bucket) return { ended, removed: 0 };
    try {
        await bucket.delete(rows.map(({ r2Key }) => r2Key));
    } catch (error) {
        logged(ended.join(", "))(error);
        return { ended, removed: 0 };
    }
    await db.delete(buyerUploads).where(inArray(buyerUploads.id, ended));
    return { ended, removed: rows.length };
}
