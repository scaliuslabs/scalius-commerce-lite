// A purchase order as the letter it is, from the store to its supplier: the
// store's letterhead, where to deliver, the lines and what they come to. In the
// language of the staff member who sends it. The order's notes are the staff's
// own ("Only staff see this") and never stand on it.
import { eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { inventoryLocations } from "@scalius/database/schema";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { currencySymbol, formatAmount, moneyLocale, placeMoneySymbol } from "@scalius/shared/money-format";
import { letterheadHtml, letterheadName, letterheadPhone, pageFootCss, paperDocument, paperLines, text, type Letterhead, type PaperLanguage } from "@scalius/shared/paper";
import { readerFormat } from "@scalius/shared/reader-format";
import { locationNameIn } from "@scalius/shared/seeded-location";
import { storedCountryNameIn } from "@scalius/shared/address";
import { getPurchaseOrder, type PurchaseOrderDetail } from "./purchase-orders";

const WORDS = {
  en: {
    title: "Purchase order", taxId: "TIN/BIN", supplier: "Supplier", noSupplier: "No supplier", deliverTo: "Deliver to", expected: "Expected arrival", reference: "Your reference",
    draft: "Draft", cancelled: "Cancelled", product: "Product", sku: "SKU", quantity: "Quantity", cost: "Cost per item", lineTotal: "Total", unknown: "Unknown product",
    subtotal: "Subtotal", shipping: "Shipping", otherCosts: "Other costs", tax: "Tax", total: "Total",
  },
  bn: {
    title: "পারচেজ অর্ডার", taxId: "TIN/BIN", supplier: "সাপ্লায়ার", noSupplier: "সাপ্লায়ার নেই", deliverTo: "যেখানে পৌঁছে দেবেন", expected: "আসার সম্ভাব্য তারিখ", reference: "আপনার রেফারেন্স",
    draft: "খসড়া", cancelled: "বাতিল", product: "পণ্য", sku: "SKU", quantity: "পরিমাণ", cost: "প্রতি পিসের খরচ", lineTotal: "মোট", unknown: "অজানা পণ্য",
    subtotal: "সাবটোটাল", shipping: "শিপিং", otherCosts: "অন্যান্য খরচ", tax: "ট্যাক্স", total: "মোট",
  },
} as const;

export interface PurchaseOrderPaper {
  letterhead: Letterhead;
  accent: string | null;
  language: PaperLanguage;
  /** The store's country: its digits and dates. */
  country: string | null;
  timeZone: string;
}

/** Where the goods go, as its location has it; the store's own address when the store's first location has none. */
export interface DeliveryPlace {
  name: string;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  postalCode: string | null;
  countryCode: string;
  phone: string | null;
  isDefault: boolean;
}

const PURCHASE_ORDER_CSS = `
@page{size:A4;margin:12mm 12mm 16mm}
@media screen{.paper{max-width:210mm;margin:0 auto;padding:12mm}}
`;
/** A SKU up to this long stands in one line; a longer one may break. */
const SKU_IN_ONE_LINE = 24;

/** The lines a driver needs. The store's first location often has no address of its own: the store's stands for it. */
function deliverTo(place: DeliveryPlace, letterhead: Letterhead, language: PaperLanguage, digits: string): string[] {
  const own = place.isDefault && !place.addressLine1?.trim();
  const at = own ? letterhead : { ...place, country: place.addressLine1?.trim() || place.city?.trim() ? place.countryCode : "" };
  const joined = (...parts: Array<string | null>) => parts.filter((part) => part?.trim()).join(", ");
  return [
    locationNameIn(place.name, language),
    joined(at.addressLine1, at.addressLine2),
    joined(at.city, at.postalCode, storedCountryNameIn(at.country, language)),
    letterheadPhone(place.phone?.trim() || (own ? letterhead.phone : ""), digits),
  ];
}

export function renderPurchaseOrderPaper(order: Omit<PurchaseOrderDetail, "receipts" | "actions">, place: DeliveryPlace | null, paper: PurchaseOrderPaper): string {
  const { letterhead, language } = paper;
  const words = WORDS[language];
  const format = readerFormat({ language, region: paper.country });
  const decimals = getDecimalPlaces(order.currency);
  const moneyIn = moneyLocale(order.currency, language, paper.country);
  const money = (minor: number) => text(placeMoneySymbol(formatAmount(fromMinor(Math.abs(minor), decimals), moneyIn, decimals), currencySymbol(order.currency), moneyIn, minor < 0));
  const day = (value: Date, timeZone: string) => format.date(value, { timeZone, dateStyle: "medium" });
  const number = `${words.title} ${order.displayNumber}`;
  const { supplier } = order;
  const rows = order.lines.map((line) => `<tr><td>${text(line.productName ?? words.unknown)}${line.optionLabel ? `<small>${text(line.optionLabel)}</small>` : ""}</td><td${line.sku.length > SKU_IN_ONE_LINE ? "" : ' class="nowrap"'}><code>${text(line.sku)}</code></td><td class="num">${text(format.count(line.quantity))}</td><td class="num">${money(line.unitCostMinor)}</td><td class="num">${money(line.quantity * line.unitCostMinor)}</td></tr>`).join("");
  const sum = (label: string, minor: number, className = "") => `<div${className ? ` class="${className}"` : ""}><dt>${text(label)}</dt><dd>${money(minor)}</dd></div>`;
  const state = order.status === "draft" ? words.draft : order.status === "cancelled" ? words.cancelled : null;
  const body = `<article class="paper purchase" lang="${language}">${letterheadHtml(letterhead, {
    title: words.title,
    facts: `<p class="strong">${text(order.displayNumber)}</p>${paperLines([day(order.orderedAt ?? order.createdAt, paper.timeZone)])}${paperLines([state], "strong")}`,
    taxIdLabel: words.taxId, language, digits: format.locale, accent: paper.accent,
  })}<section class="paper-parts"><div><h2>${text(words.supplier)}</h2>${supplier
    ? `<p class="strong">${text(supplier.name)}</p>${paperLines([supplier.contactName, supplier.phone && letterheadPhone(supplier.phone, format.locale), supplier.email])}`
    : paperLines([words.noSupplier])}</div><div><h2>${text(words.deliverTo)}</h2>${paperLines(place ? deliverTo(place, letterhead, language, format.locale) : [locationNameIn(order.destination.name, language)])}</div>${
    order.expectedOn || order.reference ? `<div>${order.expectedOn ? `<h2>${text(words.expected)}</h2>${paperLines([day(new Date(`${order.expectedOn}T12:00:00Z`), "UTC")])}` : ""}${
      order.reference ? `<h2>${text(words.reference)}</h2>${paperLines([order.reference])}` : ""}</div>` : ""
  }</section><table><thead><tr><th>${text(words.product)}</th><th>${text(words.sku)}</th><th class="num">${text(words.quantity)}</th><th class="num">${text(words.cost)}</th><th class="num">${text(words.lineTotal)}</th></tr></thead><tbody>${rows}</tbody></table>
<section class="paper-end"><dl class="paper-totals">${[
    sum(words.subtotal, order.subtotalMinor),
    order.shippingMinor && sum(words.shipping, order.shippingMinor),
    order.otherCostsMinor && sum(words.otherCosts, order.otherCostsMinor),
    order.taxMinor && sum(words.tax, order.taxMinor),
    sum(words.total, order.totalMinor, "grand"),
  ].filter(Boolean).join("")}</dl></section></article>`;
  return paperDocument({ title: number, language, css: PURCHASE_ORDER_CSS + pageFootCss({ label: [letterheadName(letterhead), number].filter(Boolean).join(" · "), language }), body });
}

/** The purchase order's paper, as a file. */
export async function buildPurchaseOrderPaper(db: Database, id: string, paper: PurchaseOrderPaper) {
  const order = await getPurchaseOrder(db, id);
  const place = await db.select({
    name: inventoryLocations.name, addressLine1: inventoryLocations.addressLine1, addressLine2: inventoryLocations.addressLine2, city: inventoryLocations.city,
    postalCode: inventoryLocations.postalCode, countryCode: inventoryLocations.countryCode, phone: inventoryLocations.phone, isDefault: inventoryLocations.isDefault,
  }).from(inventoryLocations).where(eq(inventoryLocations.id, order.destinationLocationId)).get();
  const body = renderPurchaseOrderPaper(order, place ?? null, paper);
  return {
    body,
    byteLength: new TextEncoder().encode(body).byteLength,
    filename: `purchase-order-${order.displayNumber}.html`,
    contentType: "text/html; charset=utf-8" as const,
  };
}
