/** The reasons staff choose for a refund, stored as they are; the API also takes a reason in someone's own words. */
export const REFUND_REASONS = ["requested_by_customer", "returned_items", "duplicate", "fraudulent", "out_of_stock"] as const;

/** The refund of a payment that came after its order closed. */
export const LATE_PAYMENT_REFUND_REASON = "late_payment";

/** A refund made at the provider, not in the store. */
export const EXTERNAL_REFUND_REASON = "External provider refund";

/** Every stored refund reason that is a code: any other text is a person's words. */
export const REFUND_REASON_CODES: readonly string[] = [...REFUND_REASONS, LATE_PAYMENT_REFUND_REASON, EXTERNAL_REFUND_REASON];
