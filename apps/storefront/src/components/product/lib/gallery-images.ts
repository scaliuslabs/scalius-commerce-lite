/**
 * The image slots of the product's photos (ProductGallery.astro), shared by
 * its markup and the page's preload, so both name the same file.
 */
import { storefrontPhotoFrameOf, type StorefrontPhotoFrame } from "@scalius/shared/storefront-theme/photo-frame";
import type { StorefrontProductLayoutSpec } from "@scalius/shared/storefront-theme";
import { capSizesDensity, type ImageSlot } from "@/lib/responsive-image";

/** The large view's file: the 1600 rendition. */
export const LARGE_PHOTO_WIDTH = 1600;

/** Photos of a list on a computer (`pairs`, `column`) before the rest waits in the large view. */
export const LISTED_PHOTOS = 6;

/** From this many photos on, a phone shows the small ones too (`phoneStrip`). */
const PHONE_STRIP_FROM = 5;

/** The one frame of a product's photos: the nearest to its first photo's shape, the theme's when that is unknown. */
export function productPhotoFrame(first: number | null, theme: StorefrontPhotoFrame): StorefrontPhotoFrame {
  return first ? storefrontPhotoFrameOf([first], ["square", "portrait", "landscape"]) : theme;
}

/** A photo of a `column` keeps its own shape, between 2:3 and 16:9. */
export function ownPhotoRatio(ratio: number): number {
  return Math.round(Math.min(16 / 9, Math.max(2 / 3, ratio)) * 10_000) / 10_000;
}

/** Where the small photos stand: on a phone, on a computer. */
export function photoStrip({ photos, phoneStrip }: Pick<StorefrontProductLayoutSpec, "photos" | "phoneStrip">, count: number): { phone: boolean; computer: boolean } {
  return { phone: phoneStrip && count >= PHONE_STRIP_FROM, computer: photos === "one" && count > 1 };
}

const COMPUTER_SIZES = { one: "min(42vw, 600px)", pairs: "min(42vw, 600px)", column: "min(64vw, 896px)" } as const satisfies Record<StorefrontProductLayoutSpec["photos"], string>;

/** The photo: a phone's width, half a tablet's, then its column's. DPR 3 phones fetch about 2x pixels. */
export function productPhotoSlot(photos: StorefrontProductLayoutSpec["photos"]): ImageSlot {
  return { width: 960, sizes: capSizesDensity(`(max-width: 767px) 100vw, (max-width: 1023px) 50vw, ${COMPUTER_SIZES[photos]}`) };
}

/** A small photo is at most 90px wide: DPR 3 needs no more than the 296 step. */
export const STRIP_PHOTO_SLOT: ImageSlot = { width: 144, sizes: "80px", maxWidth: 296 };
