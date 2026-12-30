/**
 * Paying at the door, a part now, or with a card the store keeps (`scenario.paying`): the
 * answers the cart, the payment step, the payment page (`/pay`), the receipt
 * and the account order read, in one place, so each draws the same order.
 *
 * - `cash`: the whole order at the door, the first case in Bangladesh; paying it online is the buyer's choice.
 * - `awaited`: the whole order now, by a payment that has not come yet.
 * - `deposit`: an app asks a part now, the rest is paid later (a rental).
 * - `advance`: the store asks a part now, the rest is cash at the door.
 * - `keeps`: the whole order now, by a card kept for a subscription.
 * - `keeps-deposit`: both.
 */
import { buyerOrderDetailView, buyerOrderView } from "@scalius/shared/buyer-order-view";
import { cardProduct } from "./fixtures";

export type GalleryPaying = "cash" | "awaited" | "deposit" | "advance" | "keeps" | "keeps-deposit";
export const GALLERY_PAYING_ORDER_ID = "ord_gallery_paying1";
/** The pages only `scenario.paying` draws: the real payment step, the payment page, the receipt and the account order. */
export type GalleryPayingPage = "paying-checkout" | "paying-pay" | "paying-receipt" | "paying-account-order";

type PayingEntry = { page: string; scenario: { paying?: GalleryPaying; locale?: "bn" | "ar" } };
const bangla = (entry: PayingEntry) => entry.scenario.locale === "bn";
const DEPOSIT_MINOR = 100_000;
const PAYING_FINGERPRINT = "taxq_galleryfixturequote001";
const WALLET = "acme.wallet:wallet";

/** The store's methods: a card, an app's wallet and, but for a deposit an app asks, cash. */
export function payingCheckoutConfig(entry: PayingEntry) {
  const advance = entry.scenario.paying === "advance";
  const cash = { id: "cod", name: "Cash on delivery", flow: "cod", paymentKind: "cash_on_delivery", countries: ["BD"] };
  const cashFirst = entry.scenario.paying === "cash";
  return {
    gateways: [
      ...(cashFirst ? [cash] : []),
      { id: "stripe", name: "Stripe", flow: "card", paymentKind: "online", publishableKey: "pk_test_gallery" },
      { id: WALLET, name: "Acme Wallet", flow: "hosted", paymentKind: "online", words: { bn: { name: "একমি ওয়ালেট" } } },
      ...(cashFirst ? [] : [cash]),
    ],
    partialPaymentEnabled: advance,
    discountCodesLive: !cashFirst,
    partialPaymentAmount: advance ? DEPOSIT_MINOR / 100 : 0,
  };
}

/** What the payment keeps, in the app's own words. */
function keeps(entry: PayingEntry) {
  if (!entry.scenario.paying?.startsWith("keeps")) return {};
  return {
    keepsPaymentMethod: {
      methods: ["stripe"],
      options: [bangla(entry)
        ? { id: "acme.subs.monthly", title: "সাবস্ক্রাইব করে সাশ্রয়", description: "প্রতি মাসে ১,৪১৬ টাকা, আপনি বন্ধ না করা পর্যন্ত।" }
        : { id: "acme.subs.monthly", title: "Subscribe and save", description: "Every month, 1,416 BDT, until you cancel." }],
    },
  };
}

/** The part of a quote that says what is due now, after it and by which methods. */
export function payingQuoteFacts(entry: PayingEntry, totalMinor: number) {
  const { paying } = entry.scenario;
  const deposit = paying !== "keeps" && paying !== "cash" && paying !== "awaited" && totalMinor > DEPOSIT_MINOR;
  const rest = deposit ? totalMinor - DEPOSIT_MINOR : 0;
  const [onDelivery, later] = paying === "advance" ? [rest, 0] : [0, rest];
  return {
    allowedPaymentMethods: [...(paying === "cash" ? ["cod"] : []), "stripe", WALLET, ...(paying === "keeps" ? ["cod"] : [])],
    due: { type: deposit ? "deposit" : "full", nowMinor: totalMinor - rest, now: (totalMinor - rest) / 100, onDeliveryMinor: onDelivery, onDelivery: onDelivery / 100, laterMinor: later, later: later / 100 },
    noPaymentMethod: null,
    ...keeps(entry),
  };
}

const line = (entry: PayingEntry, index: number) => cardProduct(index, { bangla: bangla(entry) });
const SHIPPING = 60;

