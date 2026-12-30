// What a product card can say beyond title, price and photo
// (catalog/card-facts.ts), shared by every route that returns listing or
// homepage cards. Every fact is stored data; a missing fact is null or empty.
import { z } from "@hono/zod-openapi";
import { CARD_KEY_SPECS_MAX } from "@scalius/shared/card-facts";

const productCardFactsSchema = z.object({
  brand: z.object({ name: z.string(), slug: z.string() }).nullable().openapi({
    description: "The published brand entity.",
  }),
  keySpecRows: z.array(z.object({
    key: z.string().openapi({ description: "The attribute's handle: the same in every language, and kept when its name changes." }),
    label: z.string().openapi({ description: "The attribute's name." }),
    value: z.string().openapi({ description: "Its display value, as the specification table writes it (a number carries its unit)." }),
    unit: z.string().nullable().openapi({ description: "A number attribute's unit; null otherwise." }),
    number: z.number().nullable().openapi({ description: "A number attribute's number, so a page can write it in its own digits; null otherwise." }),
  })).max(CARD_KEY_SPECS_MAX).openapi({
    description: `Up to ${CARD_KEY_SPECS_MAX} key specs from key-spec attributes, in spec-table order: name, value and unit (a card writes each as "name: value").`,
  }),
  options: z.array(z.object({
    name: z.string().openapi({ description: "The merchant's option axis name." }),
    kind: z.enum(["color", "size", "other"]),
    count: z.number().int().min(2).openapi({ description: "Values sold on at least one live SKU." }),
    swatches: z.array(z.object({
      label: z.string(),
      hex: z.string().nullable().openapi({ description: "`#rrggbb` when a swatch attribute value of the same name has one." }),
    })).max(5),
  })).openapi({ description: "Option axes with two or more values, in position order." }),
  soldLast30Days: z.number().int().min(10).nullable().openapi({
    description: "Units sold in the last 30 days from real orders; null below 10.",
  }),
  packSize: z.string().nullable(),
  words: z.string().nullable().openapi({ description: "The first words of the product's description, in the shop's own language; null on a page in another." }),
  delivery: z.union([
    z.object({ free: z.literal(true) }),
    z.object({ free: z.literal(false), feeFrom: z.number().positive() }),
  ]).nullable().openapi({
    description: "Free when the product ships free, else the cheapest active rate that delivers to the page's market; null without one.",
  }),
}).openapi("ProductCardFacts");

/** Listing and homepage cards carry their facts, recommendations when the read asks for the theme's card. */
export const optionalProductCardFacts = productCardFactsSchema.optional();

/** The colour a filter or the search's words ask for, on every card of a list and every hit of the suggestions. */
export const chosenColourFields = {
  chosenVariantId: z.string().optional().openapi({
    description: "Only where a colour is asked for, by a filter or in the search's words: a SKU in that colour, whose photo the card shows.",
  }),
  chosenValue: z.string().optional().openapi({
    description: "That colour, as the product's option keeps it: what the card's link opens the product on.",
  }),
};
