/**
 * Shipping zones and their rates (Shopify's shipping zones, MARKETS-DESIGN
 * step 3b).
 *
 * A zone is a name, the regions it serves (whole countries, admin areas,
 * postal-code prefixes) and the Bangladesh delivery locations it holds
 * (cities, thanas, areas). A region and a location each belong to at most one
 * zone. An address belongs to its most specific matching zone
 * (`resolveDestinationZoneId`, zone-match.ts); an address no zone matches gets
 * no delivery rate. A delivery rate (a `shipping_methods` row) belongs to one
 * zone and can be free once the items subtotal, before discounts, reaches a
 * threshold. Local pickup is store-wide (no zone) and offered to every buyer.
 * Zones serve countries, not markets. Checkout never trusts a client fee:
 * `resolveDeliveryRate` is the one place that decides whether a rate applies
 * and what it costs.
 */
import { z } from "zod";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { and, asc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import { deps } from "../../cache-deps";
import { inJsonArray } from "../../utils/in-json-array";
import { leftOutLimit, leftOutLimitMessage } from "../../utils/list-limits";
import { matchAdminArea } from "@scalius/shared/address";
import { addressRulesFor } from "@scalius/shared/address-metadata";
import { DELIVERY_HIERARCHY_COUNTRY, normalizeMarketCountry } from "@scalius/shared/markets";
import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  isDatabaseError,
  type Database,
} from "@scalius/database/client";
import {
    deliveryZoneLocations,
    deliveryZoneRegions,
    deliveryZones,
    placeAddressFieldSql,
    places,
    shippingMethods,
    shippingProfileRates,
} from "@scalius/database/schema";
import {
    deliveryOptionMiss,
    parseProfileRates,
    priceDeliveryOption,
    type DeliveryShare,
    type ProfileRateRow,
    type ShippingLine,
} from "./profile-pricing";
import { defaultPriceIncrementMinor } from "@scalius/shared/currency-policy";
import { fromMinor, isIncrementMultipleMinor, priceIncrementMessage, toMinor } from "@scalius/shared/money";
import type { StoreCurrency } from "../settings";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { defineSettingsDocument, SettingsRevisionConflictError } from "../../settings-store";
import {
    deliveryCoverageFactsFromText,
    destinationCountry,
    MAX_POSTAL_PREFIX_LENGTH,
    normalizePostalPrefix,
    resolveDestinationZoneId,
    zoneCountryCoverage,
    type DeliveryCountryCoverage,
    type DeliveryDestination,
    type DeliveryRegionRow,
} from "./zone-match";
import { addressPlaceCountrySql } from "./places";
import { isForeignPresentment, type PresentmentMoney } from "@scalius/shared/presentment";
import { storeAmountMinor, storeAmountMinorOrNull } from "@scalius/shared/market-pricing";
import {
    DELIVERY_ZONE_TEMPLATE_FEES,
    type DeliveryZoneTemplate,
    type DeliveryZoneTemplateFees,
} from "@scalius/shared/delivery-zone-templates";

type Statement = BatchItem<"sqlite">;

/** Largest charge or free-over threshold, in major units (৳1,00,000). */
export const MAX_DELIVERY_AMOUNT = 100_000;
export const MAX_ZONE_RATES = 20;
export const MAX_ZONE_LOCATIONS = 2_000;
/** Countries, admin areas and postal prefixes of one zone. */
export const MAX_ZONE_REGIONS = 500;

export type DeliveryRateKind = "delivery" | "pickup";

// D1 binds at most 100 parameters per statement.
const LOCATION_CHUNK = 45;
const REGION_CHUNK = 20;
const now = sql`(cast(strftime('%s','now') as int))`;

// ── Destinations ───────────────────────────────────────────────────────

/**
 * A destination as zones compare it: an ISO country (Bangladesh when absent),
 * Bangladesh's location ids only in Bangladesh, a known admin area as its
 * rules' code, and the postal code without spaces in upper case.
 */
export function normalizeDeliveryDestination(input: DeliveryDestination): DeliveryDestination & { countryCode: string } {
    const countryCode = destinationCountry(input);
    const text = (value: string | null | undefined) => (typeof value === "string" && value.trim() ? value.trim() : null);
    if (countryCode === DELIVERY_HIERARCHY_COUNTRY) {
        return { countryCode, city: text(input.city), zone: text(input.zone), area: text(input.area), adminArea: null, postalCode: null };
    }
    const adminArea = text(input.adminArea);
    const rules = adminArea ? addressRulesFor(countryCode) : null;
    return {
        countryCode,
        city: null,
        zone: null,
        area: null,
        adminArea: adminArea ? (rules ? matchAdminArea(rules, adminArea)?.code ?? adminArea : adminArea) : null,
        postalCode: normalizePostalPrefix(input.postalCode) || null,
    };
}

/**
 * The region keys that can match a destination (`resolveDestinationZoneId`):
 * its whole country, its admin area, and every prefix of its postal code.
 * Admin areas are stored as their rules' code; a destination's is that code
 * too (`normalizeDeliveryDestination`), or its text in upper case.
 */
export function destinationRegionKeys(destinations: readonly DeliveryDestination[]): Array<{ c: string; a: string; p: string }> {
    const keys = new Map<string, { c: string; a: string; p: string }>();
    const add = (c: string, a: string, p: string) => keys.set(`${c}|${a}|${p}`, { c, a, p });
    for (const input of destinations) {
        const destination = normalizeDeliveryDestination(input);
        const country = destination.countryCode;
        add(country, "", "");
        if (destination.adminArea) {
            add(country, destination.adminArea, "");
            add(country, destination.adminArea.toLocaleUpperCase(), "");
        }
        const postal = destination.postalCode ?? "";
        for (let length = 1; length <= Math.min(postal.length, MAX_POSTAL_PREFIX_LENGTH); length += 1) add(country, "", postal.slice(0, length));
    }
    return [...keys.values()];
}

/**
 * The region rows that can match the destinations, as a JSON text column
 * (`[{ "zoneId", "countryCode", "adminArea", "postalPrefix" }]`): one key seek
 * each (at most 13 a destination: its country, its admin area as stored and
 * in upper case, ten postal prefixes), never every region of the country.
 */
function regionRowsJsonSql(keys: ReadonlyArray<{ c: string; a: string; p: string }>): SQL<string | null> {
    return sql<string | null>`(SELECT '[' || group_concat(json_object('zoneId', destination_region.zone_id, 'countryCode', destination_region.country_code, 'adminArea', destination_region.admin_area, 'postalPrefix', destination_region.postal_prefix), ',') || ']'
        FROM json_each(${JSON.stringify(keys)}) AS region_key
        INNER JOIN ${deliveryZoneRegions} AS destination_region
          ON destination_region.country_code = CAST(json_extract(region_key.value, '$.c') AS TEXT)
          AND destination_region.admin_area = CAST(json_extract(region_key.value, '$.a') AS TEXT)
          AND destination_region.postal_prefix = CAST(json_extract(region_key.value, '$.p') AS TEXT))`;
}

/**
 * A rate's shipping-profile rates as a JSON text column, read in the
 * statement that already reads the rate (no extra statement; empty for a
 * store without profile rates). `parseProfileRates` reads it.
 */
function profileRatesJsonSql(): SQL<ProfileRateRow[]> {
    return sql<string | null>`(SELECT '[' || group_concat(json_object('p', profile_rate.profile_id, 'f', profile_rate.fee_minor, 'wn', profile_rate.min_weight_grams, 'wx', profile_rate.max_weight_grams, 'vn', profile_rate.min_subtotal_minor, 'vx', profile_rate.max_subtotal_minor, 'fo', profile_rate.free_over_minor, 's', profile_rate.sort_order, 'i', profile_rate.id), ',') || ']' FROM ${shippingProfileRates} AS profile_rate WHERE profile_rate.method_id = "shipping_methods"."id")`
        .mapWith(parseProfileRates) as unknown as SQL<ProfileRateRow[]>;
}

