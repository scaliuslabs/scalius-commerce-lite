// A layout in a few words, for its small picture: what the dashboard draws in
// every form and in the customiser (`LayoutPicture`), taken from the layout
// itself, so a changed layout has a changed picture. Kept to what a picture
// can show, so a list of layouts stays small.
import { z } from "zod";
import { STOREFRONT_LISTING_FILTER_SPECS } from "./blocks";
import { STOREFRONT_READING_HEADINGS, STOREFRONT_READING_IMAGES, STOREFRONT_READING_WIDTHS } from "./content-blocks";
import type { StorefrontLayout } from "./layouts";

const around = {
  /** The shown sections before and after the fixed part, by type. */
  before: z.array(z.string()).max(6),
  after: z.array(z.string()).max(6),
};
const reading = {
  width: z.enum(STOREFRONT_READING_WIDTHS),
  image: z.enum(STOREFRONT_READING_IMAGES),
  headings: z.enum(STOREFRONT_READING_HEADINGS),
  contents: z.boolean(),
};

export const storefrontLayoutSketchSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("product"), ...around,
    /** The arrangement of the product itself. */
    layout: z.enum(["facts", "quick", "looks", "stage", "order"]),
    /** The modules below, in order. */
    below: z.array(z.string()).max(8),
  }),
  z.object({
    kind: z.literal("collection"), ...around,
    view: z.enum(["pictures", "rows", "shelves"]),
    filters: z.enum(["side", "above", "button"]),
  }),
  z.object({ kind: z.literal("page"), ...around, ...reading }),
  z.object({ kind: z.literal("post"), ...around, ...reading, byline: z.boolean() }),
]);
export type StorefrontLayoutSketch = z.infer<typeof storefrontLayoutSketchSchema>;

const FILTERS = { sidebar: "side", bar: "above", drawer: "button" } as const;
/** The arrangement each kind of gallery stands for. */
const PHOTOS: Readonly<Record<string, "quick" | "looks" | "stage">> = { "thumbs-below": "quick", portrait: "looks", "image-grid": "looks", stacked: "stage" };
const VIEWS: Readonly<Record<string, "rows" | "shelves">> = { list: "rows", shelves: "shelves" };

export function storefrontLayoutSketch(layout: StorefrontLayout): StorefrontLayoutSketch {
  const types = (sections: StorefrontLayout["sections"]) => sections.filter((section) => !section.hidden).map((section) => section.type).slice(0, 6);
  const sides = { before: types(layout.sections.slice(0, layout.main)), after: types(layout.sections.slice(layout.main)) };
  switch (layout.kind) {
    case "product": {
      return { kind: "product", ...sides, layout: PHOTOS[layout.product.gallery.variant] ?? "facts", below: layout.product.below.slice(0, 8) };
    }
    case "collection":
      return {
        kind: "collection", ...sides,
        view: VIEWS[layout.listing.layout.variant] ?? "pictures",
        filters: FILTERS[STOREFRONT_LISTING_FILTER_SPECS[layout.listing.filters.style].placement],
      };
    case "page":
      return { kind: "page", ...sides, ...layout.page };
    case "post":
      return { kind: "post", ...sides, ...layout.post };
  }
}
