// App uploads: a file staff give one of an app's admin forms (a `file-field`,
// e.g. a CSV import): bound to its app and the admin route the form posts to,
// never attached to an order. The app reads and deletes it as its other files
// (../app-files); the sweep deletes one it never did.
import type { Database } from "@scalius/database/client";
import { ADMIN_UPLOAD_TYPES, type AdminUploadType } from "@scalius/shared/buyer-uploads";
import { storeLimits } from "@scalius/shared/capacity";
import { storeUpload } from "./store";

export interface StagedAppUpload {
    id: string;
    filename: string;
    mediaType: AdminUploadType;
    sizeBytes: number;
    expiresAt: string;
}

/** Keeps staff's file for one of the app's admin forms: UTF-8 text without control characters or markup, whatever its name says. */
export async function stageAppUpload(db: Database, bucket: R2Bucket, input: {
    appId: string;
    /** The admin route whose form takes the file. */
    route: string;
    filename: string | null;
    bytes: Uint8Array;
    /** A keyed hash of the staff member (`appUploadStaffKey`). */
    uploaderKey: string;
}): Promise<StagedAppUpload> {
    const { id, filename, mediaType, sizeBytes, expiresAt } = await storeUpload(db, bucket, {
        appId: input.appId,
        fieldKey: `${input.appId}.${input.route}`,
        target: "admin",
        uploaderKey: input.uploaderKey,
        fullMessage: "You have uploaded many files recently. Wait for the apps to finish with them, or try again later.",
    }, { accept: ADMIN_UPLOAD_TYPES, maxBytes: storeLimits().uploads.maxBytes }, input);
    return { id, filename, mediaType: mediaType as AdminUploadType, sizeBytes, expiresAt: new Date(expiresAt * 1000).toISOString() };
}