/** The region rows of a `regionRowsJsonSql()` value. */
export function parseDeliveryRegionRows(value: unknown): DeliveryRegionRow[] {
    if (typeof value !== "string" || !value) return [];
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: { zoneId?: unknown; countryCode?: unknown; adminArea?: unknown; postalPrefix?: unknown }) =>
        typeof entry?.zoneId === "string" && typeof entry.countryCode === "string"
            ? [{
                zoneId: entry.zoneId,
                countryCode: entry.countryCode,
                adminArea: typeof entry.adminArea === "string" && entry.adminArea ? entry.adminArea : null,
                postalPrefix: typeof entry.postalPrefix === "string" && entry.postalPrefix ? entry.postalPrefix : null,
            }]
            : []);
}

// ── Checkout: the one rate resolution ──────────────────────────────────

export interface DeliveryRateRow {
    id: string;
    /** Null for local pickup. */
    zoneId: string | null;
    name: string;
    description: string | null;
    feeMinor: number;
    rateSource?: string;
    rateService?: string | null;
    fallbackFeeMinor?: number | null;
    /** Set only after a carrier quote is verified; this fee is already in presentment currency. */
    rateCurrency?: string;
    rateCod?: boolean;
    rateToken?: string;
    /** The service the courier priced it as (`rateService`, or the cheapest it offered). */
    rateChosen?: string | null;
    freeOverMinor: number | null;
    isActive: boolean;
    deletedAt?: Date | number | null;
    kind?: DeliveryRateKind;
    /** Where and when a pickup rate's orders are collected (snapshotted on the order). */
    pickupAddress?: string | null;
    pickupHours?: string | null;
    /**
     * The regions of the destination countries asked for (a JSON text), read
     * in the statement checkout already runs for the rate: with the location
     * rows' zones, they pick the destination's zone.
     */
    destinationRegions?: string | null;
    /** The shipping profiles' own rates behind this option (`profile-pricing.ts`); none: every line pays the option's fee. */
    profileRates?: ProfileRateRow[];
}

/**
 * Live, active rates by id. With `destinations`, each row also carries the
 * zone regions that can match them (`destinationRegions`, keyed reads), so
 * checkout resolves each destination's zone without another statement.
 */
export function selectDeliveryRateRowsByIds(
    db: Database,
    rawIds: readonly string[],
    destinations: readonly DeliveryDestination[] = [],
) {
    const ids = [...new Set(rawIds.map((id) => id.trim()).filter(Boolean))];
    const regionKeys = destinationRegionKeys(destinations);
    const query = db
        .select({
            id: shippingMethods.id,
            zoneId: shippingMethods.zoneId,
            name: shippingMethods.name,
            description: shippingMethods.description,
            feeMinor: shippingMethods.feeMinor,
            rateSource: shippingMethods.rateSource,
            rateService: shippingMethods.rateService,
            fallbackFeeMinor: shippingMethods.fallbackFeeMinor,
            freeOverMinor: shippingMethods.freeOverMinor,
            isActive: shippingMethods.isActive,
            deletedAt: shippingMethods.deletedAt,
            kind: shippingMethods.kind,
            pickupAddress: shippingMethods.pickupAddress,
            pickupHours: shippingMethods.pickupHours,
            destinationRegions: regionKeys.length > 0 ? regionRowsJsonSql(regionKeys) : sql<string | null>`NULL`,
            profileRates: profileRatesJsonSql(),
        })
        .from(shippingMethods);
    if (ids.length === 0) return query.limit(0);
    return query.where(and(
        or(
            sql`${shippingMethods.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
            inArray(shippingMethods.zoneId, db.select({ zoneId: shippingMethods.zoneId }).from(shippingMethods).where(sql`${shippingMethods.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)),
            eq(shippingMethods.kind, "pickup"),
        ),
        eq(shippingMethods.isActive, true),
        isNull(shippingMethods.deletedAt),
    ));
}

export interface ResolvedDeliveryRate {
    id: string;
    /** "pickup" needs no delivery address; the buyer collects the order. */
    kind: DeliveryRateKind;
    name: string;
    description: string | null;
    /** The fee the order shows: the charge, or the fees a free-over amount waived. */
    baseFeeMinor: number;
    /** What the buyer pays for delivery: each profile's share summed. */
    feeMinor: number;
    /** Every share's free-over amount waived its fee. */
    freeOverApplied: boolean;
    /** Each priced group's share (`profile-pricing.ts`). */
    shares: DeliveryShare[];
}

/**
 * `details.reason` of the refusal when the chosen rate is gone or doesn't
 * serve the address: checkout re-reads the address's rates instead of
 * reporting a failure.
 */
export const DELIVERY_RATE_UNAVAILABLE_REASON = "delivery_rate_unavailable";

/** Grams as kilograms for a sentence: "20", "2.5". */
function formatKilograms(grams: number): string {
    return String(Math.round(grams / 100) / 10);
}


/**
 * Verifies the chosen rate is live, active, well formed and a rate of the
 * destination's zone (local pickup is offered everywhere), then prices it for
 * the cart's shipped lines with the shipping-profile rule
 * (`priceDeliveryOption`). `addressZoneId` null: no zone serves the
 * destination, so no delivery rate does (fail closed).
 */
export function resolveDeliveryRate(input: {
    rate: DeliveryRateRow | undefined;
    addressZoneId: string | null;
    /** The cart's shipped lines (physical, never a gift card). */
    lines: readonly ShippingLine[];
    /**
     * The store's rates in the cart's currency: an option these lines can't
     * take is refused naming every option of the destination they can't take.
     */
    offered?: readonly DeliveryRateRow[];
}): ResolvedDeliveryRate {
    const { rate, addressZoneId, lines } = input;
    if (!rate || !rate.isActive || rate.deletedAt != null || (rate.rateSource && rate.rateSource !== "flat" && !rate.rateCurrency)) {
        throw new ValidationError(
            "A valid active shipping method is required for this order.",
            { reason: DELIVERY_RATE_UNAVAILABLE_REASON },
        );
    }
    const kind = rate.kind ?? "delivery";
    if (kind === "delivery" && addressZoneId === null) {
        throw new ValidationError(
            "We don't deliver to this address. Choose pickup if it is offered, or another address.",
            { reason: DELIVERY_RATE_UNAVAILABLE_REASON },
        );
    }
    if (kind === "delivery" && rate.zoneId !== addressZoneId) {
        throw new ValidationError(
            "This delivery option isn't available for the selected address. Choose another delivery option.",
            { reason: DELIVERY_RATE_UNAVAILABLE_REASON },
        );
    }
    const name = typeof rate.name === "string" ? rate.name.trim() : "";
    const description = typeof rate.description === "string" ? rate.description.trim() || null : null;
    const freeOver = rate.freeOverMinor ?? null;
    if (
        !Number.isSafeInteger(rate.feeMinor)
        || rate.feeMinor < 0
        || (freeOver !== null && (!Number.isSafeInteger(freeOver) || freeOver < 0))
        || !name
        || name.length > 100
        || (description?.length ?? 0) > 255
    ) {
        throw new ValidationError("Selected shipping method is misconfigured.");
    }
    const charge = priceDeliveryOption(rate, lines);
    if (!charge) {
        // A shipping profile in the cart has rates behind this option, and its
        // lines meet none of them (too heavy, or outside its order-value band).
        // The refusal names the limit and the options these items can take, so
        // the buyer is told why and what to do, never "we don't deliver here".
        const miss = deliveryOptionMiss(rate, lines);
        const maxWeightGrams = miss?.maxWeightGrams ?? null;
        const others = (input.offered ?? []).filter((row) => row.id !== rate.id
            && row.isActive && row.deletedAt == null
            && (row.kind === "pickup" || (addressZoneId !== null && row.zoneId === addressZoneId)));
        throw new ValidationError(
            maxWeightGrams !== null
                ? `${name} takes up to ${formatKilograms(maxWeightGrams)} kg and these items weigh ${formatKilograms(miss!.weightGrams)} kg. Remove some items or choose another delivery option.`
                : "This delivery option isn't available for these items. Choose another delivery option.",
            {
                reason: DELIVERY_RATE_UNAVAILABLE_REASON,
                // Every option of the destination these items can't take (the
                // chosen one first), with its weight limit when weight is why.
                unavailableRates: [
                    { id: rate.id, name, maxWeightGrams },
                    ...others.flatMap((row) => {
                        const otherMiss = deliveryOptionMiss(row, lines);
                        return otherMiss ? [{ id: row.id, name: row.name.trim(), maxWeightGrams: otherMiss.maxWeightGrams }] : [];
                    }),
                ],
                weightGrams: miss?.weightGrams ?? null,
            },
        );
    }
    return {
        id: rate.id,
        kind,
        name,
        description,
        baseFeeMinor: charge.baseMinor,
        feeMinor: charge.chargeMinor,
        freeOverApplied: charge.waived,
        shares: charge.shares,
    };
}

