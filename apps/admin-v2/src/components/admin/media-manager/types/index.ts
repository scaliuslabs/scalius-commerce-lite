import type { MediaKind } from "@scalius/shared/media-policy";
import type { MediaFocus, MediaGround } from "@scalius/shared/media-variants";

export type MediaCapability = "image" | "video" | "both";
export type MediaLibraryView = "ready" | "trash";

export interface MediaFile {
  id: string;
  url: string;
  filename: string;
  size: number;
  createdAt: Date;
  mimeType?: string;
  altText?: string | null;
  width?: number | null;
  height?: number | null;
  folderId?: string | null;
  updatedAt?: Date;
}

/** A photo's focus point; `automatic` until the merchant moves it. */
export interface MediaFilePoint extends MediaFocus {
  automatic: boolean;
}

export interface LibraryMediaFile extends MediaFile {
  objectKey: string;
  kind: MediaKind;
  mimeType: string;
  altText: string | null;
  caption: string | null;
  width: number | null;
  height: number | null;
  /** Its largest rendition; null while only the original exists. */
  variantWidth?: number | null;
  /** What lies behind the thing on the photo; null while nobody measured it. */
  ground?: MediaGround | null;
  /** The point to keep in view when a frame cuts the photo; null while nobody measured it, and for a video. */
  focus?: MediaFilePoint | null;
  durationMs: number | null;
  posterMediaId: string | null;
  posterUrl: string | null;
  folderId: string | null;
  status: "ready" | "trashed" | "deleting" | "deleted";
  version: number;
  updatedAt: Date;
  trashedAt: Date | null;
  deletedAt: Date | null;
  /** Places that show the file (products, categories, banners, theme…). */
  usageCount: number;
  /** Past orders show this picture, so it can't be deleted permanently. */
  keptForOrders: boolean;
}

/** Trash keeps a used file showing; permanent delete waits until nothing uses it. */
export function canDeletePermanently(file: Pick<LibraryMediaFile, "usageCount" | "keptForOrders">): boolean {
  return file.usageCount === 0 && !file.keptForOrders;
}

export interface MediaFolder {
  id: string;
  name: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

interface CursorPagination {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface MediaApiResponse {
  files: LibraryMediaFile[];
  pagination: CursorPagination;
}

export interface MediaFilterOptions {
  search: string;
  folderId?: string | null;
  sortBy: "createdAt" | "filename" | "size";
  sortOrder: "asc" | "desc";
  kind?: MediaKind;
  view: MediaLibraryView;
}

export interface MediaWorkspaceRouteState {
  view: MediaLibraryView;
  folderId: string | null | "all";
  search: string;
  kind?: MediaKind;
  sortBy: MediaFilterOptions["sortBy"];
  sortOrder: MediaFilterOptions["sortOrder"];
}

export interface MediaWorkspaceRouteUpdateOptions {
  replace?: boolean;
}

type UploadItemStatus = "queued" | "uploading" | "processing" | "done" | "failed";

/** Catalog keys (i18n/media) for why a file didn't upload. */
export type UploadError = "notImage" | "notVideo" | "notMedia" | "heic" | "imageTooLarge" | "videoTooLarge" | "cannotOpen" | "failed";

/** queued → uploading (%) → processing → done (then auto-dismissed), or failed with a plain reason. */
export interface UploadQueueItem {
  id: string;
  file: File;
  /** The folder that was open when the file was added. */
  folderId: string | null;
  /** null when the file was rejected before upload. */
  kind: MediaKind | null;
  status: UploadItemStatus;
  progress: number;
  /** Sent again by itself once the connection is back; nobody has to do anything. */
  waiting: boolean;
  sessionId: string | null;
  error: UploadError | null;
  warning: "variantsNotSaved" | "metadataNotSaved" | null;
  result: LibraryMediaFile | null;
}

export interface MediaManagerProps {
  /** Controlled, triggerless picker for callers opening it from a menu. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onSelect?: (file: MediaFile) => void;
  onSelectMultiple?: (files: MediaFile[]) => void;
  selectedFiles?: MediaFile[];
  unavailableFileIds?: string[];
  triggerLabel?: string;
  capability?: MediaCapability;
  dialogClassName?: string;
  trigger?: React.ReactNode;
}

export const ITEMS_PER_PAGE = 24;

export function capabilityAccept(capability: MediaCapability): string {
  if (capability === "image") return "image/jpeg,image/png,image/gif,image/webp,image/avif";
  if (capability === "video") return "video/mp4,video/webm";
  return "image/jpeg,image/png,image/gif,image/webp,image/avif,video/mp4,video/webm";
}

export function capabilityKind(capability: MediaCapability): MediaKind | undefined {
  return capability === "both" ? undefined : capability;
}

/** Catalog key (i18n/media) for the picker title: plural when several files can be chosen. */
export function chooseKey(capability: MediaCapability, multiple = false) {
  if (capability === "image") return multiple ? "chooseImages" : "chooseImage";
  if (capability === "video") return multiple ? "chooseVideos" : "chooseVideo";
  return multiple ? "chooseFiles" : "chooseFile";
}

/** Catalog key (i18n/media) for the upload limits of a capability. */
export function mediaLimitKey(capability: MediaCapability) {
  return capability === "image" ? "limitImages" : capability === "video" ? "limitVideos" : "limitBoth";
}
