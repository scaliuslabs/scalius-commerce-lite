/**
 * The image slots of the product's photos (ProductGallery.astro), shared by
 * its markup and the page's preload, so both name the same file.
 */
import { storefrontPhotoFrameOf, type StorefrontPhotoFrame } from "@scalius/shared/storefront-theme/photo-frame";
import type { StorefrontProductChoices } from "@scalius/shared/storefront-theme";
import { capSizesDensity, type ImageSlot } from "@/lib/responsive-image";

/** The large view's file: the 1600 rendition. */
export const LARGE_PHOTO_WIDTH = 1600;

type Photos = Pick<StorefrontProductChoices, "photos" | "width" | "phonePhotos">;

export { LISTED_PHOTOS } from "./gallery-listed";

/** One large at a time with small ones to choose from. */
export const isOneAtATime = (photos: Photos["photos"]): boolean => photos === "left" || photos === "right" || photos === "below";

/** The one frame of a product's photos: the nearest to its first photo's shape, the theme's when that is unknown. */
export function productPhotoFrame(first: number | null, theme: StorefrontPhotoFrame): StorefrontPhotoFrame {
  return first ? storefrontPhotoFrameOf([first], ["square", "portrait", "landscape"]) : theme;
}

/** A photo of a `column` keeps its own shape, between 2:3 and 16:9. */
export function ownPhotoRatio(ratio: number): number {
  return Math.round(Math.min(16 / 9, Math.max(2 / 3, ratio)) * 10_000) / 10_000;
}

/** Where the small photos stand: on a phone, on a computer. */
export function photoStrip({ photos, phonePhotos }: Photos, count: number): { phone: boolean; computer: boolean } {
  return { phone: phonePhotos === "small" && count > 1, computer: isOneAtATime(photos) && count > 1 };
}

/** The share of a computer's page the photos take, by the theme's width. */
const SHARE = { half: 50, large: 62, edge: 66 } as const satisfies Record<Photos["width"], number>;

/** The photo: a phone's width, half a tablet's, then its column's. DPR 3 phones fetch about 2x pixels. */
export function productPhotoSlot({ photos, width }: Pick<Photos, "photos" | "width">): ImageSlot {
  const share = Math.round(photos === "grid" ? SHARE[width] / 2 : photos === "left" || photos === "right" ? SHARE[width] - 6 : photos === "slider" ? SHARE[width] * 0.86 : SHARE[width]);
  return { width: 960, sizes: capSizesDensity(`(max-width: 767px) 100vw, (max-width: 1023px) 50vw, min(${share}vw, ${Math.round(share * 14.4)}px)`) };
}

/** A small photo is at most 90px wide: DPR 3 needs no more than the 296 step. */
export const STRIP_PHOTO_SLOT: ImageSlot = { width: 144, sizes: "80px", maxWidth: 296 };
