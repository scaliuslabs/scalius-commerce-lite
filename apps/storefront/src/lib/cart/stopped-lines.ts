// What the cart says about the lines that stop an order, loaded with the first
// refusal (refusal-words.ts): the one line in the way by its name, and lines
// whose price the store moved since the buyer put them in the cart.
import { formatMoney } from "@/lib/currency";
import { cartCurrencyCode, cartStore, type CartItem } from "@/store/cart";
import { storefrontLanguage } from "@/lib/storefront-language";
import { pageLanguage } from "@/lib/store-time-zone";
import type { CartValidationIssue } from "@/lib/api/orders";

const WORDS = {
  en: { moved: (line: string, from: string, to: string) => `${line} now costs ${to}, not ${from}.`, next: "Check the new total, then press again." },
  bn: { moved: (line: string, from: string, to: string) => `${line}-এর দাম এখন ${to}, আগে ছিল ${from}।`, next: "নতুন মোট টাকা দেখে আবার চাপুন।" },
};
const NAME_LETTERS = 40;

/** "Mug: Sold out. …": the line's name, cut where it is very long, and its own words; "" while it has no more than the generic ones. */
export function stoppedLineText(name: string, words: string, generic: string): string {
  if (!name || words === generic) return "";
  const letters = [...name];
  return `${letters.length > NAME_LETTERS ? `${letters.slice(0, NAME_LETTERS).join("").trimEnd()}…` : name}: ${words}`;
}

/** The lines whose moved price is all that is wrong with the cart, and what to say of them; null when something else is. */
export function movedPrices(issues: Readonly<Record<string, readonly CartValidationIssue[]>>, items: Readonly<Record<string, CartItem>>): { keys: string[]; said: string } | null {
  const lines = Object.entries(issues).filter(([, own]) => own.length > 0);
  const words = WORDS[storefrontLanguage(pageLanguage())];
  const money = (amount: number) => formatMoney(amount, { code: cartCurrencyCode() });
  const said = lines.flatMap(([key, own]) => {
    const [issue] = own;
    const item = items[key];
    return item && own.length === 1 && issue!.action === "refresh_item" && typeof issue!.currentPrice === "number"
      ? [words.moved(item.name, money(item.price), money(issue!.currentPrice))] : [];
  });
  return said.length > 0 && said.length === lines.length ? { keys: lines.map(([key]) => key), said: [...said, words.next].join(" ") } : null;
}

/** Those lines take the store's price now, as each one's own "Update price" would; what to say of them, or null. */
export function takeMovedPrices(issues: Readonly<Record<string, readonly CartValidationIssue[]>>): string | null {
  const moved = movedPrices(issues, cartStore.get().items);
  for (const key of moved?.keys ?? []) window.refreshCartIssueItem?.(key);
  return moved?.said ?? null;
}
