// An order on paper: the invoice, the packing slip that goes in the parcel and
// the label on it. One renderer for the dashboard's print page and the file an
// agent downloads, so a buyer never holds two invoices of one order. Plain HTML
// text and browser-safe; the frame every paper shares is @scalius/shared/paper.
import { addOnDocumentRows } from "@scalius/shared/add-on-document";
import { countryDisplayName, formatAddressInline } from "@scalius/shared/address";
import { buyerLineAddOnRows, rowItemsOnly } from "@scalius/shared/buyer-line-add-on-text";
import { invoiceNothingDue, invoiceRefundSummary } from "@scalius/shared/invoice-refunds";
import { lineEntryWords, presentLineEntry } from "@scalius/shared/line-entry-words";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { currencySymbol, formatAmount, moneyLocale, placeMoneySymbol } from "@scalius/shared/money-format";
import { isFreeOrderLine } from "@scalius/shared/order-money-presentation";
import { documentCashCollectionPoint, isBuiltInOrderPaymentMethod } from "@scalius/shared/order-payment-methods";
import { orderSummaryRows } from "@scalius/shared/order-summary-rows";
import { formatOrderNumberIn } from "@scalius/shared/order-utils";
import { letterheadHtml, letterheadName, pageFootCss, paperDocument, paperLines, text, type Letterhead, type PaperLanguage } from "@scalius/shared/paper";
import { parcelCarrier } from "@scalius/shared/shipment-state";
import { formatPhoneIn } from "@scalius/shared/phone-input";
import { presentCheckoutAttributes } from "@scalius/shared/plugins/checkout-attribute-text";
import { readerFormat, type ReaderLocale } from "@scalius/shared/reader-format";
import { ServiceUnavailableError } from "../../../errors";
import { asBuyerReads } from "../../order-kernel/browser";
import { formatOrderBillingAddress, orderDisplayAddress } from "../billing-display";
import { ORDER_PAPER_WORDS } from "./paper-words";
import type { InvoiceDocument, InvoiceOrderItemSnapshot } from "./snapshot";

export const MAX_PRINTABLE_INVOICE_BYTES = 262_144;

/** `invoice`; `slip`: what is in the parcel, no prices; `label`: one page to stick on it. */
export type OrderPaperKind = "invoice" | "slip" | "label";

/** What a paper is made of: the order's invoice document, with as much of the store's details as it prints. */
export type OrderPaperDocument = Omit<InvoiceDocument, "businessInfo"> & { businessInfo: Letterhead & { invoiceFooterText: string } };

export interface OrderPaperReader {
  /** The language of its words: the order's for the buyer's copy, the staff member's for a staff copy. */
  language: PaperLanguage;
  /** Whose numbers, money and dates it writes, also where its words fall back; the store's country in the words' language when absent. */
  numbers?: ReaderLocale;
  /** Names the items as the buyer read them; a staff copy and what goes in the parcel by the merchant's names. */
  buyerNames?: boolean;
  /** The store's zone: a paper's day is the store's calendar day. */
  timeZone: string;
  /** The store's country, whose numbers a staff copy writes. */
  country: string | null;
  /** The country whose phone numbers are written the local way ("01712-345678"); null when the store sells in several. */
  phoneCountry: string | null;
  /** What an installed app calls the order's payment method; null for the platform's own. */
  paymentMethodName?: string | null;
}

/** A long answer is cut on paper, so an invoice stays one bounded document. */
const PRINTED_ANSWER_LENGTH = 200;
const printedAnswer = (value: string): string => {
  const characters = [...value];
  return characters.length > PRINTED_ANSWER_LENGTH ? `${characters.slice(0, PRINTED_ANSWER_LENGTH - 1).join("")}…` : value;
};

/** An address in one line that says each place once: a street line often ends with the area and city the fields name again. */
function oncePerPlace(address: string): string {
  const seen = new Set<string>();
  return address.split(",").map((part) => part.trim().replace(/\s+/g, " ")).filter((part) => {
    const same = part.toLocaleLowerCase("en-US");
    return part !== "" && !seen.has(same) && Boolean(seen.add(same));
  }).join(", ");
}

