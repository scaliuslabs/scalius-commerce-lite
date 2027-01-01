export interface StorefrontPictureSize { width: number; height: number }

/**
 * Pictures that belong to a thing of the shop, not to a place of the theme:
 * they are drawn at several sizes and shapes, so each has one size that suits
 * all of them.
 */
export const STOREFRONT_RECORD_PICTURES = {
  category: { width: 1200, height: 1200 },
  brand: { width: 600, height: 400 },
  post: { width: 1600, height: 900 },
  /** Browsers and phones cut it to their own shapes. */
  tabIcon: { width: 512, height: 512 },
  /** What a link to the shop shows in a chat. */
  share: { width: 1200, height: 630 },
} as const satisfies Record<string, StorefrontPictureSize>;
