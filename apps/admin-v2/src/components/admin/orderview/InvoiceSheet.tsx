/* eslint-disable shadcn/no-unknown-classes -- the invoice is a white paper document (screen and
   print) that must not follow the dashboard theme, so it carries its own stylesheet and classes. */
import { asBuyerReads } from "@scalius/core/modules/order-kernel/browser";
import type { getApiV1AdminOrdersByIdInvoice } from "@scalius/api-client/sdk";
import { formatOrderNumberIn } from "@scalius/shared/order-utils";
import { localeDigits } from "@scalius/shared/locale-format";
import { storedCountryNameIn } from "@scalius/shared/address";
import { formatPhoneIn } from "@scalius/shared/phone-input";
import { invoiceNothingDue, invoiceRefundSummary } from "@scalius/shared/invoice-refunds";
import { documentCashCollectionPoint } from "@scalius/shared/order-payment-methods";
import { fromMinor } from "@scalius/shared/money";
import { getPhoneCountry, getStoreRegion } from "~/lib/store-time-zone";
import { unixToDate } from "@scalius/shared/timestamps";
import { mediaImageUrl } from "@scalius/shared/media-variants";
import { useLocaleFormat, useMessages } from "~/i18n";
import { lineEntryWords, presentLineEntry } from "@scalius/shared/line-entry-words";
import { addOnDocumentRows } from "@scalius/shared/add-on-document";
import { buyerLineAddOnRows, rowItemsOnly } from "@scalius/shared/buyer-line-add-on-text";
import { presentCheckoutAttributes } from "@scalius/shared/plugins/checkout-attribute-text";
import { taxLabelText } from "~/i18n/order-document";
import { orderInvoiceMessages as orderDetailMessages } from "~/i18n/order-invoice";
import { orderMessages, paymentMethodLabel, paymentStatusLabel } from "~/i18n/orders";
import type { ApiResult } from "~/lib/api";
import {
  isFreeOrderLine,
  resolveSavedOrderLineMoney,
  resolveSavedOrderMoneySummary,
} from "@scalius/shared/order-money-presentation";
import { formatSavedMajorAmount, formatSavedMinorAmount } from "~/lib/order-money-format";
import { resolveDeliveryMethodPresentation } from "~/lib/delivery-method-presentation";
import { summarizeOrderDiscounts } from "~/lib/order-discount-summary";
import { formatBillingAddressLines, formatShippingAddress } from "~/lib/location-presentation";
import { countryNameIn } from "~/lib/country-name";
import { parcelCarrier } from "./order-shipment";

export type InvoiceDocument = ApiResult<typeof getApiV1AdminOrdersByIdInvoice>;

/** The business name the invoice is issued under; empty until Settings → Store has one. */
export function invoiceBusinessName(document: Pick<InvoiceDocument, "businessInfo">): string {
  return document.businessInfo.companyName || document.businessInfo.legalName;
}

/** The store country's national format ("01712-345678") in the invoice's digits (`formatPhoneIn`). */
function localPhone(phone: string, digits: string): string {
  return formatPhoneIn(phone, getPhoneCountry(), digits);
}

/**
 * The order's printable document: the invoice, or the packing slip that goes
 * in the parcel (items, quantities and where it goes; no prices). Several
 * stack, each on its own page, for bulk printing.
 */