/**
 * A delivery rate in the cart's currency: its fee and its free-delivery
 * threshold (shop currency) converted at the locked rate and rounded to the
 * market's increment (Shopify's rule). The shop currency keeps the row.
 */
export function deliveryRateInCurrency<T extends { feeMinor: number; freeOverMinor: number | null; rateCurrency?: string; profileRates?: ProfileRateRow[] }>(
    row: T,
    money: PresentmentMoney | null | undefined,
): T {
    if (!money || !isForeignPresentment(money)) return row;
    return {
        ...row,
        feeMinor: row.rateCurrency === money.currencyCode ? row.feeMinor : storeAmountMinor(row.feeMinor, { money, fx: null }, "fee"),
        freeOverMinor: storeAmountMinorOrNull(row.freeOverMinor, { money, fx: null }, "fee"),
        // A profile's fees and order-value bands are shop amounts too; weights are not money.
        ...(row.profileRates ? {
            profileRates: row.profileRates.map((rate) => ({
                ...rate,
                feeMinor: storeAmountMinor(rate.feeMinor, { money, fx: null }, "fee"),
                minSubtotalMinor: storeAmountMinorOrNull(rate.minSubtotalMinor, { money, fx: null }, "fee"),
                // Up to the next shop amount: bands that meet in the shop currency
                // ($0-$49.99, $50 and up) meet in the market's, so no order value falls between them.
                maxSubtotalMinor: rate.maxSubtotalMinor === null ? null
                    : storeAmountMinor(rate.maxSubtotalMinor + defaultPriceIncrementMinor(money.shopCurrencyCode), { money, fx: null }, "fee") - 1,
                freeOverMinor: storeAmountMinorOrNull(rate.freeOverMinor, { money, fx: null }, "fee"),
            })),
        } : {}),
    };
}

// ── Storefront: rates for a destination ────────────────────────────────

/**
 * The zone candidates of one destination in ONE statement: the zones of its
 * Bangladesh locations and its country's regions. `resolveDestinationZoneId`
 * picks from them.
 */
function selectDestinationZoneCandidates(db: Database, destination: DeliveryDestination & { countryCode: string }) {
    const regions = db
        .select({
            zoneId: deliveryZoneRegions.zoneId,
            locationId: sql<string | null>`NULL`,
            countryCode: deliveryZoneRegions.countryCode,
            adminArea: deliveryZoneRegions.adminArea,
            postalPrefix: deliveryZoneRegions.postalPrefix,
        })
        .from(deliveryZoneRegions)
        .where(eq(deliveryZoneRegions.countryCode, destination.countryCode));
    const locationIds = [destination.city, destination.zone, destination.area].filter((id): id is string => Boolean(id));
    if (locationIds.length === 0) return regions;
    const locations = db
        .select({
            zoneId: deliveryZoneLocations.zoneId,
            locationId: sql<string | null>`${deliveryZoneLocations.locationId}`,
            countryCode: sql<string>`'BD'`,
            adminArea: sql<string>`''`,
            postalPrefix: sql<string>`''`,
        })
        .from(deliveryZoneLocations)
        .where(inArray(deliveryZoneLocations.locationId, locationIds));
    return unionAll(locations, regions);
}

/**
 * Every zone's countries and which zones hold Bangladesh locations, as one
 * scalar text (`deliveryCoverageFactsFromText`), for the statement a rate
 * read already runs.
 */
function coverageFactsSql(): SQL<string | null> {
    return sql<string | null>`(SELECT group_concat(coverage.entry, ',') FROM (
        SELECT DISTINCT coverage_region.zone_id || ':' || coverage_region.country_code || ':' || CASE WHEN coverage_region.admin_area = '' AND coverage_region.postal_prefix = '' THEN 'c' ELSE 'p' END AS entry
        FROM ${deliveryZoneRegions} AS coverage_region
        UNION
        SELECT DISTINCT coverage_location.zone_id || ':BD:l' AS entry FROM ${deliveryZoneLocations} AS coverage_location
    ) AS coverage)`;
}

export interface OfferedDeliveryRate {
    id: string;
    /** Null for local pickup. */
    zoneId: string | null;
    name: string;
    description: string | null;
    feeMinor: number;
    rateSource?: string;
    rateService?: string | null;
    fallbackFeeMinor?: number | null;
    /** Set only after a carrier quote is verified; this fee is already in presentment currency. */
    rateCurrency?: string;
    rateCod?: boolean;
    rateToken?: string;
    freeOverMinor: number | null;
    kind: DeliveryRateKind;
    pickupAddress: string | null;
    pickupHours: string | null;
    isActive: boolean;
    sortOrder: number;
    createdAt: Date | null;
    updatedAt: Date | null;
    /**
     * The countries the rate's zone serves, each marked `entire` when every
     * address there gets this zone. Empty for local pickup.
     */
    countries: DeliveryCountryCoverage[];
    /** The shipping profiles' own rates behind this option; empty: every product pays `feeMinor`. */
    profileRates: ProfileRateRow[];
}

/**
 * Live, active rates offered at checkout. With a destination, only the rates
 * of the zone it belongs to plus local pickup (no delivery rate means the
 * store doesn't deliver there); without one, every active rate. Each rate
 * says which countries its zone serves.
 */
export async function listDeliveryRatesForDestination(
    db: Database,
    input: DeliveryDestination | null,
    /**
     * The page's presence (MARKETS-DESIGN step 6): its market's own currency
     * and rate ride in the same statement (`presenceMarket` on each row), so a
     * presence in another currency can show the rates in it.
     */
    options: { presence?: string | null } = {},
): Promise<Array<OfferedDeliveryRate & { presenceMarket?: string | null }>> {
    deps.shipping();
    const conditions: SQL[] = [eq(shippingMethods.isActive, true), isNull(shippingMethods.deletedAt)];
    if (input) {
        const destination = normalizeDeliveryDestination(input);
        const candidates = await selectDestinationZoneCandidates(db, destination);
        const zoneId = resolveDestinationZoneId(destination, {
            locations: candidates.flatMap((row) => (row.locationId ? [{ id: row.locationId, deliveryZoneId: row.zoneId }] : [])),
            regions: candidates.flatMap((row) => (row.locationId
                ? []
                : [{ zoneId: row.zoneId, countryCode: row.countryCode, adminArea: row.adminArea || null, postalPrefix: row.postalPrefix || null }])),
        });
        conditions.push(zoneId
            ? or(eq(shippingMethods.zoneId, zoneId), eq(shippingMethods.kind, "pickup"))!
            : eq(shippingMethods.kind, "pickup"));
    }
    const rows = await db
        .select({
            id: shippingMethods.id,
            zoneId: shippingMethods.zoneId,
            name: shippingMethods.name,
            description: shippingMethods.description,
            feeMinor: shippingMethods.feeMinor,
            rateSource: shippingMethods.rateSource,
            rateService: shippingMethods.rateService,
            fallbackFeeMinor: shippingMethods.fallbackFeeMinor,
            freeOverMinor: shippingMethods.freeOverMinor,
            kind: shippingMethods.kind,
            pickupAddress: shippingMethods.pickupAddress,
            pickupHours: shippingMethods.pickupHours,
            isActive: shippingMethods.isActive,
            sortOrder: shippingMethods.sortOrder,
            createdAt: shippingMethods.createdAt,
            updatedAt: shippingMethods.updatedAt,
            coverage: coverageFactsSql(),
            profileRates: profileRatesJsonSql(),
            ...(options.presence ? {
                presenceMarket: sql<string | null>`(SELECT json_object('id', rate_market.id, 'c', rate_market.currency_code, 'r', rate_market.fx_rate)
                    FROM market_presences AS rate_presence
                    INNER JOIN markets AS rate_market ON rate_market.id = rate_presence.market_id
                    WHERE rate_presence.kind = 'subfolder' AND rate_presence.value = ${options.presence})`,
            } : {}),
        })
        .from(shippingMethods)
        .where(and(...conditions))
        .orderBy(asc(shippingMethods.sortOrder), asc(shippingMethods.name));
    const facts = deliveryCoverageFactsFromText(rows[0]?.coverage);
    return rows.map(({ coverage: _coverage, ...row }) => ({
        ...row,
        countries: row.zoneId ? zoneCountryCoverage(row.zoneId, facts) : [],
        // NULL (no profile rates) skips the column decoder.
        profileRates: row.profileRates ?? [],
    }));
}

