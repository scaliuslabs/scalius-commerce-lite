// The layouts a product's categories give it (`categories.product_layout`):
// its own category's, then each one's above, folded into the statement that
// reads the product. Which of them draws is decided by one function for the
// whole platform, `resolveStorefrontLayout` (storefront-theme/layouts.ts).
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { deps } from "../../cache-deps";
import { qualifiedReference } from "../../utils/qualified-column";

export interface CategoryProductLayout {
  id: string;
  /** Levels above the product's own category (0: that one). */
  depth: number;
  layout: string | null;
}

/** Every category above a product with the layout it names, as one JSON text; a category in the trash names none. */
export function categoryProductLayoutsSql(categoryId: SQLWrapper): SQL<string | null> {
  return sql<string | null>`(SELECT '[' || group_concat(json_object('id', layout_category.id, 'depth', layout_above.depth, 'layout', CASE WHEN layout_category.deleted_at IS NULL THEN layout_category.product_layout END), ',') || ']'
    FROM category_closure AS layout_above
    JOIN categories AS layout_category ON layout_category.id = layout_above.ancestor_id
    WHERE layout_above.descendant_id = ${qualifiedReference(categoryId)})`;
}

/** The folded categories, the nearest first. The page depends on each one's choice, also on none. */
export function readCategoryProductLayouts(text: string | null | undefined): CategoryProductLayout[] {
  const categories = (text ? JSON.parse(text) as CategoryProductLayout[] : [])
    .map((category) => ({ ...category, depth: Number(category.depth) }))
    .sort((left, right) => left.depth - right.depth);
  deps.categoryLayouts(categories.map((category) => category.id));
  return categories;
}
