// What the page says before a payment that keeps the buyer's card or wallet,
// in the order a buyer asks it: what is kept and for what, the app's own words
// on how often and how much, and that the store may charge it again and how to
// end that. The server decides whether it is kept (`keepsPaymentMethod` of the
// quote and of the payment view).
import { checkoutText } from "@/lib/checkout-text";

export interface KeepsPaymentMethod {
  methods: string[];
  options: Array<{ id: string; title: string; description: string | null }>;
}

export interface KeepsMethodNote {
  title: string;
  /** The apps' own words, one entry an option that has any; named after its option where there are several. */
  terms: string[];
  help: string;
}

/** The note for one method; null when paying with it keeps nothing. */
export function keepsMethodNote(
  keeps: KeepsPaymentMethod | null | undefined,
  method: { id: string; label: string },
  copy: { keepsPaymentMethodText: string; keepsPaymentMethodHelpText: string },
): KeepsMethodNote | null {
  if (!keeps?.methods.includes(method.id)) return null;
  const { options } = keeps;
  return {
    title: checkoutText(copy.keepsPaymentMethodText, { method: method.label, option: options.map((option) => option.title).join(", ") }),
    terms: options.flatMap(({ title, description }) => description ? [options.length > 1 ? `${title}: ${description}` : description] : []),
    help: copy.keepsPaymentMethodHelpText,
  };
}