/**
 * The presence market's own currency and rate a `presenceMarket` column
 * names (null in the shop currency). Declares the market (`mk:<id>`, its
 * currency) and its pricing (`pl:<id>`, its rate).
 */
export function presenceMarketCurrency(value: unknown): { currencyCode: string; rate: string | null } | null {
    if (typeof value !== "string" || !value) return null;
    try {
        const parsed = JSON.parse(value) as { id?: unknown; c?: unknown; r?: unknown };
        if (typeof parsed.id === "string") {
            deps.market(parsed.id);
            deps.marketPricing(parsed.id);
        }
        return typeof parsed.c === "string" && parsed.c
            ? { currencyCode: parsed.c, rate: typeof parsed.r === "string" ? parsed.r : null }
            : null;
    } catch {
        return null;
    }
}

// ── Dashboard: zones and local pickup ──────────────────────────────────

/**
 * Local pickup has no zone row; this empty settings document carries its
 * revision so two staff editing pickup can't overwrite each other.
 */
const pickupDocument = defineSettingsDocument<Record<string, never>>({
    key: "delivery_pickup",
    schema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
    defaults: {},
});

export interface DeliveryZoneLocationView {
    id: string;
    name: string;
    type: "city" | "zone" | "area";
    /** "Dhaka" for a zone, "Mirpur, Dhaka" for an area; null for a city. */
    parentName: string | null;
}

export interface DeliveryZoneRegionView {
    countryCode: string;
    /** Null with a null postal prefix: the whole country. */
    adminArea: string | null;
    postalPrefix: string | null;
}

export interface DeliveryRateView {
    id: string;
    kind: DeliveryRateKind;
    name: string;
    fee: number;
    rateSource: string;
    rateService: string | null;
    fallbackFee: number | null;
    freeOver: number | null;
    description: string | null;
    pickupAddress: string | null;
    pickupHours: string | null;
    isActive: boolean;
}

export interface DeliveryZoneView {
    id: string;
    name: string;
    revision: number;
    /** Countries, admin areas and postal prefixes, sorted. */
    regions: DeliveryZoneRegionView[];
    /** Bangladesh delivery locations. */
    locations: DeliveryZoneLocationView[];
    rates: DeliveryRateView[];
}

export interface DeliveryZonesView {
    zones: DeliveryZoneView[];
    pickup: { revision: number; rates: DeliveryRateView[] };
}

export async function listDeliveryZones(db: Database, decimalPlaces: number): Promise<DeliveryZonesView> {
    const parent = alias(places, "parent_location");
    const grandparent = alias(places, "grandparent_location");
    const [zones, regions, locations, rates, pickup] = await Promise.all([
        db.select().from(deliveryZones).orderBy(asc(deliveryZones.sortOrder), asc(deliveryZones.createdAt)),
        db.select().from(deliveryZoneRegions)
            .orderBy(asc(deliveryZoneRegions.countryCode), asc(deliveryZoneRegions.adminArea), asc(deliveryZoneRegions.postalPrefix)),
        db
            .select({
                zoneId: deliveryZoneLocations.zoneId,
                id: places.id,
                name: places.name,
                type: placeAddressFieldSql,
                parentName: parent.name,
                grandparentName: grandparent.name,
            })
            .from(deliveryZoneLocations)
            .innerJoin(places, eq(places.id, deliveryZoneLocations.locationId))
            .leftJoin(parent, eq(parent.id, places.parentId))
            .leftJoin(grandparent, eq(grandparent.id, parent.parentId))
            .where(isNull(places.deletedAt))
            .orderBy(asc(places.name)),
        db.select().from(shippingMethods).where(isNull(shippingMethods.deletedAt))
            .orderBy(asc(shippingMethods.sortOrder), asc(shippingMethods.name)),
        pickupDocument.readDetailed(db, {}, { skipCache: true }),
    ]);
    const ratesOf = (zoneId: string | null): DeliveryRateView[] => rates
        .filter((rate) => (rate.zoneId ?? null) === zoneId && (zoneId !== null || rate.kind === "pickup"))
        .map((rate) => ({
            id: rate.id,
            kind: rate.kind,
            name: rate.name,
            fee: fromMinor(rate.feeMinor, decimalPlaces),
            rateSource: rate.rateSource,
            rateService: rate.rateService,
            fallbackFee: rate.fallbackFeeMinor === null ? null : fromMinor(rate.fallbackFeeMinor, decimalPlaces),
            freeOver: rate.freeOverMinor === null ? null : fromMinor(rate.freeOverMinor, decimalPlaces),
            description: rate.description,
            pickupAddress: rate.pickupAddress,
            pickupHours: rate.pickupHours,
            isActive: rate.isActive,
        }));
    return {
        zones: zones.map((zone) => ({
            id: zone.id,
            name: zone.name,
            revision: zone.revision,
            regions: regions
                .filter((region) => region.zoneId === zone.id)
                .map((region) => ({
                    countryCode: region.countryCode,
                    adminArea: region.adminArea || null,
                    postalPrefix: region.postalPrefix || null,
                })),
            locations: locations
                .filter((location) => location.zoneId === zone.id)
                .map((location) => ({
                    id: location.id,
                    name: location.name,
                    type: location.type,
                    parentName: [location.parentName, location.grandparentName].filter(Boolean).join(", ") || null,
                })),
            rates: ratesOf(zone.id),
        })),
        pickup: { revision: pickup.revision, rates: ratesOf(null) },
    };
}

/** Rates as the dashboard sends them; amounts are decimal major units. */
export interface DeliveryRateInput {
    id?: string | null;
    kind?: DeliveryRateKind;
    pickupAddress?: string | null;
    pickupHours?: string | null;
    name: string;
    fee: number;
    rateSource?: string;
    rateService?: string | null;
    fallbackFee?: number | null;
    freeOver?: number | null;
    description?: string | null;
    isActive: boolean;
}

/** One region of a zone: a whole country, or one admin area or postal prefix of it. */
export interface DeliveryZoneRegionInput {
    countryCode: string;
    adminArea?: string | null;
    postalPrefix?: string | null;
}

export interface DeliveryZoneInput {
    name: string;
    /** Countries, admin areas and postal prefixes. */
    regions?: DeliveryZoneRegionInput[];
    /** Bangladesh delivery locations (cities, thanas, areas). */
    locationIds?: string[];
    rates: DeliveryRateInput[];
}

interface Issue {
    path: Array<string | number>;
    message: string;
}

