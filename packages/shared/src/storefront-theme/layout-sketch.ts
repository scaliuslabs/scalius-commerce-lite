// A layout in a few words, for its small picture: what the dashboard draws in
// every form and in the customiser (`LayoutPicture`), taken from the layout
// itself, so a changed layout has a changed picture. Kept to what a picture
// can show, so a list of layouts stays small.
import { z } from "zod";
import { STOREFRONT_LISTING_FILTERS } from "./blocks";
import { STOREFRONT_READING_HEADINGS, STOREFRONT_READING_IMAGES, STOREFRONT_READING_WIDTHS } from "./content-blocks";
import type { StorefrontLayout } from "./layout-shape";
import { STOREFRONT_PRODUCT_DETAILS, STOREFRONT_PRODUCT_DETAILS_AT, STOREFRONT_PRODUCT_PHOTOS } from "./product-layouts";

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
    photos: z.enum(STOREFRONT_PRODUCT_PHOTOS),
    details: z.enum(STOREFRONT_PRODUCT_DETAILS),
    detailsAt: z.enum(STOREFRONT_PRODUCT_DETAILS_AT),
    /** The modules below, in order. */
    below: z.array(z.string()).max(12),
  }),
  z.object({
    kind: z.literal("collection"), ...around,
    view: z.enum(["pictures", "rows", "overview"]),
    filters: z.enum(STOREFRONT_LISTING_FILTERS),
  }),
  z.object({ kind: z.literal("page"), ...around, ...reading }),
  z.object({ kind: z.literal("post"), ...around, ...reading, byline: z.boolean() }),
]);
export type StorefrontLayoutSketch = z.infer<typeof storefrontLayoutSketchSchema>;

const VIEWS: Readonly<Record<string, "rows" | "overview">> = { rows: "rows", overview: "overview" };

export function storefrontLayoutSketch(layout: StorefrontLayout): StorefrontLayoutSketch {
  const types = (sections: StorefrontLayout["sections"]) => sections.filter((section) => !section.hidden).map((section) => section.type).slice(0, 6);
  const sides = { before: types(layout.sections.slice(0, layout.main)), after: types(layout.sections.slice(layout.main)) };
  switch (layout.kind) {
    case "product": {
      return { kind: "product", ...sides, photos: layout.product.photos, details: layout.product.details, detailsAt: layout.product.detailsAt, below: layout.product.below.slice(0, 12) };
    }
    case "collection":
      return {
        kind: "collection", ...sides,
        view: VIEWS[layout.listing.layout.variant] ?? "pictures",
        filters: layout.listing.filters,
      };
    case "page":
      return { kind: "page", ...sides, ...layout.page };
    case "post":
      return { kind: "post", ...sides, ...layout.post };
  }
}
