// Page uploads: the files a proven person gives an app's own storefront page
// (`routes.public[].files`), kept as target `page`. They are that person's
// (the customer signed in, the order proven, or both) and the app's, and
// nobody else's: the app reads them as its other files (../app-files), a
// route hands one back only to who gave it, and erasure deletes them.
import type { Database } from "@scalius/database/client";
import { buyerUploads } from "@scalius/database/schema";
import type { PageFileField } from "@scalius/shared/plugins/page-files";
import { and, eq, inArray } from "drizzle-orm";
import { AppError } from "../../errors";
import { checkUpload, deleteUploads, storeUpload, type StoredUpload } from "./store";

/** Who gave a page its file: the customer who was signed in, the order they proved, or both. */
export interface PageFilePerson {
    customerId: string | null;
    orderId: string | null;
}

/** One file as a form carried it. */
export interface GivenFile {
    filename: string | null;
    bytes: Uint8Array;
}

/**
 * Keeps every file of one form, or none: all are checked before the first is
 * stored, and one that finds no room takes those before it along. Answers them
 * by field, in the order they were chosen; a field nobody filled is empty.
 */
export async function storePageUploads(db: Database, bucket: R2Bucket, input: {
    appId: string;
    route: string;
    person: PageFilePerson;
    /** A keyed hash of the person at this app (`pageUploadPersonKey`). */
    uploaderKey: string;
    fields: readonly PageFileField[];
    given: ReadonlyMap<string, readonly GivenFile[]>;
}): Promise<Record<string, StoredUpload[]>> {
    for (const field of input.fields) {
        const files = input.given.get(field.key) ?? [];
        if (files.length > field.maxFiles) throw new AppError(400, "upload_too_many", `Send at most ${field.maxFiles} files.`, { maxFiles: field.maxFiles });
        for (const file of files) checkUpload(file.bytes, field);
    }
    const kept: Record<string, StoredUpload[]> = {};
    try {
        for (const field of input.fields) {
            const stored: StoredUpload[] = kept[field.key] = [];
            for (const file of input.given.get(field.key) ?? []) {
                stored.push(await storeUpload(db, bucket, {
                    appId: input.appId,
                    fieldKey: `${input.appId}.${input.route}`,
                    target: "page",
                    ...input.person,
                    uploaderKey: input.uploaderKey,
                    ttlSeconds: field.ttlSeconds,
                    fullMessage: "You have sent as many files as fit for now. Try again later.",
                }, field, file));
            }
        }
    } catch (error) {
        await dropPageUploads(db, bucket, Object.values(kept).flat().map((file) => file.id)).catch(() => undefined);
        throw error;
    }
    return kept;
}

/** Takes back what a form brought when the app refused the form. */
export async function dropPageUploads(db: Database, bucket: R2Bucket | undefined, ids: readonly string[]): Promise<void> {
    if (ids.length > 0) await deleteUploads(db, bucket, and(inArray(buyerUploads.id, [...ids]), eq(buyerUploads.target, "page"))!);
}
