// A file whose bytes are in hand (a download from the web, one of an app's own
// files) put into the store's Files, through the upload session every photo
// goes through: its signature is checked against its type, it is stored in parts,
// and the row is committed last. The dashboard then makes its renditions.
import { abortMediaUpload, completeMediaUpload, initiateMediaUpload, uploadMediaPart } from "@scalius/core/modules/media";
import { ValidationError } from "@scalius/core/errors";
import type { Database } from "@scalius/database/client";
import { MEDIA_MULTIPART_PART_SIZE_BYTES, MEDIA_SIGNATURE_READ_BYTES } from "@scalius/shared/media-policy";
import { photoWithoutPlace } from "@scalius/shared/photo-place";

async function readParts(
    body: ReadableStream<Uint8Array>,
    totalSize: number,
    partSize: number,
    consume: (partNumber: number, value: ArrayBuffer) => Promise<void>,
) {
    const reader = body.getReader();
    let carry: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let consumed = 0;
    let partNumber = 1;
    try {
        while (consumed < totalSize) {
            const size = Math.min(partSize, totalSize - consumed);
            const value = new Uint8Array(size);
            let offset = 0;
            while (offset < size) {
                if (carry.byteLength === 0) {
                    const next = await reader.read();
                    if (next.done) throw new ValidationError("The file ended before its declared size.");
                    carry = next.value;
                }
                const length = Math.min(carry.byteLength, size - offset);
                value.set(carry.subarray(0, length), offset);
                carry = carry.subarray(length);
                offset += length;
            }
            await consume(partNumber, value.buffer);
            consumed += size;
            partNumber += 1;
        }
        if (carry.byteLength > 0 || !(await reader.read()).done) {
            throw new ValidationError("The file is larger than its declared size.");
        }
    } finally {
        try { await reader.cancel(); } catch { /* validation error remains authoritative */ }
    }
}

/**
 * A photo from another address as the store publishes it: without what says
 * where, when and with what it was taken. Its end is read before its size is
 * known, so the whole file (20 MB at most) is in memory, once.
 */
export async function photoBody(source: ReadableStream<Uint8Array>, sourceSize: number): Promise<{ body: ReadableStream<Uint8Array>; size: number }> {
    let parts: Uint8Array[] = [];
    await readParts(source, sourceSize, sourceSize, async (_, whole) => { parts = photoWithoutPlace(new Uint8Array(whole)); });
    const size = parts.reduce((total, part) => total + part.byteLength, 0);
    return {
        size,
        body: new ReadableStream({
            pull(controller) {
                const part = parts.shift();
                if (part) controller.enqueue(part);
                else controller.close();
            },
        }),
    };
}

/** Stores exactly `file.size` bytes of `body` as one file; whatever stops it, nothing of it is left. */
export async function storeMediaBody(input: {
    db: Database;
    bucket: R2Bucket;
    file: { filename: string; mimeType: string; size: number; folderId?: string | null };
    body: ReadableStream<Uint8Array>;
    mediaId?: string;
}) {
    const { filename, mimeType, size, folderId } = input.file;
    const file = { filename, mimeType, size, folderId };
    const session = input.mediaId
        ? await initiateMediaUpload(input.db, file, input.bucket, { mediaId: input.mediaId })
        : await initiateMediaUpload(input.db, file, input.bucket);
    try {
        await readParts(input.body, size, MEDIA_MULTIPART_PART_SIZE_BYTES, async (partNumber, value) => {
            await uploadMediaPart(input.db, {
                sessionId: session.id,
                partNumber,
                size: value.byteLength,
                value,
                signatureBytes: partNumber === 1 ? value.slice(0, Math.min(value.byteLength, MEDIA_SIGNATURE_READ_BYTES)) : undefined,
            }, input.bucket);
        });
        return await completeMediaUpload(input.db, session.id, input.bucket);
    } catch (error) {
        try { await abortMediaUpload(input.db, session.id, input.bucket); } catch { /* scheduled expiry is the fallback */ }
        throw error;
    }
}
