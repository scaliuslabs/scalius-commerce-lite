/**
 * Category tree and template-assignment rules shared by the API, the
 * dashboard and the storefront (migration 0090).
 *
 * The database is the authority: triggers keep `categories.depth`, the id
 * `path` ('/root/child/') and `category_closure` exact from `parent_id`
 * alone, and refuse cycles, trashed parents and a fifth level. These helpers
 * let callers explain a refusal before they send it and read the stored path.
 */
import { storefrontLayoutChoiceSchema } from "./storefront-theme/layout-ids";

export * from "./category-placement";

/**
 * The layout a product, listing, page or post names (storefront-theme/layouts.ts):
 * a layout's id, `default` for the theme's own whatever a category says, or null
 * to follow. An id the theme does not hold draws as null does.
 */
export const layoutChoiceSchema = storefrontLayoutChoiceSchema.nullable();
