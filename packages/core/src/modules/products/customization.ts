// Buyer inputs a product asks for (Wave A §3.1): the merchant's customization
// schema in the decimal HTTP contract, converted once at the edge to the
// stored minor-unit JSON validated by `@scalius/shared/line-properties`.
// The column is part of the product aggregate (writes advance the aggregate
// revision) and of the product's checkout fence (a change fails its in-flight
// checkouts).
import { withGiftCardRecipientFields } from "@scalius/shared/gift-card-recipient";
import {
    CUSTOMIZATION_SCHEMA_VERSION,
    mapCustomizationPrices,
    parseCustomizationSchema,
    parseStoredCustomizationSchema,
    serializeCustomizationSchema,
    type CustomizationField,
    type CustomizationSchema,
} from "@scalius/shared/line-properties";
import type { DateInputRules } from "@scalius/shared/line-date-input";
import { fromMinor } from "@scalius/shared/money";
import { ValidationError } from "@scalius/core/errors";
import { leftOutLimit, leftOutLimitMessage, type LeftOutLimit } from "../../utils/list-limits";
import { type StoreCurrency, toStoreMinor } from "../settings";
import type { CustomizationSchemaInput } from "./customization-schema";

export * from "./customization-schema";

/**
 * Converts the decimal HTTP schema into the stored column value, validating
 * every limit and the store's price increment (a BDT store's default: whole
 * taka). Null means no buyer inputs.
 */
export function toStoredCustomizationSchema(
    input: CustomizationSchemaInput | null,
    currency: StoreCurrency,
): string | null {
    if (input === null || input.fields.length === 0) return null;
    const minor = (price: number | undefined) => price === undefined ? undefined : toStoreMinor(price, currency);
    const result = parseCustomizationSchema({
        version: CUSTOMIZATION_SCHEMA_VERSION,
        fields: input.fields.map((field) => ({
            key: field.key,
            label: field.label,
            type: field.type,
            required: field.required ?? false,
            help: field.help ?? null,
            ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
            ...(field.digits ? { digits: true } : {}),
            ...(field.date ? { date: field.date } : {}),
            ...(field.type === "select"
                ? {
                    options: (field.options ?? []).map((option) => ({
                        value: option.value,
                        label: option.label,
                        priceMinor: minor(option.price) ?? 0,
                    })),
                }
                : { priceMinor: minor(field.price) ?? 0 }),
        })),
    });
    if (!result.ok) {
        throw new ValidationError(result.issues[0] ?? "The buyer inputs are invalid.", {
            issues: result.issues.map((message) => ({ path: ["customizationSchema"], message })),
        });
    }
    return result.schema ? serializeCustomizationSchema(result.schema) : null;
}

/**
 * Refuses an edit of the buyer inputs that leaves out the price, the "must
 * fill" or the "numbers only" an input has: without it the input is free,
 * optional or takes any text. 0 or false takes it off.
 */
export function assertBuyerInputLimitsNamed(stored: string | null, sent: CustomizationSchemaInput): void {
    const before = parseStoredCustomizationSchema(stored);
    if (!before.ok || !before.schema) return;
    const fields = before.schema.fields.map((field) => ({ ...field, price: "priceMinor" in field && field.priceMinor > 0 ? field.priceMinor : null }));
    const name = (entry: Readonly<Record<string, unknown>>) => `${String(entry.type)}:${String(entry.key)}`;
    refuse(leftOutLimit(fields, sent.fields.map((field) => ({ ...field })), name, () => ["price", "required", "digits", "date"]), ["fields"]);
    sent.fields.forEach((field, index) => {
        const held = before.schema?.fields.find((candidate) => candidate.key === field.key);
        if (held?.type !== "select" || field.type !== "select") return;
        refuse(leftOutLimit(
            held.options.map((option) => ({ ...option, price: option.priceMinor > 0 ? option.priceMinor : null })),
            (field.options ?? []).map((option) => ({ ...option })),
            (option) => String(option.value),
            () => ["price"],
        ), ["fields", index, "options"]);
    });
}

