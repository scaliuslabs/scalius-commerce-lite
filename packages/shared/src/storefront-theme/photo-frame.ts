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

/** The frame a token draws; `auto` is tall until a page's photos decide. */
export function storefrontPhotoFrame(ratio: StorefrontImageRatio): StorefrontPhotoFrame {
  return ratio === "auto" ? "portrait" : ratio;
}

/** The frame most of these photos (width over height) are nearest to; the first in the list wins a draw, and no photo is tall. */
export function storefrontPhotoFrameOf(aspects: Iterable<number>): StorefrontPhotoFrame {
  const frames = Object.entries(STOREFRONT_PHOTO_FRAMES) as Array<[StorefrontPhotoFrame, number]>;
  const votes = new Map<StorefrontPhotoFrame, number>();
  for (const aspect of aspects) {
    if (!(aspect > 0) || !Number.isFinite(aspect)) continue;
    const away = (ratio: number) => Math.abs(Math.log(aspect / ratio));
    const [nearest] = frames.reduce((best, frame) => (away(frame[1]) < away(best[1]) ? frame : best));
    votes.set(nearest, (votes.get(nearest) ?? 0) + 1);
  }
  return frames.reduce<StorefrontPhotoFrame | null>((best, [frame]) => ((votes.get(frame) ?? 0) > (best ? votes.get(best)! : 0) ? frame : best), null) ?? storefrontPhotoFrame("auto");
}