/** The hand-off the cart page leaves in the tab, so the payment step opens with an order to pay. */
export function payingSession(entry: PayingEntry): Record<string, string> {
  if (entry.page !== "paying-checkout") return {};
  const [first, second] = [line(entry, 0), line(entry, 1)];
  const item = (product: typeof first, quantity: number) => ({ id: product.id, slug: product.slug, name: product.name, price: product.discountedPrice, quantity, variantId: `var_${product.id}`, propertiesHash: "none", fulfillmentKind: "physical" });
  const subtotalMinor = (first.discountedPrice + second.discountedPrice * 2) * 100;
  const totalMinor = subtotalMinor + SHIPPING * 100;
  const quoted = (product: typeof first, quantity: number) => ({ cartKey: product.id, productId: product.id, variantId: `var_${product.id}`, quantity, unitPrice: product.discountedPrice, productName: product.name, variantLabel: null, fulfillmentType: null, properties: [], propertiesPriceMinor: 0, propertiesHash: "none" });
  return {
    // The quote the cart showed: the payment step draws it at once, then its own.
    scalius_checkout_quote: JSON.stringify({
      quoteFingerprint: PAYING_FINGERPRINT, discounts: [], displayLabel: "VAT", pricesIncludeTax: false, currencyCode: "BDT", decimalPlaces: 2,
      subtotalMinor, subtotalAmount: subtotalMinor / 100, shippingMinor: SHIPPING * 100, shippingAmount: SHIPPING, taxMinor: 0, taxAmount: 0, totalMinor, totalAmount: totalMinor / 100,
      shippingMethod: { id: "ship_dhaka", name: "Inside Dhaka", description: "1-2 days", expectedDelivery: { from: "2027-01-01", by: "2027-01-02" }, baseAmountMinor: SHIPPING * 100, feeWaived: false }, deliveryMethodKind: "delivery", requiresShipping: true,
      items: [quoted(first, 1), quoted(second, 2)], ...payingQuoteFacts(entry, totalMinor),
    }),
    scalius_checkout_data: JSON.stringify({
      expectedQuoteFingerprint: PAYING_FINGERPRINT,
      checkoutId: "chk_session_00000000000000000000000000000001",
      customerName: bangla(entry) ? "রহিম উদ্দিন" : "Rahim Uddin", customerPhone: "+8801712345678", customerEmail: "rahim@example.test",
      deliveryMode: "delivery", shippingCountryCode: "BD", shippingAddress: bangla(entry) ? "বাড়ি ১২, সড়ক ৫" : "House 12, Road 5",
      city: "dhaka", zone: "dhanmondi", cityName: bangla(entry) ? "ঢাকা" : "Dhaka", zoneName: bangla(entry) ? "ধানমন্ডি" : "Dhanmondi",
      shippingLocation: "ship_dhaka", shippingMethodId: "ship_dhaka", shippingMethodName: "Inside Dhaka", shippingCharge: String(SHIPPING),
      cartItems: JSON.stringify({ first: item(first, 1), second: item(second, 2) }),
    }),
  };
}

/** Stripe's card form as an empty frame: the gallery opens no other host. */
export const PAYING_STRIPE_STUB = `window.Stripe=()=>({elements:()=>({create:()=>{let ready;return{mount(at){const frame=document.createElement("div");frame.style.cssText="height:20px;font:16px/20px system-ui;opacity:.7";frame.textContent="1234 1234 1234 1234";document.querySelector(at).replaceChildren(frame);setTimeout(()=>ready&&ready(),0)},on(name,then){if(name==="ready")ready=then},update(){},destroy(){},unmount(){}}}})});`;

function order(entry: PayingEntry) {
  const [first, second] = [line(entry, 0), line(entry, 1)];
  const goods = first.discountedPrice + second.discountedPrice * 2;
  const total = goods + SHIPPING;
  const { now, onDelivery, later } = payingQuoteFacts(entry, total * 100).due;
  // The payment page asks for what is due now; the receipt and the account show the order once that is paid.
  const cash = entry.scenario.paying === "cash";
  const paid = entry.page === "paying-pay" || cash || entry.scenario.paying === "awaited" ? 0 : now;
  const balance = paid ? onDelivery + later : total;
  const facts = {
    status: paid || cash ? "pending" : "incomplete", paymentStatus: paid === 0 ? "unpaid" : paid === total ? "paid" : "partial", paymentMethod: cash ? "cod" : "stripe", shippingMethodKind: "delivery", requiresShipping: true,
    paidAmount: paid, checkoutOpen: !paid && !cash, onlinePayment: !cash, paidLater: false,
    // The rest of the store's advance is cash at the door; an app's deposit is asked for online.
    requiresShipping: true, due: balance, paymentPlanStatus: entry.scenario.paying === "advance" ? (paid ? "deposit_paid" : "pending") : null,
  };
  return { first, second, goods, total, now, paid, balance, facts };
}

function recovery(entry: PayingEntry) {
  const { total, now, paid, balance } = order(entry);
  const due = paid ? balance : now;
  return {
    eligible: due > 0, gateway: due ? "stripe" : null, gateways: due ? ["stripe", WALLET] : [], paymentType: due === 0 ? null : paid || entry.scenario.paying === "cash" ? "balance" : now < total ? "deposit" : "full", amountDue: due,
    restDue: paid || now === total ? null : entry.scenario.paying === "advance" ? "on_delivery" : "later",
    refusal: due ? null : "not_payable", requiresCardForm: due > 0, hostedRedirect: false, ...(paid ? {} : keeps(entry)),
  };
}

