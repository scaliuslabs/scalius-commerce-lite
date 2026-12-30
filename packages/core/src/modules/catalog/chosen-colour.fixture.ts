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

/** A colour named in the search does the same; a word that is no colour of a product changes nothing. In SQLite only: the copy for PostgreSQL has no search index. */
export async function expectNamedColourCards(db: Database, sqlite: DatabaseSync): Promise<void> {
    const skus = skusOf(sqlite);
    const [some] = (await getStorefrontProducts(db, { limit: 60, attributeFilters: await resolvePublicAttributeFilters(db, { "option.size": "m" }, []) })).products;
    const named = (await getStorefrontProducts(db, { limit: 60, search: `${some!.name} navy` })).products;
    const card = named.find(({ id }) => id === some!.id);
    expect(skus.find((sku) => sku.id === card?.chosenVariantId), "a navy SKU").toMatchObject({ product: some!.id, colour: "navy" });
    for (const other of (await getStorefrontProducts(db, { limit: 60, search: some!.name })).products) expect(other).not.toHaveProperty("chosenVariantId");
}
