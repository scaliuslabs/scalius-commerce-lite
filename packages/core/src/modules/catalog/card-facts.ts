// Card facts: what a product card can say beyond its title, price and photo
// (Star Tech's spec bullets, Amazon's "Options: 5 sizes" and "bought in past
// month", Daraz's "129 sold", Target's brand line, Chaldal's pack size, a
// delivery line). Every fact comes from stored data and is left out when the
// data is missing: no zero states, no invented numbers. Ratings are not read
// here because the store has no reviews yet.
//
// One statement for a page of cards, one row per product, bounded by the
// page's product ids. It never adds a round trip: listings batch it with
// their card media (`loadCatalogCardData`), and homepage and collection plans
// put it in the batch they already run (`selectProductCardFactRows` with the same id
// subquery as their media statement).
import { selectProductCardFields, resolveProductCardFields, type CardReads, type ProductCardFieldsById } from "./card-fields";
import type { StorefrontCustomFieldRow } from "../custom-fields";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import { BACKUP_MARKET_ID } from "@scalius/database/schema";
import { fromMinor } from "@scalius/shared/money";
import { CARD_KEY_SPECS_MAX } from "@scalius/shared/card-facts";
import { htmlToPlainText } from "@scalius/shared/html-sanitize";
import { isLanguageSubfolder } from "@scalius/shared/markets";
import {
  PRODUCT_MEDIA_QUERY_CHUNK,
  type ProductMediaProjection,
  type ProductMediaProjectionRow,
  resolveProductMediaProjectionRows,
  selectProductMediaProjectionRows,
} from "../products";
import type { TranslationScope } from "../translations";
import { deps } from "../../cache-deps";

/** Swatches a card shows per colour axis (Amazon shows three to five). */
export const CARD_SWATCHES_MAX = 5;
/** Units sold in 30 days below which a card says nothing about sales (owner decision, 2026-09-25). */
export const CARD_SOLD_MIN = 10;
/**
 * Attributes that carry a grocery pack size, most specific first (Chaldal
 * "500 gm"). Only a value the merchant saved under one of these slugs shows
 * (a laptop's "weight" is not a pack size).
 */
export const CARD_PACK_SIZE_SLUGS = ["pack-size", "net-weight", "net-volume", "net-quantity", "pack"] as const;

export type ProductCardOptionKind = "color" | "size" | "other";

export interface ProductCardOptionFact {
    /** The merchant's axis name ("Size", "Colour", "রং"). */
    name: string;
    kind: ProductCardOptionKind;
    /** Values sold on at least one live SKU. */
    count: number;
    /** Colour axes only: the first values, with the merchant's swatch colour when a swatch attribute names it. */
    swatches: Array<{ label: string; hex: string | null }>;
}

export interface ProductCardFacts {
    /** The first words of its description in the shop's own language; null in another (a page speaks one language). */
    words: string | null;
    brand: { name: string; slug: string } | null;
    /** At most CARD_KEY_SPECS_MAX key specs, in spec-table order: the attribute's handle (`key`, the same in every language) and name, its display value (a number carries its unit), the unit of a number attribute and its number (for writing it in the page's digits). */
    keySpecRows: Array<{ key: string; label: string; value: string; unit: string | null; number: number | null }>;
    /** Option axes in position order, only those with two or more values. */
    options: ProductCardOptionFact[];
    /** Units sold in the last 30 days (`product_sales_stats`), only from CARD_SOLD_MIN. */
    soldLast30Days: number | null;
    packSize: string | null;
    /**
     * The delivery line: free for this product, or the cheapest active rate
     * that delivers to a country of the page's market (major units). Null when
     * no rate does.
     */
    delivery: { free: true } | { free: false; feeFrom: number } | null;
}

/** The first words of a description a card may show (`words`): about two lines of a phone. */
export const CARD_WORDS_MAX = 120;
/** How much of the stored description they are read from. */
const CARD_WORDS_HTML = 600;

/** The first words of a description, plain, cut between two of them. */
export function cardWords(html: string | null | undefined): string | null {
    const cut = typeof html === "string" && html.length >= CARD_WORDS_HTML;
    // A tag the cut split is no word.
    const plain = htmlToPlainText(cut ? html.replace(/<[^>]*$/, "") : html).replace(/\s+/g, " ").trim();
    if (!plain) return null;
    if (plain.length <= CARD_WORDS_MAX) return cut ? plain.replace(/\s\S*$/, "") : plain;
    return plain.slice(0, CARD_WORDS_MAX + 1).replace(/\s\S*$/, "");
}

