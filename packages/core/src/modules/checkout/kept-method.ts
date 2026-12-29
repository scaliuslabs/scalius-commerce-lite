// What paying keeps the buyer's card or wallet for: the one answer the quote
// shows, its fingerprint holds and the order freezes, so a buyer never agrees
// to words they did not read. A payment keeps a method only for an app's
// purchase option, of a signed-in buyer who pays themselves (the payment's
// start asks the order the same: payment-session-create.ts `keepsMethodWith`).
import { gatewayHasCapability, type KeptMethodTerms, type PaymentProviders } from "../payments";
import { purchaseOptionTexts, type CheckoutAppFunctions } from "./app-functions";

interface CheckoutKeptMethod {
  /** The methods, of those asked about, that keep it. */
  methods: string[];
  /** What it is kept for, in the words the buyer reads. */
  options: KeptMethodTerms[];
}

/** Null when none of these methods would keep anything. */
export function checkoutKeepsMethod(input: {
  apps: Pick<CheckoutAppFunctions, "purchaseOptions"> | undefined;
  /** The validated lines, with the options chosen on them. */
  items: ReadonlyArray<{ purchaseOptions?: ReadonlyArray<{ id: string; title: string }> | null }>;
  /** The signed-in buyer; null for a guest. */
  customerId: string | null | undefined;
  channel: string | undefined;
  methods: readonly string[];
  providers: Pick<PaymentProviders, "get">;
}): CheckoutKeptMethod | null {
  if (!input.customerId || input.channel === "agent") return null;
  const chosen = new Map(input.items.flatMap((item) => item.purchaseOptions ?? []).map((option) => [option.id, option.title]));
  if (chosen.size === 0) return null;
  const methods = input.methods.filter((id) => {
    const gateway = input.providers.get(id);
    return gateway !== undefined && gatewayHasCapability(gateway, "vault");
  }).sort();
  if (methods.length === 0) return null;
  const texts = purchaseOptionTexts(input.apps);
  return { methods, options: [...chosen].map(([id, title]) => ({ id, title, description: texts.get(id) ?? null })) };
}
