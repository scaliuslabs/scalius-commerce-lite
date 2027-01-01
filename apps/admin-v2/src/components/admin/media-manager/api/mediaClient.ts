import { unixToDate } from "@scalius/shared/timestamps";
import {
  deleteApiV1AdminMediaByIdPermanent,
  deleteApiV1AdminMediaFoldersById,
  deleteApiV1AdminMediaUploadsById,
  getApiV1AdminMedia,
  getApiV1AdminMediaPendingRenditions,
  getApiV1AdminMediaById,
  getApiV1AdminMediaByIdUsage,
  getApiV1AdminMediaFolders,
  getApiV1AdminMediaUploadsById,
  patchApiV1AdminMediaById,
  postApiV1AdminMediaByIdRestore,
  postApiV1AdminMediaByIdTrash,
  postApiV1AdminMediaFolders,
  postApiV1AdminMediaMove,
  postApiV1AdminMediaUploads,
  postApiV1AdminMediaUploadsByIdComplete,
  putApiV1AdminMediaByIdMeasured,
  putApiV1AdminMediaFoldersById,
} from "@scalius/api-client/sdk";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { apiData, type ApiBody, type ApiResult } from "~/lib/api";
import type { MediaApiResponse, LibraryMediaFile, MediaFilterOptions, MediaFolder } from "../types";

import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { mediaText } from "~/i18n/media";
import type { EncodedMediaVariants } from "../utils/media-variants";
import type { MeasuredPhoto } from "../utils/photo-measure";
import { MerchantError } from "~/lib/merchant-error";

/** Same-origin proxy path, below the runtime dashboard base path. */
const MEDIA_API = withDashboardBasePath("/api/v1/admin/media");

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

type MediaListFileDto = ApiResult<typeof getApiV1AdminMedia>["files"][number];
/** Single-file responses (upload, trash, restore…) carry no usage; list pages do. */
export type MediaFileDto = Omit<MediaListFileDto, "usageCount" | "keptForOrders">
  & Partial<Pick<MediaListFileDto, "usageCount" | "keptForOrders">>;
export type MediaUsage = ApiResult<typeof getApiV1AdminMediaByIdUsage>;
type MediaFolderDto = ApiResult<typeof getApiV1AdminMediaFolders>["folders"][number];
export type MediaUploadSession = ApiResult<typeof getApiV1AdminMediaUploadsById>["session"];

function date(value: string | number | Date | null | undefined): Date {
  return unixToDate(value) ?? new Date(0);
}

export function toMediaFile(file: MediaFileDto): LibraryMediaFile {
  return {
    id: file.id,
    url: file.url,
    filename: file.filename,
    objectKey: file.objectKey,
    kind: file.kind,
    size: file.size,
    mimeType: file.mimeType,
    altText: file.altText ?? null,
    caption: file.caption ?? null,
    width: file.width ?? null,
    height: file.height ?? null,
    variantWidth: file.variantWidth ?? null,
    ground: file.ground ?? null,
    focus: file.focus ?? null,
    durationMs: file.durationMs ?? null,
    posterMediaId: file.posterMediaId ?? null,
    posterUrl: file.posterUrl,
    folderId: file.folderId,
    status: file.status,
    version: file.revision,
    createdAt: date(file.createdAt),
    updatedAt: date(file.updatedAt),
    trashedAt: file.trashedAt == null ? null : date(file.trashedAt),
    deletedAt: file.deletedAt == null ? null : date(file.deletedAt),
    usageCount: file.usageCount ?? 0,
    keptForOrders: file.keptForOrders ?? false,
  };
}

function toFolder(folder: MediaFolderDto): MediaFolder {
  return {
    id: folder.id,
    name: folder.name,
    version: folder.version,
    createdAt: date(folder.createdAt),
    updatedAt: date(folder.updatedAt),
    deletedAt: folder.deletedAt == null ? null : date(folder.deletedAt),
  };
}

// Binary uploads (parts, renditions, originals) have requests of their own:
// the SDK transport sends JSON text bodies only.
async function parseDirectResponse<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  const failed = () => new AdminApiResponseError(mediaText("serverError"), response.ok ? 502 : response.status);
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.success === false || body.data === undefined) throw failed();
  return body.data;
}