interface ParsedRate {
    id: string | null;
    kind: DeliveryRateKind;
    pickupAddress: string | null;
    pickupHours: string | null;
    name: string;
    feeMinor: number;
    rateSource?: string;
    rateService?: string | null;
    fallbackFeeMinor?: number | null;
    freeOverMinor: number | null;
    description: string | null;
    isActive: boolean;
}

interface ParsedRegion {
    countryCode: string;
    adminArea: string;
    postalPrefix: string;
}

function amountToMinor(value: number, currency: StoreCurrency, path: Issue["path"], issues: Issue[]): number {
    if (!Number.isFinite(value) || value < 0 || value > MAX_DELIVERY_AMOUNT) {
        issues.push({ path, message: "Enter an amount from 0 to 1,00,000." });
        return 0;
    }
    const minor = toMinor(value, currency.decimalPlaces);
    if (fromMinor(minor, currency.decimalPlaces) !== value) {
        issues.push({ path, message: `Use up to ${currency.decimalPlaces} decimal places.` });
    } else if (!isIncrementMultipleMinor(minor, currency.priceIncrementMinor)) {
        // A delivery charge or threshold is a price: on the store's increment
        // (a BDT store's default, whole taka, is also what riders collect).
        issues.push({ path, message: priceIncrementMessage(currency.code, currency.priceIncrementMinor) });
    }
    return minor;
}

function parseRates(
    rates: readonly DeliveryRateInput[],
    currency: StoreCurrency,
    issues: Issue[],
    scope: "zone" | "pickup",
): ParsedRate[] {
    const seen = new Set<string>();
    return rates.map((rate, index) => {
        const kind = scope === "pickup" ? "pickup" : rate.kind ?? "delivery";
        const pickupAddress = kind === "pickup" ? rate.pickupAddress?.trim() || null : null;
        const pickupHours = kind === "pickup" ? rate.pickupHours?.trim() || null : null;
        if (kind === "pickup" && scope === "zone") {
            issues.push({ path: ["rates", index, "kind"], message: "Add pickup under Local pickup: it's offered to every buyer." });
        }
        if (kind === "pickup" && !pickupAddress) {
            issues.push({ path: ["rates", index, "pickupAddress"], message: "Enter the address where buyers pick up." });
        } else if ((pickupAddress?.length ?? 0) > 500) {
            issues.push({ path: ["rates", index, "pickupAddress"], message: "Use 500 characters or fewer." });
        }
        if ((pickupHours?.length ?? 0) > 120) {
            issues.push({ path: ["rates", index, "pickupHours"], message: "Use 120 characters or fewer." });
        }
        const name = rate.name.trim();
        if (!name) issues.push({ path: ["rates", index, "name"], message: "Enter a name buyers will see." });
        else if (seen.has(name.toLowerCase())) {
            issues.push({ path: ["rates", index, "name"], message: "Use a different name for each rate." });
        }
        seen.add(name.toLowerCase());
        const freeOver = rate.freeOver ?? null;
        const rateSource = rate.rateSource ?? "flat";
        const rateService = rate.rateService?.trim() || null;
        const fallbackFee = rate.fallbackFee ?? null;
        if (rateSource !== "flat" && (!isQualifiedProviderId(rateSource) || kind !== "delivery")) {
            issues.push({ path: ["rates", index, "rateSource"], message: "Choose a courier for a delivery rate." });
        }
        if ((rateService?.length ?? 0) > 128 || (rateSource === "flat" && (rateService || fallbackFee !== null))) {
            issues.push({ path: ["rates", index, "rateService"], message: "Service and fallback apply only to calculated delivery rates." });
        }
        return {
            id: rate.id?.trim() || null,
            kind,
            pickupAddress,
            pickupHours,
            name,
            feeMinor: amountToMinor(rate.fee, currency, ["rates", index, "fee"], issues),
            rateSource,
            rateService,
            fallbackFeeMinor: fallbackFee === null ? null : amountToMinor(fallbackFee, currency, ["rates", index, "fallbackFee"], issues),
            freeOverMinor: freeOver === null
                ? null
                : amountToMinor(freeOver, currency, ["rates", index, "freeOver"], issues),
            description: rate.description?.trim() || null,
            isActive: rate.isActive,
        };
    });
}

/**
 * The zone's regions, deduplicated: a known country, an admin area of its
 * address rules (stored as the rules' code), or a postal prefix of letters
 * and digits. Bangladesh is served whole or through its delivery locations.
 */
function parseRegions(regions: readonly DeliveryZoneRegionInput[], issues: Issue[]): ParsedRegion[] {
    const parsed = new Map<string, ParsedRegion>();
    regions.forEach((input, index) => {
        const path = ["regions", index];
        const countryCode = normalizeMarketCountry(input.countryCode);
        const rules = countryCode ? addressRulesFor(countryCode) : null;
        if (!countryCode || !rules) {
            issues.push({ path: [...path, "countryCode"], message: "Choose a country from the list." });
            return;
        }
        const adminAreaText = input.adminArea?.trim() || "";
        const postalText = input.postalPrefix?.trim() || "";
        if (adminAreaText && postalText) {
            issues.push({ path, message: "Choose a region or a postal code prefix, not both." });
            return;
        }
        if (countryCode === DELIVERY_HIERARCHY_COUNTRY && (adminAreaText || postalText)) {
            issues.push({ path, message: "Choose Bangladesh cities, thanas or areas under Delivery areas." });
            return;
        }
        let adminArea = "";
        if (adminAreaText) {
            const match = matchAdminArea(rules, adminAreaText);
            if (!match) {
                issues.push({ path: [...path, "adminArea"], message: "Choose a region from the list." });
                return;
            }
            adminArea = match.code;
        }
        const postalPrefix = normalizePostalPrefix(postalText);
        if (postalText && (!postalPrefix || postalPrefix.length > MAX_POSTAL_PREFIX_LENGTH)) {
            issues.push({ path: [...path, "postalPrefix"], message: `Enter 1 to ${MAX_POSTAL_PREFIX_LENGTH} letters or digits.` });
            return;
        }
        parsed.set(`${countryCode}|${adminArea}|${postalPrefix}`, { countryCode, adminArea, postalPrefix });
    });
    if (parsed.size > MAX_ZONE_REGIONS) {
        issues.push({ path: ["regions"], message: `Use ${MAX_ZONE_REGIONS} countries, regions and postal codes or fewer.` });
    }
    return [...parsed.values()];
}

function throwIssues(issues: readonly Issue[]): void {
    if (issues.length > 0) throw new ValidationError(issues[0]!.message, { issues });
}

/** A zone's rates, or local pickup's (`null`). */
function rateScope(zoneId: string | null): SQL {
    return zoneId
        ? eq(shippingMethods.zoneId, zoneId)
        : and(isNull(shippingMethods.zoneId), eq(shippingMethods.kind, "pickup"))!;
}

async function liveRateIds(db: Database, zoneId: string | null): Promise<string[]> {
    const rows = await db.select({ id: shippingMethods.id }).from(shippingMethods)
        .where(and(rateScope(zoneId), isNull(shippingMethods.deletedAt)));
    return rows.map((row) => row.id);
}

/**
 * Soft-deletes rates the merchant removed, updates kept ones in place (ids
 * stay stable for orders that reference them) and inserts new ones.
 */