/** What every paper of the order says, worded once. */
function readOrder(document: OrderPaperDocument, reader: OrderPaperReader) {
  const { order } = document;
  const { language } = reader;
  const words = ORDER_PAPER_WORDS[language];
  const decimals = order.currencyDecimalPlaces ?? 2;
  const currency = order.currencyCode?.trim().toUpperCase() || "BDT";
  // Issued as `invoice-v1`, it writes numbers in the language of its words, as it did then (`INVOICE_RENDER_VERSION`).
  const numbers = document.renderVersion !== "invoice-v1" && reader.numbers ? reader.numbers : { language, region: reader.country };
  const format = readerFormat(numbers);
  const moneyIn = moneyLocale(currency, numbers.language, numbers.region);
  const money = (minor: number) => placeMoneySymbol(formatAmount(fromMinor(Math.abs(minor), decimals), moneyIn, decimals), currencySymbol(currency), moneyIn, minor < 0);
  const day = (value: Date) => format.date(value, { timeZone: reader.timeZone, dateStyle: "medium" });
  const countryName = { countryName: (code: string) => countryDisplayName(code, language) };
  const address = oncePerPlace(formatAddressInline(orderDisplayAddress(order), countryName));
  // Where it is handed over (and cash paid): an issued invoice froze no delivery kind, so it is read by its address.
  const place = documentCashCollectionPoint({ hasAddress: Boolean(address), shippingMethodName: order.shippingMethodName });
  const at = document.issuedAt ?? order.createdAt;
  const entryWords = lineEntryWords(language);
  return {
    order, words, decimals, money, day, address, place, entryWords, format,
    numbers,
    date: day(new Date(typeof at === "number" && at < 1_000_000_000_000 ? at * 1000 : at)),
    number: formatOrderNumberIn(order.orderNumber, order.id, format.locale),
    phone: (value: string | null | undefined) => value ? formatPhoneIn(value, reader.phoneCountry, format.locale) : null,
    billing: order.billingSameAsShipping ? null : formatOrderBillingAddress(order, countryName),
    method: order.paymentMethod === null ? null
      : order.paymentMethod === "cod" ? words.cash[place]
      : reader.paymentMethodName ?? (isBuiltInOrderPaymentMethod(order.paymentMethod) ? words.methods[order.paymentMethod] : order.paymentMethod),
    closed: document.orderClosedAs ? words.closed[document.orderClosedAs] : null,
    // The apps' checkout answers (a delivery day and window), each under its label in the paper's language.
    answers: presentCheckoutAttributes(order.appAnswers ?? {}, order.attributeApps ?? [], { locale: language, defaultLocale: language, words: entryWords, numbers })
      .flatMap((group) => group.entries.map((entry) => `${entry.label}: ${entry.value}`)),
  };
}
type OrderRead = ReturnType<typeof readOrder>;

/** What the buyer and the apps added to a line, under it: "Engraving: Anika (+৳200.00)". */
function lineDetails(item: InvoiceOrderItemSnapshot, { entryWords, money, numbers }: OrderRead, language: PaperLanguage): string {
  return (item.properties ?? []).map((frozen) => {
    const entry = presentLineEntry({ ...frozen, key: frozen.key ?? "" }, entryWords, numbers);
    return `<small>${text(entry.label)}: ${text(printedAnswer(entry.displayValue))}${entry.priceMinor > 0 ? ` (+${text(money(entry.priceMinor))})` : ""}</small>`;
  }).join("") + buyerLineAddOnRows(item.addOns, { label: entryWords.lineAddOnText, money, language })
    // What the apps charged on the line: its one place (an older snapshot keeps them among its properties).
    .map((row) => `<small>${text(row.label)}: ${text(printedAnswer(row.value))}</small>`).join("");
}

