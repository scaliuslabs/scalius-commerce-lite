// What the page says before a payment that keeps the buyer's card or wallet:
// what it is kept for, that the store may charge it again, how to end it, and
// the app's own words on how often and how much. The server decides whether it
// is kept (`keepsPaymentMethod` of the quote and of the payment view).
import { checkoutText } from "@/lib/checkout-text";

export interface KeepsPaymentMethod {
  methods: string[];
  options: Array<{ id: string; title: string; description: string | null }>;
}

/** The sentences for one method; empty when paying with it keeps nothing. */
export function keepsMethodSentences(
  keeps: KeepsPaymentMethod | null | undefined,
  method: { id: string; label: string },
  copy: { keepsPaymentMethodText: string },
): string[] {
  if (!keeps?.methods.includes(method.id)) return [];
  return [
    checkoutText(copy.keepsPaymentMethodText, { method: method.label, option: keeps.options.map((option) => option.title).join(", ") }),
    ...keeps.options.flatMap((option) => option.description ? [`${option.title}: ${option.description}`] : []),
  ];
}
