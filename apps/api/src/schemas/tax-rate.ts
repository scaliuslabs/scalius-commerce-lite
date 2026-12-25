import { z } from "@hono/zod-openapi";
import { isTaxRateBps, TAX_RATE_MAX_BPS } from "@scalius/shared/tax-rate";

/** A tax rate as a request sends it: basis points with at most two decimals. */
export const rateBpsSchema = z.number().min(0).max(TAX_RATE_MAX_BPS).refine((rate) => isTaxRateBps(rate), "A tax rate has at most 4 decimals of a percent.");
