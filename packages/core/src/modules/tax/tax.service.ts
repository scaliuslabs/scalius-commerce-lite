import type { AppliedOrderCharge } from "@scalius/shared/checkout-app-facts";
import type { Database } from "@scalius/database/client";
import { taxClasses, taxRates, taxRegions, taxSettings } from "@scalius/database/schema";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { readStoreCurrency } from "../markets";
import type { AppProviders } from "../../integrations/provider-port";
import { buildStorefrontDiscountAllocation } from "./discount-allocation";
import { quoteTax } from "./provider";
import { DELIVERY_HIERARCHY_COUNTRY, normalizeMarketCountry } from "@scalius/shared/markets";
import { taxCountryOf } from "./region-match";
import {
    SYSTEM_TAX_PROVIDER_ID,
    type TaxClassDefinition,
    type TaxDestination,
    type TaxDiscountAllocationInput,
    type TaxMarketInclusion,
    type TaxPlaceType,
    type TaxQuote,
    type TaxQuoteCustomer,
    type TaxQuoteLineInput,
    type TaxRateDefinition,
    type TaxRegionDefinition,
    type TaxSettingsDefinition,
} from "./types";
import { getDecimalPlaces, normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { isPriceIncrementMinor, type PricingCurrency } from "@scalius/shared/currency-policy";
import { ValidationError } from "@scalius/core/errors";
import { taxRateOfColumns } from "@scalius/shared/tax-rate";

const DISABLED_TAX_SETTINGS: TaxSettingsDefinition = {
    enabled: false,
    taxShipping: false,
    defaultTaxClassId: null,
    shippingTaxClassId: null,
    displayLabel: "Tax",
    providerId: SYSTEM_TAX_PROVIDER_ID,
    version: 0,
};

/** Everything a tax quote reads: settings, classes, regions with their active rates, the markets' flags. */
export interface StorefrontTaxAuthoritySnapshot {
    settings: TaxSettingsDefinition;
    classes: TaxClassDefinition[];
    regions: TaxRegionDefinition[];
    /** Active rates. */
    rates: TaxRateDefinition[];
    /** Whether prices include tax, by the order's market. */
    markets: TaxMarketInclusion;
    /** Where the store ships from (the default inventory location's country). */
    originCountry: string | null;
}

const STOREFRONT_TAX_AUTHORITY_PROOF = Symbol("scalius.storefrontTaxAuthority");
/** The countries whose regions a snapshot read (a Set); null: every country's. */
const STOREFRONT_TAX_AUTHORITY_REGION_SCOPE = Symbol("scalius.storefrontTaxAuthorityRegionScope");

function markTrustedStorefrontTaxAuthority(
    snapshot: StorefrontTaxAuthoritySnapshot,
    regionScope: ReadonlySet<string> | null,
): StorefrontTaxAuthoritySnapshot {
    Object.defineProperty(snapshot, STOREFRONT_TAX_AUTHORITY_PROOF, {
        value: true,
        enumerable: false,
    });
    Object.defineProperty(snapshot, STOREFRONT_TAX_AUTHORITY_REGION_SCOPE, {
        value: regionScope,
        enumerable: false,
    });
    return snapshot;
}

export function isTrustedStorefrontTaxAuthority(
    snapshot: StorefrontTaxAuthoritySnapshot | undefined,
): snapshot is StorefrontTaxAuthoritySnapshot {
    return Boolean(snapshot && Reflect.get(snapshot, STOREFRONT_TAX_AUTHORITY_PROOF) === true);
}

export interface StorefrontTaxAuthorityReadPlan {
    statements: unknown[];
    resolve(results: readonly unknown[]): StorefrontTaxAuthoritySnapshot;
}

/**
 * Each active market's tax flag in one text, folded into the settings row:
 * `*:<0|1>` for the backup market, `<country>:<0|1>` for each country an
 * active market sells to.
 */
const MARKET_TAX_INCLUSION_SQL = sql<string | null>`(SELECT group_concat(tax_inclusion.entry, ',') FROM (
    SELECT '*:' || backup_tax.prices_include_tax AS entry FROM markets AS backup_tax WHERE backup_tax.is_backup = 1
    UNION ALL
    SELECT tax_country.country_code || ':' || tax_market.prices_include_tax AS entry
    FROM market_countries AS tax_country INNER JOIN markets AS tax_market ON tax_market.id = tax_country.market_id
    WHERE tax_market.status = 'active'
) AS tax_inclusion)`;

/** Where the store ships from: an order with no address is taxed there. */
const ORIGIN_COUNTRY_SQL = sql<string | null>`(SELECT origin_location.country_code FROM inventory_locations AS origin_location
    WHERE origin_location.is_default = 1 AND origin_location.status = 'active' LIMIT 1)`;

/** The markets' flags of a `MARKET_TAX_INCLUSION_SQL` value. */
export function marketTaxInclusionFromSql(value: unknown): TaxMarketInclusion {
    const countries: Record<string, boolean> = {};
    let backup = false;
    if (typeof value === "string") {
        for (const entry of value.split(",")) {
            const [key, flag] = entry.split(":");
            if (!key) continue;
            if (key === "*") backup = flag === "1";
            else countries[key] = flag === "1";
        }
    }
    return { backup, countries };
}

/** The order's market's flag: shipping country, else billing country, supplied by checkout; fallback is the backup market. */
export function pricesIncludeTaxFor(markets: TaxMarketInclusion, orderCountry: string | null): boolean {
    return orderCountry !== null && Object.hasOwn(markets.countries, orderCountry)
        ? markets.countries[orderCountry] === true
        : markets.backup;
}

interface RegionRateRow {
    regionId: string;
    countryCode: string;
    adminArea: string;
    postalPrefix: string;
    placeType: TaxPlaceType | null;
    placeId: string | null;
    providerId: string | null;
    rateId: string | null;
    taxClassId: string | null;
    name: string | null;
    rateBps: number | null;
    rateBpsHundredths: number | null;
    priority: number | null;
    isCompound: boolean | number | null;
    combinable: boolean | number | null;
}

/** ISO countries as the region read binds them: normalised, unique, sorted; unknown codes dropped. */
export function taxRegionScopeCountries(countries: readonly (string | null | undefined)[]): string[] {
    return [...new Set(countries.map((country) => normalizeMarketCountry(country)).filter((country): country is string => country !== null))].sort();
}

/**
 * The countries whose regions a quote at this destination reads
 * (`taxCountryOf`): the address's, Bangladesh for a Bangladesh place; none
 * for an order with no address, which is taxed at the store's own country
 * (the read always adds that one).
 */
export function taxDestinationCountries(
    destination: { countryCode?: string | null; city?: string | null },
): string[] {
    return destination.countryCode || destination.city ? taxRegionScopeCountries([taxCountryOf(destination)]) : [];
}

/**
 * Regions of the given countries with their active rates, in one statement
 * on the `country_code` leg of the scope index. The store's own country
 * (where an addressless or pickup order is taxed) always rides along; with
 * no countries given, it is the only one (Bangladesh when the store has no
 * default location). `undefined`: every country's.
 */
function selectTaxRegionRates(db: Database, countries: readonly string[] | undefined) {
    const inScope = countries === undefined
        ? undefined
        : countries.length > 0
            ? sql`${taxRegions.countryCode} IN (SELECT value FROM json_each(${JSON.stringify(countries)}) UNION SELECT ${ORIGIN_COUNTRY_SQL})`
            : sql`${taxRegions.countryCode} IN (SELECT coalesce(${ORIGIN_COUNTRY_SQL}, ${DELIVERY_HIERARCHY_COUNTRY}))`;
    return db.select({
        regionId: taxRegions.id,
        countryCode: taxRegions.countryCode,
        adminArea: taxRegions.adminArea,
        postalPrefix: taxRegions.postalPrefix,
        placeType: taxRegions.placeType,
        placeId: taxRegions.placeId,
        providerId: taxRegions.providerId,
        // Aliased: D1 returns rows by column name, and both tables have an `id`.
        rateId: sql<string | null>`${taxRates.id}`.as("tax_rate_id"),
        taxClassId: taxRates.taxClassId,
        name: taxRates.name,
        rateBps: taxRates.rateBps,
        rateBpsHundredths: taxRates.rateBpsHundredths,
        priority: taxRates.priority,
        isCompound: taxRates.isCompound,
        combinable: taxRates.combinable,
    }).from(taxRegions).leftJoin(taxRates, and(
        eq(taxRates.taxRegionId, taxRegions.id),
        eq(taxRates.isActive, true),
    )).where(inScope).orderBy(asc(taxRegions.id), asc(taxRates.priority), asc(taxRates.id));
}

function foldTaxRegionRates(rows: readonly RegionRateRow[]): { regions: TaxRegionDefinition[]; rates: TaxRateDefinition[] } {
    const regions = new Map<string, TaxRegionDefinition>();
    const rates: TaxRateDefinition[] = [];
    for (const row of rows) {
        if (!regions.has(row.regionId)) {
            regions.set(row.regionId, {
                id: row.regionId,
                countryCode: row.countryCode,
                adminArea: row.adminArea || null,
                postalPrefix: row.postalPrefix || null,
                placeType: row.placeType,
                placeId: row.placeId,
                providerId: row.providerId,
            });
        }
        if (row.rateId && row.taxClassId && row.name !== null && row.rateBps !== null) {
            rates.push({
                id: row.rateId,
                taxClassId: row.taxClassId,
                taxRegionId: row.regionId,
                name: row.name,
                rateBps: taxRateOfColumns({ rateBps: row.rateBps, rateBpsHundredths: row.rateBpsHundredths ?? 0 }),
                priority: row.priority ?? 0,
                isCompound: Boolean(row.isCompound),
                combinable: Boolean(row.combinable),
            });
        }
    }
    return { regions: [...regions.values()], rates };
}

/**
 * The tax authority in three statements, as before regions: the settings
 * row (with the markets' flags and the origin country beside it, read also
 * when the store never saved tax settings), the
 * classes, and the regions with their active rates.
 *
 * `countries` bounds the third to the countries a quote can be taxed in
 * (the destination's and the billing country, plus the store's own, which
 * the statement adds): a store with thousands of regions reads one country's.
 * A quote in a country outside them reads that country's regions itself
 * (`calculateStorefrontTaxQuote`); omitted: every country's.
 */
export function createStorefrontTaxAuthorityReadPlan(
    db: Database,
    countries?: readonly (string | null | undefined)[],
): StorefrontTaxAuthorityReadPlan {
    const scoped = countries === undefined ? undefined : taxRegionScopeCountries(countries);
    return {
        statements: [
            // One row always: the store's origin country does not depend on
            // the settings row (a store that never saved tax settings has none).
            db.select({
                settingsId: taxSettings.id,
                enabled: taxSettings.enabled,
                taxShipping: taxSettings.taxShipping,
                defaultTaxClassId: taxSettings.defaultTaxClassId,
                shippingTaxClassId: taxSettings.shippingTaxClassId,
                displayLabel: taxSettings.displayLabel,
                providerId: taxSettings.providerId,
                version: taxSettings.version,
                marketTaxInclusion: MARKET_TAX_INCLUSION_SQL,
                originCountry: ORIGIN_COUNTRY_SQL,
            }).from(sql`(SELECT 1 AS one) AS tax_authority_row`).leftJoin(taxSettings, eq(taxSettings.id, "default")),
            db.select({
                id: taxClasses.id,
                name: taxClasses.name,
                isExempt: taxClasses.isExempt,
            }).from(taxClasses).where(isNull(taxClasses.deletedAt)),
            selectTaxRegionRates(db, scoped),
        ],
        resolve(results) {
            const settingsRows = Array.isArray(results[0])
                ? results[0] as Array<Omit<TaxSettingsDefinition, never> & { settingsId: string | null; marketTaxInclusion: string | null; originCountry: string | null }>
                : [];
            const settingsRow = settingsRows[0] ?? null;
            const settings: TaxSettingsDefinition = settingsRow?.settingsId
                ? {
                    enabled: Boolean(settingsRow.enabled),
                    taxShipping: Boolean(settingsRow.taxShipping),
                    defaultTaxClassId: settingsRow.defaultTaxClassId,
                    shippingTaxClassId: settingsRow.shippingTaxClassId,
                    displayLabel: settingsRow.displayLabel,
                    providerId: settingsRow.providerId,
                    version: settingsRow.version,
                }
                : DISABLED_TAX_SETTINGS;
            const regionRows = Array.isArray(results[2]) ? results[2] as RegionRateRow[] : [];
            const { regions, rates } = foldTaxRegionRates(regionRows);
            const originCountry = settingsRow?.originCountry ?? null;
            // The statement's own scope: the given countries, and the store's
            // (Bangladesh when it has none and no country was given).
            const regionScope = scoped === undefined
                ? null
                : new Set(originCountry ? [...scoped, originCountry] : scoped.length > 0 ? scoped : [DELIVERY_HIERARCHY_COUNTRY]);
            return markTrustedStorefrontTaxAuthority({
                settings,
                classes: Array.isArray(results[1])
                    ? (results[1] as TaxClassDefinition[]).map((row) => ({ id: row.id, name: row.name, isExempt: Boolean(row.isExempt) }))
                    : [],
                regions,
                rates,
                markets: marketTaxInclusionFromSql(settingsRow?.marketTaxInclusion),
                originCountry,
            }, regionScope);
        },
    };
}

/**
 * The store's own country: its default location's (where pickups are
 * collected and an address-less order is taxed). One statement; checkout
 * reads it with the tax authority instead (`originCountry`). Null: no active
 * default location.
 */
export async function readStoreOriginCountry(db: Database): Promise<string | null> {
    const row = await db.select({ originCountry: ORIGIN_COUNTRY_SQL }).from(sql`(SELECT 1 AS one) AS store_origin`).get();
    return row?.originCountry ?? null;
}

/**
 * Reads the tax authority in one batch (staff orders and previews; checkout
 * folds it into its own). `countries`: see the read plan; omitted: every
 * country's regions.
 */
export async function readStorefrontTaxAuthority(
    db: Database,
    countries?: readonly (string | null | undefined)[],
): Promise<StorefrontTaxAuthoritySnapshot> {
    const plan = createStorefrontTaxAuthorityReadPlan(db, countries);
    return plan.resolve(await db.batch(plan.statements as never) as unknown[]);
}

export interface StorefrontTaxQuoteLineInput {
    lineId: string;
    productId: string;
    variantId: string;
    unitPriceMinor: number;
    quantity: number;
    taxClassId: string | null;
    /** Tax-exempt at sale whatever its class (gift-card lines). */
    taxExempt?: boolean;
    /** Never given a share of a manual order discount (gift-card lines). */
    discountExempt?: boolean;
}

export interface StorefrontTaxQuoteInput {
    destination: TaxDestination;
    /** Which address `destination` is when it has one (`taxAddressSource`); default the shipping address. */
    addressSource?: "shipping" | "billing";
    /** Frozen pricing-market country before cart transforms; null selects the backup market. */
    pricingMarketCountry?: string | null;
    lines: StorefrontTaxQuoteLineInput[];
    shippingMinor: number;
    /** The apps' charges (`checkout.charges`): in the total, no discount reaches them. */
    charges?: readonly AppliedOrderCharge[];
    /** Manual order-level discount (admin orders), in minor units. */
    discountMinor?: number;
    /** Exact allocation of the applied storefront discount. */
    promotionDiscountAllocation?: TaxDiscountAllocationInput;
    /** The checkout's currency authority; absent reads the store currency. */
    currency?: PricingCurrency;
    /** The buyer and their tax exemption (`taxExemptionApplies`); absent or null: a guest. */
    customer?: TaxQuoteCustomer | null;
    /** The placed order, at its version, this is priced for (`CalculateTaxQuoteInput.pricedFor`); absent: a cart. */
    pricedFor?: string;
}

export interface StorefrontTaxQuoteOptions {
    /** The request's app providers: an app tax provider is reached through them (fail closed without). */
    apps?: AppProviders;
    signal?: AbortSignal;
    /** The dashboard's sample order: what the saved rates would charge, also while tax is off. */
    sample?: boolean;
}

/**
 * An authority read for some countries, quoted at a destination outside
 * them (a billing or fulfilment address the caller did not foresee): that
 * country's regions are read now, so a country is never taxed as if the
 * store had no region there (no region means no tax).
 */
async function withDestinationRegions(
    db: Database,
    authority: StorefrontTaxAuthoritySnapshot,
    destination: TaxDestination,
): Promise<StorefrontTaxAuthoritySnapshot> {
    const scope = Reflect.get(authority, STOREFRONT_TAX_AUTHORITY_REGION_SCOPE) as ReadonlySet<string> | null | undefined;
    if (!scope) return authority;
    const country = taxCountryOf(destination, authority.originCountry);
    if (scope.has(country)) return authority;
    const read = foldTaxRegionRates(await selectTaxRegionRates(db, [country]) as RegionRateRow[]);
    const regions = read.regions.filter((region) => region.countryCode === country);
    const regionIds = new Set(regions.map((region) => region.id));
    return {
        ...authority,
        regions: [...authority.regions, ...regions],
        rates: [...authority.rates, ...read.rates.filter((rate) => regionIds.has(rate.taxRegionId))],
    };
}

export async function calculateStorefrontTaxQuote(
    db: Database,
    input: StorefrontTaxQuoteInput,
    authoritySnapshot?: StorefrontTaxAuthoritySnapshot,
    options: StorefrontTaxQuoteOptions = {},
): Promise<TaxQuote> {
    const suppliedCurrencyCode = normalizeSupportedCurrencyCode(input.currency?.code);
    if (
        input.currency &&
        (
            !suppliedCurrencyCode ||
            input.currency.decimalPlaces !== getDecimalPlaces(suppliedCurrencyCode) ||
            !isPriceIncrementMinor(suppliedCurrencyCode, input.currency.priceIncrementMinor)
        )
    ) {
        throw new ValidationError("Checkout currency authority is invalid. Please retry checkout.");
    }
    const currencyRead = input.currency && suppliedCurrencyCode
        ? Promise.resolve({
            code: suppliedCurrencyCode,
            decimalPlaces: input.currency.decimalPlaces,
            priceIncrementMinor: input.currency.priceIncrementMinor,
            symbol: suppliedCurrencyCode,
        })
        : readStoreCurrency(db);
    if (authoritySnapshot && !isTrustedStorefrontTaxAuthority(authoritySnapshot)) {
        throw new ValidationError("Checkout tax authority could not be trusted. Please retry checkout.");
    }
    const [currency, readAuthority] = await Promise.all([
        currencyRead,
        authoritySnapshot
            ? Promise.resolve(authoritySnapshot)
            : readStorefrontTaxAuthority(db, taxDestinationCountries(input.destination)),
    ]);
    const authority = await withDestinationRegions(db, readAuthority, input.destination);
    const lines: TaxQuoteLineInput[] = input.lines.map((line) => ({
        lineId: line.lineId,
        productId: line.productId,
        variantId: line.variantId,
        unitPriceMinor: line.unitPriceMinor,
        quantity: line.quantity,
        taxClassId: line.taxClassId,
        ...(line.taxExempt === true ? { taxExempt: true } : {}),
    }));

    if (input.promotionDiscountAllocation && input.discountMinor) {
        throw new ValidationError("A discount allocation cannot be combined with a manual discount.");
    }
    const discount = input.promotionDiscountAllocation
        ? {
            discountMinor: input.promotionDiscountAllocation.lines.reduce(
                (total, allocation) => total + allocation.amountMinor,
                input.promotionDiscountAllocation.shippingMinor,
            ),
            allocation: input.promotionDiscountAllocation,
        }
        : buildStorefrontDiscountAllocation({
            discountMinor: input.discountMinor ?? 0,
            lines: input.lines.filter((line) => line.discountExempt !== true),
            priceIncrementMinor: currency.priceIncrementMinor,
        });

    // A transform can change which address determines tax jurisdiction without
    // changing the market that priced the cart. Other callers retain their
    // address-based market resolution when no pricing authority was supplied.
    const destination = input.destination;
    const pricingCountry = input.pricingMarketCountry !== undefined
        ? input.pricingMarketCountry
        : destination.city || destination.countryCode ? taxCountryOf(destination) : null;
    return quoteTax({
        currencyCode: currency.code,
        decimalPlaces: currency.decimalPlaces,
        priceIncrementMinor: currency.priceIncrementMinor,
        settings: options.sample ? { ...authority.settings, enabled: true } : authority.settings,
        pricesIncludeTax: pricesIncludeTaxFor(authority.markets, pricingCountry),
        classes: authority.classes,
        regions: authority.regions,
        rates: authority.rates,
        destination,
        ...(input.addressSource ? { addressSource: input.addressSource } : {}),
        originCountry: authority.originCountry,
        lines,
        shippingMinor: input.shippingMinor,
        ...(input.charges?.length ? { charges: input.charges } : {}),
        discountMinor: discount.discountMinor,
        discountAllocation: discount.allocation,
        ...(input.customer ? { customer: input.customer } : {}),
        ...(input.pricedFor ? { pricedFor: input.pricedFor } : {}),
    }, options);
}
