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
    /** Parts that may come after `done`: nobody asked for them. */
    later: "[data-part='drawer-recommendations'],[data-recommendations]",
    /** A field's letters on a phone: under this, iPhones zoom the page into the field. */
    fieldText: 16,
  },
  /** Compactness (`--numbers`): px from the top of the page, at 390 x 844 and 1440 x 900. A starting point, to be settled by a study of shops. */
  compact: {
    phone: { price: 640, firstChoice: 760, buyEnd: 1000, cards: 6 },
    computer: { price: 360, firstChoice: 480, buyEnd: 800, cards: 12 },
  },
  /** Spaces between neighbours: the steps they stand on (px), how far off a step still is one, and how near a label stands to its control beside the space above it. */
  rhythm: {
    steps: [0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 56, 64, 80, 96, 128],
    off: 1,
    labelShare: 0.67,
    /** Two groups (a field and the next question) are at least this far apart. */
    groups: 12,
  },
  /** Lighthouse (`--speed`): the least score of each kind, phone profile, median of three. A cart and a checkout keep search engines out on purpose: no `seo` there. */
  speed: { performance: 95, accessibility: 100, "best-practices": 100, seo: 100 },
};
