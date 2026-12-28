/**
 * Quantity bundles (migration 0090 `product_bundles`): "2 for 10% off",
 * "3 for ৳900". A tier applies to units of one product (any of its SKUs) in
 * one cart line group; the buyer gets the deepest active tier whose quantity
 * the group reaches. Checkout prices it with this math, so the product page,
 * the landing pack picker and the order total always agree; it is never a
 * display-only discount. Money is integer minor units.
 *
 * - `percentage`: every unit in the group is priced like a percentage
 *   catalog discount (`discountedPriceMinor`, half-up to the market's price
 *   increment).
 * - `fixed_price`: each complete set of `quantity` units costs `priceMinor`;
 *   leftover units pay the unit price. A set never costs more than buying the
 *   units one by one.
 */
import { z } from "zod";
import { discountedPriceMinor, MAX_MINOR_AMOUNT } from "./money";
import { allocateCappedMinor } from "./money-allocation";

export const PRODUCT_BUNDLE_DISCOUNT_TYPES = ["percentage", "fixed_price"] as const;
export const PRODUCT_BUNDLE_MIN_QUANTITY = 2;
export const PRODUCT_BUNDLE_MAX_QUANTITY = 100;
export const PRODUCT_BUNDLES_MAX = 6;

export const productBundleTierSchema = z.discriminatedUnion("discountType", [
  z.object({
    quantity: z.number().int().min(PRODUCT_BUNDLE_MIN_QUANTITY).max(PRODUCT_BUNDLE_MAX_QUANTITY),
    discountType: z.literal("percentage"),
    discountBps: z.number().int().min(1).max(9_999),
    label: z.string().trim().min(1).max(60).nullable(),
    isActive: z.boolean(),
  }).strict(),
  z.object({
    quantity: z.number().int().min(PRODUCT_BUNDLE_MIN_QUANTITY).max(PRODUCT_BUNDLE_MAX_QUANTITY),
    discountType: z.literal("fixed_price"),
    priceMinor: z.number().int().min(1).max(MAX_MINOR_AMOUNT),
    label: z.string().trim().min(1).max(60).nullable(),
    isActive: z.boolean(),
  }).strict(),
]);
export type ProductBundleTier = z.infer<typeof productBundleTierSchema>;

export const productBundleTierListSchema = z.array(productBundleTierSchema).max(PRODUCT_BUNDLES_MAX)
  .refine((tiers) => new Set(tiers.map((tier) => tier.quantity)).size === tiers.length, "Each quantity has one tier.");

/** The deepest active tier the quantity reaches, or null. */
export function selectBundleTier(quantity: number, tiers: readonly ProductBundleTier[]): ProductBundleTier | null {
  let best: ProductBundleTier | null = null;
  for (const tier of tiers) {
    if (!tier.isActive || tier.quantity > quantity) continue;
    if (!best || tier.quantity > best.quantity) best = tier;
  }
  return best;
}

/** One cart line of a product group: its key, catalog unit price and quantity. */
export interface BundleGroupLine {
  key: string;
  /** Catalog unit price after catalog discounts, before buyer-input surcharges. */
  unitPriceMinor: number;
  quantity: number;
}

export interface BundleGroupPricing {
  /** The tier that saved money, or null. */
  tier: ProductBundleTier | null;
  /** The group's units at their catalog prices. */
  plainMinor: number;
  totalMinor: number;
  savingMinor: number;
  /** The saving of every line (zero included), in line order. */
  lineSavings: Array<{ key: string; savingMinor: number }>;
}

/**
 * The tier price of every unit of one product in a cart, whatever SKUs its
 * lines hold. The tier is the deepest active one the group's total quantity
 * reaches (`selectBundleTier`).
 *
 * - `percentage`: each unit is priced like a percentage catalog discount of
 *   its own unit price (half-up to the price increment).
 * - `fixed_price`: sets of `quantity` units are formed from the dearest units
 *   first (the buyer gets the saving the tier advertises); a set costs
 *   `priceMinor` but never more than its units bought singly, and leftover
 *   units pay their own price. A set's saving is split over its units by
 *   price in whole increments when the saving and every price align; prices
 *   off the increment use minor units so no saving exceeds its unit price.
 *
 * With catalog and tier
 * prices on the increment (a BDT store's default: whole taka) every saving,
 * and every line's share of it, is on the increment too.
 */
export function bundleGroupPricing(
  lines: readonly BundleGroupLine[],
  tiers: readonly ProductBundleTier[],
  /** The market's price increment (`@scalius/shared/currency-policy`). */
  incrementMinor: number,
): BundleGroupPricing {
  let quantity = 0;
  let plainMinor = 0;
  for (const line of lines) {
    if (!Number.isSafeInteger(line.unitPriceMinor) || line.unitPriceMinor < 0) {
      throw new RangeError("Unit prices are non-negative integer minor units.");
    }
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) throw new RangeError("Quantity is a positive integer.");
    quantity += line.quantity;
    plainMinor += line.unitPriceMinor * line.quantity;
  }
  if (!Number.isSafeInteger(plainMinor)) throw new RangeError("The group total exceeds the supported range.");
  const savings = new Map(lines.map((line) => [line.key, 0]));
  if (savings.size !== lines.length) throw new RangeError("Bundle group line keys must be unique.");
  const tier = selectBundleTier(quantity, tiers);
  if (tier?.discountType === "percentage") {
    for (const line of lines) {
      const unitMinor = discountedPriceMinor(line.unitPriceMinor, "percentage", tier.discountBps, 0, incrementMinor);
      savings.set(line.key, (line.unitPriceMinor - unitMinor) * line.quantity);
    }
  } else if (tier?.discountType === "fixed_price") {
    // Dearest units first; line order breaks ties. Sets of one line alone are
    // all the same set, so a line of a million units costs one, not a million.
    const runs = lines
      .map((line, index) => ({ key: line.key, index, priceMinor: line.unitPriceMinor, left: line.quantity }))
      .sort((a, b) => b.priceMinor - a.priceMinor || a.index - b.index);
    let sets = Math.floor(quantity / tier.quantity);
    let at = 0;
    while (sets > 0) {
      const alike = Math.max(1, Math.floor(runs[at]!.left / tier.quantity));
      const members: Array<(typeof runs)[number]> = [];
      while (members.length < tier.quantity) {
        const run = runs[at]!;
        const taken = Math.min(run.left, tier.quantity - members.length);
        for (let unit = 0; unit < taken; unit += 1) members.push(run);
        run.left -= taken * alike;
        if (run.left === 0) at += 1;
      }
      const setPlainMinor = members.reduce((sum, member) => sum + member.priceMinor, 0);
      const savingMinor = setPlainMinor - Math.min(tier.priceMinor, setPlainMinor);
      const shares = allocateCappedMinor(savingMinor, members.map((member) => member.priceMinor), incrementMinor);
      members.forEach(({ key }, position) => savings.set(key, savings.get(key)! + shares[position]! * alike));
      sets -= alike;
    }
  }
  const lineSavings = lines.map((line) => ({ key: line.key, savingMinor: savings.get(line.key)! }));
  const savingMinor = lineSavings.reduce((sum, line) => sum + line.savingMinor, 0);
  return { tier: savingMinor > 0 ? tier : null, plainMinor, totalMinor: plainMinor - savingMinor, savingMinor, lineSavings };
}
