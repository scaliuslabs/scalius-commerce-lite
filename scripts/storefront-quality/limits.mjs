// Every number the storefront's judges measure against, in one table: what a
// press may take, how far a page may move, how compact a page is, the steps
// its spaces stand on, and its Lighthouse scores. docs/STOREFRONT-QUALITY.md
// says how each is measured.

export const LIMITS = {
  /** A press (`--press`). */
  press: {
    /** Something the buyer sees answers by then (ms after the press). */
    answer: 100,
    /** What was asked is there by then, on fixtures. */
    done: 400,
    /** Nothing moves by itself after this. */
    settled: 500,
    /** What a press opens (a drawer, a sheet, a menu, a dialog) stands in the window by then (ms). */
    stands: 500,
    /** The page, and the pressed control under the pointer, may move this much (px). */
    page: 4,
    control: 4,
    /** What stands around a choice may move this much. */
    around: 2,
    /** The words on screen never fall below this share of what stood there before and stands there after. */
    words: 0.35,
    /** Under a resting pointer: the most a strip moves from one picture to the next (px), and how soon it stands once the pointer has left (ms). */
    restStep: 40,
    restStop: 300,
    /** A sideways row that goes on shows at least this much of the next item, and hides at least as much of it (px). */
    peek: 12,
    /** With less motion asked for, nothing may take longer than this (ms). */
    calm: 120,
    /** Parts that may come after `done`: nobody asked for them. */
    later: "[data-part='drawer-recommendations'],[data-recommendations]",
    /** A field's letters on a phone: under this, iPhones zoom the page into the field. */
    fieldText: 16,
    /** Words under this are too small to read; a badge on a photo and the cart's count may be `badgeText`. */
    text: 14,
    badgeText: 12,
    /** A field of the checkout, its label inside (px, either script). */
    field: 56,
    /** What stands under the finger for this long after a press may not pay, order or delete, unless it was pressed (ms). */
    guard: 600,
    /** A computer's menu opens after a rest and stays a moment after the pointer has left (ms). */
    menuOpens: 300,
    menuCloses: 500,
  },
  /**
   * Compactness (`--numbers`): the lowest place (px from the top of the page) the bottom of a part may stand at,
   * for a product with a one-line name. `cards`: products whose photo is at least half in view in the first 1,688 px
   * (a phone) or 1,800 px (a computer), by theme. What must stand on the first screen stands there on both `screens`
   * of a phone, as its browser leaves them.
   */
  screens: { phone: [{ width: 390, height: 664 }, { width: 360, height: 640 }], computer: [{ width: 1440, height: 900 }] },
  compact: {
    phone: { photo: 64, price: 522, firstChoice: 614, buyEnd: 844, firstCard: 230, cards: { market: 12, department: 12, daily: 12, simple: 12, boutique: 8, showroom: 10, noor: 10, other: 10 } },
    computer: { price: 360, firstChoice: 480, buyEnd: 800, firstCard: 320, cards: { other: 12 } },
  },
  /** Spaces between neighbours: the steps they stand on (px) and how far off a step still is one. */
  rhythm: {
    steps: [0, 4, 8, 12, 16, 20, 24, 32, 48, 64],
    off: 1,
    /** A space inside a group is at most this share of the space around it. */
    labelShare: 0.5,
    /** One field to the next. */
    groups: 12,
  },
  /** Lighthouse (`--speed`): the least score of each kind, phone profile, median of three. Search results, a cart and a checkout keep search engines out on purpose: no `seo` there. */
  speed: { performance: 95, accessibility: 100, "best-practices": 100, seo: 100 },
};
