// The five ways the product page stands. One page, one set of parts: a layout
// fixes only what stands in this table, and nothing else in the storefront
// asks for a layout by its name. What a merchant decides are the choices of
// `blocks.product` (blocks.ts); a layout only says where they start.

/** What one layout fixes. */
export interface StorefrontProductLayoutSpec {
  /**
   * The photos on a computer: `one` large with small ones to choose from, all
   * of them in `pairs`, or all in a `column`. A phone always swipes them.
   */
  photos: "one" | "pairs" | "column";
  /** Columns on a wide computer: photos and buying, or the buying in a card of its own beside the facts. */
  columns: 2 | 3;
  /** The most the photos take of a phone's height, in percent, the small ones under them included. */
  phonePhoto: number;
  /** Small photos under the large one on a phone too, from five photos on. */
  phoneStrip: boolean;
  /** The product's key facts: a table beside the photo, or one line. */
  facts: "table" | "line";
  /** Where the rows (description, details, reviews and the rest) stand on a computer: beside the photos under the buttons, or below them. */
  rows: "beside" | "below";
  /** The one button of the page, and the filled one of two. */
  button: "add" | "buy";
  /** The filled button says what the buyer pays. */
  sum: boolean;
  /** Where the merchant's choices start. `fewFacts`: the layout that draws a product with too few facts for this one. */
  starts: { quantity: boolean; secondButton: boolean; emi: boolean; whatsapp: boolean; fewFacts?: { below: number; use: string } };
}

export const STOREFRONT_PRODUCT_LAYOUTS = {
  /** Goods people compare. */
  facts: {
    photos: "one", columns: 3, phonePhoto: 46, phoneStrip: true, facts: "table", rows: "below", button: "buy", sum: false,
    starts: { quantity: true, secondButton: true, emi: true, whatsapp: false, fewFacts: { below: 3, use: "quick" } },
  },
  /** Small things bought without reading. */
  quick: {
    photos: "one", columns: 2, phonePhoto: 37, phoneStrip: false, facts: "line", rows: "beside", button: "add", sum: false,
    starts: { quantity: true, secondButton: false, emi: false, whatsapp: false },
  },
  /** Things chosen by eye. */
  looks: {
    photos: "pairs", columns: 2, phonePhoto: 46, phoneStrip: false, facts: "line", rows: "beside", button: "add", sum: false,
    starts: { quantity: false, secondButton: false, emi: false, whatsapp: false },
  },
  /** One dear thing with a story. */
  stage: {
    photos: "column", columns: 2, phonePhoto: 46, phoneStrip: true, facts: "line", rows: "beside", button: "add", sum: false,
    starts: { quantity: false, secondButton: false, emi: false, whatsapp: true },
  },
  /** One product that is advertised. */
  order: {
    photos: "one", columns: 2, phonePhoto: 46, phoneStrip: false, facts: "line", rows: "beside", button: "buy", sum: true,
    starts: { quantity: true, secondButton: false, emi: false, whatsapp: true },
  },
} as const satisfies Record<string, StorefrontProductLayoutSpec>;

export type StorefrontProductLayoutId = keyof typeof STOREFRONT_PRODUCT_LAYOUTS;
export const STOREFRONT_PRODUCT_LAYOUT_IDS = Object.keys(STOREFRONT_PRODUCT_LAYOUTS) as [StorefrontProductLayoutId, ...StorefrontProductLayoutId[]];

/** A layout and its choices as they start; a choice it does not start with is taken out of what it is laid over. */
export function storefrontProductLayoutStart(layout: StorefrontProductLayoutId): { layout: StorefrontProductLayoutId } & StorefrontProductLayoutSpec["starts"] {
  const { starts }: StorefrontProductLayoutSpec = STOREFRONT_PRODUCT_LAYOUTS[layout];
  return { layout, ...starts, fewFacts: starts.fewFacts };
}