const totalsRow = (label: string, value: string, options: { details?: readonly string[]; className?: string; html?: true } = {}): string =>
  `<div${options.className ? ` class="${options.className}"` : ""}><dt>${text(label)}${(options.details ?? []).map((line) => `<small>${text(line)}</small>`).join("")}</dt><dd>${options.html ? value : text(value)}</dd></div>`;

function invoiceHtml(document: OrderPaperDocument, reader: OrderPaperReader, read: OrderRead): string {
  const { businessInfo } = document;
  const { order, words, money, decimals, day, format } = read;
  const items = reader.buyerNames ? order.items.map(asBuyerReads) : order.items;
  const nothingDue = invoiceNothingDue(document);
  const today = document.payment;
  const struck = (amount: string) => `<s>${amount}</s> ${text(money(0))}`;

  // The apps' add-ons as their own rows after Subtotal (`addOnDocumentRows`): Subtotal and each line are then the items alone.
  const subtotalMinor = order.subtotalAmountMinor ?? toMinor(order.totalAmount - order.shippingCharge + (order.discountAmount ?? 0), decimals);
  const grossOf = (item: InvoiceOrderItemSnapshot) => item.lineSubtotalMinor ?? Math.round(item.price * item.quantity * 10 ** decimals);
  const addOns = addOnDocumentRows(subtotalMinor, order.addOnRows, {
    money, language: reader.language, lines: items.map((item) => ({ grossSubtotalMinor: grossOf(item), addOns: item.addOns })),
  });
  const rows = items.map((item) => {
    const own = rowItemsOnly({ unitPriceMinor: item.unitPriceMinor ?? Math.round(item.price * 10 ** decimals), grossSubtotalMinor: grossOf(item) }, item, addOns.rows.length > 0)!;
    const free = isFreeOrderLine({ grossSubtotalMinor: grossOf(item), discountMinor: item.discountAmountMinor ?? 0 });
    const amount = (minor: number) => free ? struck(text(money(minor))) : text(money(minor));
    return `<tr><td>${text(item.productName || words.unnamed)}${item.variantLabel ? `<small>${text(item.variantLabel)}</small>` : ""}${lineDetails(item, read, reader.language)}${
      item.returnedQuantity ? `<small>${text(words.returnedUnits(format.count(item.returnedQuantity)))}</small>` : ""
    }</td><td class="num">${text(format.count(item.quantity))}</td><td class="num">${own.unitPriceMinor === null ? "—" : amount(own.unitPriceMinor)}</td><td class="num">${amount(own.grossSubtotalMinor)}</td></tr>`;
  }).join("");

  // Delivery, what came off and the apps' charges, worked out as the receipt and the emails do.
  const shippingMinor = order.shippingAmountMinor ?? toMinor(order.shippingCharge, decimals);
  const summary = orderSummaryRows({
    mode: read.place === "pickup" ? "pickup" : read.place === "service" ? "none" : "ship",
    methodName: order.shippingMethodName,
    shippingMinor,
    methodFeeMinor: order.shippingFeeWaived ? order.shippingMethodBaseAmountMinor : null,
    discountMinor: order.discountAmountMinor ?? toMinor(order.discountAmount ?? 0, decimals),
    discounts: (order.discounts ?? []).map((discount) => ({
      title: discount.name,
      code: discount.code,
      amountMinor: toMinor(discount.amount, decimals) - toMinor(discount.shippingAmount ?? 0, decimals),
      shippingAmountMinor: toMinor(discount.shippingAmount ?? 0, decimals),
    })),
    charges: order.charges,
    giftCards: [],
    returnedMinor: 0,
    refundedMinor: 0,
  }, {
    discount: words.discount, delivery: words.delivery, deliveryWith: words.deliveryWith, pickup: words.pickup, free: words.free,
    giftCard: String, returned: "", refunded: "",
  }, money);
  const taxLabel = !order.taxLabel || order.taxLabel.trim().toLowerCase() === "tax" ? words.tax : order.taxLabel;
  const refunds = invoiceRefundSummary(document);
  const { delivery } = summary;
  const totals = [
    totalsRow(words.subtotal, money(addOns.itemsSubtotalMinor)),
    ...addOns.rows.map((row) => totalsRow(row.title, row.amount, { details: row.details })),
    delivery && totalsRow(delivery.label, `${delivery.struck ? `<s>${text(delivery.struck)}</s> ` : ""}${text(delivery.value)}`, {
      html: true, details: [delivery.codes, order.shippingMethodDescription?.trim()].filter((line): line is string => Boolean(line)),
    }),
    ...summary.discounts.map((row) => totalsRow(row.label, row.value)),
    ...summary.charges.map((row) => totalsRow(row.label, row.value)),
    order.taxAmountMinor > 0 && totalsRow(order.pricesIncludeTax ? words.taxIncluded(taxLabel) : taxLabel, money(order.taxAmountMinor)),
    totalsRow(words.total, money(refunds.totalMinor), { className: "grand" }),
    // An issued invoice stays as issued; what came after follows as its own lines.
    refunds.refundedMinor > 0 && totalsRow(words.refunded, `−${money(refunds.refundedMinor)}`),
    refunds.refundedSinceIssueMinor > 0 && totalsRow(words.refundedSinceIssue, `−${money(refunds.refundedSinceIssueMinor)}`),
    refunds.returnedNotChargedMinor > 0 && totalsRow(words.returnedNotCharged, `−${money(refunds.returnedNotChargedMinor)}`),
    refunds.returnedToRefundMinor > 0 && totalsRow(words.returnedToRefund, `−${money(refunds.returnedToRefundMinor)}`),
    refunds.reduced && totalsRow(words.totalAfterRefunds, money(refunds.netTotalMinor), { className: "strong" }),
    // What is paid and what is due, on the day it is printed.
    today && today.paidMinor > 0 && totalsRow(words.paid, money(today.paidMinor)),
    today && !nothingDue && totalsRow(today.duePlace ? words.dueInCash[today.duePlace] : words.due, money(today.dueMinor), { className: "strong" }),
  ].filter(Boolean).join("");

  const status = today ? today.status : order.paymentStatus;
  const terms = nothingDue ? null : order.paymentTerms;
  const payment = [read.method, nothingDue ? words.nothingDue
    : status === "unpaid" && order.paymentMethod === "cod" ? null : status ? words.paymentStatus[status] ?? status : null];
  const billed = read.billing !== null;
  // Somebody else pays than the one it goes to: each stands under their own heading.
  const apart = (billed || Boolean(order.shippingName)) && read.address !== "";
  const shipTo = read.place === "pickup" ? { heading: words.pickupPoint, lines: [order.shippingMethodName] }
    : apart ? { heading: words.shipTo, lines: [order.shippingName, order.shippingCompany, read.phone(order.shippingPhone), read.address] } : null;
  return `${letterheadHtml(businessInfo, {
    title: words.invoice,
    facts: `${document.invoiceNumber ? `<p class="strong">${text(document.invoiceNumber)}</p>` : ""}${paperLines([read.date, words.order(read.number)])}${paperLines([read.closed], "strong")}`,
    taxIdLabel: words.taxId, language: reader.language, digits: format.locale, accent: document.accent,
  })}<section class="paper-parts"><div><h2>${text(words.billTo)}</h2><p class="strong">${text(billed ? order.billingName || order.customerName : order.customerName)}</p>${paperLines([
    billed ? order.billingCompany : apart ? null : order.shippingCompany,
    read.phone(order.customerPhone), order.customerEmail, billed ? read.billing : apart ? null : read.address,
    order.taxExemption && [words.taxExempt, order.taxExemption.exemptionId].filter(Boolean).join(" · "),
  ])}</div>${shipTo ? `<div><h2>${text(shipTo.heading)}</h2>${paperLines(shipTo.lines)}</div>` : ""}<div><h2>${text(words.payment)}</h2>${paperLines([
    payment.filter(Boolean).join(" · "),
    terms && `${words.terms(format.count(terms.days))} · ${words.dueBy(day(new Date(terms.dueAt)))}`,
    ...read.answers,
  ])}</div></section><table><thead><tr><th>${text(words.item)}</th><th class="num">${text(words.qty)}</th><th class="num">${text(words.price)}</th><th class="num">${text(words.total)}</th></tr></thead><tbody>${rows}</tbody></table><section class="paper-end"><dl class="paper-totals">${totals}</dl><p class="paper-note">${
    [businessInfo.invoiceFooterText.trim(), words.noSignature].filter(Boolean).map(text).join("\n")
  }</p></section>`;
}