async function fetchBytes(path: string): Promise<Blob> {
  const response = await fetch(`${MEDIA_API}/${path}`, { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new AdminApiResponseError(mediaText("serverError"), response.status);
  return response.blob();
}

export class MediaApiClient {
  static async fetchFiles(
    cursor: string | undefined,
    limit: number,
    filters: Partial<MediaFilterOptions>,
  ): Promise<MediaApiResponse> {
    const data = await apiData(getApiV1AdminMedia({ query: {
      cursor,
      limit,
      search: filters.search?.trim() || undefined,
      folderId: filters.folderId === undefined ? undefined : filters.folderId ?? "root",
      sortBy: filters.sortBy,
      sortOrder: filters.sortOrder,
      kind: filters.kind,
      view: filters.view,
    } }));
    return { files: data.files.map(toMediaFile), pagination: { limit, hasMore: data.nextCursor !== null, nextCursor: data.nextCursor } };
  }

  /** Fetch the authoritative version independently of library filters and pagination. */
  static async fetchFile(id: string): Promise<LibraryMediaFile | null> {
    try {
      const data = await apiData(getApiV1AdminMediaById({ path: { id } }));
      return toMediaFile(data.file);
    } catch (error) {
      if (error instanceof AdminApiResponseError && error.status === 404) return null;
      throw error;
    }
  }

  /** Where one file is used (products first) and how many past orders keep it. */
  static async fetchUsage(fileId: string): Promise<MediaUsage> {
    return apiData(getApiV1AdminMediaByIdUsage({ path: { id: fileId } }));
  }

  static async fetchFolders(): Promise<MediaFolder[]> {
    const folders: MediaFolder[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const data = await apiData(getApiV1AdminMediaFolders({ query: { cursor, limit: 100 } }));
      folders.push(...data.folders.map(toFolder));
      if (!data.pagination.hasMore || !data.pagination.nextCursor) break;
      if (page === 19) {
        throw new MerchantError(mediaText("tooManyFolders"));
      }
      cursor = data.pagination.nextCursor;
    }
    return folders;
  }

  static async createFolder(name: string): Promise<MediaFolder> {
    const data = await apiData(postApiV1AdminMediaFolders({ body: { name } }));
    return toFolder(data.folder);
  }

  static async renameFolder(folder: MediaFolder, name: string): Promise<MediaFolder> {
    const data = await apiData(putApiV1AdminMediaFoldersById({
      path: { id: folder.id },
      body: { name, expectedVersion: folder.version },
    }));
    return toFolder(data.folder);
  }

  static async deleteFolder(folder: MediaFolder): Promise<void> {
    await apiData(deleteApiV1AdminMediaFoldersById({
      path: { id: folder.id },
      query: { expectedVersion: folder.version },
    }));
  }

  static async updateFile(
    file: LibraryMediaFile,
    updates: Omit<ApiBody<typeof patchApiV1AdminMediaById>, "expectedRevision">,
  ): Promise<LibraryMediaFile> {
    const data = await apiData(patchApiV1AdminMediaById({
      path: { id: file.id },
      body: { expectedRevision: file.version, ...updates },
    }));
    return toMediaFile(data.file);
  }

  static async trashFile(file: LibraryMediaFile): Promise<LibraryMediaFile> {
    const data = await apiData(postApiV1AdminMediaByIdTrash({
      path: { id: file.id },
      body: { expectedRevision: file.version },
    }));
    return toMediaFile(data.file);
  }

  static async restoreFile(file: LibraryMediaFile): Promise<LibraryMediaFile> {
    const data = await apiData(postApiV1AdminMediaByIdRestore({
      path: { id: file.id },
      body: { expectedRevision: file.version },
    }));
    return toMediaFile(data.file);
  }

  static async permanentlyDeleteFile(file: LibraryMediaFile): Promise<void> {
    await apiData(deleteApiV1AdminMediaByIdPermanent({
      path: { id: file.id },
      query: { expectedRevision: file.version },
    }));
  }

  static async moveFiles(files: LibraryMediaFile[], folderId: string | null): Promise<number> {
    const data = await apiData(postApiV1AdminMediaMove({ body: {
      items: files.map((file) => ({ id: file.id, expectedRevision: file.version })),
      folderId,
    } }));
    return data.movedCount;
  }

  static async initiateUpload(input: ApiBody<typeof postApiV1AdminMediaUploads>): Promise<MediaUploadSession> {
    return (await apiData(postApiV1AdminMediaUploads({ body: input }))).session;
  }

  static async getUpload(sessionId: string): Promise<MediaUploadSession> {
    return (await apiData(getApiV1AdminMediaUploadsById({ path: { id: sessionId } }))).session;
  }

  /** Sends one part and says how many of its bytes are gone: `fetch` can't, and a phone photo is a single part. */
  static async uploadPart(sessionId: string, partNumber: number, blob: Blob, options: { signal: AbortSignal; onSent: (bytes: number) => void }): Promise<void> {
    const response = await new Promise<Response>((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("PUT", `${MEDIA_API}/uploads/${encodeURIComponent(sessionId)}/parts/${partNumber}`);
      request.setRequestHeader("content-type", "application/octet-stream");
      request.upload.addEventListener("progress", (event) => options.onSent(Math.min(event.loaded, blob.size)));
      request.addEventListener("load", () => resolve(new Response(request.responseText || null, { status: request.status })));
      // As `fetch` says it, for whoever asks what kind of failure it was.
      request.addEventListener("error", () => reject(new TypeError("Failed to send the part")));
      request.addEventListener("abort", () => reject(new DOMException("The upload was stopped", "AbortError")));
      options.signal.addEventListener("abort", () => request.abort(), { once: true });
      request.send(blob);
    });
    await parseDirectResponse(response);
  }

  /** Commits the original; this browser then uploads the renditions (`saveVariants`). */
  static async completeUpload(sessionId: string): Promise<LibraryMediaFile> {
    const data = await apiData(postApiV1AdminMediaUploadsByIdComplete({
      path: { id: sessionId },
    }));
    return toMediaFile(data.file);
  }

  static async saveVariants(fileId: string, variants: EncodedMediaVariants): Promise<LibraryMediaFile> {
    const form = new FormData();
    form.set("width", String(variants.width));
    form.set("height", String(variants.height));
    form.set("ground", variants.ground);
    form.set("focus", `${variants.focus.x},${variants.focus.y}`);
    for (const [width, blob] of variants.files) form.set(`w${width}`, blob, `${width}.webp`);
    const response = await fetch(`${MEDIA_API}/${encodeURIComponent(fileId)}/variants`, {
      method: "POST",
      credentials: "same-origin",
      body: form,
    });
    const data = await parseDirectResponse<{ file: MediaFileDto }>(response);
    return toMediaFile(data.file);
  }

  static fetchOriginal(fileId: string): Promise<Blob> {
    return fetchBytes(`${encodeURIComponent(fileId)}/original`);
  }

  /** One stored rendition, over the dashboard's own origin: a script may not read the media address's pixels. */
  static fetchRendition(fileId: string, width: number): Promise<Blob> {
    return fetchBytes(`${encodeURIComponent(fileId)}/variants/${width}`);
  }

  static async saveMeasured(fileId: string, measured: MeasuredPhoto): Promise<void> {
    await apiData(putApiV1AdminMediaByIdMeasured({ path: { id: fileId }, body: measured }));
  }

  /**
   * A page of images the browser still has work with, without usage counts:
   * those that lack renditions, then those with them that nobody measured
   * (never with `only`). Oldest first.
   */
  static async fetchFilesMissingVariants(cursor: string | undefined, limit: number, only?: "renditions"): Promise<MediaApiResponse> {
    const data = await apiData(getApiV1AdminMediaPendingRenditions({ query: { cursor, limit, only } }));
    return { files: data.files.map(toMediaFile), pagination: { limit, hasMore: data.nextCursor !== null, nextCursor: data.nextCursor } };
  }

  static async abortUpload(sessionId: string): Promise<void> {
    await apiData(deleteApiV1AdminMediaUploadsById({ path: { id: sessionId } }));
  }
}