export const EMPTY_PRODUCT_CARD_FACTS: ProductCardFacts = Object.freeze({
    words: null,
    brand: null,
    keySpecRows: [],
    options: [],
    soldLast30Days: null,
    packSize: null,
    delivery: null,
}) as ProductCardFacts;

/** A card's facts on a page in another language than the shop's own: its description's words stay out. */
export const inPageLanguage = (facts: ProductCardFacts, translation: TranslationScope | null): ProductCardFacts =>
    translation && facts.words !== null ? { ...facts, words: null } : facts;

/**
 * One row per product: the brand (published only), units sold (from
 * CARD_SOLD_MIN), the pack size, and its key specs, option axes and colour
 * swatches as JSON arrays (each element carries its rank or position; the
 * order is restored here).
 */
export interface ProductCardFactRow {
    productId: string;
    /** The start of its description, as stored. */
    description?: string | null;
    brandName: string | null;
    brandSlug: string | null;
    sold: number | null;
    packSize: string | null;
    /** `[label, value, unit, number, rank, key]` per key spec. */
    specs: string | unknown[] | null;
    /** `[name, kind, count, position]` per option axis. */
    axes: string | unknown[] | null;
    /** `[label, axis position, hex, rank]` per colour swatch, the first CARD_SWATCHES_MAX of each colour axis. */
    swatches: string | unknown[] | null;
    /** `[colour, SKU, its photo, units left, fits]` per SKU of a colour asked for. */
    chosen?: string | unknown[] | null;
}

/** The names (lower-case) that make an option axis its product's colours. */
export const COLOUR_AXIS_NAMES = ["color", "colour", "colours", "colors", "রং"] as const;
/** A colour axis by its standard mapping or its name. */
const COLOUR_AXIS = sql.raw(`(axis."standard_mapping" = 'color' OR axis."normalized_name" IN (${COLOUR_AXIS_NAMES.map((name) => `'${name}'`).join(", ")}))`);
/** A size axis by its standard mapping or its name. */
const SIZE_AXIS = sql.raw(`(axis."standard_mapping" = 'size' OR axis."normalized_name" IN ('size', 'sizes', 'সাইজ'))`);
/**
 * The option value is sold on a live SKU of the axis's own product. Scoping to
 * the product keeps the card's inputs inside its own `p:` key: an assignment
 * on another product's SKU can never change this card.
 */
const VALUE_ON_LIVE_SKU = sql.raw(`EXISTS (
    SELECT 1 FROM "product_variant_option_values" assignment
    INNER JOIN "product_variants" sku ON sku."id" = assignment."variant_id" AND sku."deleted_at" IS NULL
        AND sku."product_id" = axis."product_id"
    WHERE assignment."option_value_id" = axis_value."id"
)`);

/** The rate delivers to a country of the page's market; the root and a language subfolder (`bn`) are the backup market. */
function deliversToMarket(presence: string | null): SQL {
    const market = presence && !isLanguageSubfolder(presence)
        ? sql`(SELECT rate_presence."market_id" FROM "market_presences" rate_presence WHERE rate_presence."kind" = 'subfolder' AND rate_presence."value" = ${presence})`
        : sql.raw(`'${BACKUP_MARKET_ID}'`);
    return sql`EXISTS (
        SELECT 1 FROM "market_countries" rate_country WHERE rate_country."market_id" = ${market} AND (
            EXISTS (SELECT 1 FROM "delivery_zone_regions" rate_region
                WHERE rate_region."zone_id" = rate."zone_id" AND rate_region."country_code" = rate_country."country_code")
            OR (rate_country."country_code" = 'BD' AND EXISTS (SELECT 1 FROM "delivery_zone_locations" rate_place WHERE rate_place."zone_id" = rate."zone_id"))
        ))`;
}

/**
 * The cheapest active rate that delivers to the page's market, in the shop's
 * minor units, as one row (`cardDeliveryFeeOf`). It is the same for every card
 * of a page: a page reads it once, in the batch of its cards. `presence` is
 * the page's (`en-gb`), null at the root.
 */