/** What the parcel holds: each line less the units refunded and those an earlier parcel took. */
function packedItems(document: OrderPaperDocument) {
  const unitsOf = (lines: InvoiceDocument["refundedUnits"]) => new Map((lines ?? []).map((line) => [line.itemId, line.quantity]));
  const [refunded, sent] = [unitsOf(document.refundedUnits), unitsOf(document.sentUnits)];
  const skus = new Map((document.skus ?? []).map((line) => [line.itemId, line.sku]));
  return document.order.items.flatMap((item) => {
    const [off, gone] = [refunded.get(item.id) ?? 0, sent.get(item.id) ?? 0];
    const quantity = item.quantity - off - gone;
    return quantity > 0 ? [{ item, quantity, refunded: off, sent: gone, sku: skus.get(item.id) ?? null }] : [];
  });
}

/** Who the parcel goes to, who carries it, and the cash its rider takes. */
function parcelOf(document: OrderPaperDocument, { order, words, money, phone, address, place }: OrderRead) {
  const collectMinor = document.payment?.collectMinor ?? 0;
  return {
    heading: address ? words.shipTo : words.customer,
    name: order.shippingName || order.customerName,
    company: order.shippingCompany ?? null,
    phone: phone(order.shippingPhone || order.customerPhone),
    address: address || null,
    pickupPoint: place === "pickup" ? order.shippingMethodName : null,
    // Who carries it and the courier's number; your own rider may have neither.
    carriers: (document.parcels ?? []).flatMap((parcel) => {
      const line = [parcelCarrier(parcel), parcel.number].filter(Boolean).join(" · ");
      return line ? [line] : [];
    }),
    note: document.deliveryNote ? `${words.note}: ${document.deliveryNote}` : null,
    collect: collectMinor > 0 ? money(collectMinor) : null,
  };
}

