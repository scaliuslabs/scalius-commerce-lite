// Translatable theme text (../storefront-theme.md, "Compatibility"): which
// settings hold buyer words, and the document's `translations`. A row is
// shaped like the store's translations (`translations` table, one per locale
// and market), but keyed by the source words themselves: a translation
// follows its words through moves, duplicates and template switches, and an
// edited source shows itself until it is translated again. translate.ts
// applies them.

import { z } from "zod";
import { STORE_LOCALE_PATTERN } from "../translations";
import type { StorefrontSectionType } from "./sections";

/**
 * Each section type's buyer words, as settings paths (`*`: every item of a
 * list). A path that a layout does not have is skipped. Ids, links and
 * choices are never text.
 */
export const STOREFRONT_SECTION_TEXT = {
  hero: ["slides.*.alt", "slides.*.eyebrow", "slides.*.heading", "slides.*.text", "slides.*.buttonLabel"],
  "usp_strip": ["heading", "eyebrow", "text", "source.items.*.title", "source.items.*.detail"],
  "category_tiles": ["title", "eyebrow", "text", "cta.label"],
  collections: ["title"],
  "product_rail": ["title", "eyebrow", "text", "cta.label"],
  "product_grid": ["title", "eyebrow", "text", "cta.label"],
  "deal_block": ["title", "eyebrow", "text", "cta.label"],
  "product_tabs": ["title", "eyebrow", "text", "cta.label", "tabs.*.label"],
  "shop_by": ["title", "eyebrow", "text", "cta.label", "cards.*.title", "cards.*.subtitle"],
  "banner_mosaic": ["heading", "eyebrow", "text", "cta.label", "tiles.*.alt"],
  lookbook: ["title", "eyebrow", "text", "cta.label"],
  banner: ["eyebrow", "heading", "text", "cta.label"],
  "brand_wall": ["title", "eyebrow", "text", "cta.label"],
  editorial: ["eyebrow", "cta.label", "heading", "body", "columns.*.title", "columns.*.text", "quotes.*.quote", "quotes.*.author"],
  specifications: ["eyebrow", "text", "heading", "rows.*.label", "rows.*.value"],
  faq: ["heading", "eyebrow", "text", "cta.label", "items.*.question", "items.*.answer"],
  "utility_cards": ["heading", "eyebrow", "text", "cards.*.title", "cards.*.text"],
  "endless_grid": ["title"],
  video: ["title", "eyebrow", "text", "cta.label"],
  "seo_text": ["eyebrow", "cta.label", "heading", "body"],
  "recently_viewed": ["title"],
  objects: ["heading", "eyebrow", "text", "cta.label"],
  newsletter: ["eyebrow", "heading", "text", "buttonLabel"],
} as const satisfies Record<StorefrontSectionType, readonly string[]>;

/** The announcement's, the footer's and the bottom bar's link tab words (`blocks.<slot>.settings.<key>`). */
export const STOREFRONT_BLOCK_TEXT = {
  topBar: ["text"],
  footer: ["about"],
  mobileNav: ["tabs.*.label"],
} as const;

/** The keys those words stand under (`title`, `label`, ...). */
export const STOREFRONT_WORD_KEYS: ReadonlySet<string> = new Set([...Object.values(STOREFRONT_SECTION_TEXT), ...Object.values(STOREFRONT_BLOCK_TEXT)].flat().map((path) => path.split(".").at(-1)!));

/** A landing page's words (`pages.landing.<slug>.<key>`). */
export const STOREFRONT_LANDING_TEXT = ["title", "description"] as const;

export const STOREFRONT_THEME_TRANSLATION_LIMITS = {
  /** Rows: a store's 20 languages, each for every market and for one more. */
  rows: 40,
  /** Translated words per row. */
  fields: 2_000,
  /** One source text or translation (the longest setting, `seo_text` body, is 8,000). */
  text: 8_000,
} as const;

/** One language's (and optionally one market's) translations of the theme's words, keyed by the source words. */
export const storefrontThemeTranslationSchema = z.object({
  /** A store language (`store_languages`): served only at presences of that language while it is published. */
  locale: z.string().regex(STORE_LOCALE_PATTERN),
  /** A market-specific translation; null serves every market. */
  marketId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable(),
  fields: z.record(
    z.string().min(1).max(STOREFRONT_THEME_TRANSLATION_LIMITS.text),
    z.string().max(STOREFRONT_THEME_TRANSLATION_LIMITS.text),
  ).refine((fields) => Object.keys(fields).length <= STOREFRONT_THEME_TRANSLATION_LIMITS.fields, `At most ${STOREFRONT_THEME_TRANSLATION_LIMITS.fields} translated texts per language.`),
}).strict();
export type StorefrontThemeTranslation = z.infer<typeof storefrontThemeTranslationSchema>;

/** The document's translations: one row per locale and market. */
export const storefrontThemeTranslationsSchema = z.array(storefrontThemeTranslationSchema)
  .max(STOREFRONT_THEME_TRANSLATION_LIMITS.rows)
  .refine((rows) => new Set(rows.map((row) => `${row.locale}:${row.marketId ?? ""}`)).size === rows.length, "One row per language and market.");

/** The document's translations with those a template or page preset brings; the merchant's own stay where both have one. */
export function withStorefrontPartTranslations(
  current: StorefrontThemeTranslation[] | undefined,
  added: StorefrontThemeTranslation[] | undefined,
): StorefrontThemeTranslation[] | undefined {
  if (!added?.length) return current;
  const rows = [...(current ?? [])];
  for (const row of added) {
    const index = rows.findIndex((each) => each.locale === row.locale && each.marketId === row.marketId);
    if (index < 0) rows.push(row);
    else rows[index] = { ...rows[index]!, fields: { ...row.fields, ...rows[index]!.fields } };
  }
  return rows;
}
