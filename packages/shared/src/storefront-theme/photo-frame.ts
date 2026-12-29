// The photo frames, on their own: a buyer's browser reads them (the product
// gallery), so nothing here may import the document schema.

/**
 * The frame of a product photo on cards, one for a whole page: square, tall
 * (4:5), a phone's own photo (3:4), wide (4:3), or `auto`: the shape most of
 * the page's product photos have (`storefrontPhotoFrameOf`).
 */
export const STOREFRONT_IMAGE_RATIOS = ["auto", "square", "portrait", "phone", "landscape"] as const;
export type StorefrontImageRatio = (typeof STOREFRONT_IMAGE_RATIOS)[number];
/** A frame as it is drawn. */
export type StorefrontPhotoFrame = Exclude<StorefrontImageRatio, "auto">;

/** Each frame's width over its height. */
export const STOREFRONT_PHOTO_FRAMES = { square: 1, portrait: 4 / 5, phone: 3 / 4, landscape: 4 / 3 } as const satisfies Record<StorefrontPhotoFrame, number>;
/** Each frame as the `--theme-image-ratio` of the page. */
export const STOREFRONT_PHOTO_FRAME_CSS = { square: "1 / 1", portrait: "4 / 5", phone: "3 / 4", landscape: "4 / 3" } as const satisfies Record<StorefrontPhotoFrame, string>;

/**
 * The frame most of these photos (width over height) are nearest to, of the
 * ones the theme's grid allows (tokens.ts `STOREFRONT_GRIDS`); the first
 * allowed wins a draw and stands where there is no photo.
 */
export function storefrontPhotoFrameOf(aspects: Iterable<number>, allowed: readonly StorefrontPhotoFrame[]): StorefrontPhotoFrame {
  const frames = allowed.map((frame) => [frame, STOREFRONT_PHOTO_FRAMES[frame]] as const);
  const votes = new Map<StorefrontPhotoFrame, number>();
  for (const aspect of aspects) {
    if (!(aspect > 0) || !Number.isFinite(aspect)) continue;
    const away = (ratio: number) => Math.abs(Math.log(aspect / ratio));
    const [nearest] = frames.reduce((best, frame) => (away(frame[1]) < away(best[1]) ? frame : best));
    votes.set(nearest, (votes.get(nearest) ?? 0) + 1);
  }
  return frames.reduce<StorefrontPhotoFrame | null>((best, [frame]) => ((votes.get(frame) ?? 0) > (best ? votes.get(best)! : 0) ? frame : best), null) ?? allowed[0]!;
}

/** How far a photo's shape may be from its frame and still fill it: past this the cut would take part of the product. */
export const STOREFRONT_PHOTO_FILL_WITHIN = 0.08;

/** Whether a photo (width over height) fills its frame; any other lies whole in it. A photo of unknown shape lies whole. */
export function storefrontPhotoFills(aspect: number | null | undefined, frame: StorefrontPhotoFrame): boolean {
  if (!aspect || !(aspect > 0) || !Number.isFinite(aspect)) return false;
  const ratio = STOREFRONT_PHOTO_FRAMES[frame];
  return Math.max(aspect / ratio, ratio / aspect) - 1 < STOREFRONT_PHOTO_FILL_WITHIN;
}
