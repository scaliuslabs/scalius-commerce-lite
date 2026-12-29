// Pure zod schemas for the Wave A product fields: the buyer-input schema in
// the decimal HTTP contract and the fulfilment kinds the editor offers. Kept
// free of server imports so product validation can load them first.
import { z } from "zod";
import {
    CUSTOMIZATION_FIELD_TYPES,
    CUSTOMIZATION_LIMITS,
} from "@scalius/shared/line-properties";
import { DATE_INPUT_LIMITS, isDateInputTime } from "@scalius/shared/line-date-input";
import { FULFILLMENT_KINDS } from "@scalius/shared/fulfilment";
import { MAX_MAJOR_AMOUNT } from "@scalius/shared/money";
import { majorMoney } from "@scalius/shared/money-field";

/**
 * Kinds the product API accepts (Wave B). Checkout still refuses a digital
 * line until its variant is deliverable and the digital fulfiller exists, so
 * accepting the kind here never sells something that cannot be delivered.
 */
export const EDITABLE_FULFILLMENT_KINDS = FULFILLMENT_KINDS;

export const editableFulfillmentKindSchema = z.enum(EDITABLE_FULFILLMENT_KINDS)
    .describe("physical: shipped or picked up. digital: delivered as files or licence keys after payment. service: performed, nothing delivered (no address needed).");

const surchargeSchema = majorMoney(z.number().min(0).max(MAX_MAJOR_AMOUNT)
    .describe("Added to one unit's price when the buyer uses this input, in major units."));

export const customizationOptionInputSchema = z.object({
    value: z.string().trim().min(1).max(CUSTOMIZATION_LIMITS.optionValueLength),
    label: z.string().trim().min(1).max(CUSTOMIZATION_LIMITS.optionLabelLength),
    price: surchargeSchema.optional(),
});

/** A date input's rules (`DateInputRules`), as the editor sends and reads them. */
export const dateInputSchema = z.object({
    notice: z.object({
        amount: z.number().int().min(0).max(DATE_INPUT_LIMITS.noticeHours),
        unit: z.enum(["days", "hours"]),
    }).describe("How long before it the buyer must order: whole days (0: the same day), or hours before the chosen time (only with `times`)."),
    maxDays: z.number().int().min(0).max(DATE_INPUT_LIMITS.maxDays).describe("The last day that can be chosen, in days after today."),
    closedWeekdays: z.array(z.number().int().min(0).max(6)).max(6).describe("Weekdays never offered: 0 is Sunday, 6 Saturday."),
    times: z.array(z.string().max(11).refine(isDateInputTime, "Use a time like 14:30 or a slot like 10:00-12:00.")).max(DATE_INPUT_LIMITS.times)
        .describe("The times offered on every day, each `14:30` or a slot `10:00-12:00`; empty: a day alone."),
});

export const customizationFieldInputSchema = z.object({
    key: z.string().regex(CUSTOMIZATION_LIMITS.keyPattern, "Use 1-40 lowercase letters, digits or underscores."),
    label: z.string().trim().min(1).max(CUSTOMIZATION_LIMITS.labelLength),
    type: z.enum(CUSTOMIZATION_FIELD_TYPES),
    required: z.boolean().optional(),
    help: z.string().trim().max(CUSTOMIZATION_LIMITS.helpLength).nullable().optional(),
    /** text: at most 200; textarea: at most 1,000. */
    maxLength: z.number().int().min(1).max(CUSTOMIZATION_LIMITS.textareaMaxLength).optional(),
    digits: z.boolean().optional()
        .describe("text only: numbers and nothing else (a player ID). Bangla digits the buyer types are saved as 0-9."),
    date: dateInputSchema.optional()
        .describe("date only: which days and times a buyer may choose, on the store's clock. Left out: any day from today, a year ahead."),
    /** Every type but select, whose choices carry their own. */
    price: surchargeSchema.optional(),
    /** select only: 1-20 choices. */
    options: z.array(customizationOptionInputSchema).max(CUSTOMIZATION_LIMITS.selectOptions).optional(),
});

/** The merchant-facing schema; null (or no fields) removes every buyer input. */
export const customizationSchemaInputSchema = z.object({
    fields: z.array(customizationFieldInputSchema).max(CUSTOMIZATION_LIMITS.fields),
}).describe("Buyer inputs asked on the product page (at most 10 fields).");

export type CustomizationSchemaInput = z.infer<typeof customizationSchemaInputSchema>;
