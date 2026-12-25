// A catalogue of 20,000 products for the feed page's plan tests, as SQL each engine runs. Three option SKUs on two
// products in three and one simple SKU on the rest; seven products share a second; one in ten is off, one in
// seventeen trashed, one in twenty-three has no picture. Test-only.
import { getStorefrontFeedProducts } from "./feed";
import type { Database } from "@scalius/database/client";

const PRODUCTS = 20_000;
const FIRST_SECOND = 1_700_000_000;
const numbers = (name: string, count: number) => `WITH RECURSIVE ${name}(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM ${name} WHERE i < ${count})`;

export const feedScaleSeed = (products = PRODUCTS): string[] => [
    `INSERT INTO products (id, name, description, price_minor, slug, is_active, deleted_at, created_at, updated_at)
        ${numbers("n", products)} SELECT 'prd_' || i, 'Product ' || i, 'A product to list.', 1000, 'product-' || i, CASE WHEN i % 10 = 0 THEN 0 ELSE 1 END,
            CASE WHEN i % 17 = 0 THEN ${FIRST_SECOND} ELSE NULL END, ${FIRST_SECOND} + i / 7, ${FIRST_SECOND} + i / 7 FROM n`,
    `INSERT INTO media (id, filename, kind, object_key, size, mime_type, status)
        ${numbers("n", products)} SELECT 'med_' || i, i || '.webp', 'image', 'media/' || i || '.webp', 1, 'image/webp', 'ready' FROM n WHERE i % 23 <> 0`,
    `INSERT INTO product_media (id, product_id, media_id, is_primary, sort_order)
        ${numbers("n", products)} SELECT 'pmed_' || (1000000 + i), 'prd_' || i, 'med_' || i, 1, 0 FROM n WHERE i % 23 <> 0`,
    `INSERT INTO product_option_definitions (id, product_id, name, normalized_name, position)
        ${numbers("n", products)} SELECT 'opt_' || i, 'prd_' || i, 'Size', 'size', 0 FROM n WHERE i % 3 <> 0`,
    `INSERT INTO product_option_values (id, option_definition_id, value, normalized_value, position)
        ${numbers("n", products * 3)} SELECT 'ov_' || i, 'opt_' || ((i + 2) / 3), 'S' || (i % 3), 's' || (i % 3), i % 3 FROM n WHERE ((i + 2) / 3) % 3 <> 0`,
    `INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, option_combination_key)
        ${numbers("n", products * 3)} SELECT 'var_' || i, 'prd_' || ((i + 2) / 3), 'SKU-' || i, 1000, 5, 0, 1, 'size:s' || (i % 3) FROM n WHERE ((i + 2) / 3) % 3 <> 0`,
    `INSERT INTO product_variant_option_values (variant_id, option_definition_id, option_value_id)
        ${numbers("n", products * 3)} SELECT 'var_' || i, 'opt_' || ((i + 2) / 3), 'ov_' || i FROM n WHERE ((i + 2) / 3) % 3 <> 0`,
    `INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory)
        ${numbers("n", products)} SELECT 'vard_' || i, 'prd_' || i, 'SKUD-' || i, 1000, 5, 1, 1 FROM n WHERE i % 3 = 0`,
];

/** The feed's products, newest first, ties by id downwards, worked out without the query under test. */
export function feedScaleExpected(products = PRODUCTS): string[] {
    const listed = Array.from({ length: products }, (_, index) => index + 1)
        .filter((i) => i % 10 !== 0 && i % 17 !== 0 && i % 23 !== 0)
        .map((i) => ({ id: `prd_${i}`, second: Math.floor(i / 7) }));
    return listed.sort((a, b) => b.second - a.second || (a.id < b.id ? 1 : -1)).map(({ id }) => id);
}

/** The first page, the next one, one from the middle, and the first of a feed file in the middle. */
export async function feedScalePages(db: Database, products = PRODUCTS): Promise<Record<string, { ids: string[]; expected: string[] }>> {
    const all = feedScaleExpected(products);
    const second = FIRST_SECOND + Math.floor(products / 14);
    const inFile = all.filter((id) => FIRST_SECOND + Math.floor(Number(id.slice(4)) / 7) < second);
    const ids = (page: { products: Array<{ id: string }> }) => page.products.map(({ id }) => id);
    const first = await getStorefrontFeedProducts(db, { limit: 100 });
    const next = await getStorefrontFeedProducts(db, { limit: 100, cursor: first.pagination.cursor });
    const file = await getStorefrontFeedProducts(db, { limit: 100, fileBefore: { second, id: null } });
    return {
        first: { ids: ids(first), expected: all.slice(0, 100) },
        next: { ids: ids(next), expected: all.slice(100, 200) },
        file: { ids: ids(file), expected: inFile.slice(0, 100) },
    };
}