function rateWriteStatements(
    db: Database,
    zoneId: string | null,
    rates: readonly ParsedRate[],
    currentIds: readonly string[],
): Statement[] {
    const current = new Set(currentIds);
    const kept = rates.filter((rate) => rate.id && current.has(rate.id));
    const keptIds = kept.map((rate) => rate.id!);
    const statements: Statement[] = [
        db.update(shippingMethods)
            .set({ deletedAt: now, updatedAt: now })
            .where(and(
                rateScope(zoneId),
                isNull(shippingMethods.deletedAt),
                ...(keptIds.length ? [notInArray(shippingMethods.id, keptIds)] : []),
            )),
    ];
    // Unique placeholder names first, so swapping two names can't collide.
    if (kept.length > 1) {
        statements.push(db.update(shippingMethods).set({ name: sql`${shippingMethods.id}` }).where(inArray(shippingMethods.id, keptIds)));
    }
    rates.forEach((rate, sortOrder) => {
        const values = {
            kind: rate.kind,
            pickupAddress: rate.pickupAddress,
            pickupHours: rate.pickupHours,
            name: rate.name,
            feeMinor: rate.feeMinor,
            rateSource: rate.rateSource ?? "flat",
            rateService: rate.rateService ?? null,
            fallbackFeeMinor: rate.fallbackFeeMinor ?? null,
            freeOverMinor: rate.freeOverMinor,
            description: rate.description,
            isActive: rate.isActive,
            sortOrder,
        };
        statements.push(rate.id && current.has(rate.id)
            ? db.update(shippingMethods).set({ ...values, updatedAt: now }).where(eq(shippingMethods.id, rate.id))
            : db.insert(shippingMethods).values({ ...values, id: `sm_${nanoid()}`, zoneId }));
    });
    return statements;
}

function locationStatements(db: Database, zoneId: string, locationIds: readonly string[]): Statement[] {
    const statements: Statement[] = [db.delete(deliveryZoneLocations).where(eq(deliveryZoneLocations.zoneId, zoneId))];
    for (let start = 0; start < locationIds.length; start += LOCATION_CHUNK) {
        statements.push(db.insert(deliveryZoneLocations).values(
            locationIds.slice(start, start + LOCATION_CHUNK).map((locationId) => ({ locationId, zoneId })),
        ));
    }
    return statements;
}

function regionStatements(db: Database, zoneId: string, regions: readonly ParsedRegion[]): Statement[] {
    const statements: Statement[] = [db.delete(deliveryZoneRegions).where(eq(deliveryZoneRegions.zoneId, zoneId))];
    for (let start = 0; start < regions.length; start += REGION_CHUNK) {
        statements.push(db.insert(deliveryZoneRegions).values(
            regions.slice(start, start + REGION_CHUNK).map((region) => ({ ...region, zoneId })),
        ));
    }
    return statements;
}

function parseZone(input: DeliveryZoneInput, currency: StoreCurrency) {
    const issues: Issue[] = [];
    const name = input.name.trim();
    if (!name) issues.push({ path: ["name"], message: "Enter a zone name." });
    const regions = parseRegions(input.regions ?? [], issues);
    const locationIds = [...new Set((input.locationIds ?? []).map((id) => id.trim()).filter(Boolean))];
    if (regions.length === 0 && locationIds.length === 0 && !issues.some((issue) => issue.path[0] === "regions")) {
        issues.push({ path: ["regions"], message: "Choose at least one country, region or delivery area." });
    }
    if (locationIds.length > 0 && regions.some((region) => region.countryCode === DELIVERY_HIERARCHY_COUNTRY)) {
        issues.push({ path: ["locationIds"], message: "Choose all of Bangladesh or some of its delivery areas, not both." });
    }
    const rates = parseRates(input.rates, currency, issues, "zone");
    throwIssues(issues);
    return { name, regions, locationIds, rates };
}

/** Every chosen location exists and is not in another zone. */
async function assertLocationsAssignable(db: Database, zoneId: string | null, locationIds: readonly string[]) {
    const rows: Array<{ zoneId: string | null; zoneName: string | null }> = [];
    for (let start = 0; start < locationIds.length; start += 90) {
        rows.push(...await db
            .select({ zoneId: deliveryZones.id, zoneName: deliveryZones.name })
            .from(places)
            .leftJoin(deliveryZoneLocations, eq(deliveryZoneLocations.locationId, places.id))
            .leftJoin(deliveryZones, eq(deliveryZones.id, deliveryZoneLocations.zoneId))
            .where(and(
                inArray(places.id, locationIds.slice(start, start + 90)),
                // A zone holds Bangladesh places: the addresses that carry place ids.
                addressPlaceCountrySql,
                isNull(places.deletedAt),
            )));
    }
    const fail = (message: string) => {
        throw new ValidationError(message, { issues: [{ path: ["locationIds"], message }] });
    };
    if (rows.length !== locationIds.length) fail("Some of the chosen areas no longer exist. Reload and choose again.");
    const taken = rows.find((row) => row.zoneId && row.zoneId !== zoneId);
    if (taken) fail(`Some of the chosen areas are already in ${taken.zoneName}. Remove them there first.`);
}

/** No chosen region is in another zone (one zone per region). */
async function assertRegionsAssignable(db: Database, zoneId: string | null, regions: readonly ParsedRegion[]) {
    const countries = [...new Set(regions.map((region) => region.countryCode))];
    if (countries.length === 0) return;
    const held = await db
        .select({
            countryCode: deliveryZoneRegions.countryCode,
            adminArea: deliveryZoneRegions.adminArea,
            postalPrefix: deliveryZoneRegions.postalPrefix,
            zoneId: deliveryZoneRegions.zoneId,
            zoneName: deliveryZones.name,
        })
        .from(deliveryZoneRegions)
        .innerJoin(deliveryZones, eq(deliveryZones.id, deliveryZoneRegions.zoneId))
        .where(inJsonArray(deliveryZoneRegions.countryCode, countries));
    const owner = new Map(held
        .filter((row) => row.zoneId !== zoneId)
        .map((row) => [`${row.countryCode}|${row.adminArea}|${row.postalPrefix}`, row.zoneName]));
    const index = regions.findIndex((region) => owner.has(`${region.countryCode}|${region.adminArea}|${region.postalPrefix}`));
    if (index < 0) return;
    const region = regions[index]!;
    const what = region.postalPrefix
        ? `Postal codes starting ${region.postalPrefix} (${region.countryCode})`
        : region.adminArea ? `${region.adminArea} (${region.countryCode})` : region.countryCode;
    const message = `${what} is already in ${owner.get(`${region.countryCode}|${region.adminArea}|${region.postalPrefix}`)}. Remove it there first.`;
    throw new ValidationError(message, { issues: [{ path: ["regions"], message }] });
}

/**
 * A rate sent with an id keeps that live rate of the zone (or of local
 * pickup), so orders and shipping-profile rates that name it stay with it.
 * Any other id, or one id sent twice, is refused: it never becomes a new rate.
 */
function assertKnownRateIds(rates: readonly ParsedRate[], currentIds: readonly string[]): void {
    const current = new Set(currentIds);
    const seen = new Set<string>();
    const issues: Issue[] = [];
    rates.forEach((rate, index) => {
        if (!rate.id) return;
        if (!current.has(rate.id) || seen.has(rate.id)) {
            issues.push({ path: ["rates", index, "id"], message: "This rate isn't in this zone. Reload and try again." });
        }
        seen.add(rate.id);
    });
    throwIssues(issues);
}

function rethrowZoneWriteConflict(error: unknown): never {
    if (isDatabaseError(error, "unique")) {
        throw new ConflictError("Someone else just changed shipping zones. Reload and try again.");
    }
    throw error;
}

function zoneStatements(db: Database, id: string, zone: ReturnType<typeof parseZone>, currentRateIds: readonly string[]): Statement[] {
    return [
        ...regionStatements(db, id, zone.regions),
        ...locationStatements(db, id, zone.locationIds),
        ...rateWriteStatements(db, id, zone.rates, currentRateIds),
    ];
}

export async function createDeliveryZone(
    db: Database,
    input: DeliveryZoneInput,
    currency: StoreCurrency,
): Promise<{ id: string; revision: number }> {
    const zone = parseZone(input, currency);
    assertKnownRateIds(zone.rates, []);
    await assertLocationsAssignable(db, null, zone.locationIds);
    await assertRegionsAssignable(db, null, zone.regions);
    const id = `dz_${nanoid()}`;
    try {
        await safeBatch(db, [
            db.insert(deliveryZones).values({
                id,
                name: zone.name,
                // After the existing zones.
                sortOrder: sql`(SELECT coalesce(max(${deliveryZones.sortOrder}), -1) + 1 FROM ${deliveryZones})`,
            }),
            ...zoneStatements(db, id, zone, []),
        ] as never);
    } catch (error) {
        rethrowZoneWriteConflict(error);
    }
    return { id, revision: 1 };
}

