import {
    abortMediaUpload,
    completeMediaUpload,
    initiateMediaUpload,
    uploadMediaPart,
} from "@scalius/core/modules/media";
import { ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import { MAX_IN_REQUEST_TIMEOUT_MS, providerFetch } from "@scalius/core/integrations/provider-fetch";
import { checkOutboundUrl, describeOutboundUrlIssue } from "@scalius/shared/outbound-url";
import type { Database } from "@scalius/database/client";
import { tracePhase } from "../../agent-access/mcp/trace";
import {
    MEDIA_MULTIPART_PART_SIZE_BYTES,
    MEDIA_SIGNATURE_READ_BYTES,
    getMediaPolicy,
    normalizeMediaMimeType,
    validateMediaFileMetadata,
} from "@scalius/shared/media-policy";

const MAX_REDIRECTS = 3;

/**
 * One deadline for the whole import, every redirect hop and the body read
 * included: the staff request waits for it, so it may use the in-request
 * limit, and a source that cannot deliver in that time is treated as down
 * (a larger file is uploaded directly instead).
 */
export const MEDIA_IMPORT_TIMEOUT_MS = MAX_IN_REQUEST_TIMEOUT_MS;

const UNAVAILABLE = "The remote media source did not answer in time or is unavailable; upload the file directly instead.";

function isDeadline(error: unknown): boolean {
    const name = error instanceof Error || error instanceof DOMException ? error.name : "";
    return name === "TimeoutError" || name === "ProviderTimeoutError" || name === "AbortError";
}

/** The URL, when the one outbound guard every merchant-supplied fetch uses allows it. */
function publicHttpsUrl(value: string): URL {
    const checked = checkOutboundUrl(value);
    if (!checked.ok) {
        throw new ValidationError(`Media import: ${describeOutboundUrlIssue(checked.issue)}`);
    }
    return checked.url;
}

async function fetchPublicMedia(sourceUrl: string, fetcher: typeof fetch | undefined, deadline: number) {
    let url = publicHttpsUrl(sourceUrl);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new ServiceUnavailableError(UNAVAILABLE);
        let response: Response;
        try {
            response = await providerFetch(url, {
                method: "GET",
                headers: {
                    Accept: "image/jpeg,image/png,image/gif,image/webp,image/avif,video/mp4,video/webm",
                    "Accept-Encoding": "identity",
                },
                redirect: "manual",
                cache: "no-store",
            }, { timeoutMs: remaining, withinRequest: true, ...(fetcher ? { fetcher } : {}) });
        } catch {
            throw new ServiceUnavailableError(UNAVAILABLE);
        }
        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => undefined);
            const location = response.headers.get("location");
            if (!location || redirects === MAX_REDIRECTS) {
                throw new ValidationError("The remote media source has too many or invalid redirects.");
            }
            // A fragment is never sent; the guard refuses one in a URL it is given.
            const next = new URL(location, url);
            next.hash = "";
            url = publicHttpsUrl(next.toString());
            continue;
        }
        if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => undefined);
            // A source that is down or busy may answer next time (503, retryable); any other status refuses this address.
            if (response.status >= 500 || response.status === 429) {
                throw new ServiceUnavailableError(`Remote media returned HTTP ${response.status}; the source is unavailable for now. Try again later, or upload the file directly instead.`);
            }
            throw new ValidationError(`Remote media returned HTTP ${response.status}.`);
        }
        return response;
    }
    throw new ValidationError("The remote media source has too many redirects.");
}

const mebibytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "");

