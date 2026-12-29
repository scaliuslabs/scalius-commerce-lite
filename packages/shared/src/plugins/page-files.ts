// Files a form on an app's own storefront page takes (`routes.public[].files`,
// packages/plugin-sdk/docs/apps.md, "Files from a page"): what a declaration
// says, as this store applies it. Free of zod. Part of the versioned plugin API.
import { BUYER_UPLOAD_DECLARATION_LIMITS, BUYER_UPLOAD_ORPHAN_SECONDS, BUYER_UPLOAD_TYPES, buyerUploadBounds, type StoredUploadType } from "../buyer-uploads";
import { storeLimits, type StoreLimits } from "../capacity";

/** What a page's file may be: a photo, a PDF, or text of comma-separated values. The list only grows, at its end. */
export const PAGE_FILE_TYPES = [...BUYER_UPLOAD_TYPES, "text/csv"] as const;

export const PAGE_FILE_LIMITS = {
  /** File fields of one route. */
  fields: 5,
  maxBytes: BUYER_UPLOAD_DECLARATION_LIMITS.maxBytes,
  maxFiles: BUYER_UPLOAD_DECLARATION_LIMITS.maxFiles,
  /** 72 hours unless the app says otherwise, as every file of an app. */
  ttlSeconds: { default: BUYER_UPLOAD_ORPHAN_SECONDS, min: 60, max: 365 * 86_400 },
} as const;

/** A file field as the manifest writes it. `key` is the name of the form's `<input type="file">`. */
export interface PageFileDeclaration {
  key: string;
  accept?: readonly StoredUploadType[];
  maxBytes?: number;
  maxFiles?: number;
  ttlSeconds?: number;
}

/** The same as this store takes it: never more than its own limits. */
export interface PageFileField {
  key: string;
  accept: readonly StoredUploadType[];
  maxBytes: number;
  maxFiles: number;
  ttlSeconds: number;
}

export function pageFileField({ key, accept, ttlSeconds, ...sizes }: PageFileDeclaration, limits: Pick<StoreLimits, "uploads"> = storeLimits()): PageFileField {
  const { maxBytes, maxFiles } = buyerUploadBounds(sizes, limits);
  return { key, accept: accept?.length ? accept : BUYER_UPLOAD_TYPES, maxBytes, maxFiles, ttlSeconds: ttlSeconds ?? PAGE_FILE_LIMITS.ttlSeconds.default };
}
