/**
 * What one unit costs from how many on, as steps to press: the price for one
 * first, at most three (rules: study of price lists: nobody compares a longer
 * one). Shared by the page and by a signed-in buyer's own prices.
 */
import { formatCount } from "@/lib/store-time-zone";
import type { QuantityPrice } from "@/lib/api/types";

const MOST_STEPS = 3;

export interface QuantityStep { from: number; price: number; /** "1–9", "50+" in the page's digits. */ range: string }

/** `single`: the price of one; steps under two units are that price itself. */
export function quantitySteps(prices: readonly QuantityPrice[], single: number): QuantityStep[] {
  const one = prices.find(({ minQuantity }) => minQuantity <= 1)?.price ?? single;
  const more = prices.filter(({ minQuantity }) => minQuantity > 1).slice(0, MOST_STEPS - 1);
  const steps = [{ minQuantity: 1, price: one }, ...more];
  return steps.map(({ minQuantity, price }, index) => {
    const next = steps[index + 1]?.minQuantity;
    return {
      from: minQuantity,
      price,
      range: next === undefined ? `${formatCount(minQuantity)}+` : next - 1 === minQuantity ? formatCount(minQuantity) : `${formatCount(minQuantity)}–${formatCount(next - 1)}`,
    };
  });
}