const ZONE_REVISION_GUARD = "DELIVERY_ZONE_REVISION_GUARD";

/** The guard that applies a zone write only to the revision the caller read. */
function zoneRevisionGuard(db: Database, id: string, expectedRevision: number) {
    return buildBatchGuard(
        db,
        sql`EXISTS (SELECT 1 FROM delivery_zones WHERE id = ${id} AND revision = ${expectedRevision})`,
        ZONE_REVISION_GUARD,
    );
}

/** The zone's current revision, or a refusal naming it when it is not the one the caller read. */
async function assertZoneRevision(db: Database, id: string, expectedRevision: number | undefined): Promise<void> {
    const current = await db.select({ revision: deliveryZones.revision }).from(deliveryZones)
        .where(eq(deliveryZones.id, id)).get();
    if (!current) throw new NotFoundError("Shipping zone not found");
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new SettingsRevisionConflictError("delivery_zone", expectedRevision, current.revision);
    }
}

/** A write's guard tripped: another write moved the zone first. Names its revision now (0: deleted). */
async function rethrowZoneRevisionGuard(db: Database, id: string, expectedRevision: number, error: unknown): Promise<void> {
    if (!isBatchGuardError(error, ZONE_REVISION_GUARD)) return;
    const latest = await db.select({ revision: deliveryZones.revision }).from(deliveryZones)
        .where(eq(deliveryZones.id, id)).get();
    throw new SettingsRevisionConflictError("delivery_zone", expectedRevision, latest?.revision ?? 0);
}

/**
 * The edit with the places it leaves out as they are stored: only an empty
 * list takes them away, and a country the zone serves in part is served whole
 * only when the region says so (`adminArea` or `postalPrefix` null).
 */
async function withStoredDestinations(db: Database, id: string, input: DeliveryZoneInput): Promise<DeliveryZoneInput> {
    const [regions, locations] = await db.batch([
        db.select({
            countryCode: deliveryZoneRegions.countryCode,
            adminArea: deliveryZoneRegions.adminArea,
            postalPrefix: deliveryZoneRegions.postalPrefix,
        }).from(deliveryZoneRegions).where(eq(deliveryZoneRegions.zoneId, id)),
        db.select({ id: deliveryZoneLocations.locationId }).from(deliveryZoneLocations).where(eq(deliveryZoneLocations.zoneId, id)),
    ]);
    const parts = (list: readonly DeliveryZoneRegionInput[]) => list.map(({ countryCode, adminArea, postalPrefix }) => ({
        countryCode: countryCode.trim().toUpperCase(),
        part: adminArea === undefined && postalPrefix === undefined ? undefined : adminArea || postalPrefix || null,
    }));
    const whole = leftOutLimit(parts(regions), parts(input.regions ?? []), (region) => String(region.countryCode), () => ["part"]);
    if (whole) {
        const country = parts(input.regions!)[whole.index]!.countryCode;
        const field = regions.some((region) => region.countryCode === country && region.adminArea) ? "adminArea" : "postalPrefix";
        const message = leftOutLimitMessage(field);
        throw new ValidationError(message, { issues: [{ path: ["regions", whole.index, field], message }] });
    }
    return { ...input, regions: input.regions ?? regions, locationIds: input.locationIds ?? locations.map((row) => row.id) };
}

/** The sent rates, each kept one (`id`) with the fields it leaves out as they are stored; a flat rate has no service or fallback. */
async function withStoredRates(db: Database, zoneId: string | null, rates: readonly DeliveryRateInput[], currency: StoreCurrency): Promise<DeliveryRateInput[]> {
    if (!rates.some((rate) => rate.id)) return [...rates];
    const stored = new Map((await db.select().from(shippingMethods).where(and(rateScope(zoneId), isNull(shippingMethods.deletedAt))))
        .map((row) => [row.id, row]));
    const major = (minor: number | null) => (minor === null ? null : fromMinor(minor, currency.decimalPlaces));
    return rates.map((rate) => {
        const kept = rate.id ? stored.get(rate.id) : undefined;
        if (!kept) return rate;
        const rateSource = rate.rateSource ?? kept.rateSource;
        const quoted = rateSource !== "flat";
        return {
            ...rate,
            rateSource,
            freeOver: rate.freeOver !== undefined ? rate.freeOver : major(kept.freeOverMinor),
            rateService: rate.rateService !== undefined ? rate.rateService : quoted ? kept.rateService : null,
            fallbackFee: rate.fallbackFee !== undefined ? rate.fallbackFee : quoted ? major(kept.fallbackFeeMinor) : null,
            description: rate.description !== undefined ? rate.description : kept.description,
            pickupAddress: rate.pickupAddress !== undefined ? rate.pickupAddress : kept.pickupAddress,
            pickupHours: rate.pickupHours !== undefined ? rate.pickupHours : kept.pickupHours,
        };
    });
}

/** Replaces a zone's name and rates against the revision read (a kept rate keeps the fields it leaves out); its regions and areas too when the edit sends them. */
export async function updateDeliveryZone(
    db: Database,
    id: string,
    input: DeliveryZoneInput,
    expectedRevision: number,
    currency: StoreCurrency,
): Promise<{ id: string; revision: number }> {
    await assertZoneRevision(db, id, expectedRevision);
    const zone = parseZone({
        ...await withStoredDestinations(db, id, input),
        rates: await withStoredRates(db, id, input.rates, currency),
    }, currency);
    const currentRateIds = await liveRateIds(db, id);
    assertKnownRateIds(zone.rates, currentRateIds);
    await assertLocationsAssignable(db, id, zone.locationIds);
    await assertRegionsAssignable(db, id, zone.regions);
    try {
        await safeBatch(db, [
            // The whole write applies only to the revision the merchant edited.
            zoneRevisionGuard(db, id, expectedRevision),
            db.update(deliveryZones)
                .set({ name: zone.name, revision: expectedRevision + 1, updatedAt: now })
                .where(eq(deliveryZones.id, id)),
            ...zoneStatements(db, id, zone, currentRateIds),
        ] as never);
    } catch (error) {
        await rethrowZoneRevisionGuard(db, id, expectedRevision, error);
        rethrowZoneWriteConflict(error);
    }
    return { id, revision: expectedRevision + 1 };
}

/** A narrow change to one rate of a zone; amounts are decimal major units, `freeOver: null` clears the threshold. */
export interface DeliveryRatePatch {
    fee?: number;
    freeOver?: number | null;
    isActive?: boolean;
}

/**
 * Changes one rate's charge, free-delivery threshold or availability, against
 * the zone revision the caller read; everything else in the zone stays as it
 * is. The zone's revision advances exactly as a full zone save does.
 */
export async function updateDeliveryZoneRate(
    db: Database,
    zoneId: string,
    rateId: string,
    patch: DeliveryRatePatch,
    expectedRevision: number,
    currency: StoreCurrency,
): Promise<{ id: string; revision: number }> {
    await assertZoneRevision(db, zoneId, expectedRevision);
    const rate = await db.select({ id: shippingMethods.id }).from(shippingMethods)
        .where(and(eq(shippingMethods.id, rateId), eq(shippingMethods.zoneId, zoneId), isNull(shippingMethods.deletedAt))).get();
    if (!rate) throw new NotFoundError("Delivery rate not found in this zone");
    const issues: Issue[] = [];
    const values: Partial<typeof shippingMethods.$inferInsert> = {};
    if (patch.fee !== undefined) values.feeMinor = amountToMinor(patch.fee, currency, ["fee"], issues);
    if (patch.freeOver !== undefined) {
        values.freeOverMinor = patch.freeOver === null ? null : amountToMinor(patch.freeOver, currency, ["freeOver"], issues);
    }
    if (patch.isActive !== undefined) values.isActive = patch.isActive;
    if (Object.keys(values).length === 0) issues.push({ path: [], message: "Change the fee, the free-delivery threshold or whether the rate is active." });
    throwIssues(issues);
    try {
        await safeBatch(db, [
            zoneRevisionGuard(db, zoneId, expectedRevision),
            db.update(deliveryZones)
                .set({ revision: expectedRevision + 1, updatedAt: now })
                .where(eq(deliveryZones.id, zoneId)),
            db.update(shippingMethods).set({ ...values, updatedAt: now }).where(eq(shippingMethods.id, rateId)),
        ] as never);
    } catch (error) {
        await rethrowZoneRevisionGuard(db, zoneId, expectedRevision, error);
        throw error;
    }
    return { id: zoneId, revision: expectedRevision + 1 };
}

