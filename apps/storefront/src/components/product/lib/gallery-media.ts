/**
 * The product page's media, in one order shared by the gallery and the page's
 * LCP preload, so the preload always names the file the first paint shows.
 *
 * - Photos and uploaded videos in the merchant's order, but never a video
 *   first while there is a photo: the first must be there at once.
 * - A video's poster stands in for it until the buyer presses play.
 * - A photo that belongs to a SKU is shown while the choice still allows that
 *   SKU (`photosForChoice`), so the photo and the choice always agree.
 */
import type { Product, ProductMedia, ProductVariant } from "@/lib/api";
import { hasProductImage, resolveProductImageUrl } from "@/lib/product-media";
import { pageDigits } from "@/lib/checkout-text";
import { photosForChoice } from "./choice-photos";

export interface PageGalleryItem {
  /** The product media id. */
  id: string;
  mediaId: string | null;
  kind: "image" | "video";
  /** Image: the CDN URL every slot derives from. Video: the file or embed URL. */
  url: string;
  /** Video: the poster's base URL (a slot sizes it); null without one. */
  posterUrl: string | null;
  altText: string;
  /** Video: "0:32"; null when unknown. */
  duration: string | null;
  isPrimary: boolean;
  /** Width / height from the stored media dimensions; null when unknown. */
  aspectRatio: number | null;
}

/** A stored file's width / height, or null when either side is unknown. */
export function mediaAspectRatio(media: { width?: number | null; height?: number | null }): number | null {
  const { width, height } = media;
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0 ? width / height : null;
}

export function formatVideoDuration(durationMs: number | null): string | null {
  if (!durationMs || durationMs <= 0) return null;
  const totalSeconds = Math.round(durationMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  // In the page's digits ("১:০৫" on a Bangla page).
  return pageDigits(`${minutes}:${seconds}`);
}

/**
 * A SKU photo's words when the merchant wrote none: the product and the
 * option values every SKU showing it shares ("Echo Mini Speaker, Black"), so
 * each thumbnail says which choice it shows instead of repeating the name.
 */
function variantPhotoAlt(
  productName: string,
  mediaId: string,
  variants: ReadonlyArray<Pick<ProductVariant, "imageId" | "selectedOptions">>,
): string | null {
  const users = variants.filter((variant) => variant.imageId === mediaId);
  if (users.length === 0) return null;
  const shared = users[0]!.selectedOptions.filter((option) =>
    users.every((variant) => variant.selectedOptions.some((other) =>
      other.optionDefinitionId === option.optionDefinitionId && other.optionValueId === option.optionValueId)),
  );
  const values = shared.map((option) => option.value?.trim()).filter(Boolean);
  return values.length > 0 ? `${productName}, ${values.join(" / ")}` : null;
}

export function productGalleryItems(
  product: Pick<Product, "name" | "imageAlt" | "imageUrl" | "imageMediaId">,
  media: readonly ProductMedia[],
  variants: ReadonlyArray<Pick<ProductVariant, "imageId" | "selectedOptions">> = [],
): PageGalleryItem[] {
  const fallbackAlt = product.imageAlt?.trim() || product.name;
  const items = media
    .filter((item) => (item.kind === "video" ? Boolean(item.url) : hasProductImage(item.url)))
    .sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id))
    .map((item): PageGalleryItem => ({
      id: item.id,
      mediaId: item.mediaId,
      kind: item.kind,
      url: item.kind === "video" ? item.url : resolveProductImageUrl(item.url),
      posterUrl: item.kind === "video" && item.posterUrl ? resolveProductImageUrl(item.posterUrl) : null,
      altText: item.altText?.trim() || (item.kind === "image" ? variantPhotoAlt(product.name, item.id, variants) : null) || fallbackAlt,
      duration: item.kind === "video" ? formatVideoDuration(item.durationMs) : null,
      isPrimary: item.isPrimary,
      aspectRatio: mediaAspectRatio(item),
    }));
  // The product's own photo stands alone where nothing is attached to it.
  if (items.length === 0 && hasProductImage(product.imageUrl)) {
    return [{ id: "", mediaId: product.imageMediaId ?? null, kind: "image", url: resolveProductImageUrl(product.imageUrl), posterUrl: null, altText: fallbackAlt, duration: null, isPrimary: true, aspectRatio: null }];
  }
  const first = items.findIndex((item) => item.isPrimary && item.kind === "image");
  const lead = first >= 0 ? first : items.findIndex((item) => item.kind === "image");
  return lead > 0 ? [items[lead]!, ...items.slice(0, lead), ...items.slice(lead + 1)] : items;
}

/**
 * The gallery as the page opens it: what the opening choice shows, in order,
 * then the photos of other choices, hidden. `allowed`: the photos of the SKUs
 * the choice still allows, "" for one without a photo of its own.
 */
export function openingGallery(product: Parameters<typeof productGalleryItems>[0], media: readonly ProductMedia[], variants: ReadonlyArray<Pick<ProductVariant, "imageId" | "selectedOptions">>, allowed?: readonly string[]) {
  const items = productGalleryItems(product, media, variants);
  const byId = new Map(items.map((item) => [item.id, item]));
  const order = items.map(({ id }) => id);
  const owned = new Set(variants.map(({ imageId }) => imageId ?? "").filter((id) => byId.has(id)));
  const shown = photosForChoice(order, owned, new Set(allowed ?? [...owned, ""]));
  const listed = [...shown, ...order.filter((id) => !shown.includes(id))].map((id, at) => ({ ...byId.get(id)!, at, hidden: at >= shown.length }));
  return { order, owned: [...owned], listed, total: shown.length };
}