export function selectCardDeliveryFee(db: Database, presence: string | null) {
    deps.shipping();
    deps.sellingCountries();
    return db.select({ feeMinor: sql<number | null>`min(rate."fee_minor")` })
        .from(sql`"shipping_methods" rate`)
        .where(sql`rate."is_active" = 1 AND rate."deleted_at" IS NULL AND rate."kind" = 'delivery' AND ${deliversToMarket(presence)}`);
}

/** The fee of `selectCardDeliveryFee`'s rows; null when no rate delivers there. */
export function cardDeliveryFeeOf(rows: unknown): number | null {
    const fee = (rows as ReadonlyArray<{ feeMinor: number | string | null }> | undefined)?.[0]?.feeMinor ?? null;
    return fee !== null && Number.isFinite(Number(fee)) && Number(fee) >= 0 ? Number(fee) : null;
}

/** What the cards of a page share beside their own rows. */
export interface PageCardFacts {
    /** `cardDeliveryFeeOf`; null also where no delivery line is shown. */
    deliveryFeeMinor: number | null;
    /** A shop-currency fee in the page market's currency (MARKETS-DESIGN step 6); the root keeps it. */
    presentShopAmount?: (shopMinor: number) => number;
    fields?: ProductCardFieldsById;
}

/**
 * The products a card statement covers: a list (one bound JSON value; its
 * LIMIT is the list's own size, so PostgreSQL plans for that many ids) or
 * the id subquery of a card statement, read once as the statement's only
 * product scope. With the ids as a CTE read by four terms, SQLite 3.54.1
 * counted 111 cursors for the collections directory's; inlined into each
 * term, the id query passed D1's planning memory (SQLITE_NOMEM took the live
 * homepage down).
 */
function cardIds(productIds: readonly string[] | SQLWrapper): SQL {
    if (Array.isArray(productIds)) {
        const ids = [...new Set(productIds.map((id) => id.trim()).filter(Boolean))];
        return sql`(SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}) LIMIT ${sql.raw(String(ids.length))})`;
    }
    return sql`${productIds as SQLWrapper}`;
}

/**
 * The card facts of the products `productIds` names (a list, or the id
 * subquery of a card statement), one row per product; its specs, axes and
 * swatches are each one correlated read of that product. Batchable. Column
 * names are qualified by hand: drizzle renders column references inside a
 * raw subquery unqualified. `chosen`: the SKUs of a colour asked for
 * (`chosenColourSkus`), read beside them.
 */