function refuse(left: LeftOutLimit | null, list: Array<string | number>): void {
    if (!left) return;
    const message = leftOutLimitMessage(left.field, left.field === "price" ? "0" : "false");
    throw new ValidationError(message, { issues: [{ path: ["customizationSchema", ...list, left.index, left.field], message }] });
}

export interface CustomizationOptionView {
    value: string;
    label: string;
    price: number;
    priceMinor: number;
}

export interface CustomizationFieldView {
    key: string;
    label: string;
    /** A product's own input (a stored schema never holds an app's `file` input). */
    type: MerchantCustomizationField["type"];
    required: boolean;
    help: string | null;
    /** text/textarea only; null otherwise. */
    maxLength: number | null;
    /** text only: numbers and nothing else; absent otherwise. */
    digits?: true;
    /** date only: which days and times can be chosen. */
    date?: DateInputRules;
    /** The surcharge; 0 for selects (their options carry prices). */
    price: number;
    priceMinor: number;
    /** select choices; empty for other types. */
    options: CustomizationOptionView[];
}

export interface CustomizationView {
    fields: CustomizationFieldView[];
}

type MerchantCustomizationField = Exclude<CustomizationField, { type: "file" }>;

function presentField(field: MerchantCustomizationField, decimalPlaces: number): CustomizationFieldView {
    const priceMinor = field.type === "select" ? 0 : field.priceMinor;
    return {
        key: field.key,
        label: field.label,
        type: field.type,
        required: field.required,
        help: field.help,
        maxLength: field.type === "text" || field.type === "textarea" ? field.maxLength : null,
        ...(field.type === "text" && field.digits ? { digits: true as const } : {}),
        ...(field.type === "date" ? { date: field.date } : {}),
        price: fromMinor(priceMinor, decimalPlaces),
        priceMinor,
        options: field.type === "select"
            ? field.options.map((option) => ({
                value: option.value,
                label: option.label,
                price: fromMinor(option.priceMinor, decimalPlaces),
                priceMinor: option.priceMinor,
            }))
            : [],
    };
}

export function presentCustomizationSchema(
    schema: CustomizationSchema | null,
    decimalPlaces: number,
): CustomizationView | null {
    if (!schema) return null;
    return {
        fields: schema.fields
            .filter((field): field is MerchantCustomizationField => field.type !== "file")
            .map((field) => presentField(field, decimalPlaces)),
    };
}

export interface StoredCustomizationRead {
    customization: CustomizationView | null;
    requiresCustomization: boolean;
    /** The stored schema did not validate: the product cannot be bought until it is fixed. */
    invalid: boolean;
}

/**
 * Reads the stored column for a buyer or staff projection. A malformed
 * value is reported (a readiness issue), never silently treated as "no
 * inputs".
 */
export function readStoredCustomization(
    stored: string | null | undefined,
    decimalPlaces: number,
    options: {
        giftCard?: boolean;
        /** A shop-currency surcharge in the page market's currency (MARKETS-DESIGN step 6). */
        presentShopAmount?: (shopMinor: number) => number;
    } = {},
): StoredCustomizationRead {
    const parsed = parseStoredCustomizationSchema(stored);
    if (!parsed.ok) return { customization: null, requiresCustomization: false, invalid: true };
    // Buyers of a gift card also see the recipient inputs (@scalius/shared/gift-card-recipient).
    const withRecipient = options.giftCard ? withGiftCardRecipientFields(parsed.schema) : parsed.schema;
    const schema = options.presentShopAmount ? mapCustomizationPrices(withRecipient, options.presentShopAmount) : withRecipient;
    return {
        customization: presentCustomizationSchema(schema, decimalPlaces),
        requiresCustomization: schema?.fields.some((field) => field.required) ?? false,
        invalid: false,
    };
}
