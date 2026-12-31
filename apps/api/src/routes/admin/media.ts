import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { created, noContent, ok } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  noContentResponse,
  successEnvelope,
} from "../../schemas/responses";
import { mediaFolderSchema, mediaSchema } from "../../schemas/entities";
import { timestampSchema } from "../../schemas/timestamps";
import {
    abortMediaUpload,
    checkMediaDimensions,
    completeMediaUpload,
    createFolderSchema,
    createMediaFolder,
    deleteMediaFolder,
    getMediaUploadSession,
    getMediaFile,
    initiateMediaUpload,
    initiateMediaUploadSchema,
    listMediaFiles,
    listMediaFolders,
    listMediaPendingRenditions,
    mediaFocusSchema,
    loadMediaUsage,
    MEDIA_USAGE_KINDS,
    moveMediaFiles,
    moveMediaSchema,
    permanentlyDeleteMediaFile,
    readMediaOriginal,
    readMediaRendition,
    restoreMediaFile,
    saveMediaMeasured,
    saveMediaVariants,
    trashMediaFile,
    updateFolderSchema,
    updateMediaFile,
    updateMediaFolder,
    updateMediaSchema,
    uploadMediaPart,
} from "@scalius/core/modules/media";
import {
    MEDIA_MULTIPART_PART_SIZE_BYTES,
    MEDIA_SIGNATURE_READ_BYTES,
} from "@scalius/shared/media-policy";
import { MEDIA_GROUNDS, MEDIA_VARIANT_MAX_WIDTH } from "@scalius/shared/media-variants";
import { AppError, ValidationError } from "@scalius/core/errors";

import { MEDIA_FOCUS_TEXT, readExactMediaPart, readMediaVariantsForm } from "./media-upload-body";
import { importMediaFromAppFile } from "./media-app-file";
import { importMediaFromUrl } from "./media-url-import";
import { requestAppId } from "./request-actor";
import { PLUGIN_FILE_ID_PATTERN } from "@scalius/shared/plugins/ids";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();
const idParam = z.object({ id: z.string().min(8).max(160) });
const groundField = z.enum(MEDIA_GROUNDS).openapi({
    description: "What lies behind the thing on the photo, along its edge: `white` (the page's white), `clear` (transparent) or `scene` (anything else, a grey studio wall too).",
});

// A file exposes `revision` and every file write takes `expectedRevision`
// (the core media service keeps its `version` column and parameter names).
const expectedRevisionField = z.number().int().min(1).openapi({
    description: "The file's `revision` you read; a file changed since is refused with 409 and nothing changes.",
});
const mediaRevisionBody = z.object({ expectedRevision: expectedRevisionField });
const { expectedVersion: _expectedVersion, ...mediaUpdateFields } = updateMediaSchema.shape;
const updateMediaBody = z.object({
    expectedRevision: expectedRevisionField,
    ...mediaUpdateFields,
    focus: mediaUpdateFields.focus.openapi({
        description: "Images only. The point to keep in view when a frame cuts the photo, in whole percents from the left and the top: `{ \"x\": 50, \"y\": 18 }` for a face near the top. `null` gives it back to the dashboard, which measures it again.",
    }),
}).superRefine(checkMediaDimensions);
const moveMediaBody = z.object({
    items: z.array(z.object({
        id: moveMediaSchema.shape.items.element.shape.id,
        expectedRevision: expectedRevisionField,
    })).min(1, "Media items are required").max(90),
    folderId: moveMediaSchema.shape.folderId,
}).refine((value) => new Set(value.items.map((item) => item.id)).size === value.items.length, {
    message: "Media IDs must be unique",
    path: ["items"],
});