export function selectProductCardFactRows(db: Database, productIds: readonly string[] | SQLWrapper, chosen?: SQL) {
    // Beyond each card's own `p:` key: the brand row it names and attribute
    // definitions (pack size, key specs, swatches). Visible sold counts declare sold:<id> while resolving the fact rows.
    deps.anyBrand();
    deps.anyAttribute();
    const packSlugs = CARD_PACK_SIZE_SLUGS.map((slug) => `'${slug}'`).join(", ");
    const packRank = CARD_PACK_SIZE_SLUGS.map((slug, index) => `WHEN '${slug}' THEN ${index}`).join(" ");
    // Key specs are the specification table's rows in its order (a named,
    // filled value; no "Brand" row, the brand is its record), each with its unit.
    const facts = sql`(
        SELECT CAST(card_product."id" AS TEXT) AS product_id,
            CAST(substr(card_product."description", 1, ${sql.raw(String(CARD_WORDS_HTML))}) AS TEXT) AS description,
            CAST(card_brand."name" AS TEXT) AS brand_name, CAST(card_brand."slug" AS TEXT) AS brand_slug,
            CAST(sales."sold_30d" AS INTEGER) AS sold,
            CAST((
                SELECT COALESCE(pack_enum."value", pack_value."value")
                FROM "product_attribute_values" pack_value
                INNER JOIN "product_attributes" pack ON pack."id" = pack_value."attribute_id"
                    AND pack."slug" IN (${sql.raw(packSlugs)}) AND pack."deleted_at" IS NULL
                LEFT JOIN "attribute_values" pack_enum ON pack_enum."id" = pack_value."value_id"
                WHERE pack_value."product_id" = card_product."id"
                ORDER BY CASE pack."slug" ${sql.raw(packRank)} ELSE 99 END
                LIMIT 1
            ) AS TEXT) AS pack_size,
            (SELECT json_group_array(json_array(ranked_spec.label, ranked_spec.value, ranked_spec.unit, ranked_spec.spec_number, ranked_spec.spec_rank, ranked_spec.spec_key))
            FROM (
                SELECT spec."name" AS label, spec."slug" AS spec_key, COALESCE(spec_enum."value", spec_value."value") AS value, spec."unit" AS unit,
                    CASE WHEN spec."value_type" = 'number' THEN spec_value."value_number" END AS spec_number,
                    ROW_NUMBER() OVER (
                        ORDER BY spec_group."id" IS NULL, spec_group."sort_order", spec_group."name", spec."sort_order", spec."name", spec."id"
                    ) AS spec_rank
                FROM "product_attribute_values" spec_value
                INNER JOIN "product_attributes" spec ON spec."id" = spec_value."attribute_id"
                    AND spec."key_spec" = 1 AND spec."deleted_at" IS NULL
                    AND trim(spec."name") <> '' AND lower(trim(spec."name")) <> 'brand'
                LEFT JOIN "attribute_groups" spec_group ON spec_group."id" = spec."group_id" AND spec_group."deleted_at" IS NULL
                LEFT JOIN "attribute_values" spec_enum ON spec_enum."id" = spec_value."value_id"
                WHERE spec_value."product_id" = card_product."id"
                    AND trim(COALESCE(spec_enum."value", spec_value."value")) <> ''
            ) AS ranked_spec
            WHERE ranked_spec.spec_rank <= ${CARD_KEY_SPECS_MAX}) AS specs,
            (SELECT json_group_array(json_array(axis."name",
                CASE WHEN ${COLOUR_AXIS} THEN 'color' WHEN ${SIZE_AXIS} THEN 'size' ELSE 'other' END,
                (SELECT count(*) FROM "product_option_values" axis_value
                    WHERE axis_value."option_definition_id" = axis."id" AND axis_value."deleted_at" IS NULL
                      AND ${VALUE_ON_LIVE_SKU}),
                axis."position"))
            FROM "product_option_definitions" axis
            WHERE axis."product_id" = card_product."id" AND axis."deleted_at" IS NULL) AS axes,
            -- A swatch's colour: the value's own (0196) first, else the swatch facet's colour of the same word.
            (SELECT json_group_array(json_array(ranked_swatch.label, ranked_swatch.axis_position,
                COALESCE(ranked_swatch.swatch_color, (SELECT swatch_value."swatch_hex" FROM "product_attributes" swatch_attribute
                    INNER JOIN "attribute_values" swatch_value ON swatch_value."attribute_id" = swatch_attribute."id"
                        AND swatch_value."normalized_value" = ranked_swatch.normalized_value
                        AND swatch_value."deleted_at" IS NULL AND swatch_value."swatch_hex" IS NOT NULL
                    WHERE swatch_attribute."facet_display" = 'swatch' AND swatch_attribute."deleted_at" IS NULL
                    ORDER BY swatch_attribute."sort_order", swatch_attribute."id"
                    LIMIT 1)), ranked_swatch.swatch_rank))
            FROM (
                SELECT axis_value."value" AS label, axis_value."normalized_value" AS normalized_value,
                    axis."position" AS axis_position, axis_value."swatch_color" AS swatch_color,
                    ROW_NUMBER() OVER (PARTITION BY axis."id" ORDER BY axis_value."position", axis_value."id") AS swatch_rank
                FROM "product_option_definitions" axis
                INNER JOIN "product_option_values" axis_value ON axis_value."option_definition_id" = axis."id"
                    AND axis_value."deleted_at" IS NULL
                WHERE axis."product_id" = card_product."id" AND axis."deleted_at" IS NULL
                  AND ${COLOUR_AXIS} AND ${VALUE_ON_LIVE_SKU}
            ) AS ranked_swatch
            WHERE ranked_swatch.swatch_rank <= ${CARD_SWATCHES_MAX}) AS swatches${chosen ? sql`, ${chosen} AS chosen` : sql``}
        FROM "products" card_product
        LEFT JOIN "brands" card_brand ON card_brand."id" = card_product."brand_id"
            AND card_brand."status" = 'published' AND card_brand."deleted_at" IS NULL
        LEFT JOIN "product_sales_stats" sales ON sales."product_id" = card_product."id"
            AND sales."sold_30d" >= ${CARD_SOLD_MIN}
        WHERE card_product."id" IN ${cardIds(productIds)}
    ) AS card_fact`;
    return db
        .select({
            productId: sql<string>`card_fact.product_id`,
            description: sql<string | null>`card_fact.description`,
            brandName: sql<string | null>`card_fact.brand_name`,
            brandSlug: sql<string | null>`card_fact.brand_slug`,
            sold: sql<number | null>`card_fact.sold`,
            packSize: sql<string | null>`card_fact.pack_size`,
            specs: sql<string | null>`card_fact.specs`,
            axes: sql<string | null>`card_fact.axes`,
            swatches: sql<string | null>`card_fact.swatches`,
            chosen: chosen ? sql<string | null>`card_fact.chosen` : sql<string | null>`NULL`,
        })
        .from(facts);
}

