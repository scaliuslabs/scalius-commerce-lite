/**
 * Today's price under each "Recently viewed" tile, as a product card shows it
 * ("From" when it varies by option), in the page's money and words, and its
 * name in the page's language. Loaded by
 * the idle check (recently-viewed-check.ts) once the read has answered.
 */
import { formatMoney } from "@/lib/currency";
import { priceCopy } from "@/lib/price-copy";
import { pageLanguage } from "@/lib/store-time-zone";
import type { RecentlyViewedProduct } from "@/lib/recently-viewed-check";

/** Writes each kept product's name and, under it, its price. */
export function showRecentlyViewedProducts(rows: Iterable<HTMLElement>, products: ReadonlyMap<string, RecentlyViewedProduct>): void {
  const words = priceCopy(pageLanguage());
  for (const row of rows) {
    for (const item of row.querySelectorAll<HTMLElement>("[data-recently-viewed-id]")) {
      const product = products.get(item.dataset.recentlyViewedId ?? "");
      if (!product) continue;
      const { name, price } = product;
      // The tile's first line is its name (RECENTLY_VIEWED_RENDER_SCRIPT).
      const title = item.querySelector("p");
      if (title && name.trim()) title.textContent = name.trim();
      const slot = item.querySelector<HTMLElement>("[data-recently-viewed-price]");
      if (!slot || !price) continue;
      const amount = formatMoney(price.current);
      slot.textContent = price.from ? words.from(amount) : amount;
    }
  }
}
