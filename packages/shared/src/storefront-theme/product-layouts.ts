// The ways the product page can stand. One page, one set of parts: each choice
// is one row of pictures in the customiser and free to combine with every
// other. Nothing here depends on the goods: what a merchant chose is drawn,
// and where a product has too little for it (one photo, no facts) that part is
// simply shorter.

/**
 * The photos on a computer: one large with small ones at its `left`, `right`
 * or `below` it; all of them in a `grid` of two or one under another
 * (`stack`); or in a row that slides, the next one in sight (`slider`).
 */
export const STOREFRONT_PRODUCT_PHOTOS = ["left", "right", "below", "grid", "stack", "slider"] as const;
/** How much of the page the photos take: half, more than half, or to the edge of the window. */
export const STOREFRONT_PRODUCT_WIDTHS = ["half", "large", "edge"] as const;
/** How a phone says that there are more photos. */
export const STOREFRONT_PRODUCT_PHONE_PHOTOS = ["small", "dots", "number", "peek"] as const;
/** Options that are words. */
export const STOREFRONT_OPTION_WORDS = ["soft", "joined", "pills", "list"] as const;
/** Options that are colours or have photos. */
export const STOREFRONT_OPTION_COLOURS = ["dots", "photos", "named", "words", "list"] as const;
/** The key facts beside the buying part. */
export const STOREFRONT_PRODUCT_FACTS = ["none", "line", "table", "signs"] as const;
/** How the description and what follows it is read. */
export const STOREFRONT_PRODUCT_DETAILS = ["open", "folds", "tabs", "more"] as const;
export const STOREFRONT_PRODUCT_DETAILS_AT = ["beside", "below"] as const;
export const STOREFRONT_PRODUCT_BUTTONS = ["one", "stacked", "side"] as const;
export const STOREFRONT_PRODUCT_AMOUNTS = ["beside", "above", "cart"] as const;
/** The bar with price and button that stays while the page moves. */
export const STOREFRONT_PRODUCT_BARS = ["none", "phone", "both"] as const;

export interface StorefrontProductChoices {
  photos: (typeof STOREFRONT_PRODUCT_PHOTOS)[number];
  width: (typeof STOREFRONT_PRODUCT_WIDTHS)[number];
  phonePhotos: (typeof STOREFRONT_PRODUCT_PHONE_PHOTOS)[number];
  optionWords: (typeof STOREFRONT_OPTION_WORDS)[number];
  optionColours: (typeof STOREFRONT_OPTION_COLOURS)[number];
  facts: (typeof STOREFRONT_PRODUCT_FACTS)[number];
  details: (typeof STOREFRONT_PRODUCT_DETAILS)[number];
  detailsAt: (typeof STOREFRONT_PRODUCT_DETAILS_AT)[number];
  /** `one` is Add to cart, or Buy now with `buyNow`; two are both. */
  buttons: (typeof STOREFRONT_PRODUCT_BUTTONS)[number];
  buyNow: boolean;
  amount: (typeof STOREFRONT_PRODUCT_AMOUNTS)[number];
  /** The main button says what is paid. */
  sum: boolean;
  bar: (typeof STOREFRONT_PRODUCT_BARS)[number];
}

/** What a page starts from where a theme says nothing else. */
export const STOREFRONT_PRODUCT_CHOICES: StorefrontProductChoices = {
  photos: "left", width: "half", phonePhotos: "small", optionWords: "soft", optionColours: "dots", facts: "line",
  details: "folds", detailsAt: "beside", buttons: "one", buyNow: false, amount: "beside", sum: false, bar: "phone",
};