/** A JSON array column's elements (text on SQLite and PostgreSQL, parsed where a driver parsed it). */
function jsonRows(value: string | unknown[] | null | undefined): unknown[][] {
    const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
    return Array.isArray(parsed) ? parsed.filter((element): element is unknown[] => Array.isArray(element)) : [];
}

const text = (value: unknown): string | null => typeof value === "string" ? value : value === null || value === undefined ? null : String(value);

function clean(text: string | null | undefined): string {
    return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

/**
 * Each product's card facts from the rows of `selectProductCardFactRows`; a
 * product without stored facts still gets the delivery line.
 * `freeDelivery` names the products whose own flag makes delivery free.
 */
export function resolveProductCardFacts(
    rows: readonly ProductCardFactRow[],
    decimalPlaces: number,
    { deliveryFeeMinor, presentShopAmount = (shopMinor) => shopMinor }: PageCardFacts,
    freeDelivery: ReadonlySet<string> = new Set(),
): (productId: string) => ProductCardFacts {
    const byProduct = new Map<string, {
        brand: ProductCardFacts["brand"];
        specs: Array<{ rank: number; key: string; label: string; value: string; unit: string | null; number: number | null }>;
        axes: Array<ProductCardOptionFact & { position: number }>;
        swatches: Array<{ position: number; rank: number; label: string; hex: string | null }>;
        sold: number | null;
        packSize: string | null;
        words: string | null;
    }>();
    const entry = (productId: string) => {
        let facts = byProduct.get(productId);
        if (!facts) {
            facts = { brand: null, specs: [], axes: [], swatches: [], sold: null, packSize: null, words: null };
            byProduct.set(productId, facts);
        }
        return facts;
    };
    for (const row of rows) {
        if (!row.productId) continue;
        const facts = entry(row.productId);
        facts.words = cardWords(row.description);
        deps.sold(row.productId);
        const brandName = clean(row.brandName);
        const brandSlug = clean(row.brandSlug);
        if (brandName && brandSlug) facts.brand = { name: brandName, slug: brandSlug };
        const sold = Math.floor(Number(row.sold) || 0);
        if (sold >= CARD_SOLD_MIN) facts.sold = sold;
        const packSize = clean(row.packSize);
        if (packSize) facts.packSize = packSize;
        for (const [rawLabel, rawValue, unit, number, rank, key] of jsonRows(row.specs)) {
            const label = clean(text(rawLabel));
            const value = clean(text(rawValue));
            if (!label || !value) continue;
            facts.specs.push({
                rank: Number(rank) || 0, key: text(key) ?? "", label, value, unit: clean(text(unit)) || null,
                number: number === null || number === undefined || !Number.isFinite(Number(number)) ? null : Number(number),
            });
        }
        for (const [rawName, rawKind, rawCount, position] of jsonRows(row.axes)) {
            const label = clean(text(rawName));
            if (!label) continue;
            const count = Math.floor(Number(rawCount) || 0);
            const kind: ProductCardOptionKind = rawKind === "color" || rawKind === "size" ? rawKind : "other";
            if (count >= 2) facts.axes.push({ name: label, kind, count, swatches: [], position: Number(position) || 0 });
        }
        for (const [rawLabel, position, rawHex, rank] of jsonRows(row.swatches)) {
            const label = clean(text(rawLabel));
            if (!label) continue;
            const hex = typeof rawHex === "string" && /^#[0-9a-f]{6}$/i.test(rawHex) ? rawHex.toLowerCase() : null;
            facts.swatches.push({ position: Number(position) || 0, rank: Number(rank) || 0, label, hex });
        }
    }

    // A zero rate is some zone's, not every buyer's: only the product's own
    // flag says "free delivery".
    const delivery = (productId: string): ProductCardFacts["delivery"] => {
        if (freeDelivery.has(productId)) return { free: true };
        return deliveryFeeMinor === null || deliveryFeeMinor === 0
            ? null
            : { free: false, feeFrom: fromMinor(presentShopAmount(deliveryFeeMinor), decimalPlaces) };
    };
    return (productId: string): ProductCardFacts => {
        const facts = byProduct.get(productId);
        if (!facts) return { ...EMPTY_PRODUCT_CARD_FACTS, keySpecRows: [], options: [], delivery: delivery(productId) };
        const keySpecRows = [...facts.specs]
            .sort((left, right) => left.rank - right.rank)
            .slice(0, CARD_KEY_SPECS_MAX)
            .map(({ key, label, value, unit, number }) => ({ key, label, value, unit, number }));
        return {
            words: facts.words,
            brand: facts.brand,
            keySpecRows,
            options: [...facts.axes]
                .sort((left, right) => left.position - right.position)
                .map(({ position, ...axis }) => ({
                    ...axis,
                    swatches: axis.kind === "color"
                        ? facts.swatches
                            .filter((swatch) => swatch.position === position)
                            .sort((left, right) => left.rank - right.rank)
                            .slice(0, CARD_SWATCHES_MAX)
                            .map(({ label, hex }) => ({ label, hex }))
                        : [],
                })),
            soldLast30Days: facts.sold,
            packSize: facts.packSize,
            delivery: delivery(productId),
        };
    };
}

/** What the cards of some products read beside their rows, before the page's market says how amounts read. */
export interface CatalogCardRows {
    media: Map<string, ProductMediaProjection[]>;
    factRows: ProductCardFactRow[];
    /** Null when the facts were not asked for. */
    deliveryFeeMinor: number | null;
    fields: ProductCardFieldsById;
    /** By product: the SKU of the colour the buyer filtered by (empty without such a filter). */
    chosen: Map<string, ChosenCardSku>;
}

/** The SKU a colour asked for picked for a card, that colour as its option keeps it, and its photo (a gallery row's id). */
export interface ChosenCardSku { skuId: string; value: string; imageId: string | null }
/** A SKU in a chosen colour; `fits`: it carries every other chosen option too (and can be bought, where only that is listed). */
interface ChosenCardSkuRow { value: string; skuId: string; imageId: string | null; unitsLeft: number; fits: boolean }

/**
 * One SKU that fits: first one with units left, then one with a photo. Its
 * colour's photo is its own, else any other SKU's of that colour. Picked here,
 * where a window over the rows would cost D1 more than reading them.
 */
function chosenCardSku(rows: readonly ChosenCardSkuRow[]): ChosenCardSku | null {
    const ranked = [...rows].sort((left, right) => right.unitsLeft - left.unitsLeft
        || Number(right.imageId !== null) - Number(left.imageId !== null) || (left.skuId < right.skuId ? -1 : 1));
    const best = ranked.find((row) => row.fits);
    if (!best) return null;
    return { skuId: best.skuId, value: best.value, imageId: best.imageId ?? ranked.find((row) => row.value === best.value && row.imageId)?.imageId ?? null };
}

/** The SKUs of a colour asked for where the cards' facts are not read (the suggestions of a search). */
const selectChosenCardSkus = (db: Database, productIds: readonly string[], chosen: SQL) => db
    .select({ productId: sql<string>`card_sku.product_id`, chosen: sql<string | null>`card_sku.chosen` })
    .from(sql`(SELECT CAST(card_product."id" AS TEXT) AS product_id, ${chosen} AS chosen FROM "products" card_product WHERE card_product."id" IN ${cardIds(productIds)}) AS card_sku`);

/**
 * The card media of `productIds`, with their facts and the merchant's fields
 * where `reads` asks, in one batch per chunk of 90 products (the media
 * chunk): the same round trips the media read alone took.
 */
export async function readCatalogCardRows(
    db: Database,
    productIds: readonly string[],
    presence: string | null,
    reads: CardReads & { chosen?: SQL | undefined },
): Promise<CatalogCardRows> {
    const uniqueIds = [...new Set(productIds.map((id) => id.trim()).filter(Boolean))];
    const media = new Map<string, ProductMediaProjection[]>();
    const factRows: ProductCardFactRow[] = [];
    const fieldRows: StorefrontCustomFieldRow[] = [];
    const chosen = new Map<string, ChosenCardSku>();
    let deliveryFeeMinor: number | null = null;
    for (let index = 0; index < uniqueIds.length; index += PRODUCT_MEDIA_QUERY_CHUNK) {
        const chunk = uniqueIds.slice(index, index + PRODUCT_MEDIA_QUERY_CHUNK);
        const batch = await safeBatch(db, [
            selectProductMediaProjectionRows(db, chunk),
            ...(reads.facts ? [selectProductCardFactRows(db, chunk, reads.chosen)] : []),
            ...(reads.facts && index === 0 ? [selectCardDeliveryFee(db, presence)] : []),
            ...(reads.chosen && !reads.facts ? [selectChosenCardSkus(db, chunk, reads.chosen)] : []),
            ...(reads.fields.length ? [selectProductCardFields(db, chunk, reads.fields)] : []),
        ] as unknown as Parameters<typeof safeBatch>[1]) as unknown[];
        const [mediaRows, ...rest] = batch;
        for (const [productId, projections] of resolveProductMediaProjectionRows(mediaRows as ProductMediaProjectionRow[])) {
            media.set(productId, [...(media.get(productId) ?? []), ...projections]);
        }
        if (reads.facts) factRows.push(...(rest[0] as ProductCardFactRow[]));
        if (reads.chosen) for (const { productId, chosen: skus } of (rest[0] as Array<Pick<ProductCardFactRow, "productId" | "chosen">>)) {
            const sku = chosenCardSku(jsonRows(skus).map(([value, skuId, imageId, unitsLeft, fits]) => ({
                value: String(value), skuId: String(skuId), imageId: text(imageId), unitsLeft: Number(unitsLeft), fits: Number(fits) === 1,
            })));
            if (sku) chosen.set(productId, sku);
        }
        if (reads.facts && index === 0) deliveryFeeMinor = cardDeliveryFeeOf(rest[1]);
        if (reads.fields.length) fieldRows.push(...(rest.at(-1) as StorefrontCustomFieldRow[]));
    }
    return { media, factRows, deliveryFeeMinor, fields: resolveProductCardFields(fieldRows), chosen };
}

/** The photo of a colour asked for may stand anywhere in its product's gallery: its file is a key of its own. */
export function declareChosenPhotos({ media, chosen }: Pick<CatalogCardRows, "media" | "chosen">): void {
    for (const [productId, { imageId }] of chosen) {
        const photo = imageId ? media.get(productId)?.find((item) => item.id === imageId) : undefined;
        if (photo) deps.mediaItems([photo.mediaId]);
    }
}

/** Each product's facts of `rows`, its delivery fee in the page's market. */
export function catalogCardFacts(
    rows: CatalogCardRows,
    products: ReadonlyArray<{ id: string; freeDelivery?: boolean | number | null }>,
    decimalPlaces: number,
    presentShopAmount?: (shopMinor: number) => number,
): (productId: string) => ProductCardFacts {
    const freeDelivery = new Set(products.filter((product) => Boolean(product.freeDelivery)).map((product) => product.id));
    return resolveProductCardFacts(rows.factRows, decimalPlaces, { deliveryFeeMinor: rows.deliveryFeeMinor, presentShopAmount }, freeDelivery);
}

/** A listing page's card media, facts and fields: every listing card has its facts. */
export async function loadCatalogCardData(
    db: Database,
    products: ReadonlyArray<{ id: string; freeDelivery?: boolean | number | null }>,
    presence: string | null,
    decimalPlaces: number,
    presentShopAmount?: (shopMinor: number) => number,
    cardFields: readonly string[] = [],
    /** The SKUs of a colour asked for (`chosenColourSkus`, facets.ts): a column of the facts. */
    chosen?: SQL,
): Promise<{ media: Map<string, ProductMediaProjection[]>; facts: (productId: string) => ProductCardFacts; fields: ProductCardFieldsById; chosen: Map<string, ChosenCardSku> }> {
    const rows = await readCatalogCardRows(db, products.map((product) => product.id), presence, { facts: true, fields: cardFields, chosen });
    return { chosen: rows.chosen, media: rows.media, facts: catalogCardFacts(rows, products, decimalPlaces, presentShopAmount), fields: rows.fields };
}
