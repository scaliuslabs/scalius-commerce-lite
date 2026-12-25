/**
 * Category tree and template-assignment rules shared by the API, the
 * dashboard and the storefront (migration 0090).
 *
 * The database is the authority: triggers keep `categories.depth`, the id
 * `path` ('/root/child/') and `category_closure` exact from `parent_id`
 * alone, and refuse cycles, trashed parents and a fifth level. These helpers
 * let callers explain a refusal before they send it and read the stored path.
 */
import { z } from "zod";

export * from "./category-placement";

/**
 * A product page or listing configuration named in the theme document
 * (`products.page_template`, `categories/collections/brands.listing_template`).
 * NULL means the theme's default for that page type.
 */
export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const templateIdSchema = z.string().regex(TEMPLATE_ID_PATTERN, "Use lowercase letters, numbers and dashes.");
export const templateAssignmentSchema = templateIdSchema.nullable();
