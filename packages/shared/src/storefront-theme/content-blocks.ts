// The fixed part of a content page (`blocks.page`) and of a blog post
// (`blocks.post`): how the merchant's words are set, never what they say. The
// words, the photo, the author and the date are the page's own.
import { z } from "zod";
import { storefrontPictureFitSchema } from "./picture-settings";

/** How wide the words run: the measure of a text, or the whole page (tables, size charts). */
export const STOREFRONT_READING_WIDTHS = ["text", "wide"] as const;
/** Where the page's own photo stands: in the words' column, wider than they are, edge to edge above the title, or nowhere. */
export const STOREFRONT_READING_IMAGES = ["inside", "wide", "edge", "none"] as const;
/** `folded`: each heading is a row that opens its own words (questions and answers). */
export const STOREFRONT_READING_HEADINGS = ["open", "folded"] as const;
/** The headings a text needs before its list of contents shows. */
export const STOREFRONT_CONTENTS_MIN_HEADINGS = 4;

const reading = {
  width: z.enum(STOREFRONT_READING_WIDTHS),
  image: z.enum(STOREFRONT_READING_IMAGES),
  headings: z.enum(STOREFRONT_READING_HEADINGS),
  /** A list of contents, once the words have enough headings: folded above them on phones, beside them on computers. */
  contents: z.boolean(),
};

export const storefrontPageBlockSchema = z.object(reading).strict();
export const storefrontPostBlockSchema = z.object({
  ...reading,
  /** Who wrote it, when, and how long it takes to read. */
  byline: z.boolean(),
  /** The posts' photos in the list of posts. Absent: they fill their frames. */
  covers: storefrontPictureFitSchema.optional(),
}).strict();
export type StorefrontPageBlock = z.infer<typeof storefrontPageBlockSchema>;
export type StorefrontPostBlock = z.infer<typeof storefrontPostBlockSchema>;

export const STOREFRONT_PAGE_BLOCK_DEFAULT: StorefrontPageBlock = { width: "text", image: "inside", headings: "open", contents: false };
export const STOREFRONT_POST_BLOCK_DEFAULT: StorefrontPostBlock = { width: "text", image: "wide", headings: "open", contents: false, byline: true };
