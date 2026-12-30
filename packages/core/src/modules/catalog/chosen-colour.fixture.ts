// A catalogue whose option products come in chalk and navy, two photos each
// (chalk the first), navy's on some of its SKUs, on one or on none, and what a
// listing filtered by navy must show of it. chosen-colour.d1.test.ts and its
// PostgreSQL twin run it.
import type { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { resolvePublicAttributeFilters } from "./facets";
import { seedCatalogue } from "./facets-live.fixture";
import { getStorefrontProducts } from "./listing";
import { search } from "./site-search";

type Sku = { id: string; product: string; size: string; colour: string; image: string | null; left: number };

/** Call before the projections are built. */
export function seedColourPhotos(sqlite: DatabaseSync): void {
    seedCatalogue(sqlite, 23, 160);
    sqlite.exec(`
        UPDATE product_option_definitions SET name = 'Colour', normalized_name = 'colour' WHERE normalized_name = 'shade';
        INSERT INTO media (id, filename, kind, object_key, size, mime_type, status, width, height)
            SELECT 'med_' || shot.colour || '_' || product_id, 'x.webp', 'image', 'media/' || shot.colour || '_' || product_id || '.webp', 1, 'image/webp', 'ready', 800, shot.height
            FROM (SELECT DISTINCT product_id FROM product_option_definitions) CROSS JOIN (SELECT 'chalk' AS colour, 800 AS height UNION ALL SELECT 'navy', 1000) AS shot;
        INSERT INTO product_media (id, product_id, media_id, is_primary, sort_order)
            SELECT 'pmed_' || shot.colour || '_' || product_id, product_id, 'med_' || shot.colour || '_' || product_id, shot.position = 0, shot.position
            FROM (SELECT DISTINCT product_id FROM product_option_definitions) CROSS JOIN (SELECT 'chalk' AS colour, 0 AS position UNION ALL SELECT 'navy', 1) AS shot;
    `);
    // Every third product: navy's photo on all its navy SKUs, on its last one, on none.
    const products = sqlite.prepare("SELECT DISTINCT product_id AS id FROM product_option_definitions ORDER BY product_id").all() as Array<{ id: string }>;
    products.forEach(({ id }, index) => {
        if (index % 3 === 2) return;
        sqlite.prepare(`UPDATE product_variants SET image_id = ? WHERE product_id = ? AND option_combination_key LIKE '%|navy'
            ${index % 3 === 1 ? "AND id = (SELECT MAX(id) FROM product_variants WHERE product_id = ? AND option_combination_key LIKE '%|navy' AND deleted_at IS NULL)" : ""}`)
            .run(...[`pmed_navy_${id}`, id, ...(index % 3 === 1 ? [id] : [])]);
    });
}

const skusOf = (sqlite: DatabaseSync) => sqlite.prepare(`
    SELECT id, product_id AS product, substr(option_combination_key, 1, 1) AS size, substr(option_combination_key, 3) AS colour, image_id AS image,
        track_inventory = 0 OR stock - reserved_stock > 0 AS left
    FROM product_variants WHERE deleted_at IS NULL AND is_default = 0`).all() as Sku[];

export async function expectChosenColourCards(db: Database, sqlite: DatabaseSync): Promise<void> {
    const skus = skusOf(sqlite);
    const list = async (query: Record<string, string>, inStock = false) =>
        (await getStorefrontProducts(db, { limit: 60, attributeFilters: await resolvePublicAttributeFilters(db, query, []), ...(inStock ? { inStock: "true" as const } : {}) })).products;
    const plain = new Map((await list({ "option.size": "m" })).map((card) => [card.id, card]));
    // No colour chosen: the first photo, and no SKU.
    for (const card of plain.values()) {
        expect(card, card.id).not.toHaveProperty("chosenVariantId");
        expect(card.imageMediaId, card.id).toBe(`med_chalk_${card.id}`);
        expect(card.secondaryImageUrl, card.id).toContain("navy");
    }

    const seen = { photo: 0, borrowed: 0, none: 0 };
    for (const [query, inStock] of [[{ "option.colour": "navy" }, false], [{ "option.colour": "navy" }, true], [{ "option.colour": "navy", "option.size": "m" }, false]] as const) {
        const cards = await list(query, inStock);
        expect(cards.length).toBeGreaterThan(5);
        for (const card of cards) {
            const navy = skus.filter((sku) => sku.product === card.id && sku.colour === "navy" && (!("option.size" in query) || sku.size === "m"));
            const chosen = navy.find((sku) => sku.id === card.chosenVariantId);
            expect(chosen, `${card.id}: a SKU with every chosen option`).toBeDefined();
            expect(card.chosenValue, card.id).toBe("navy");
            // One with units left, where there is one.
            expect(chosen!.left, card.id).toBe(Math.max(...navy.map((sku) => sku.left)));
            // Any navy SKU's photo is navy, a size the buyer did not choose included.
            const photo = skus.find((sku) => sku.product === card.id && sku.colour === "navy" && sku.image)?.image ?? null;
            expect(card.imageMediaId, card.id).toBe(photo ? `med_navy_${card.id}` : `med_chalk_${card.id}`);
            expect(card.imageAspect, card.id).toBe(photo ? 0.8 : 1);
            // The hover swap would show the other colour.
            if (photo) expect(card.secondaryImageUrl, card.id).toBeNull();
            seen[!photo ? "none" : chosen!.image ? "photo" : "borrowed"] += 1;
        }
    }
    expect(Math.min(seen.photo, seen.borrowed, seen.none), JSON.stringify(seen)).toBeGreaterThan(0);
}

/** A bag in black and in brown, black first, each with its photo: written with the triggers on, so the search finds it on every database. */
export const BLACK_AND_BROWN_BAG = [
    "INSERT INTO media (id, filename, kind, object_key, size, mime_type, status, width, height) VALUES ('med_bag_black', 'black.webp', 'image', 'media/bag-black.webp', 1, 'image/webp', 'ready', 800, 800), ('med_bag_brown', 'brown.webp', 'image', 'media/bag-brown.webp', 1, 'image/webp', 'ready', 800, 800)",
    "INSERT INTO products (id, name, price_minor, slug, is_active, created_at) VALUES ('p_bag', 'Leather Bag', 162000, 'leather-bag', 1, 1700000000)",
    "INSERT INTO product_media (id, product_id, media_id, is_primary, sort_order) VALUES ('pmed_bag_black', 'p_bag', 'med_bag_black', 1, 0), ('pmed_bag_brown', 'p_bag', 'med_bag_brown', 0, 1)",
    "INSERT INTO product_option_definitions (id, product_id, name, normalized_name, position) VALUES ('opt_bag', 'p_bag', 'Colour', 'colour', 0)",
    "INSERT INTO product_option_values (id, option_definition_id, value, normalized_value, position) VALUES ('ov_black', 'opt_bag', 'Black', 'black', 0), ('ov_brown', 'opt_bag', 'Brown', 'brown', 1)",
    "INSERT INTO product_variants (id, product_id, sku, price_minor, stock, reserved_stock, is_default, track_inventory, option_combination_key, image_id) VALUES ('var_bag_black', 'p_bag', 'BAG-1', 162000, 4, 0, 0, 1, 'black', 'pmed_bag_black'), ('var_bag_brown', 'p_bag', 'BAG-2', 162000, 4, 0, 0, 1, 'brown', 'pmed_bag_brown')",
    "INSERT INTO product_variant_option_values (variant_id, option_definition_id, option_value_id) VALUES ('var_bag_black', 'opt_bag', 'ov_black'), ('var_bag_brown', 'opt_bag', 'ov_brown')",
];

/** A colour named in the search does what a filter does; a search that names none, or another, changes nothing. */
export async function expectNamedColourCard(db: Database): Promise<void> {
    const card = async (search: string) => {
        const { products } = await getStorefrontProducts(db, { limit: 60, search });
        return products.map(({ id, imageMediaId, chosenVariantId, chosenValue }) => ({ id, imageMediaId, chosenVariantId, chosenValue }));
    };
    const brown = { id: "p_bag", imageMediaId: "med_bag_brown", chosenVariantId: "var_bag_brown", chosenValue: "brown" };
    expect(await card("brown bag")).toEqual([brown]);
    expect(await card("Leather bag Brown")).toEqual([brown]);
    expect(await card("leather bag")).toEqual([{ id: "p_bag", imageMediaId: "med_bag_black" }]);

    // The suggestions under the field say the same as the page they lead to.
    const hit = async (query: string) => (await search(db, query, { searchPages: false, searchCategories: false })).products
        .map(({ id, imageMediaId, chosenVariantId, chosenValue }) => ({ id, imageMediaId, chosenVariantId, chosenValue }));
    expect(await hit("brown bag")).toEqual([brown]);
    expect(await hit("leather bag")).toEqual([{ id: "p_bag", imageMediaId: "med_bag_black" }]);
}
