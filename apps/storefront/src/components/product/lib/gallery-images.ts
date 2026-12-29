/**
 * Image slots of the product gallery (ProductGallery.astro), shared by the
 * SSR markup, the page's LCP preload and the media controller so a switch
 * or a preload picks exactly the rendition the visible slot would.
 *
 * `sizes` follow the gallery's CSS (in px, 16px per rem):
 * - Below 768px the photo spans the row unless a phone side rail is enabled.
 *   It sits inside the section's `px-3 sm:px-6`, and the
 *   square stage is capped at `min(55vh, 24rem)` tall, so a square photo
 *   never renders wider than 384px.
 * - From 768px the gallery is one of two equal columns, from 1024px it spans 7 of 12 columns (`gap-x-10`) of the
 *   `max-w-7xl px-8` section, 6 from 1280px, minus the thumbnail column
 *   (80px / 100px + `lg:gap-5`, or a narrow strip plus 12px) when
 *   thumbnails sit beside the photo.
 * - Stacked and grid galleries fill the column left of the sticky info
 *   column (ProductPageLayout); on phones they are one swipeable row.
 */
import { STOREFRONT_PRODUCT_LAYOUTS, type StorefrontProductLayoutId } from "@scalius/shared/storefront-theme/product-layouts";
// The gallery's script loads this file: the frames alone, never the theme document's schema.
import { STOREFRONT_PHOTO_FRAMES, type StorefrontPhotoFrame } from "@scalius/shared/storefront-theme/photo-frame";
import { capSizesDensity, type ImageSlot } from "@/lib/responsive-image";

export interface ProductGalleryLayout {
  gallery: "beside" | "stacked" | "grid";
  thumbnails: "beside" | "below";
  phoneSideThumbnails?: boolean;
  stageRatio: number;
  thumbnailSize: number | null;
}

/** A layout's photos as this gallery draws them. */
export function productGalleryLayout(layout: StorefrontProductLayoutId): ProductGalleryLayout {
  const { photos, columns } = STOREFRONT_PRODUCT_LAYOUTS[layout];
  return { gallery: ({ one: "beside", pairs: "grid", column: "stacked" } as const)[photos], thumbnails: columns === 3 ? "beside" : "below", stageRatio: 1, thumbnailSize: null };
}

/** Rendition widths: the `src` fallback of each slot and the zoom detail. */
export const GALLERY_IMAGE_WIDTHS = {
  thumbnail: 144,
  main: 960,
  zoom: 1600,
} as const;

/** A thumbnail is at most 100px wide: the 296 step covers DPR 3 (the first ladder step at or above 288). */
const THUMBNAIL_MAX_WIDTH = 296;

/**
 * The adapted stage's bounds (width / height): 2:3 portrait to 16:9
 * landscape. A photo outside them sits in the nearest bound, uncropped.
 */
export const GALLERY_STAGE_RATIO_BOUNDS = { min: 2 / 3, max: 16 / 9 } as const;

/** A ratio inside the adapted stage's bounds, rounded so the inline style stays short. */
export function boundedStageRatio(ratio: number): number {
  const bounded = Math.min(GALLERY_STAGE_RATIO_BOUNDS.max, Math.max(GALLERY_STAGE_RATIO_BOUNDS.min, ratio));
  return Math.round(bounded * 10_000) / 10_000;
}

/**
 * The stage's width / height ("adapt to image", as Dawn and Horizon do): the
 * first photo's stored ratio within bounds, so a photo fills its stage with
 * no bands. Only a photo of unknown size falls back to the variant's own
 * ratio (the portrait gallery), else the theme's photo ratio. The ratio comes from stored dimensions, so the stage never moves.
 */
export function galleryStageRatio(
  layout: ProductGalleryLayout,
  imageRatio: StorefrontPhotoFrame,
  firstPhotoRatio: number | null = null,
): number {
  if (firstPhotoRatio !== null && Number.isFinite(firstPhotoRatio) && firstPhotoRatio > 0) return boundedStageRatio(firstPhotoRatio);
  if (layout.stageRatio !== 1) return layout.stageRatio;
  return STOREFRONT_PHOTO_FRAMES[imageRatio];
}

/** Below 768px: full row width (12px gutters), capped at the 384px stage; then half the row beside the details. */
const MOBILE_MAIN_SIZES = ["(max-width: 407px) calc(100vw - 24px)", "(max-width: 767px) 384px", "(max-width: 1023px) calc(50vw - 40px)"];
const MOBILE_SIDE_MAIN_SIZES = ["(max-width: 463px) calc(100vw - 80px)", "(max-width: 767px) 384px", "(max-width: 1023px) calc(50vw - 96px)"];

function desktopMainSizes(layout: ProductGalleryLayout, railBeside: boolean): string[] {
  // Stacked: the column left of a 345px info column and a 40px gap.
  if (layout.gallery === "stacked") return ["(max-width: 1279px) calc(100vw - 449px)", "831px"];
  // Grid: two photos across (8px apart) left of a 400px/480px info column.
  if (layout.gallery === "grid") return ["(max-width: 1279px) calc(50vw - 256px)", "344px"];
  if (railBeside && layout.thumbnailSize !== null) {
    // A narrow strip (Amazon): its width plus a 12px gap.
    const rail = layout.thumbnailSize + 12;
    return [`(max-width: 1279px) calc(58.34vw - ${54 + rail}px)`, `${588 - rail}px`];
  }
  // 7/12 of (100vw - 64px gutters - 440px gaps) + 240px of spanned gaps.
  return railBeside
    ? ["(max-width: 1279px) calc(58.34vw - 154px)", "468px"]
    : ["(max-width: 1279px) calc(58.34vw - 54px)", "588px"];
}

/**
 * The main photo slot. The mobile and desktop images share it (one `sizes`
 * over every breakpoint), so both pick the same candidate and the hidden
 * one never downloads a second file.
 */
export function productGalleryMainSlot(
  layout: ProductGalleryLayout,
  hasThumbnails: boolean,
): ImageSlot {
  const railBeside = hasThumbnails && layout.thumbnails === "beside";
  return {
    width: GALLERY_IMAGE_WIDTHS.main,
    // The LCP photo: DPR 3 phones fetch about 2x pixels (capSizesDensity).
    sizes: capSizesDensity([...(railBeside && layout.phoneSideThumbnails ? MOBILE_SIDE_MAIN_SIZES : MOBILE_MAIN_SIZES), ...desktopMainSizes(layout, railBeside)].join(", ")),
  };
}

/**
 * The first thumbnails sit in the first viewport (a phone strip shows about
 * five 68px thumbnails, a computer rail about five): they load eagerly at low
 * priority, so they never paint blank after the photo. The rest stay lazy.
 */
export const GALLERY_EAGER_THUMBNAILS = 5;

/**
 * The thumbnail slot of both rails. One `sizes` covers every breakpoint (the
 * phone strip below 1024px, the computer rail from it), so the rail hidden at
 * a breakpoint names the same file as the visible one and an eager thumbnail
 * is fetched once, whichever rail shows it.
 */
export function productGalleryThumbnailSlot(layout: ProductGalleryLayout): ImageSlot {
  const phone = layout.phoneSideThumbnails ? "48px" : "68px";
  const computer = layout.thumbnailSize !== null
    ? `${layout.thumbnailSize}px`
    : layout.thumbnails === "below" ? "88px" : "(min-width: 1280px) 96px, 76px";
  return { width: GALLERY_IMAGE_WIDTHS.thumbnail, sizes: `(max-width: 1023px) ${phone}, ${computer}`, maxWidth: THUMBNAIL_MAX_WIDTH };
}