/** A file as the HTTP contract carries it: the service's `version` is its `revision`. */
function fileWire<T extends { version: number }>(file: T): Omit<T, "version"> & { revision: number } {
    const { version, ...rest } = file;
    return { ...rest, revision: version };
}
/** A stored file's bytes for the dashboard's own scripts. */
function mediaBytes(file: { body: ReadableStream; mimeType: string }): Response {
    return new Response(file.body, {
        headers: {
            "Content-Type": file.mimeType,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    });
}
const cursorPaginationSchema = z.object({
    limit: z.number().int().positive(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
});
const uploadSessionSchema = z.object({
    id: z.string(),
    mediaId: z.string(),
    filename: z.string(),
    kind: z.enum(["image", "video"]),
    mimeType: z.string(),
    size: z.number().int().positive(),
    expectedParts: z.number().int().min(1).max(20),
    partSize: z.number().int().positive(),
    state: z.enum(["initializing", "initiated", "uploading", "completing", "committed", "aborting", "aborted", "expired", "failed"]),
    version: z.number().int().positive(),
    expiresAt: timestampSchema,
    uploadedParts: z.array(z.object({
        partNumber: z.number().int().positive(),
        size: z.number().int().positive(),
    })).optional(),
});

const listRoute = createRoute({
    method: "get",
    path: "/",
    tags: ["Admin - Media"],
    summary: "List media with stable cursor pagination",
    operationId: "dashboard.media.list",
    // =============================================
    // Media API
    // =============================================
    permission: PERMISSIONS.MEDIA_VIEW,
    when: "Use when listing or searching media library images and videos.",
    request: { query: z.object({
        cursor: z.string().max(2_000).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(24),
        search: z.string().trim().max(200).optional(),
        folderId: z.string().max(160).optional(),
        sortBy: z.enum(["createdAt", "size", "filename"]).default("createdAt"),
        sortOrder: z.enum(["asc", "desc"]).default("desc"),
        mimeType: z.string().max(100).optional(),
        kind: z.enum(["image", "video"]).optional(),
        view: z.enum(["ready", "trash"]).default("ready"),
        variants: z.enum(["missing"]).optional().openapi({
            description: "`missing` lists JPEG/PNG/WebP/AVIF images that have no pre-generated renditions yet.",
        }),
    }) },
    responses: {
        200: jsonResponse("Media page", successEnvelope(z.object({
            files: z.array(mediaSchema.extend({
                usageCount: z.number().int().nonnegative().openapi({
                    description: "Distinct places that show the file: products, categories, collections, pages, banners, theme, navigation, invoice, social image, video covers and staff photos.",
                }),
                keptForOrders: z.boolean().openapi({ description: "Past orders show this picture, so it can never be deleted permanently." }),
            })),
            nextCursor: z.string().nullable().openapi({ description: "Pass it as `cursor` for the next page; null on the last page." }),
        }))),
    },
    errors: [409],
});
app.openapi(listRoute, async (c) => {
    const page = await listMediaFiles(c.get("db"), c.req.valid("query"));
    return ok(c, { ...page, files: page.files.map(fileWire) });
});

// Registered before `/{id}`, which would otherwise take this path as an id.
const pendingRenditionsRoute = createRoute({
    method: "get",
    path: "/pending-renditions",
    tags: ["Admin - Media"],
    summary: "List images still waiting for pre-generated renditions, then those nobody measured",
    description: "Oldest first, for the dashboard's background renderer: images without renditions (`variantWidth` null), then images with them whose ground or focus point is unknown; `only=renditions` leaves the second out. Files carry no usage counts; the Files list (`variants=missing`) has them.",
    operationId: "dashboard.media.pending_renditions",
    permission: PERMISSIONS.MEDIA_VIEW,
    agent: {
      exposure: "excluded",
      reason: "The dashboard's background WebP renderer's own queue, paired with the binary original read; agents list pending images with dashboard.media.list (variants=missing).",
    },
    request: { query: z.object({
        cursor: z.string().max(2_000).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        only: z.enum(["renditions"]).optional(),
    }) },
    responses: {
        200: jsonResponse("Pending images", successEnvelope(z.object({
            files: z.array(mediaSchema),
            nextCursor: z.string().nullable().openapi({ description: "Pass it as `cursor` for the next page; null on the last page." }),
        }))),
    },
    errors: [409],
});
app.openapi(pendingRenditionsRoute, async (c) => {
    const page = await listMediaPendingRenditions(c.get("db"), c.req.valid("query"));
    return ok(c, { ...page, files: page.files.map(fileWire) });
});

const initiateRoute = createRoute({
    method: "post",
    path: "/uploads",
    tags: ["Admin - Media"],
    summary: "Initiate a durable image or video upload",
    description: "Start one resumable upload. Supported images: JPEG, PNG, GIF, WebP, and AVIF up to 20 MiB. Supported video: MP4 and WebM up to 100 MiB. File extension, declared MIME type, and signature must agree. Upload exactly session.expectedParts chunks of at most session.partSize bytes with dashboard.media.upload_part, then call dashboard.media.upload_complete. Resume with dashboard.media.upload_get or clean up with dashboard.media.upload_abort.",
    operationId: "dashboard.media.upload_initiate",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    agent: { limits: { response: 16_384 } },
    when: "Use when uploading a photo, picture or video file for products or pages.",
    request: { body: jsonBody(initiateMediaUploadSchema) },
    responses: { 201: jsonResponse("Upload initiated", successEnvelope(z.object({ session: uploadSessionSchema }))) },
    errors: [409, 503],
});
app.openapi(initiateRoute, async (c) => created(c, { session: await initiateMediaUpload(c.get("db"), c.req.valid("json"), c.env.BUCKET) }));

const importUrlRoute = createRoute({
    method: "post",
    path: "/uploads/import-url",
    tags: ["Admin - Media"],
    summary: "Import supported media from a public HTTPS URL",
    description: "Fetch one credential-free public HTTPS asset into the same durable, signature-checked media authority used by direct uploads. Redirects are revalidated, Content-Type and Content-Length must be exact, and the source is never persisted as authority.",
    operationId: "dashboard.media.import_url",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    // One download per call, as every other call that waits on a remote host: each may take the whole
    // in-request deadline (30 s, media-url-import.ts), so steps[] of them would outlast a client's call.
    // Many images at once: products.create media[].sourceUrl, under one shared deadline.
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when importing an image or video from a public HTTPS URL into the media library.",
    request: { body: jsonBody(z.object({
        sourceUrl: z.string().url().max(2_048),
        filename: z.string().trim().min(1).max(255).optional(),
        folderId: z.string().min(8).max(160).nullable().optional(),
    })) },
    responses: { 201: jsonResponse("Remote media committed", successEnvelope(z.object({ file: mediaSchema }))) },
    errors: [409, 503],
});
app.openapi(importUrlRoute, async (c) => {
    const input = c.req.valid("json");
    const file = await importMediaFromUrl({
        db: c.get("db"),
        bucket: c.env.BUCKET,
        sourceUrl: input.sourceUrl,
        filename: input.filename,
        folderId: input.folderId,
    });
    return created(c, { file: fileWire(file) });
});

const importFileRoute = createRoute({
    method: "post",
    path: "/uploads/import-file",
    tags: ["Admin - Media"],
    summary: "Make one of the app's own files a photo of the store",
    description: "Apps only. Puts a photo from the calling app's own files (`ctx.files`: one a person gave its page, or one it made or fetched) into the store's Files, where products and pages can show it. JPEG, PNG or WebP by its bytes, up to 20 MiB. The photo is stored without what a phone writes into it (the place, the time, the device), and must be whole. The app's file stays as it was: delete it with ctx.files.delete when it is no longer needed. Another app's file, a deleted or an ended one is not found. What one app's photos take of the store has an end (`quota_storage`): delete those it no longer shows.",
    operationId: "dashboard.media.import_file",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    agent: { batch: "forbidden", principals: ["app"] },
    when: "Use when an app shows a photo it was given or made on a product or page.",
    request: { body: jsonBody(z.object({
        fileId: z.string().regex(PLUGIN_FILE_ID_PATTERN).openapi({ description: "The file's `id`, from `request.files` or `ctx.files`." }),
        filename: z.string().trim().min(1).max(200).optional().openapi({ description: "Its name in Files; left out, the file's own. The extension follows the photo's type." }),
        folderId: z.string().min(8).max(160).nullable().optional(),
    })) },
    responses: { 201: jsonResponse("The store's photo", successEnvelope(z.object({ file: mediaSchema }))) },
    errors: [403, 404, 409, 503],
});
app.openapi(importFileRoute, async (c) => {
    const { fileId, filename, folderId } = c.req.valid("json");
    const appId = requestAppId(c);
    if (!appId) throw new AppError(403, "app_principal_required", "Only an app puts its own files into the store's photos.");
    const file = await importMediaFromAppFile({ db: c.get("db"), bucket: c.env.BUCKET, appId, fileId, filename, folderId });
    return created(c, { file: fileWire(file) });
});

const getUploadRoute = createRoute({
    method: "get",
    path: "/uploads/{id}",
    tags: ["Admin - Media"],
    summary: "Read resumable upload status",
    operationId: "dashboard.media.upload_get",
    permission: PERMISSIONS.MEDIA_VIEW,
    agent: { limits: { response: 16_384 } },
    when: "Use when resuming a media upload: which parts arrived.",
    request: { params: idParam },
    responses: { 200: jsonResponse("Upload status", successEnvelope(z.object({ session: uploadSessionSchema }))) },
    errors: [409],
});
app.openapi(getUploadRoute, async (c) => ok(c, { session: await getMediaUploadSession(c.get("db"), c.req.valid("param").id) }));

const uploadPartRoute = createRoute({
    method: "put",
    path: "/uploads/{id}/parts/{partNumber}",
    tags: ["Admin - Media"],
    summary: "Stream one bounded media upload part",
    description: "Upload one exact raw application/octet-stream chunk for an initiated media session. Use the session ID and 1-based part number returned by dashboard.media.upload_initiate. Send an exact Content-Length; every non-final chunk must equal session.partSize and the final chunk carries the remainder.",
    operationId: "dashboard.media.upload_part",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    agent: { batch: "forbidden", transport: "octet-stream", limits: { request: 5_242_880, response: 16_384 }, clientAction: "direct-upload" },
    when: "Use when sending one chunk of a started media upload (raw bytes).",
    request: { params: z.object({
        id: z.string().min(8).max(160),
        partNumber: z.coerce.number().int().min(1).max(20),
    }), body: {
        required: true,
        content: {
            "application/octet-stream": {
                schema: z.string()
                    .min(1)
                    .max(MEDIA_MULTIPART_PART_SIZE_BYTES)
                    .openapi({ format: "binary" }),
            },
        },
    } },
    responses: {
        200: jsonResponse("Part stored", successEnvelope(z.object({
            partNumber: z.number().int().positive(),
            size: z.number().int().positive(),
        }))),
    },
    errors: [409, 503],
});
app.openapi(uploadPartRoute, async (c) => {
    if (c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
        throw new ValidationError("Media parts require application/octet-stream.");
    }
    const declaredLength = Number(c.req.header("content-length"));
    if (
        !Number.isSafeInteger(declaredLength) ||
        declaredLength < 1 ||
        declaredLength > MEDIA_MULTIPART_PART_SIZE_BYTES
    ) {
        throw new ValidationError("Media parts require an exact Content-Length header.");
    }
    const body = c.req.raw.body;
    if (!body) throw new ValidationError("Media part body is required.");
    const { id, partNumber } = c.req.valid("param");
    const value = await readExactMediaPart(body, declaredLength);
    return ok(c, await uploadMediaPart(c.get("db"), {
        sessionId: id,
        partNumber,
        size: declaredLength,
        value,
        signatureBytes: partNumber === 1
            ? value.slice(0, Math.min(declaredLength, MEDIA_SIGNATURE_READ_BYTES))
            : undefined,
    }, c.env.BUCKET));
});

const completeRoute = createRoute({
    method: "post",
    path: "/uploads/{id}/complete",
    tags: ["Admin - Media"],
    summary: "Complete and reconcile a media upload",
    description: "Commit an upload only after every expected part is present. The returned file.id is the media asset ID used by product media associations. The original is committed alone: an image without renditions keeps serving its original until renditions are saved with dashboard.media.variants_save (the dashboard does this in the background). If completion fails, inspect dashboard.media.upload_get and resume missing parts instead of initiating a duplicate session.",
    operationId: "dashboard.media.upload_complete",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    when: "Use when every part of a media upload is sent: finishes it and returns the media id for product galleries.",
    request: { params: idParam },
    responses: { 200: jsonResponse("Media committed", successEnvelope(z.object({ file: mediaSchema }))) },
    errors: [409, 503],
});
app.openapi(completeRoute, async (c) => {
    const file = await completeMediaUpload(c.get("db"), c.req.valid("param").id, c.env.BUCKET);
    return ok(c, { file: fileWire(file) });
});

const abortRoute = createRoute({
    method: "delete",
    path: "/uploads/{id}",
    tags: ["Admin - Media"],
    summary: "Abort a media upload",
    operationId: "dashboard.media.upload_abort",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    agent: { limits: { response: 16_384 } },
    when: "Use when abandoning a media upload that will not finish.",
    request: { params: idParam },
    responses: { 204: noContentResponse },
    errors: [409, 503],
});
app.openapi(abortRoute, async (c) => {
    await abortMediaUpload(c.get("db"), c.req.valid("param").id, c.env.BUCKET);
    return noContent(c);
});

const getMediaRoute = createRoute({
    method: "get",
    path: "/{id}",
    tags: ["Admin - Media"],
    summary: "Read current media metadata",
    operationId: "dashboard.media.get",
    permission: PERMISSIONS.MEDIA_VIEW,
    when: "Use when reading one media file's details (alt text, size, URL).",
    request: { params: idParam },
    responses: { 200: jsonResponse("Current file", successEnvelope(z.object({ file: mediaSchema }))) },
    errors: [409],
});


const patchMediaRoute = createRoute({
    method: "patch",
    path: "/{id}",
    tags: ["Admin - Media"],
    summary: "Update ready media metadata with CAS",
    operationId: "dashboard.media.update",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    agent: { revision: "required" },
    when: "Use when changing a media file's alt text, title, focus point or folder.",
    request: { params: idParam, body: jsonBody(updateMediaBody) },
    responses: { 200: jsonResponse("Media updated", successEnvelope(z.object({ file: mediaSchema }))) },
    errors: [409],
});
app.openapi(patchMediaRoute, async (c) => {
    const db = c.get("db");
    const id = c.req.valid("param").id;
    const { expectedRevision, ...fields } = c.req.valid("json");
    const file = await updateMediaFile(db, id, { ...fields, expectedVersion: expectedRevision });

    return ok(c, { file: fileWire(file) });
});

for (const [path, summary, operationId, policy, action] of [
    ["/{id}/trash", "Move media to trash", "dashboard.media.trash", {
        permission: PERMISSIONS.MEDIA_DELETE,
        agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
        when: "Use when moving a media file to trash.",
    }, trashMediaFile],
    ["/{id}/restore", "Restore trashed media", "dashboard.media.restore", {
        permission: PERMISSIONS.MEDIA_UPLOAD,
        agent: { revision: "required" },
        when: "Use when bringing a trashed media file back.",
    }, restoreMediaFile],
] as const) {
    const route = createRoute({
        method: "post",
        path,
        tags: ["Admin - Media"],
        summary,
        operationId,
        ...policy,
        request: { params: idParam, body: jsonBody(mediaRevisionBody) },
        responses: { 200: jsonResponse(summary, successEnvelope(z.object({ file: mediaSchema }))) },
        errors: [409],
    });
    app.openapi(route, async (c) => {
        const db = c.get("db");
        const id = c.req.valid("param").id;
        const file = await action(db, id, c.req.valid("json").expectedRevision);

        return ok(c, { file: fileWire(file) });
    });
}

const saveVariantsRoute = createRoute({
    method: "post",
    path: "/{id}/variants",
    tags: ["Admin - Media"],
    summary: "Store pre-generated WebP renditions",
    description: "Multipart form with the original's intrinsic `width` and `height`, the photo's `ground` and `focus` when they were measured, plus one `image/webp` file per rendition width, named `w<width>` (for example w144, w172 … and the master). The widths must be exactly those the dashboard pipeline derives from `width` (@scalius/shared mediaVariantWidths). Replaces earlier renditions and switches the published media URL to the largest one.",
    operationId: "dashboard.media.variants_save",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    // The CLI encodes the ladder locally (sharp) and sends it here after the
    // upload completes. Agents without a local encoder (MCP, URL import) skip
    // this: their images stay pending until a dashboard tab renders them.
    agent: { batch: "forbidden", transport: "multipart", limits: { request: 16_777_216, response: 16_384 } },
    when: "Use when storing pre-generated WebP renditions of an image.",
    request: { params: idParam, body: { required: true, content: { "multipart/form-data": { schema: z.object({
        width: z.string(),
        height: z.string(),
        ground: groundField.optional(),
        focus: z.string().regex(MEDIA_FOCUS_TEXT).optional().openapi({
            description: "The point to keep in view when a frame cuts the photo, in whole percents from the left and the top: `50,18`. One the merchant put there stays.",
        }),
    }).catchall(z.any().openapi({ type: "string", format: "binary" })) } } } },
    responses: { 200: jsonResponse("Renditions stored", successEnvelope(z.object({ file: mediaSchema }))) },
    errors: [409, 503],
});
app.openapi(saveVariantsRoute, async (c) => {
    const db = c.get("db");
    const id = c.req.valid("param").id;
    const file = await saveMediaVariants(db, id, await readMediaVariantsForm(c.req), c.env.BUCKET);

    return ok(c, { file: fileWire(file) });
});

const NOT_FOR_AGENTS = "The dashboard's background renderer measures photos that had their renditions first; agents send `ground` and `focus` with dashboard.media.variants_save or leave them to the dashboard, and move a focus point with dashboard.media.update.";

const renditionRoute = createRoute({
    method: "get",
    path: "/{id}/variants/{width}",
    tags: ["Admin - Media"],
    summary: "Read one stored rendition's bytes",
    description: "Same-origin read of one WebP rendition, so the dashboard can measure a photo without downloading its original.",
    operationId: "dashboard.media.rendition",
    permission: PERMISSIONS.MEDIA_VIEW,
    agent: { exposure: "excluded", reason: NOT_FOR_AGENTS },
    request: { params: idParam.extend({ width: z.coerce.number().int().min(1).max(MEDIA_VARIANT_MAX_WIDTH) }) },
    responses: {
        200: { description: "Rendition bytes", content: { "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) } } },
    },
    errors: [409],
});
app.openapi(renditionRoute, async (c) => {
    const { id, width } = c.req.valid("param");
    return mediaBytes(await readMediaRendition(c.get("db"), id, width, c.env.BUCKET));
});

const saveMeasuredRoute = createRoute({
    method: "put",
    path: "/{id}/measured",
    tags: ["Admin - Media"],
    summary: "Save what was measured on a photo",
    description: "What lies behind the thing on it, and the point to keep in view when a frame cuts it. For an image that has its renditions already. A focus point the merchant put there stays. The store's own pages read both from the photo's address.",
    operationId: "dashboard.media.measured_save",
    permission: PERMISSIONS.MEDIA_UPLOAD,
    agent: { exposure: "excluded", reason: NOT_FOR_AGENTS },
    request: { params: idParam, body: jsonBody(z.object({ ground: groundField, focus: mediaFocusSchema })) },
    responses: { 204: noContentResponse },
    errors: [409],
});
app.openapi(saveMeasuredRoute, async (c) => {
    await saveMediaMeasured(c.get("db"), c.req.valid("param").id, c.req.valid("json"));
    return noContent(c);
});

const originalRoute = createRoute({
    method: "get",
    path: "/{id}/original",
    tags: ["Admin - Media"],
    summary: "Read the original upload bytes",
    description: "Same-origin read of the stored original so the dashboard can generate renditions for media uploaded before them.",
    operationId: "dashboard.media.original",
    permission: PERMISSIONS.MEDIA_VIEW,
    agent: { exposure: "excluded", reason: "Binary original read for the dashboard's browser rendition pipeline; agents use the public media URL." },
    request: { params: idParam },
    responses: {
        200: { description: "Original media bytes", content: { "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) } } },
    },
    errors: [409],
});
app.openapi(originalRoute, async (c) => mediaBytes(await readMediaOriginal(c.get("db"), c.req.valid("param").id, c.env.BUCKET)));

const usageRoute = createRoute({
    method: "get",
    path: "/{id}/usage",
    tags: ["Admin - Media"],
    summary: "List where a file is used",
    description: "Distinct places that show the file (up to 50, products first) and how many past order lines keep it. A file in use can be moved to trash (it keeps showing) but not deleted permanently. Not looked at: earlier versions and other saved designs of the theme, data an app keeps for itself, and other websites that link to the file.",
    operationId: "dashboard.media.usage",
    permission: PERMISSIONS.MEDIA_VIEW,
    when: "Use when asked where an image or video is used before deleting it.",
    request: { params: idParam },
    responses: {
        200: jsonResponse("Where the file is used", successEnvelope(z.object({
            count: z.number().int().nonnegative(),
            references: z.array(z.object({
                kind: z.enum(MEDIA_USAGE_KINDS),
                id: z.string().nullable(),
                name: z.string().nullable(),
                trashed: z.boolean(),
            })),
            orderCount: z.number().int().nonnegative(),
        }))),
    },
    errors: [409],
});
app.openapi(usageRoute, async (c) => ok(c, await loadMediaUsage(c.get("db"), c.req.valid("param").id)));

const permanentDeleteRoute = createRoute({
    method: "delete",
    path: "/{id}/permanent",
    tags: ["Admin - Media"],
    summary: "Permanently delete unreferenced trashed media",
    description: "Refused with 409 media_dependency_conflict while the file is used anywhere (see dashboard.media.usage, which also says what is not looked at) or kept by past orders.",
    operationId: "dashboard.media.permanently_delete",
    permission: PERMISSIONS.MEDIA_DELETE,
    agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
    when: "Use when a trashed, unused media file must be deleted for good.",
    request: { params: idParam, query: z.object({ expectedRevision: z.coerce.number().int().min(1) }) },
    responses: { 204: noContentResponse },
    errors: [409, 503],
});
app.openapi(permanentDeleteRoute, async (c) => {
    await permanentlyDeleteMediaFile(c.get("db"), c.req.valid("param").id, c.req.valid("query").expectedRevision, c.env.BUCKET);
    return noContent(c);
});

const moveRoute = createRoute({
    method: "post",
    path: "/move",
    tags: ["Admin - Media"],
    summary: "Move ready media with per-item CAS",
    operationId: "dashboard.media.move",
    permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS,
    agent: { revision: "required" },
    when: "Use when moving media files into another folder.",
    request: { body: jsonBody(moveMediaBody) },
    responses: { 200: jsonResponse("Media moved", successEnvelope(z.object({ movedCount: z.number().int() }))) },
    errors: [409],
});
app.openapi(moveRoute, async (c) => {
    const body = c.req.valid("json");
    return ok(c, await moveMediaFiles(c.get("db"), body.items.map((item) => ({ id: item.id, expectedVersion: item.expectedRevision })), body.folderId ?? null));
});

const listFoldersRoute = createRoute({
    method: "get",
    path: "/folders",
    tags: ["Admin - Media"],
    summary: "List flat media folders with cursors",
    operationId: "dashboard.media_folders.list",
    permission: PERMISSIONS.MEDIA_VIEW,
    when: "Use when listing media library folders.",
    request: { query: z.object({
        cursor: z.string().max(2_000).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
    }) },
    responses: { 200: jsonResponse("Folder page", successEnvelope(z.object({
        folders: z.array(mediaFolderSchema), pagination: cursorPaginationSchema,
    }))), },
    errors: [409],
});
app.openapi(listFoldersRoute, async (c) => ok(c, await listMediaFolders(c.get("db"), c.req.valid("query"))));

const createFolderRoute = createRoute({
    method: "post", path: "/folders", tags: ["Admin - Media"], summary: "Create a flat media folder",
    operationId: "dashboard.media_folders.create",
    permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS,
    when: "Use when creating a media library folder.",
    request: { body: jsonBody(createFolderSchema) },
    responses: { 201: jsonResponse("Folder created", successEnvelope(z.object({ folder: mediaFolderSchema }))) },
    errors: [409],
});
app.openapi(createFolderRoute, async (c) => created(c, { folder: await createMediaFolder(c.get("db"), c.req.valid("json").name) }));

const updateFolderRoute = createRoute({
    method: "put", path: "/folders/{id}", tags: ["Admin - Media"], summary: "Rename a media folder with CAS",
    operationId: "dashboard.media_folders.update",
    permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS,
    agent: { revision: "required" },
    when: "Use when renaming a media library folder.",
    request: { params: idParam, body: jsonBody(updateFolderSchema) },
    responses: { 200: jsonResponse("Folder renamed", successEnvelope(z.object({ folder: mediaFolderSchema }))) },
    errors: [409],
});
app.openapi(updateFolderRoute, async (c) => {
    const body = c.req.valid("json");
    return ok(c, { folder: await updateMediaFolder(c.get("db"), c.req.valid("param").id, body.name, body.expectedVersion) });
});

const deleteFolderRoute = createRoute({
    method: "delete", path: "/folders/{id}", tags: ["Admin - Media"], summary: "Delete a media folder with CAS",
    operationId: "dashboard.media_folders.delete",
    permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS,
    agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
    when: "Use when deleting a media library folder.",
    request: { params: idParam, query: z.object({ expectedVersion: z.coerce.number().int().min(1) }) },
    responses: { 204: noContentResponse },
    errors: [409],
});
app.openapi(deleteFolderRoute, async (c) => {
    await deleteMediaFolder(c.get("db"), c.req.valid("param").id, c.req.valid("query").expectedVersion);
    return noContent(c);
});

// Static reads must precede the single-segment detail route.
app.openapi(getMediaRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    return ok(c, { file: fileWire(await getMediaFile(c.get("db"), c.req.valid("param").id)) });
});

export { app as adminMediaRoutes };
