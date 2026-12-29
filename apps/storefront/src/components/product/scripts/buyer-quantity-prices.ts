// A signed-in buyer's own unit prices by quantity (his customer segments' price
// lists), drawn over the page's in QuantityPrices.astro. The page is shared
// between buyers, so they come from a private read of his session, and only a
// browser that says it is signed in asks.
import { checkoutText } from "@/lib/checkout-text";
import { formatMoney } from "@/lib/currency";
import { currentPresence } from "@/lib/presence-url";
import { formatCount } from "@/lib/store-time-zone";
import type { QuantityPrice } from "@/lib/api/types";
import { quantitySteps } from "../lib/quantity-steps";
import { QUANTITY_PRICES_EVENT } from "../lib/buy-form";

interface BuyerQuantityPrices {
  currencyCode: string;
  variants: Array<{ variantId: string; quantityPrices: QuantityPrice[] }>;
}

/** What this buyer pays for the product's SKUs where it is not the page's price; null when it could not be read. */
export async function fetchBuyerQuantityPrices(productId: string): Promise<BuyerQuantityPrices | null> {
  const presence = currentPresence();
  const query = new URLSearchParams({ productId, ...(presence ? { presence } : {}) });
  try {
    const response = await fetch(`/api/customer-auth/quantity-prices?${query}`, { credentials: "same-origin", cache: "no-store" });
    const answer = response.ok ? await response.json() as { data?: BuyerQuantityPrices } : null;
    return Array.isArray(answer?.data?.variants) ? answer.data : null;
  } catch {
    return null;
  }
}

export function drawBuyerQuantityPrices(box: HTMLElement, prices: BuyerQuantityPrices): void {
  const chosen = document.querySelector<HTMLInputElement>('[data-sx-buy-form] input[type="hidden"][name="variant"]')?.value;
  const money = (amount: number) => formatMoney(amount, { code: prices.currencyCode });
  for (const { variantId, quantityPrices } of prices.variants) {
    const shown = [...box.querySelectorAll<HTMLElement>("[data-sx-sku]")].find((each) => each.dataset.sxSku === variantId);
    const list = document.createElement("div");
    list.className = "quantity-steps";
    list.dataset.sxSku = variantId;
    list.dataset.quantityPrices = "own";
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", box.dataset.label ?? "");
    list.hidden = variantId !== chosen;
    for (const step of quantitySteps(quantityPrices, quantityPrices[0]?.price ?? 0)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quantity-step press";
      button.dataset.quantityStep = String(step.from);
      button.dataset.stepPrice = String(step.price);
      button.setAttribute("aria-label", checkoutText(box.dataset.row ?? "", { quantity: formatCount(step.from), price: money(step.price) }));
      const [price, range] = [document.createElement("span"), document.createElement("span")];
      price.className = "font-semibold tabular-nums";
      price.textContent = money(step.price);
      range.className = "text-sm text-muted-foreground tabular-nums";
      range.textContent = step.range;
      button.append(price, range);
      list.append(button);
    }
    // One price whatever the number: the price above says it.
    if (list.childElementCount === 1) list.style.display = "none";
    if (shown) shown.replaceWith(list);
    else box.append(list);
  }
  // The price above follows (product-controller.ts).
  document.dispatchEvent(new CustomEvent(QUANTITY_PRICES_EVENT));
}

export function installBuyerQuantityPrices(): void {
  if (!document.cookie.split(";").some((cookie) => cookie.trim() === "cs_auth=1")) return;
  for (const box of document.querySelectorAll<HTMLElement>("[data-sx-quantity-prices]")) {
    void fetchBuyerQuantityPrices(box.dataset.sxQuantityPrices ?? "").then((prices) => prices && drawBuyerQuantityPrices(box, prices));
  }
}
