/**
 * What a cart line says about its stock (`CartLineStock`, line-view.ts), the
 * same words on both cart surfaces, in English and Bangla: it holds every
 * unit there is, asks for more than is left (and what the subtotal counts of
 * it), sold out, or gone. The units a buyer's own unpaid order holds are gone
 * for everybody else: to them the line says who has them.
 */
import { cartStore } from "@/store/cart";
import { matchesCheckoutRecoverySession, readHostedPaymentRecoverySession } from "./checkout/session-state";
import { cartLineCopy } from "./cart-line-copy";
import type { CartLineView } from "./cart/line-view";
import { storefrontLanguage } from "./storefront-language";
import { formatCount, pageLanguage } from "./store-time-zone";

interface StockWords {
  overLimit: (available: string, counted: string) => string;
  soldOut: string;
  /** The rest of the cart holds the units this line lacks. */
  overLimitHeld: (available: string, counted: string) => string;
  heldInCart: string;
  heldInOrder: string;
  unavailable: string;
}

const WORDS: Record<"en" | "bn", StockWords> = {
  en: {
    overLimit: (available, counted) => `Only ${available} left. The subtotal counts ${counted}.`,
    soldOut: "Sold out. The subtotal leaves it out.",
    overLimitHeld: (available, counted) => `Only ${available} more left beside the rest of your cart. The subtotal counts ${counted}.`,
    heldInCart: "The last ones are already in your cart. The subtotal leaves this out.",
    heldInOrder: "Held for you in the order you have not paid yet.",
    unavailable: "No longer available. The subtotal leaves it out.",
  },
  bn: {
    overLimit: (available, counted) => `মাত্র ${available}টি আছে। সাবটোটালে ${counted}টি ধরা হয়েছে।`,
    soldOut: "স্টক শেষ। সাবটোটালে এটি ধরা হয়নি।",
    overLimitHeld: (available, counted) => `কার্টের বাকিগুলোর পর আর মাত্র ${available}টি আছে। সাবটোটালে ${counted}টি ধরা হয়েছে।`,
    heldInCart: "শেষগুলো আপনার কার্টেই আছে। সাবটোটালে এটি ধরা হয়নি।",
    heldInOrder: "আপনার যে অর্ডারের টাকা এখনও দেওয়া হয়নি, সেখানে এটি আপনার জন্য রাখা আছে।",
    unavailable: "এটি আর পাওয়া যাচ্ছে না। সাবটোটালে এটি ধরা হয়নি।",
  },
};

/** This browser's unpaid online order was placed from exactly this cart, so every line's units are in it. */
export function heldInOwnOrder(): boolean {
  return matchesCheckoutRecoverySession(readHostedPaymentRecoverySession(), cartStore.get().items);
}

/** The line's stock sentence in the page's language (counts in its digits), or null with nothing to say. */
export function cartLineStockText(view: Pick<CartLineView, "stock" | "countedQuantity">, language: string = pageLanguage()): string | null {
  const stock = view.stock;
  if (!stock) return null;
  const words = WORDS[storefrontLanguage(language)];
  if ((stock.state === "sold-out" || stock.state === "over-limit") && heldInOwnOrder()) return words.heldInOrder;
  switch (stock.state) {
    case "at-limit": return cartLineCopy(language).atLimit(formatCount(stock.available));
    case "over-limit": return (stock.heldInCart ? words.overLimitHeld : words.overLimit)(formatCount(stock.available), formatCount(view.countedQuantity));
    case "sold-out": return stock.heldInCart ? words.heldInCart : words.soldOut;
    case "unavailable": return words.unavailable;
  }
}