function lines(entry: PayingEntry) {
  const { first, second } = order(entry);
  return [[first, 1], [second, 2]].map(([product, quantity], index) => {
    const { id, name, slug, imageUrl, discountedPrice } = product as typeof first;
    const minor = discountedPrice * 100;
    return {
      id: `oi_paying_${index}`, productId: id, variantId: `var_${id}`, quantity: quantity as number, price: discountedPrice, productName: name, productSlug: slug, productImage: imageUrl, variantLabel: index === 0 ? "M" : null, fulfillmentType: "ship",
      unitPrice: discountedPrice, lineTotal: discountedPrice * (quantity as number), unitPriceMinor: minor, lineSubtotalMinor: minor * (quantity as number), discountAmountMinor: 0, taxableAmountMinor: minor * (quantity as number), taxAmountMinor: 0, createdAt: null, extras: {},
    };
  });
}

function placed(entry: PayingEntry) {
  const { goods, total, paid, balance, facts } = order(entry);
  return {
    id: GALLERY_PAYING_ORDER_ID, orderNumber: 1057, invoiceNumber: null, status: facts.status, statusLabel: "Pending", totalAmount: total, paidAmount: paid, balanceDue: balance, shippingCharge: SHIPPING, discountAmount: 0,
    currencyCode: "BDT", currencyDecimalPlaces: 2, subtotalAmountMinor: goods * 100, shippingAmountMinor: SHIPPING * 100, discountAmountMinor: 0, taxAmountMinor: 0, totalAmountMinor: total * 100, taxLabel: "VAT", pricesIncludeTax: false,
    shippingMethodId: "ship_dhaka", shippingMethodName: "Inside Dhaka", shippingMethodDescription: "1-2 days", shippingMethodBaseAmountMinor: SHIPPING * 100, shippingFeeWaived: false, shippingMethodKind: "delivery", requiresShipping: true,
    paymentStatus: facts.paymentStatus, paymentMethod: facts.paymentMethod, fulfillmentStatus: "unfulfilled", expectedDelivery: { from: "2027-01-01", by: "2027-01-02" }, customerName: bangla(entry) ? "রহিম উদ্দিন" : "Rahim Uddin", customerPhone: "+8801712345678", customerEmail: "rahim@example.test",
    shippingAddress: bangla(entry) ? "বাড়ি ১২, সড়ক ৫" : "House 12, Road 5", city: "dhaka", zone: "dhanmondi", area: null, cityName: bangla(entry) ? "ঢাকা" : "Dhaka", zoneName: bangla(entry) ? "ধানমন্ডি" : "Dhanmondi", areaName: null,
    notes: null, accountLinked: true, createdAt: "2026-09-12T08:00:00.000Z", updatedAt: null,
  };
}

/** A read or post only these entries answer, or undefined. */
export function payingAnswer(entry: PayingEntry, path: string): unknown {
  if (!entry.scenario.paying) return undefined;
  const { goods, total, paid, balance, facts } = order(entry);
  const shared = { supportRequests: [], supportRequestActions: [], supportRequestIntro: "", buyerUi: [], appAnswers: {}, attributeApps: [], giftCardTenders: [], discounts: [], paymentRecovery: recovery(entry) };
  if (path === "/api/v1/orders/payment-view") {
    return {
      link: "active",
      order: {
        ...placed(entry), firstName: bangla(entry) ? "রহিম" : "Rahim", linesTakeCash: true, shippingCountryCode: "BD", cashDue: buyerOrderView(facts, "receipt").cashDue, address: placed(entry).shippingAddress, phone: "+8801712345678", subtotal: goods, shipping: SHIPPING, discount: 0, tax: 0, total, paid,
        items: lines(entry),
      },
      payment: recovery(entry),
    };
  }
  const view = (proof: "receipt" | "account") => buyerOrderDetailView(facts, proof, { refundInFlight: false, paymentRecoverable: balance > 0 });
  if (path === `/api/v1/orders/receipt/${GALLERY_PAYING_ORDER_ID}`) return { order: { ...placed(entry), ...shared, items: lines(entry), buyerView: view("receipt") } };
  if (path === `/api/v1/customer-auth/orders/${GALLERY_PAYING_ORDER_ID}`) {
    return {
      ...shared, order: placed(entry), items: lines(entry), shipments: [], payments: [], refundAttempts: [], activeRefundOperation: null, cod: null,
      paymentPlan: entry.scenario.paying === "cash" || entry.scenario.paying === "awaited" ? null : { totalAmount: total, depositAmount: paid, balanceDue: balance, balanceDueDate: null, status: "deposit_paid", depositPaidAt: "2026-09-12T08:00:00.000Z", balancePaidAt: null, createdAt: null, updatedAt: null }, buyerView: view("account"),
      progress: { steps: [{ key: "placed", label: "Order placed", done: true, happenedAt: "2026-09-12T08:00:00.000Z" }, { key: "delivered", label: "Delivered", done: false, happenedAt: null }], outcome: null },
      timeline: [{ id: "t1", type: "order", status: "placed", label: "Order placed", happenedAt: "2026-09-12T08:00:00.000Z", details: null }],
    };
  }
  return undefined;
}
