import { MARKET_SUBFOLDER_PATTERN } from "./markets";
import { STOREFRONT_ROUTE_SEGMENTS } from "./storefront-route-segments";

export const CANONICAL_PATH_MAX_LENGTH = 2048;

export type CanonicalResourceKind =
  "product" | "category" | "collection" | "brand" | "article" | "page";

const CANONICAL_SLUG_SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CANONICAL_COLLECTION_SEGMENT_PATTERN =
  /^(?:col_[A-Za-z0-9_-]+|[A-Za-z0-9_-]{18,32})$/;
// Every storefront route, and the dashboard's own path on a shared host.
const RESERVED_PAGE_CANONICAL_SEGMENTS: ReadonlySet<string> = new Set([...STOREFRONT_ROUTE_SEGMENTS, "admin"]);

export function normalizeCanonicalPathInput(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function isValidCanonicalPath(value: string): boolean {
  if (!value || value.length > CANONICAL_PATH_MAX_LENGTH) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (value.includes("\\") || value.includes("?") || value.includes("#")) {
    return false;
  }
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }

  try {
    const parsed = new URL(value, "https://store.example");
    return (
      parsed.origin === "https://store.example" &&
      parsed.pathname === value &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

export function normalizeCanonicalPath(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeCanonicalPathInput(value);
  if (!normalized) return null;
  return isValidCanonicalPath(normalized) ? normalized : null;
}

function getResourceCanonicalSegment(
  kind: CanonicalResourceKind,
  value: string,
): string | null {
  if (kind === "page") {
    if (!value.startsWith("/")) return null;
    const segment = value.slice(1);
    return segment && !segment.includes("/") ? segment : null;
  }

  const prefix =
    kind === "article"
      ? "/blog/"
      : `/${kind === "category" ? "categories" : `${kind}s`}/`;
  if (!value.startsWith(prefix)) return null;

  const segment = value.slice(prefix.length);
  return segment && !segment.includes("/") ? segment : null;
}

export function getResourceCanonicalPathSegment(
  kind: CanonicalResourceKind,
  value: string,
): string | null {
  if (!isValidResourceCanonicalPath(kind, value)) return null;
  return getResourceCanonicalSegment(kind, value);
}

export function isValidResourceCanonicalPath(
  kind: CanonicalResourceKind,
  value: string,
): boolean {
  if (!isValidCanonicalPath(value)) return false;

  const segment = getResourceCanonicalSegment(kind, value);
  if (!segment) return false;
  if (kind === "collection") {
    return CANONICAL_COLLECTION_SEGMENT_PATTERN.test(segment);
  }
  if (!CANONICAL_SLUG_SEGMENT_PATTERN.test(segment)) return false;

  // `<locale>-<country>` (`en-in`) and `<locale>` (`bn`) are subfolder presences, never a page.
  return kind !== "page" || (!RESERVED_PAGE_CANONICAL_SEGMENTS.has(segment) && !MARKET_SUBFOLDER_PATTERN.test(segment));
}

export function normalizeResourceCanonicalPath(
  kind: CanonicalResourceKind,
  value: string | null | undefined,
): string | null {
  const normalized = normalizeCanonicalPathInput(value);
  if (!normalized) return null;
  return isValidResourceCanonicalPath(kind, normalized) ? normalized : null;
}

/** A page's or an article's own storefront path. */
export function contentEntryPath(contentType: "page" | "article", slug: string): string {
  return contentType === "article" ? `/blog/${slug}` : `/${slug}`;
}

/** The search engine fields every catalogue and content resource has (an SEO app's patch: a field left out keeps its value). */
export interface ResourceSeoPatch {
  metaTitle?: string | null;
  metaDescription?: string | null;
  canonicalPath?: string | null;
  noIndex?: boolean;
  excludeFromSitemap?: boolean;
}

/**
 * A canonical override of a resource whose only canonical route is its own
 * handle's (`/categories/<handle>`, `/brands/<handle>`): null (the route
 * itself), or exactly that route until URL aliases are supported. Returns the
 * value to store, or throws `message`.
 */
export function ownHandleCanonicalPath(kind: "category" | "brand" | "product", handle: string, value: string | null): string | null {
  const path = normalizeCanonicalPathInput(value);
  if (path === null) return null;
  const own = `/${kind === "category" ? "categories" : `${kind}s`}/${handle}`;
  if (!isValidResourceCanonicalPath(kind, path) || path !== own) {
    throw new RangeError(`Canonical path must be this ${kind}'s own route (${own}) until URL aliases are supported, or blank.`);
  }
  return path;
}