function remoteMetadata(response: Response, requestedFilename?: string) {
    const mimeType = normalizeMediaMimeType(response.headers.get("content-type")?.split(";", 1)[0]);
    if (!mimeType) throw new ValidationError("Remote media returned an unsupported Content-Type.");
    const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity") {
        throw new ValidationError("Remote media must not use a compressed transfer encoding.");
    }
    const rawSize = response.headers.get("content-length")?.trim() ?? "";
    const size = /^[1-9]\d*$/.test(rawSize) ? Number(rawSize) : Number.NaN;
    if (!Number.isSafeInteger(size) || size < 1) {
        throw new ValidationError("Remote media must return an exact Content-Length.");
    }
    const policy = getMediaPolicy(mimeType);
    const requested = requestedFilename?.trim() ?? "";
    const extension = requested.split(".").pop()?.toLowerCase() ?? "";
    // The server's Content-Type decides the format; a name like photo.jpg for a WebP gets .webp.
    const filename = !requested
        ? `imported.${policy.preferredExtension}`
        : (policy.extensions as readonly string[]).includes(extension)
            ? requested
            : `${requested.replace(/\.[A-Za-z0-9]{1,5}$/, "") || "imported"}.${policy.preferredExtension}`;
    const validated = validateMediaFileMetadata({ filename, mimeType, size });
    if (!validated.ok) throw new ValidationError(validated.error);
    return validated.value;
}

async function readRemoteParts(
    body: ReadableStream<Uint8Array>,
    totalSize: number,
    consume: (partNumber: number, value: ArrayBuffer) => Promise<void>,
) {
    const reader = body.getReader();
    let carry: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let consumed = 0;
    let partNumber = 1;
    try {
        while (consumed < totalSize) {
            const size = Math.min(MEDIA_MULTIPART_PART_SIZE_BYTES, totalSize - consumed);
            const value = new Uint8Array(size);
            let offset = 0;
            while (offset < size) {
                if (carry.byteLength === 0) {
                    const next = await reader.read();
                    if (next.done) throw new ValidationError("Remote media ended before Content-Length.");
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
            throw new ValidationError("Remote media exceeded Content-Length.");
        }
    } finally {
        try { await reader.cancel(); } catch { /* validation error remains authoritative */ }
    }
}

export async function importMediaFromUrl(input: {
    db: Database;
    bucket: R2Bucket;
    sourceUrl: string;
    filename?: string;
    folderId?: string | null;
    fetcher?: typeof fetch;
    /** Tests shorten the import's deadline (MEDIA_IMPORT_TIMEOUT_MS). */
    timeoutMs?: number;
    /** A chosen id for the new media (store import names media after the source URL). */
    mediaId?: string;
    /**
     * The largest file this import takes, below the media policy's own: a
     * caller that bounds its D1 queries by the file's upload parts (a product
     * create, `storeLimits().productImageImports`) refuses a larger one before
     * anything is stored.
     */
    maxBytes?: number;
}) {
    const deadline = Date.now() + Math.min(input.timeoutMs ?? MEDIA_IMPORT_TIMEOUT_MS, MEDIA_IMPORT_TIMEOUT_MS);
    // A local trace (agent-access/mcp/trace.ts) times the download apart from the storage; elsewhere both run untouched.
    const response = await tracePhase("media.fetch", () => fetchPublicMedia(input.sourceUrl, input.fetcher, deadline));
    const metadata = remoteMetadata(response, input.filename);
    if (input.maxBytes !== undefined && metadata.size > input.maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new ValidationError(`Remote media is ${mebibytes(metadata.size)} MB; this import takes files of at most ${mebibytes(input.maxBytes)} MB. Import it with dashboard.media.import_url and name it by mediaId.`);
    }
    const file = {
        filename: metadata.filename,
        mimeType: metadata.mimeType,
        size: metadata.size,
        folderId: input.folderId,
    };
    return tracePhase("media.store", async () => {
        const session = input.mediaId
            ? await initiateMediaUpload(input.db, file, input.bucket, { mediaId: input.mediaId })
            : await initiateMediaUpload(input.db, file, input.bucket);
        try {
            await readRemoteParts(response.body!, metadata.size, async (partNumber, value) => {
                await uploadMediaPart(input.db, {
                    sessionId: session.id,
                    partNumber,
                    size: value.byteLength,
                    value,
                    signatureBytes: partNumber === 1
                        ? value.slice(0, Math.min(value.byteLength, MEDIA_SIGNATURE_READ_BYTES))
                        : undefined,
                }, input.bucket);
            });
            return await completeMediaUpload(input.db, session.id, input.bucket);
        } catch (error) {
            try { await abortMediaUpload(input.db, session.id, input.bucket); } catch { /* scheduled expiry is the fallback */ }
            throw isDeadline(error) ? new ServiceUnavailableError(UNAVAILABLE) : error;
        }
    });
}