export function InvoiceSheet({ document, packingSlip = false, buyerCopy = false }: {
  document: InvoiceDocument;
  packingSlip?: boolean;
  /** Names the items as the buyer read them; a staff copy and a packing slip by the merchant's names. */
  buyerCopy?: boolean;
}) {
  // Written for its `LocaleScope`'s reader: the buyer on a buyer's invoice, the staff member on a staff copy.
  const t = useMessages(orderDetailMessages);
  const o = useMessages(orderMessages);
  const format = useLocaleFormat();
  const { locale, reader, numberLocale, formatNumber, formatDateTime } = format;
  const countryName = (code: string) => countryNameIn(code, locale);
  const lineWords = lineEntryWords(locale);
  const { order, businessInfo } = document;
  const items = buyerCopy ? order.items.map(asBuyerReads) : order.items;
  const saved = resolveSavedOrderMoneySummary(order);
  const refunds = invoiceRefundSummary(document);
  const decimals = refunds.decimalPlaces;
  const money = (major: number) => (saved ? formatSavedMajorAmount(major, saved, numberLocale) : formatNumber(major, { maximumFractionDigits: decimals }));
  const minor = (amount: number) => formatSavedMinorAmount(amount, saved!, numberLocale);
  // Where it is handed over (and cash paid), read as the printed invoice reads it (the snapshot froze no delivery kind).
  const cashPlace = documentCashCollectionPoint({ hasAddress: Boolean(formatShippingAddress(order, countryName)), shippingMethodName: order.shippingMethodName });
  const delivery = resolveDeliveryMethodPresentation(order, saved, format, cashPlace);
  const discount = order.discountAmount ?? 0;
  const issuedAt = unixToDate(document.issuedAt ?? order.createdAt);
  // What a packing slip leaves out: units refunded, and those an earlier parcel took.
  const unitsOf = (lines: InvoiceDocument["refundedUnits"]) => new Map((lines ?? []).map((line) => [line.itemId, line.quantity]));
  const refundedUnits = unitsOf(packingSlip ? document.refundedUnits : undefined);
  const sentUnits = unitsOf(packingSlip ? document.sentUnits : undefined);
  const skus = new Map(packingSlip ? (document.skus ?? []).map((line) => [line.itemId, line.sku]) : []);
  // Who carries it and the courier's number; your own rider may have neither.
  const parcels = (packingSlip ? document.parcels ?? [] : [])
    .map((parcel) => ({ carrier: parcelCarrier(parcel), number: parcel.number }))
    .filter((parcel) => parcel.carrier || parcel.number);
  const nothingDue = invoiceNothingDue(document);
  const paymentTerms = nothingDue ? null : order.paymentTerms ?? null;
  const dueAt = paymentTerms ? new Date(paymentTerms.dueAt) : null;
  const businessName = invoiceBusinessName(document);
  const businessLines = [
    businessInfo.companyName && businessInfo.legalName ? businessInfo.legalName : null,
    businessInfo.addressLine1,
    businessInfo.addressLine2,
    [businessInfo.city, businessInfo.stateRegion, businessInfo.postalCode].filter(Boolean).join(", "),
    // The country as saved ("Bangladesh"), in the invoice's language.
    storedCountryNameIn(businessInfo.country, locale),
    // The store's phone as typed, in the invoice's digits.
    businessInfo.phone ? localeDigits(businessInfo.phone, numberLocale) : null,
    businessInfo.email,
    businessInfo.taxId ? `${t("invoice.taxId")}: ${businessInfo.taxId}` : null,
  ].filter(Boolean);
  // The order's own billing address (0119); null when the delivery address bills or there is none.
  const billingLines = formatBillingAddressLines(order, countryName);
  const amount = (minorAmount: number) => (saved ? minor(minorAmount) : money(fromMinor(minorAmount, decimals)));
  // The apps' add-ons as their own rows after Subtotal: the printed invoice's, the receipt's and the emails' rows
  // (`addOnDocumentRows`), decided once for the order; Subtotal and each line then count the items alone (`rowItemsOnly`).
  const addOns = saved
    ? addOnDocumentRows(saved.subtotalMinor, order.addOnRows, {
        money: minor,
        language: locale,
        lines: items.map((item) => ({ grossSubtotalMinor: resolveSavedOrderLineMoney(item, saved)?.grossSubtotalMinor ?? null, addOns: item.addOns })),
      })
    : null;
  const addOnsInSummary = (addOns?.rows.length ?? 0) > 0;
  const discountSummary = summarizeOrderDiscounts({
    discounts: order.discounts ?? [],
    shippingMinor: saved ? saved.shippingMinor : Math.round(order.shippingCharge * 10 ** decimals),
    discountMinor: saved ? saved.discountMinor : Math.round(discount * 10 ** decimals),
    decimalPlaces: decimals,
  });
  // Delivery savings on the delivery line ("Free (CODE)", the fee noted), item savings one line each.
  const deliveryValue = [
    discountSummary.deliveryChargedMinor === 0 && discountSummary.deliveryStruckMinor !== null
      ? t("delivery.free")
      : amount(discountSummary.deliveryChargedMinor),
    discountSummary.deliveryDiscountNames.length > 0 ? ` (${discountSummary.deliveryDiscountNames.join(", ")})` : "",
  ].join("");
  const deliveryDetails = [
    delivery.details,
    discountSummary.deliveryStruckMinor !== null
      ? t("invoice.deliveryWas", { amount: amount(discountSummary.deliveryStruckMinor) })
      : null,
  ].filter(Boolean).join(" ");
  const discounts: Array<[string, string]> = [
    ...discountSummary.itemDiscounts.map(({ name, amountMinor }): [string, string] => [
      `${t("summary.discount")} · ${name}`,
      `−${amount(amountMinor)}`,
    ]),
    ...(discountSummary.otherDiscountMinor > 0
      ? [[t("summary.discount"), `−${amount(discountSummary.otherDiscountMinor)}`] as [string, string]]
      : []),
  ];
  const totals: Array<[string, string, (string | string[])?]> = [
    [t("summary.subtotal"), addOns ? minor(addOns.itemsSubtotalMinor) : money(order.totalAmount - order.shippingCharge + discount)],
    ...(addOns?.rows ?? []).map((row): [string, string, string[]] => [row.title, row.amount, row.details]),
    [delivery.label, deliveryValue, deliveryDetails],
    ...discounts,
    // The apps' charges (a cash fee, a gift box), each under its own title, as on the receipt.
    ...(saved?.charges ?? []).map((charge): [string, string] => [charge.title, minor(charge.amountMinor)]),
    ...(saved && saved.taxMinor > 0
      ? [[
          saved.pricesIncludeTax ? t("summary.taxIncluded", { label: taxLabelText(saved.taxLabel, t) }) : taxLabelText(saved.taxLabel, t),
          minor(saved.taxMinor),
        ] as [string, string]]
      : []),
  ];

  const appAnswers = presentCheckoutAttributes(order.appAnswers ?? {}, order.attributeApps ?? [], {
    locale,
    defaultLocale: locale,
    words: lineWords,
    numbers: reader,
  }).flatMap((group) => group.entries.map((entry) => ({ id: `${group.appId}.${entry.key}`, label: entry.label, value: entry.value })));

  return (
    <article className="invoice">
      <header className="invoice-header">
        <div>
          {businessName ? <h1>{businessName}</h1> : null}
          {businessLines.map((line) => <p key={line}>{line}</p>)}
        </div>
        {businessInfo.invoiceLogoUrl ? (
          <img src={mediaImageUrl(businessInfo.invoiceLogoUrl, 480)} alt={businessName} />
        ) : null}
      </header>

      <section className="invoice-meta">
        <div>
          <h2>{t(packingSlip ? "invoice.packingSlip" : "invoice.title")}</h2>
          {!packingSlip && document.status === "issued" && document.invoiceNumber ? <p className="strong">{document.invoiceNumber}</p> : null}
          {issuedAt ? <p>{formatDateTime(issuedAt, { dateStyle: "medium" })}</p> : null}
          <p>{o("order", { number: formatOrderNumberIn(order.orderNumber, order.id, numberLocale) })}</p>
          {document.orderClosedAs ? <p className="strong">{t(`invoice.closed.${document.orderClosedAs}`)}</p> : null}
          <p>
            {document.paymentMethodName ?? paymentMethodLabel(o, order.paymentMethod ?? "cod", cashPlace)}
            {nothingDue ? ` · ${t("invoice.nothingDue")}` : order.paymentStatus ? ` · ${paymentStatusLabel(o, order.paymentStatus, { method: order.paymentMethod ?? "cod", place: cashPlace })}` : ""}
          </p>
          {/* An invoice paid later prints its terms and the day payment is due, as placed. */}
          {paymentTerms ? (
            <p>
              {t("netTerms.terms")}: {t("netTerms.netDays", { days: formatNumber(paymentTerms.days) })}
              {dueAt ? <> · <span className="strong">{t("netTerms.due")} {formatDateTime(dueAt, { dateStyle: "medium" })}</span></> : null}
            </p>
          ) : null}
          {/* The apps' checkout answers (a delivery day and window), in the sheet's language. */}
          {appAnswers.map((entry) => <p key={entry.id}>{entry.label}: {entry.value}</p>)}
        </div>
        {packingSlip ? <div>
          {/* The parcel's own label: who receives it, their phone, who carries it and the buyer's note for the rider. */}
          <h2>{t(order.shippingAddress ? "invoice.shipTo" : "invoice.customer")}</h2>
          <div className="recipient">
            <p className="strong">{order.shippingName || order.customerName}</p>
            {order.shippingCompany ? <p>{order.shippingCompany}</p> : null}
            {order.shippingPhone || order.customerPhone ? <p>{localPhone(order.shippingPhone || order.customerPhone!, numberLocale)}</p> : null}
            {order.shippingAddress ? <p>{formatShippingAddress(order, countryName)}</p> : null}
          </div>
          {parcels.map(({ carrier, number }, index) => (
            <p key={index}>{carrier}{carrier && number ? " · " : null}{number ? <code>{number}</code> : null}</p>
          ))}
          {document.deliveryNote ? <p>{t("invoice.note")}: {document.deliveryNote}</p> : null}
        </div> : <div>
          <h2>{t("invoice.billTo")}</h2>
          <p className="strong">{billingLines ? order.billingName || order.customerName : order.customerName}</p>
          {billingLines && order.billingCompany ? <p>{order.billingCompany}</p> : null}
          {/* Local format, as the customer writes it: 01712345678. */}
          {order.customerPhone ? <p>{localPhone(order.customerPhone, numberLocale)}</p> : null}
          {order.customerEmail ? <p>{order.customerEmail}</p> : null}
          {/* The order's own billing address; else the delivery address bills (or, before 0119, stood here). */}
          <p>{billingLines ? billingLines.join(", ") : formatShippingAddress(order, countryName)}</p>
        </div>}
        {!packingSlip && billingLines && order.shippingAddress ? (
          <div>
            <h2>{t("invoice.shipTo")}</h2>
            <p>{formatShippingAddress(order, countryName)}</p>
          </div>
        ) : null}
        {/* A pickup order is handed over at its pickup point: the slip and the invoice name it. */}
        {cashPlace === "pickup" && order.shippingMethodName ? (
          <div>
            <h2>{t("invoice.pickupPoint")}</h2>
            <p className="strong">{order.shippingMethodName}</p>
          </div>
        ) : null}
      </section>

      <table>
        <thead>
          <tr>
            <th>{t("invoice.item")}</th>
            <th>{t("invoice.qty")}</th>
            {packingSlip ? null : <th>{t("invoice.price")}</th>}
            {packingSlip ? null : <th>{t("summary.total")}</th>}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const refunded = refundedUnits.get(item.id) ?? 0;
            const sent = sentUnits.get(item.id) ?? 0;
            const sku = skus.get(item.id);
            const quantity = Math.max(0, item.quantity - refunded - sent);
            if (quantity === 0) return null;
            const line = rowItemsOnly(resolveSavedOrderLineMoney(item, saved), item, addOnsInSummary);
            // A free gift prints free, its price struck (the discount row says which offer).
            const free = isFreeOrderLine(line);
            return (
              <tr key={item.id}>
                <td>
                  {item.productName || t("items.unnamed")}
                  {item.variantLabel ? <small>{item.variantLabel}</small> : null}
                  {sku ? <small><code>{sku}</code></small> : null}
                  {/* Buyer inputs as the order froze them: "Engraving: Rahim (+৳200)". */}
                  {(item.properties ?? []).map((frozen) => presentLineEntry({ ...frozen, key: frozen.key ?? "" }, lineWords, { language: locale, region: getStoreRegion() })).map((property, index) => (
                    <small key={`${property.label}-${index}`}>
                      {property.label}: {property.displayValue}
                      {property.priceMinor > 0 && saved ? ` (+${minor(property.priceMinor)})` : ""}
                    </small>
                  ))}
                  {/* What the apps charged on the line: its one place, worded as the receipt words it. */}
                  {saved ? buyerLineAddOnRows(item.addOns, { label: lineWords.lineAddOnText, money: minor, language: locale }).map((row, index) => (
                    <small key={`add-on-${index}`}>{row.label}: {row.value}</small>
                  )) : null}
                  {(item.returnedQuantity ?? 0) > 0 ? <small>{t("items.returned", { count: item.returnedQuantity ?? 0 })}</small> : null}
                  {refunded > 0 ? <small>{t("items.refunded", { count: refunded })}</small> : null}
                  {sent > 0 ? <small>{t("items.alreadySent", { count: sent })}</small> : null}
                </td>
                <td>{formatNumber(quantity)}</td>
                {/* A kit's item charged as two lines prints as one row; with no whole unit price, its total over its quantity. */}
                {packingSlip ? null : <td>{line && line.unitPriceMinor !== null ? (free ? <><s>{minor(line.unitPriceMinor)}</s> {minor(0)}</> : minor(line.unitPriceMinor)) : line && addOnsInSummary ? "—" : money(item.price)}</td>}
                {packingSlip ? null : <td>{line ? (free ? <><s>{minor(line.grossSubtotalMinor)}</s> {minor(0)}</> : minor(line.grossSubtotalMinor)) : money(item.price * item.quantity)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>

      {packingSlip ? null : <dl className="invoice-totals">
        {totals.map(([label, value, detail], index) => (
          <div key={`${label}:${index}`}>
            <dt>{label}{(Array.isArray(detail) ? detail : detail ? [detail] : []).map((text, line) => <small key={line}>{text}</small>)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        <div className="grand">
          <dt>{t("summary.total")}</dt>
          <dd>{amount(refunds.totalMinor)}</dd>
        </div>
        {refunds.refundedMinor > 0 ? (
          <div>
            <dt>{t("payment.refunded")}</dt>
            <dd>−{amount(refunds.refundedMinor)}</dd>
          </div>
        ) : null}
        {/* An issued invoice stays as issued; later refunds follow it as their own line. */}
        {refunds.refundedSinceIssueMinor > 0 ? (
          <div>
            <dt>{t("invoice.refundedSinceIssue")}</dt>
            <dd>−{amount(refunds.refundedSinceIssueMinor)}</dd>
          </div>
        ) : null}
        {refunds.returnedNotChargedMinor > 0 ? (
          <div>
            <dt>{t("payment.returnedNotCharged")}</dt>
            <dd>−{amount(refunds.returnedNotChargedMinor)}</dd>
          </div>
        ) : null}
        {refunds.returnedToRefundMinor > 0 ? (
          <div>
            <dt>{t("invoice.returnedToRefund")}</dt>
            <dd>−{amount(refunds.returnedToRefundMinor)}</dd>
          </div>
        ) : null}
        {refunds.reduced ? (
          <div className="strong">
            <dt>{t("invoice.netPaid")}</dt>
            <dd>{amount(refunds.netTotalMinor)}</dd>
          </div>
        ) : null}
      </dl>}

      <footer>
        {businessInfo.invoiceFooterText ? <p>{businessInfo.invoiceFooterText}</p> : null}
        {packingSlip ? null : <p>{t("invoice.noSignature")}</p>}
      </footer>
    </article>
  );
}

/* Print document styles: white sheets on screen and on paper. */
const SHEET_CSS = `
.invoice-page { min-height: 100vh; background: var(--background); }
.invoice { max-width: 210mm; margin: 24px auto; padding: 40px; background: #fff; color: #18181b; font-size: 14px; line-height: 1.5; }
.invoice h1 { font-size: 22px; font-weight: 600; }
.invoice h2 { font-size: 13px; font-weight: 600; color: #71717a; margin-bottom: 4px; }
.invoice p, .invoice small { color: #52525b; }
.invoice .strong { color: #18181b; font-weight: 600; }
.invoice small { display: block; font-size: 12px; }
.invoice-header { display: flex; justify-content: space-between; gap: 16px; padding-bottom: 20px; border-bottom: 2px solid #e4e4e7; }
.invoice-header img { max-height: 60px; max-width: 180px; object-fit: contain; }
.invoice-meta { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin: 24px 0; }
.invoice table { width: 100%; border-collapse: collapse; }
.invoice th { text-align: left; font-size: 12px; font-weight: 600; color: #71717a; padding: 8px; border-bottom: 2px solid #e4e4e7; }
.invoice td { padding: 10px 8px; border-bottom: 1px solid #f4f4f5; vertical-align: top; }
.invoice th:not(:first-child), .invoice td:not(:first-child) { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.invoice-totals { margin: 16px 0 32px auto; max-width: 300px; font-variant-numeric: tabular-nums; }
.invoice-totals div { display: flex; justify-content: space-between; gap: 16px; padding: 4px 0; }
.invoice-totals .grand { border-top: 2px solid #18181b; margin-top: 8px; padding-top: 10px; font-size: 16px; font-weight: 600; }
.invoice footer { border-top: 1px solid #e4e4e7; padding-top: 12px; text-align: center; font-size: 12px; }
@media screen and (max-width: 640px) {
  .invoice { margin: 0; padding: 16px; }
  .invoice-header { flex-direction: column-reverse; }
  .invoice-meta { grid-template-columns: 1fr; gap: 16px; }
  .invoice th, .invoice td { padding: 8px 4px; }
}
@media print {
  .invoice-page { background: #fff; }
  .invoice { margin: 0; padding: 0; max-width: none; break-after: page; }
  .invoice:last-child { break-after: auto; }
}
`;

/* Long codes and addresses break rather than run off a label. Below 120 mm (A6, 100 × 150 mm labels) who it goes to stays the largest text. */
const SLIP_PAPER_CSS = `
@page { margin: 8mm; }
@media print {
  .invoice { overflow-wrap: anywhere; }
  .invoice tr { break-inside: avoid; }
}
@media print and (max-width: 120mm) {
  .invoice { font-size: 12px; }
  .invoice h1 { font-size: 13px; }
  .invoice h2, .invoice small, .invoice th, .invoice footer { font-size: 11px; }
  .invoice .recipient { font-size: 15px; }
  .invoice .recipient .strong { font-size: 17px; }
  .invoice-header { padding-bottom: 10px; }
  .invoice-header img { max-height: 40px; max-width: 120px; }
  .invoice-meta { grid-template-columns: 1fr; gap: 12px; margin: 12px 0; }
  .invoice th, .invoice td { padding: 6px 4px; }
}
`;

/** The sheets' stylesheet: an invoice is A4; a packing slip takes the paper the printer has, a label too. */
export const sheetCss = (packingSlip: boolean) => SHEET_CSS + (packingSlip ? SLIP_PAPER_CSS : "@page { size: A4; margin: 12mm; }");
