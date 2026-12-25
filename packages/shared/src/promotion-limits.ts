// Names only, no schema: the dashboard's discount form loads this file alone.

/**
 * What holds a condition or an effect back, by its kind: without one of these it reaches further
 * ("buy 2, get 1 free" without `buy` is everything free). The HTTP contract takes each from this list
 * with null to take it off (`limited`, discount-wire.ts), and an edit that leaves one out is refused.
 */
export const PROMOTION_LIMIT_FIELDS = {
    minimum_merchandise_subtotal: ["productIds", "collectionIds"],
    minimum_item_quantity: ["productIds", "collectionIds"],
    percentage_off: ["productIds", "collectionIds", "buy", "getQuantity", "maxUsesPerOrder"],
    fixed_amount_off: ["productIds", "collectionIds"],
    free: ["maxRateMinor", "excludedProfileIds"],
} as const satisfies Record<PromotionConditionKind | PromotionEffectKind, readonly string[]>;
/** The same for what a "buy X" counts: without one of these any product counts. */
export const PROMOTION_BUY_LIMIT_FIELDS = ["productIds", "collectionIds"] as const;
type PromotionConditionKind = "minimum_merchandise_subtotal" | "minimum_item_quantity";
type PromotionEffectKind = "percentage_off" | "fixed_amount_off" | "free";
