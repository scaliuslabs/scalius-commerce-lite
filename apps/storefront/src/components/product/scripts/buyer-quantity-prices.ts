// A signed-in buyer's own unit prices by quantity (his customer segments' price
// lists), drawn over the page's in QuantityPrices.astro. The page is shared
// between buyers, so they come from a private read of his session, and only a
// browser that says it is signed in asks.
import { checkoutText } from "@/lib/checkout-text";
import { formatMoney } from "@/lib/currency";
import { currentPresence } from "@/lib/presence-url";
import { formatCount } from "@/lib/store-time-zone";
import type { QuantityPrice } from "@/lib/api/types";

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
  const chosen = document.querySelector<HTMLInputElement>('[data-sx-product-summary] input[type="hidden"][name="variant"]')?.value;
  const money = (amount: number) => formatMoney(amount, { code: prices.currencyCode });
  for (const { variantId, quantityPrices } of prices.variants) {
    const list = document.createElement("ul");
    list.className = "mt-2 space-y-0.5 text-sm text-foreground";
    list.dataset.sxSku = variantId;
    list.dataset.quantityPrices = "own";
    list.setAttribute("aria-label", box.dataset.label ?? "");
    list.hidden = variantId !== chosen;
    for (const step of quantityPrices) {
      const row = document.createElement("li");
      row.textContent = step.minQuantity === 1
        ? checkoutText(box.dataset.own ?? "", { price: money(step.price) })
        : checkoutText(box.dataset.row ?? "", { quantity: formatCount(step.minQuantity), price: money(step.price) });
      list.append(row);
    }
    const shown = [...box.querySelectorAll<HTMLElement>("[data-sx-sku]")].find((each) => each.dataset.sxSku === variantId);
    if (shown) shown.replaceWith(list);
    else box.append(list);
  }
}

export function installBuyerQuantityPrices(): void {
  if (!document.cookie.split(";").some((cookie) => cookie.trim() === "cs_auth=1")) return;
  for (const box of document.querySelectorAll<HTMLElement>("[data-sx-quantity-prices]")) {
    void fetchBuyerQuantityPrices(box.dataset.sxQuantityPrices ?? "").then((prices) => prices && drawBuyerQuantityPrices(box, prices));
  }
}
