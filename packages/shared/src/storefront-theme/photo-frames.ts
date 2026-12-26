// The frames a page draws every product photo in. No import that runs: the
// product page's script reads the ratios and must not carry the theme's schemas.
import type { StorefrontImageRatio } from "./tokens";

/** A frame as it is drawn. */
export type StorefrontPhotoFrame = Exclude<StorefrontImageRatio, "auto">;
/** Each frame's width over its height. */
export const STOREFRONT_PHOTO_FRAMES = { square: 1, portrait: 4 / 5, phone: 3 / 4, landscape: 4 / 3 } as const satisfies Record<StorefrontPhotoFrame, number>;
