import { z } from "zod";

const signedStockAdjustmentSchema = z
    .number({ message: "delta (number) is required" })
    .int("Adjustment must be a whole number.")
    .min(-Number.MAX_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER)
    .refine((value) => value !== 0, "Adjustment must not be zero.");

export const inventoryOperationKeySchema = z
    .string()
    .trim()
    .min(16, "operationKey must be at least 16 characters")
    .max(128, "operationKey must be at most 128 characters")
    .regex(
        /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
        "operationKey contains unsupported characters",
    );

/** Why units came or went. History notes and apps hold these names: the list only grows. */
const adjustmentReasonSchema = z.enum(["received", "correction", "damage", "theft", "return", "other", "sample", "own_use", "expired"]);
type AdjustmentReason = z.infer<typeof adjustmentReasonSchema>;
const BRINGS_UNITS: readonly AdjustmentReason[] = ["received", "return"];
const TAKES_UNITS: readonly AdjustmentReason[] = ["damage", "theft", "sample", "own_use", "expired"];

const adjustInventoryFields = {
    delta: signedStockAdjustmentSchema,
    reason: adjustmentReasonSchema,
    notes: z.string().trim().max(500).optional(),
    /** The active location adjusted; the default location when omitted. */
    locationId: z.string().trim().min(1).max(100).optional(),
} as const;

function validateAdjustmentReason(
    value: { delta: number; reason: AdjustmentReason },
    context: z.RefinementCtx,
) {
    if (BRINGS_UNITS.includes(value.reason) && value.delta < 0) {
        context.addIssue({
            code: "custom",
            path: ["reason"],
            message: "Stock received and customer return require a positive adjustment.",
        });
    }
    if (TAKES_UNITS.includes(value.reason) && value.delta > 0) {
        context.addIssue({
            code: "custom",
            path: ["reason"],
            message: "Damage, theft, samples, own use and expired units require a negative adjustment.",
        });
    }
}

export const adjustInventorySchema = z.object({
    operationKey: inventoryOperationKeySchema,
    ...adjustInventoryFields,
}).superRefine(validateAdjustmentReason);

/**
 * The optional precondition of a stock write: given, a stale one is refused
 * with 409 `stock_version_conflict` and nothing changes; omitted, the write
 * acts on the stock as it is (a sale between read and write still counts).
 */
export const optionalStockVersionSchema = z.number().int().min(0).optional()
    .describe("The SKU's stockVersion you read. Any stock change since is refused with 409 `stock_version_conflict` and nothing changes. Omit it to act on the stock as it is.");

/**
 * The stable app API's adjustment (`dashboard.inventory.adjust`): its retry
 * key is the Idempotency-Key header, from which the ledger's operation key
 * is derived. A key it does not know is refused, never ignored: what an
 * adjustment left out would still move the stock.
 */
export const adjustInventoryRequestSchema = z.object({
    ...adjustInventoryFields,
    expectedStockVersion: optionalStockVersionSchema,
}).strict().superRefine(validateAdjustmentReason);
