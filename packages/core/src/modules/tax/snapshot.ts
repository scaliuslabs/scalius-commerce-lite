// The order's tax snapshot rows (MARKETS-DESIGN D8): what every order writer
// (checkout, staff orders, amendments) stores from a quote. The rate
// snapshots keep the shape they had before regions; the jurisdiction (the
// country and the region that applied) and the provider ride beside them.
import { sql, type SQL } from "drizzle-orm";
import { jsonRowText } from "../../utils/json-row-set";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { SYSTEM_TAX_PROVIDER_ID, type TaxQuote, type TaxQuoteLine } from "./types";

const COUNTRY = /^[A-Z]{2}$/;

/**
 * A provider id or a country as an SQL literal. A line's snapshot binds no
 * parameter for the order's facts, so a 99-line order still writes the same
 * statements (D1 binds at most 100 parameters): only ISO codes and provider
 * ids (`system`, `<plugin id>:<provider id>`: lower-case letters, digits,
 * dots, dashes, one colon) are inlined.
 */
function literal(value: string): SQL {
    if (!COUNTRY.test(value) && value !== SYSTEM_TAX_PROVIDER_ID && !isQualifiedProviderId(value)) {
        throw new RangeError("A tax snapshot literal must be a country code or a provider id.");
    }
    return sql.raw(`'${value}'`);
}

const ADDRESS_SOURCES = new Set(["shipping", "billing", "origin"]);

/** The taxed address as an SQL literal; NULL for a quote priced before 0119. */
function addressSourceLiteral(value: string | undefined): SQL {
    return sql.raw(value && ADDRESS_SOURCES.has(value) ? `'${value}'` : "NULL");
}

/**
 * The columns every line's snapshot of one quote shares, as SQL literals: a
 * quote priced by a Worker before tax regions (an in-flight checkout across a
 * deploy) has no jurisdiction: the system provider, none recorded.
 */
function quoteLineSnapshotColumns(quote: TaxQuote) {
    const jurisdiction = quote.jurisdiction as TaxQuote["jurisdiction"] | undefined;
    return {
        pricesIncludeTax: sql.raw(quote.pricesIncludeTax ? "1" : "0"),
        countryCode: jurisdiction ? literal(jurisdiction.countryCode) : sql.raw("NULL"),
        providerId: literal(jurisdiction?.providerId ?? SYSTEM_TAX_PROVIDER_ID),
    };
}

/** One order line's tax snapshot columns: four bound values besides the line and order ids. */
export function orderItemTaxSnapshotColumns(quote: TaxQuote, line: TaxQuoteLine) {
    return {
        taxClassId: line.taxClassId,
        taxClassName: line.taxClassName,
        rateSnapshot: JSON.stringify(line.components),
        taxRegionId: line.taxRegionId ?? null,
        ...quoteLineSnapshotColumns(quote),
    };
}

/** A line's own snapshot fields in an order's JSON line rows (`orderItemTaxSnapshotRowColumns` reads them). */
export function orderItemTaxSnapshotRowFields(line: TaxQuoteLine) {
    return {
        tc: line.taxClassId,
        tn: line.taxClassName,
        tr: JSON.stringify(line.components),
        tg: line.taxRegionId ?? null,
    };
}

/**
 * Every line's tax snapshot columns read from the order's JSON line rows
 * (`json_each(...) AS <alias>`, fields from `orderItemTaxSnapshotRowFields`):
 * one statement for all lines, binding nothing per line.
 */
export function orderItemTaxSnapshotRowColumns(quote: TaxQuote, alias: string) {
    return {
        taxClassId: jsonRowText(alias, "tc"),
        taxClassName: jsonRowText(alias, "tn"),
        rateSnapshot: jsonRowText(alias, "tr"),
        taxRegionId: jsonRowText(alias, "tg"),
        ...quoteLineSnapshotColumns(quote),
    };
}

/** The order's tax snapshot columns (besides its id and creation time). */
export function orderTaxSnapshotColumns(quote: TaxQuote) {
    return {
        currencyCode: quote.currencyCode,
        decimalPlaces: quote.decimalPlaces,
        displayLabel: quote.displayLabel,
        pricesIncludeTax: quote.pricesIncludeTax,
        shippingTaxed: quote.shippingTaxed,
        settingsVersion: quote.settingsVersion,
        calculationVersion: quote.calculationVersion,
        destinationSnapshot: JSON.stringify(quote.destination),
        rateSnapshot: JSON.stringify({
            lines: quote.lines.map((line) => ({
                lineId: line.lineId,
                taxClassId: line.taxClassId,
                taxClassName: line.taxClassName,
                components: line.components,
            })),
            shipping: {
                taxClassId: quote.shipping.taxClassId,
                taxClassName: quote.shipping.taxClassName,
                grossAmountMinor: quote.shipping.grossAmountMinor,
                discountMinor: quote.shipping.discountMinor,
                taxableAmountMinor: quote.shipping.taxableAmountMinor,
                taxMinor: quote.shipping.taxMinor,
                totalMinor: quote.shipping.totalMinor,
                components: quote.shipping.components,
            },
            ...(quote.charges?.length ? { charges: quote.charges.map(({ appId, key, taxClassId, taxClassName, components }) => ({ appId, key, taxClassId, taxClassName, components })) } : {}),
        }),
        providerId: (quote.jurisdiction as TaxQuote["jurisdiction"] | undefined)?.providerId ?? SYSTEM_TAX_PROVIDER_ID,
        providerCalculationId: (quote.jurisdiction as TaxQuote["jurisdiction"] | undefined)?.calculationId ?? null,
        // An SQL literal (one of three words): the order's snapshot binds nothing more.
        addressSource: addressSourceLiteral((quote.jurisdiction as TaxQuote["jurisdiction"] | undefined)?.addressSource),
        // The buyer's exemption the quote honoured (0178): no tax was charged.
        taxExempt: sql.raw(quote.exemption ? "1" : "0"),
        taxExemptionId: quote.exemption?.exemptionId ?? null,
    };
}