/** The shop in two lines: its name, then where a parcel comes back to. */
function sender({ businessInfo }: OrderPaperDocument, digits: (text: string) => string): string {
  return `<p class="paper-name">${text(letterheadName(businessInfo))}</p>${paperLines([
    [businessInfo.phone && digits(businessInfo.phone), businessInfo.addressLine1, businessInfo.addressLine2, businessInfo.city].filter((part) => part.trim()).join(", "),
  ], "sender")}`;
}

function slipHtml(document: OrderPaperDocument, reader: OrderPaperReader, read: OrderRead): string {
  const { words, format } = read;
  const to = parcelOf(document, read);
  const rows = packedItems(document).map(({ item, quantity, refunded, sent, sku }) => {
    const more = [
      item.variantLabel && `<small>${text(item.variantLabel)}</small>`,
      sku && `<small><code>${text(sku)}</code></small>`,
      lineDetails(item, read, reader.language),
      refunded > 0 && `<small>${text(words.refundedUnits(format.count(refunded)))}</small>`,
      sent > 0 && `<small>${text(words.sentUnits(format.count(sent)))}</small>`,
    ].filter(Boolean).join("");
    return `<tr><td>${text(item.productName || words.unnamed)}${more ? `<span class="more">${more}</span>` : ""}</td><td class="num">${text(format.count(quantity))}</td></tr>`;
  }).join("");
  return `<header class="paper-head"><div>${sender(document, format.digits)}</div><div class="paper-title"><h1>${text(words.packingSlip)}</h1><p class="strong">${text(words.order(read.number))}</p>${paperLines([read.date])}${paperLines([read.closed], "strong")}</div></header>
<section class="paper-parts"><div class="recipient"><h2>${text(to.heading)}</h2><p class="recipient-name">${text(to.name)}</p>${paperLines([to.company])}${to.phone ? `<p class="recipient-phone">${text(to.phone)}</p>` : ""}${paperLines([to.address])}</div><div>${
    to.pickupPoint ? `<h2>${text(words.pickupPoint)}</h2><p class="strong">${text(to.pickupPoint)}</p>` : ""
  }${to.collect ? `<p class="collect">${text(words.toCollect)}: <span class="nowrap">${text(to.collect)}</span></p>` : ""}${paperLines([to.collect ? read.method : words.nothingToCollect, ...to.carriers, to.note, ...read.answers])}</div></section>
<table><thead><tr><th>${text(words.item)}</th><th class="num">${text(words.qty)}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function labelHtml(document: OrderPaperDocument, read: OrderRead): string {
  const { words, format } = read;
  const to = parcelOf(document, read);
  const pieces = packedItems(document).reduce((sum, line) => sum + line.quantity, 0);
  const more = [to.note, ...read.answers].filter(Boolean).join(" · ");
  return `<div class="label-head"><div>${sender(document, format.digits)}</div><div class="label-order"><p class="label-number">${text(read.number)}</p>${paperLines([read.date])}${paperLines([read.closed], "strong")}</div></div>
<div class="label-to"><h2>${text(to.heading)}</h2><p class="label-name">${text(to.name)}</p>${paperLines([to.company])}${to.phone ? `<p class="label-phone">${text(to.phone)}</p>` : ""}${
    to.address || to.pickupPoint ? `<p class="label-address">${text(to.address ?? to.pickupPoint)}</p>` : ""}</div>
<p class="label-collect">${to.collect ? `<span>${text(words.toCollect)}</span> <strong>${text(to.collect)}</strong>` : `<span>${text(words.nothingToCollect)}</span>`}</p>
<div class="label-more">${paperLines([...to.carriers, words.pieces(format.count(pieces))])}${more ? `<p class="label-note">${text(more)}</p>` : ""}</div>`;
}

const SCREEN_CSS = `
@media screen{.paper{max-width:210mm;margin:0 auto;padding:12mm}.paper.label{padding:4mm}}
@media screen and (max-width:640px){.paper{padding:16px}.paper-head{flex-direction:column;gap:12px}.paper-title{max-width:none;text-align:start}.paper.label .paper-title{text-align:end}}
@media print{.paper{break-after:page}.paper:last-child{break-after:auto}}
`;
/** Who it goes to is the largest text; what a line is beside its name stands in one line under it. On paper under 120 mm (A6, 100 x 150 mm, an 80 mm roll) the shop takes one line and the rest closes up. */
const SLIP_CSS = `
@page{margin:10mm 10mm 14mm}
.slip .paper-head{align-items:flex-end}
.recipient-name{font-size:13pt;font-weight:700}
.recipient-phone{font-size:12pt;font-weight:600}
.slip .collect{font-size:12pt;font-weight:700}
.slip .more{display:block}.slip .more small{display:inline}.slip .more small+small::before{content:" · "}
@media print and (max-width:120mm){
@page{margin:4mm 4mm 8mm}
.paper.slip{font-size:8.5pt;line-height:1.35}
.paper.slip:lang(bn){line-height:1.5}
.slip h1,.slip .paper-name{font-size:10pt}
.slip h2,.slip small,.slip th,.slip .sender{font-size:7.5pt}
.slip .paper-head{gap:3mm;padding-bottom:1.5mm}
.slip .paper-parts{grid-template-columns:1fr;gap:1.5mm;margin:2mm 0}
.slip th{padding:.8mm 1mm}.slip td{padding:1mm}
.slip .more{display:inline}.slip .more::before{content:" · "}
}
`;
/** One page whatever it is printed on: the size of a 100 x 150 mm label or the paper's when that is smaller, every text by the label's width. */
const LABEL_CSS = `
@page{margin:4mm}
.paper.label{display:flex;flex-direction:column;gap:.7em;width:100%;max-width:100mm;height:142mm;overflow:hidden;border:.3mm solid #111;border-radius:2mm;padding:3mm;font-size:10pt;line-height:1.35}
.paper.label:lang(bn){line-height:1.5}
@media print{.paper.label{height:min(142mm,calc(100vh - 1px));font-size:clamp(7pt,3.8vw,10.5pt)}}
.label h2,.label .sender{font-size:.85em}
.label-head{display:flex;justify-content:space-between;gap:1em;padding-bottom:.6em;border-bottom:.3mm solid #111}
.label-head>:first-child{min-width:0}
.label .paper-name{font-size:1.15em}
.label-order{flex:none;text-align:end}
.label-number{font-size:1.5em;font-weight:700;line-height:1.2}
.label-name{font-size:1.7em;font-weight:700;line-height:1.25}
.label-phone{font-size:1.6em;font-weight:700;line-height:1.35}
.label-address{font-size:1.2em}
.label-collect{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:0 1em;padding:.4em .6em;border:.5mm solid #111;border-radius:1mm;font-weight:600}
.label-collect strong{font-size:1.9em;line-height:1.25;white-space:nowrap}
.label-more{flex:1 1 0;min-height:0;overflow:hidden}
.label-note{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;overflow:hidden}
`;

const PAPER_KIND_CSS: Record<OrderPaperKind, string> = { invoice: "@page{size:A4;margin:12mm 12mm 16mm}", slip: SLIP_CSS, label: LABEL_CSS };

/** One paper of an order: its HTML, its title, and its line at the foot of each page (a label is one page and has none). */
export interface OrderPaper {
  title: string;
  html: string;
  css: string;
}

/** `name`: one of a stack of papers, which counts its own pages (`pageFootCss`). */
export function renderOrderPaper(kind: OrderPaperKind, document: OrderPaperDocument, reader: OrderPaperReader, name?: string): OrderPaper {
  const read = readOrder(document, reader);
  const { words } = read;
  const invoice = [words.invoice, document.invoiceNumber].filter(Boolean).join(" ");
  const order = words.order(read.number);
  const title = `${kind === "invoice" ? invoice : kind === "slip" ? words.packingSlip : words.parcelLabel} · ${order}`;
  const body = kind === "invoice" ? invoiceHtml(document, reader, read) : kind === "slip" ? slipHtml(document, reader, read) : labelHtml(document, read);
  const foot = kind === "slip" ? `${order} · ${parcelOf(document, read).name}` : title;
  return {
    title,
    html: `<article class="paper ${kind}" lang="${reader.language}"${name ? ` style="page:${name}"` : ""}>${body}</article>`,
    css: kind === "label" ? "" : pageFootCss({ label: foot, language: reader.language, name }),
  };
}

/** The styles of one kind of paper, beside `PAPER_CSS`. */
export const orderPaperCss = (kind: OrderPaperKind): string => SCREEN_CSS + PAPER_KIND_CSS[kind];

/** The invoice as a file of its own: no script, nothing loaded but the logo. */
export function renderPrintableInvoice(document: OrderPaperDocument, reader: OrderPaperReader): string {
  const paper = renderOrderPaper("invoice", document, reader);
  const output = paperDocument({ title: paper.title, language: reader.language, css: orderPaperCss("invoice") + paper.css, body: paper.html });
  if (new TextEncoder().encode(output).byteLength > MAX_PRINTABLE_INVOICE_BYTES) {
    throw new ServiceUnavailableError("Printable invoice exceeds the safe artifact size limit.");
  }
  return output;
}
