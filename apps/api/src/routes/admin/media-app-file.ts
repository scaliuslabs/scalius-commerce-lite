// One of an app's own files (`ctx.files`: a photo a person gave its page, a
// picture it made or fetched) becomes a photo of the store, which its products
// and pages can show. The app's file stays as it was: private, and ending when
// it ends.
//
// A photo somebody took says where and when. It is about to be public, so it
// is written again from what a still picture needs (`cleanChannelPhoto`):
// nothing else in the file leaves with it, and a file that is no whole
// picture, whatever it starts with, is refused.
import { findAppFile, openAppFile } from "@scalius/core/modules/app-files";
import { AppError, NotFoundError, ValidationError } from "@scalius/core/errors";
import type { Database } from "@scalius/database/client";
import { appResourceOwners, media } from "@scalius/database/schema";
import { storeLimits } from "@scalius/shared/capacity";
import { getMediaPolicy, normalizeMediaMimeType, validateMediaFileMetadata } from "@scalius/shared/media-policy";
import { cleanChannelPhoto } from "@scalius/shared/still-photo";
import { and, eq, ne, sum } from "drizzle-orm";
import { storeMediaBody } from "./media-body";

const NO_PHOTO = "This file is no whole JPEG, PNG or WebP photo the store can show.";

/**
 * What the app's photos take of the store's files, however it brought them in
 * and those in the trash too, but not one deleted for good (its row stays). A
 * file sent to an app is its sender's choice, so without an end to it a few
 * people could fill the storage through any app that shows their photos.
 */
async function requireRoom(db: Database, appId: string, sizeBytes: number): Promise<void> {
    const most = storeLimits().uploads.photoBytesPerApp;
    const taken = await db.select({ bytes: sum(media.size) }).from(appResourceOwners)
        .innerJoin(media, eq(media.id, appResourceOwners.resourceId))
        .where(and(eq(appResourceOwners.pluginId, appId), eq(appResourceOwners.resourceType, "media"), ne(media.status, "deleted"))).get();
    if (Number(taken?.bytes ?? 0) + sizeBytes <= most) return;
    throw new AppError(507, "quota_storage", `This app's photos take the ${most / 1024 ** 2} MiB they may have in the store. Delete those it no longer shows (media.trash, then app_content.delete), or ask the owner for more (uploads.photoBytesPerApp).`);
}

export async function importMediaFromAppFile(input: {
    db: Database;
    bucket: R2Bucket;
    /** The app that asks: only its own files are found. */
    appId: string;
    fileId: string;
    filename?: string;
    folderId?: string | null;
}) {
    const file = await findAppFile(input.db, input.appId, input.fileId);
    if (!file) throw new NotFoundError("The file was not found: it was deleted, it ended, or it is not this app's.");
    const mimeType = normalizeMediaMimeType(file.mediaType);
    if (!mimeType) throw new ValidationError(NO_PHOTO);
    // Before a byte is read: whatever it is, it is held to what a photo may be.
    if (file.sizeBytes > getMediaPolicy(mimeType).maxBytes) throw new ValidationError("This photo is too large for the store.");
    const stream = await openAppFile(input.bucket, file);
    if (!stream) throw new NotFoundError("The file was not found: it was deleted, it ended, or it is not this app's.");
    const photo = cleanChannelPhoto(new Uint8Array(await new Response(stream).arrayBuffer()));
    if (!photo) throw new ValidationError(NO_PHOTO);
    await requireRoom(input.db, input.appId, photo.bytes.byteLength);
    const { preferredExtension } = getMediaPolicy(photo.mediaType);
    const checked = validateMediaFileMetadata({
        filename: `${(input.filename?.trim() || file.name).replace(/\.[A-Za-z0-9]{1,5}$/, "") || "photo"}.${preferredExtension}`,
        mimeType: photo.mediaType,
        size: photo.bytes.byteLength,
    });
    if (!checked.ok) throw new ValidationError(checked.error);
    return storeMediaBody({
        db: input.db,
        bucket: input.bucket,
        file: { ...checked.value, folderId: input.folderId },
        body: new Response(photo.bytes).body!,
    });
}
