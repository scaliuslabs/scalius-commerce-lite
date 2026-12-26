// App uploads (COMMERCE-HOOKS H17): a file staff give one of an app's admin
// forms (a `file-field`, e.g. a CSV import), kept in the buyer-uploads store
// as target `admin`: bound to its app and the admin route the form posts to
// (`<app id>.<route>`), never attached to an order. The app reads and deletes
// it as its other files (../app-files); the 72-hour sweep deletes one it never
// did. Logs carry upload ids only, never names or bytes.
import type { Database } from "@scalius/database/client";
import { buyerUploads } from "@scalius/database/schema";
import {
    ADMIN_UPLOAD_TYPES,
    BUYER_UPLOAD_ORPHAN_SECONDS,
    buyerUploadFilename,
    buyerUploadR2Key,
    sniffAdminUploadType,
    type AdminUploadType,
} from "@scalius/shared/buyer-uploads";
import { sha256Hex } from "@scalius/shared/hash";
import { storeLimits } from "@scalius/shared/capacity";
import { and, eq, gte, isNull } from "drizzle-orm";
import { AppError, RateLimitError } from "../../errors";
import { newBuyerUploadId } from "./uploads";

export interface StageAppUploadInput {
    appId: string;
    /** The admin route whose form takes the file. */
    route: string;
    /** The most bytes this deployment takes (`storeLimits().uploads.maxBytes`). */
    maxBytes: number;
    /** The name the browser sent (cleaned; its extension follows the sniffed type). */
    filename: string | null;
    bytes: Uint8Array;
    /** A keyed hash of the staff member (`appUploadStaffKey`). */
    uploaderKey: string;
}

export interface StagedAppUpload {
    id: string;
    filename: string;
    mediaType: AdminUploadType;
    sizeBytes: number;
    expiresAt: string;
}

/**
 * Stores staff's file for one of the app's admin forms: typed from its bytes
 * (UTF-8 text without control characters or markup, whatever its name or
 * declared type), at most `maxBytes`, and at most the store's
 * `stagedPerVisitor` live uploads per staff member. The object is written
 * first; a failed insert deletes it again.
 */
export async function stageAppUpload(db: Database, bucket: R2Bucket, input: StageAppUploadInput): Promise<StagedAppUpload> {
    const sizeBytes = input.bytes.byteLength;
    if (sizeBytes < 1 || sizeBytes > input.maxBytes) {
        throw new AppError(400, "upload_too_large", `Files must be ${Math.floor(input.maxBytes / 1_048_576 * 10) / 10} MB or smaller.`, { maxBytes: input.maxBytes });
    }
    const mediaType = sniffAdminUploadType(input.bytes);
    if (!mediaType) {
        throw new AppError(400, "upload_type_not_accepted", "This file type is not accepted here. Choose a CSV file.", { accept: ADMIN_UPLOAD_TYPES });
    }
    const now = Math.floor(Date.now() / 1000);
    const cap = storeLimits().uploads.stagedPerVisitor;
    const live = await db.select({ id: buyerUploads.id, createdAt: buyerUploads.createdAt }).from(buyerUploads)
        .where(and(isNull(buyerUploads.orderId), eq(buyerUploads.uploaderKey, input.uploaderKey), gte(buyerUploads.createdAt, now - BUYER_UPLOAD_ORPHAN_SECONDS)))
        .limit(cap)
        .all();
    if (live.length >= cap) {
        // A slot frees when the oldest upload of the window ages out of it.
        const oldest = Math.min(...live.map((row) => row.createdAt));
        throw new RateLimitError("You have uploaded many files recently. Wait for the apps to finish with them, or try again later.", oldest + BUYER_UPLOAD_ORPHAN_SECONDS - now);
    }

    const id = newBuyerUploadId();
    const r2Key = buyerUploadR2Key(id);
    const filename = buyerUploadFilename(input.filename, mediaType);
    const body = input.bytes.buffer.slice(input.bytes.byteOffset, input.bytes.byteOffset + sizeBytes) as ArrayBuffer;
    const sha256 = await sha256Hex(body);
    await bucket.put(r2Key, body, { httpMetadata: { contentType: mediaType } });
    try {
        await db.insert(buyerUploads).values({
            id,
            appId: input.appId,
            fieldKey: `${input.appId}.${input.route}`,
            target: "admin",
            productId: null,
            r2Key,
            mediaType,
            sizeBytes,
            filename,
            sha256,
            uploaderKey: input.uploaderKey,
            createdAt: now,
        });
    } catch (error) {
        await bucket.delete(r2Key).catch(() => undefined);
        throw error;
    }
    return { id, filename, mediaType, sizeBytes, expiresAt: new Date((now + BUYER_UPLOAD_ORPHAN_SECONDS) * 1000).toISOString() };
}
