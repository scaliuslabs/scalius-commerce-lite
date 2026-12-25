// Only a checkout that asks for a WhatsApp number loads this.
import { compactPhone } from "@scalius/shared/phone-input";
import { onTextEdit } from "@/lib/text-edits";
import type { CheckoutDeliveryMode } from "./delivery-mode";
import { contactCountry } from "./field-validation";
import { contactPhoneResult, loadCheckoutPhoneValidator } from "./phone-field";

/**
 * A WhatsApp number belongs to the country it was typed under, as the phone does (./phone-field.ts). Its field shows no
 * code beside it, so once the form's country is another the number is written out with its own: "+32470123456".
 */
export function keepWhatsappCountry(root: ParentNode, readMode: () => CheckoutDeliveryMode, signal?: AbortSignal): void {
  const input = root.querySelector<HTMLInputElement>('[name="customerWhatsapp"]');
  if (!input) return;
  let under = contactCountry(root, readMode());
  const writeOut = (typed: string, from: string) => {
    if (!typed.trim() || !from || input.value !== typed || compactPhone(typed).startsWith("+")) return;
    const read = contactPhoneResult(typed, from);
    if (read.ok) input.value = read.value;
    else if (read.pending) void loadCheckoutPhoneValidator().then(() => { if (!signal?.aborted) writeOut(typed, from); });
  };
  onTextEdit(input, () => { under = contactCountry(root, readMode()); }, { signal });
  document.addEventListener("change", () => {
    const now = contactCountry(root, readMode());
    if (now === under) return;
    const from = under;
    under = now;
    writeOut(input.value, from);
  }, { signal });
}