/**
 * Deletes a zone; its rates are soft-deleted and its addresses fall to the
 * next matching zone, or none. With `expectedRevision`, only the revision the
 * caller read is deleted (a zone edited since is refused).
 */
export async function deleteDeliveryZone(db: Database, id: string, expectedRevision?: number): Promise<void> {
    await assertZoneRevision(db, id, expectedRevision);
    try {
        await safeBatch(db, [
            ...(expectedRevision !== undefined ? [zoneRevisionGuard(db, id, expectedRevision)] : []),
            db.update(shippingMethods).set({ deletedAt: now, updatedAt: now })
                .where(and(eq(shippingMethods.zoneId, id), isNull(shippingMethods.deletedAt))),
            db.delete(deliveryZones).where(eq(deliveryZones.id, id)),
        ] as never);
    } catch (error) {
        if (expectedRevision !== undefined) await rethrowZoneRevisionGuard(db, id, expectedRevision, error);
        throw error;
    }
}

/** Saves the local pickup rates against the revision the editor loaded. */
export async function updatePickupRates(
    db: Database,
    rates: readonly DeliveryRateInput[],
    expectedRevision: number,
    currency: StoreCurrency,
): Promise<{ revision: number }> {
    const issues: Issue[] = [];
    const parsed = parseRates(await withStoredRates(db, null, rates, currency), currency, issues, "pickup");
    throwIssues(issues);
    const currentRateIds = await liveRateIds(db, null);
    assertKnownRateIds(parsed, currentRateIds);
    try {
        const { revision } = await pickupDocument.write(db, {}, undefined, {
            expectedRevision,
            after: rateWriteStatements(db, null, parsed, currentRateIds),
        });
        return { revision };
    } catch (error) {
        rethrowZoneWriteConflict(error);
    }
}

// ── Starter templates ──────────────────────────────────────────────────

export type { DeliveryZoneTemplate, DeliveryZoneTemplateFees };

const NEAR_DHAKA = ["savar", "gazipur", "narayanganj", "keraniganj"];
const TEMPLATE_GUARD = "DELIVERY_ZONE_TEMPLATE_GUARD";

/**
 * Creates editable Dhaka-centric zones from the store's own locations: Inside
 * Dhaka (the Dhaka city), for three zones also Near Dhaka (Savar, Gazipur,
 * Narayanganj, Keraniganj where present), and Outside Dhaka (the rest of the
 * country). Only for a store without zones. Names are written in the language
 * asked for (they are the store's own text from then
 * on, editable like any zone). The charges are the template's
 * (`DELIVERY_ZONE_TEMPLATE_FEES`) unless the merchant chose others. How long
 * delivery takes is the merchant's promise to buyers: it is only ever what they
 * wrote (`deliveryTimes`), else nothing.
 */
const TEMPLATE_COPY = {
    en: { inside: "Inside Dhaka", near: "Near Dhaka", outside: "Outside Dhaka" },
    bn: { inside: "ঢাকার ভিতরে", near: "ঢাকার কাছে", outside: "ঢাকার বাইরে" },
} as const;

export type DeliveryZoneTemplateLanguage = keyof typeof TEMPLATE_COPY;

export function isDeliveryZoneTemplateLanguage(value: string): value is DeliveryZoneTemplateLanguage {
    return Object.hasOwn(TEMPLATE_COPY, value);
}

export async function applyDeliveryZoneTemplate(
    db: Database,
    template: DeliveryZoneTemplate,
    currency: StoreCurrency,
    language: DeliveryZoneTemplateLanguage = "en",
    chosenFees: Partial<DeliveryZoneTemplateFees> = {},
    deliveryTimes: Partial<Record<keyof DeliveryZoneTemplateFees, string>> = {},
): Promise<void> {
    const copy = TEMPLATE_COPY[language];
    const promise = (zone: keyof DeliveryZoneTemplateFees) => deliveryTimes[zone]?.trim() || null;
    const fees = { ...DELIVERY_ZONE_TEMPLATE_FEES[template], ...chosenFees };
    const existing = await db.select({ id: deliveryZones.id }).from(deliveryZones).limit(1);
    if (existing.length > 0) {
        throw new ConflictError("Templates are for stores without shipping zones. Edit your zones instead.");
    }
    const candidates = await db
        .select({ id: places.id, name: places.name, type: placeAddressFieldSql })
        .from(places)
        .where(and(
            addressPlaceCountrySql,
            eq(places.isActive, true),
            isNull(places.deletedAt),
            inArray(places.level, [1, 2]),
            sql`lower(trim(${places.name})) IN ('dhaka', 'savar', 'gazipur', 'narayanganj', 'keraniganj')`,
        ));
    const named = (names: readonly string[], type?: "city") =>
        candidates.filter((row) => names.includes(row.name.trim().toLowerCase()) && (!type || row.type === type));
    const dhaka = named(["dhaka"], "city");
    if (dhaka.length === 0) {
        throw new ValidationError("Add Dhaka to your delivery areas first, or import Bangladesh locations.");
    }
    const nearDhaka = template === "dhaka_three_zone" ? named(NEAR_DHAKA) : [];
    const zones: DeliveryZoneInput[] = [
        {
            name: copy.inside,
            locationIds: dhaka.map((row) => row.id),
            rates: [{ name: copy.inside, fee: fees.inside, description: promise("inside"), isActive: true }],
        },
        ...(nearDhaka.length > 0 ? [{
            name: copy.near,
            locationIds: nearDhaka.map((row) => row.id),
            rates: [{ name: copy.near, fee: fees.near ?? fees.outside, description: promise("near"), isActive: true }],
        }] : []),
        {
            // The rest of the country: named for what it is beside Inside Dhaka (reports list zones by name).
            name: copy.outside,
            regions: [{ countryCode: DELIVERY_HIERARCHY_COUNTRY }],
            rates: [{ name: copy.outside, fee: fees.outside, description: promise("outside"), isActive: true }],
        },
    ];
    const statements = zones.flatMap((input, sortOrder) => {
        const zone = parseZone(input, currency);
        const id = `dz_${nanoid()}`;
        return [db.insert(deliveryZones).values({ id, name: zone.name, sortOrder }), ...zoneStatements(db, id, zone, [])];
    });
    try {
        await safeBatch(db, [
            // Two staff applying a template at once: only the first creates zones.
            buildBatchGuard(db, sql`NOT EXISTS (SELECT 1 FROM delivery_zones)`, TEMPLATE_GUARD),
            ...statements,
        ] as never);
    } catch (error) {
        if (isBatchGuardError(error, TEMPLATE_GUARD)) {
            throw new ConflictError("Templates are for stores without shipping zones. Edit your zones instead.");
        }
        rethrowZoneWriteConflict(error);
    }
}

/** Whether the store offers local pickup (one indexed probe): without it, a cart that ships is handed over in its delivery country. */
export async function storeOffersPickup(db: Database): Promise<boolean> {
    const row = await db.select({ id: shippingMethods.id }).from(shippingMethods)
        .where(and(eq(shippingMethods.kind, "pickup"), eq(shippingMethods.isActive, true), isNull(shippingMethods.deletedAt)))
        .limit(1).get();
    return row !== undefined;
}
