import { deliveryMethodNote } from "@/lib/delivery-promise";
import { checkoutText, pagePhone } from "@/lib/checkout-text";
import { readBuyerAttributes } from "@/lib/buyer-ui/state";
import { buyerUiDrawn, buyerUiPending, renderBuyerUiWhenNeeded } from "@/lib/buyer-ui/lazy";
import { keepPress, whenPressEnds } from "@/lib/press-end";
import { cartStore, hydrateCartFromStorage, removeOrderedLines, syncCartFromStorage } from "@/store/cart";
import type { CheckoutConfig, CheckoutPaymentRequest, PaymentContext } from "./types";
import { registerGateway, getGateway } from "./registry";
import { codHandler } from "./handlers/cod";
import { resetStripePaymentElement, stripeHandler } from "./handlers/stripe";
import { createHostedGatewayHandler } from "./handlers/hosted";
import { createDeferredGatewayHandler } from "./handlers/deferred";
import { formatCount, formatStoreDateTime, pageLanguage, storeRegion } from "@/lib/store-time-zone";
import { numberLocale } from "@scalius/shared/locale-format";
import { builtInWords, countryName } from "@/lib/country-name";
import { isLocationCountry } from "./shipping-country";
import { formatList } from "@scalius/shared/locale-words";
import { cashUnpayableNames, pageBuyerSignedIn, storeMethods, whatCanPayText } from "./what-can-pay";
import { noMethodText, storeCantTakePaymentText } from "@/lib/cart-payment-copy";
import { formatMoney } from "@/lib/currency";
import { fromMinor } from "@scalius/shared/money";
import { printedLineAnswers } from "@scalius/shared/line-input-surfaces";
import { addOnRowsOver } from "@scalius/shared/add-on-totals";
import { addOnRowKey, appendAddOnRow, openAddOnKeys } from "@/lib/add-on-row";
import { holdFocus, redraw } from "@/lib/redraw";

import { formatDiscountLineLabel } from "@scalius/shared/checkout-language-format";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import type { PaymentResult } from "./types";
import {
  clearCheckoutTransferSession,
  clearCheckoutAttemptSession,
  clearHostedPaymentRecoverySession,
  matchesCheckoutRecoverySession,
  readHostedPaymentRecoverySession,
  readCheckoutPaymentSelection,
  writeCheckoutPaymentSelection,
  writeHostedPaymentRecoverySession,
  readReviewedCheckoutQuote,
  type HostedPaymentRecoverySession,
} from "./session-state";
import { checkoutAttemptRecoveryHref } from "./attempt-recovery";
import { inspectCheckoutRecovery } from "./recovery-status";
import type { CartRuleError, CartValidationIssue } from "../api/orders";
import { emitBuyerEvent } from "../buyer-events/bus";
import { buyerCheckout, merchandise } from "../buyer-events/lines";
import { claimOnce } from "../buyer-events/once";
import { writeCartRepairState } from "../cart/repair-state";
import { CheckoutBuyerMessage, CheckoutCopyError, checkoutFailureText } from "./error-messages";
import {
  fetchAuthoritativeTaxQuote,
  TaxQuoteCartChangedError,
  TaxQuoteCartRulesError,
  TaxQuoteUnavailableError,
} from "./tax-quote-client";
import { discountLineKey, type CheckoutTaxQuote } from "./tax-quote-contract";
import { normalizeCheckoutRedirectUrl } from "./redirect-url";
import {
  getGatewayPresentation,
  appGatewayName,
  isAppGatewayId,
  type GatewayPresentation,
} from "./gateway-presentation";
import {
  applySelectedPaymentChoice,
  buildPaymentChoice,
  clearPaymentChoices,
  handlePaymentChoiceKeyDown,
  paymentChoiceDetails,
  placePaymentChoice,
} from "./payment-choices";
import { readLastPlacedOrderId, rememberSubmittedCart } from "./submitted-cart";
import { cashOnDeliveryDescription, cashOnDeliveryLabel, type CheckoutDeliveryMode } from "./delivery-mode";
import { cartLinePropertyText } from "../cart/line-properties-view";
import { quoteAmountDue } from "./tax-quote-contract";
import { GIFT_CARD_PAYMENT_METHOD, giftCardHandler, nothingToPayHandler } from "./handlers/gift-card";
import { isSettledAtCheckout, NO_PAYMENT_METHOD } from "@scalius/shared/order-payment-methods";
import {
  addStoredGiftCard,
  clearStoredGiftCards,
  giftCardCheckoutCopy,
  giftCardApplyFailureText,
  giftCardChipLabel,
  giftCardQuoteRefusal,
  giftCardRequestFields,
  readStoredGiftCards,
  removeStoredGiftCards,
  requestGiftCardApply,
  writeStoredGiftCards,
  MAX_GIFT_CARDS_PER_ORDER,
  type GiftCardCheckoutCopy,
  type StoredGiftCard,
} from "./gift-cards";
import { logicalPathname, pagePath } from "@/lib/presence-url";
import { dueParts } from "./due-parts";
import { keepsMethodNote } from "./keeps-method";
import { checkTermsAgreement, TERMS_ACCEPTED_FIELD } from "./terms-text";
import { createSubmit, onHistoryRestore, submitBusy, withinStepLimit } from "./submit-machine";
import { checkoutLineGroups, showsOrderLineGroupHeadings } from "../order-line-groups";

// COD, the card flow and a fully gift-card-paid order have their own handlers;
// every hosted gateway shares one, and so does every deferred (pay later) one.
registerGateway(codHandler);
registerGateway(stripeHandler);
registerGateway(giftCardHandler);
registerGateway(nothingToPayHandler);

function isHostedMethod(methodId: string): boolean {
  return gateways.some((gateway) => gateway.id === methodId && gateway.flow === "hosted");
}

function providerLabelFor(methodId: string): string {
  const gateway = gateways.find((candidate) => candidate.id === methodId);
  return getGatewayPresentation(methodId, gateway, checkoutCopy).providerLabel ?? appGatewayName(methodId, gateways) ?? gateway?.name ?? methodId;
}

function isDeferredMethod(methodId: string): boolean {
  return gateways.some((gateway) => gateway.id === methodId && gateway.flow === "deferred");
}

function handlerFor(methodId: string) {
  const existing = getGateway(methodId);
  if (existing) return existing;
  const handler = isHostedMethod(methodId)
    ? createHostedGatewayHandler(methodId)
    : isDeferredMethod(methodId)
    ? createDeferredGatewayHandler(methodId)
    : null;
  if (!handler) return undefined;
  registerGateway(handler);
  return handler;
}

/**
 * Pay later: "Pay within 30 days, by 19 November 2026", the date counted from today
 * in the store's time zone and the page's language. The order keeps the date
 * it is placed with (the receipt shows it).
 */
function deferredPresentation(
  gateway: CheckoutConfig["gateways"][number],
  presentation: GatewayPresentation,
): GatewayPresentation {
  const days = typeof gateway.dueInDays === "number" && gateway.dueInDays > 0 ? gateway.dueInDays : null;
  const description = days === null ? presentation.description : checkoutText(checkoutCopy.invoicePaymentDescriptionText, {
    days: formatCount(days),
    date: formatStoreDateTime(Date.now() + days * 86_400_000, { dateStyle: "long" }),
  });
  return {
    ...presentation,
    description,
    markSrc: presentation.markSrc ?? "/payment-marks/invoice.svg",
    markKind: presentation.markSrc ? presentation.markKind : "icon",
    hosted: false,
  };
}

// ── State ────────────────────────────────────────────────────────────────────

let selectedMethod: string | null = null;
let checkoutData: Record<string, unknown> | null = null;
let checkoutConfig: CheckoutConfig | null = null;
let gateways: CheckoutConfig["gateways"] = [];
let authoritativeTaxQuote: CheckoutTaxQuote | null = null;
let selectionVersion = 0;
let retrySelection: {
  methodId: string;
  gateway: CheckoutConfig["gateways"][number];
} | null = null;
let samePageStripeRetry: {
  orderId: string;
  paymentRequest: CheckoutPaymentRequest;
} | null = null;
let initVersion = 0;
/** The page's checkout words, complete (the server fills any word the store's language lacks from English). */
let checkoutCopy = pageCheckoutCopy();
let giftCopy: GiftCardCheckoutCopy = giftCardCheckoutCopy();
/** Applied gift cards (apply handles, never codes), in the order the buyer added them. */
let appliedGiftCards: StoredGiftCard[] = [];
let giftCardBusy = false;
/** Apply was pressed before the total was ready. */
let giftCardApplyQueued = false;

// ── Helpers ──────────────────────────────────────────────────────────────────

function showError(msg: string): void {
  const el = document.getElementById("errorMsg");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  el.scrollIntoView?.({ behavior: "smooth", block: "center" });
}

function hideError(): void {
  const el = document.getElementById("errorMsg");
  el?.classList.add("hidden");
}

/** A handler's failure is already in the buyer's words (`handlers/failure.ts`). */
function getPaymentResultErrorMessage(result: PaymentResult): string {
  return result.error || checkoutCopy.paymentFailedText;
}

/** The total could not be confirmed: the page says so in its own words, whatever the quote's failure was. */
function quoteFailureText(error: unknown): string {
  return checkoutFailureText(error, checkoutCopy, "totalVerificationFailedText");
}

/** What Pay says, and whether it takes a press, while no press is under way (the chosen method's state). */
let payReadiness: { text: string; disabled: boolean } | null = null;

/** The Pay press (submit-machine.ts): the method's word until pressed, then the press's. */
const paySubmit = createSubmit({
  get button() {
    return document.getElementById("payButton") as HTMLButtonElement | null;
  },
  get label() {
    return document.getElementById("payButtonText");
  },
  text: (state) =>
    state.status === "placing" || state.status === "redirecting" || state.step === "reprice"
      ? checkoutCopy.processingText
      : null,
  labelText: () => payReadiness?.text ?? document.getElementById("payButtonText")?.textContent ?? "",
  ready: () => {
    const button = document.getElementById("payButton") as HTMLButtonElement | null;
    if (button && payReadiness) button.disabled = payReadiness.disabled;
  },
  moved: (state, previous) => {
    if (state.status === "idle") return setPaymentControlsDisabled(false);
    const held = submitBusy(state.status);
    if (held === submitBusy(previous.status)) return;
    // A press holds the methods and the gift cards; its end gives them back while the checkout stands.
    setPaymentControlsDisabled(held || !checkoutData);
    setGiftCardControlsDisabled(held || !checkoutData);
  },
});

function setPayButton(text: string, disabled = false): void {
  payReadiness = { text, disabled };
  paySubmit.render();
}

function setPaymentControlsDisabled(disabled: boolean): void {
  document
    .querySelectorAll<HTMLButtonElement>(".payment-method-control")
    .forEach((control) => {
      control.disabled = disabled;
    });
}

function showReturnToCartAction(): void {
  const action = document.getElementById("checkoutRecoveryAction") as HTMLAnchorElement | null;
  if (action) {
    action.href = pagePath("/cart");
    action.textContent = checkoutCopy.returnToCartText;
    action.hidden = false;
  }
}

function hideReturnToCartAction(): void {
  const action = document.getElementById("checkoutRecoveryAction") as HTMLAnchorElement | null;
  if (action) action.hidden = true;
}

function parkPaymentControls(): void {
  document.getElementById("stripeSection")?.classList.add("hidden");
  resetStripePaymentElement();
  const parking = document.getElementById("paymentActionParking");
  for (const id of ["testModeNotice", "stripeSection", "paymentActionHost"]) {
    const element = document.getElementById(id);
    element?.classList.add("hidden");
    if (element && parking && element.parentElement !== parking) {
      parking.appendChild(element);
    }
  }
}

function clearCheckoutPresentation(): void {
  parkPaymentControls();
  const paymentMethods = document.getElementById("paymentMethods");
  clearPaymentChoices(paymentMethods);
  paymentMethods?.setAttribute("aria-busy", "false");
  const summary = document.getElementById("summaryDetails");
  if (summary) redraw(summary, []);
  document.getElementById("orderSummary")?.classList.add("hidden");
  document.getElementById("giftCardSection")?.classList.add("hidden");
  setPaymentControlsDisabled(true);
}

function checkoutRecoveryHref(orderId: string, gateway: string): string {
  const params = new URLSearchParams({ orderId, payment: gateway });
  return pagePath(`/order-success?${params.toString()}`);
}

function showExistingCheckout(href: string | null): void {
  checkoutData = null;
  clearCheckoutPresentation();
  paySubmit.move("conflict");
  showError(checkoutCopy.checkoutAttemptConflictText);
  showReturnToCartAction();
  const action = document.getElementById("checkoutRecoveryAction") as HTMLAnchorElement | null;
  if (action && href) {
    action.href = href;
    action.textContent = checkoutCopy.reviewExistingCheckoutText;
  }
}

function endExpiredCheckout(): void {
  const checkoutId = checkoutData?.checkoutRequestId ?? checkoutData?.checkoutId;
  const recovery = readHostedPaymentRecoverySession();
  if (recovery?.checkoutId && recovery.checkoutId === checkoutId) clearHostedPaymentRecoverySession();
  clearCheckoutAttemptSession({ preserveFormDraft: true });
  checkoutData = null;
  clearCheckoutPresentation();
  paySubmit.move("expire");
  showError(checkoutCopy.checkoutAttemptExpiredText);
  showReturnToCartAction();
}

/** Never send a new order while a previous commit still needs recovery. */
async function recoverExistingCheckout(recovery: HostedPaymentRecoverySession): Promise<boolean> {
  const checkoutId = checkoutData?.checkoutRequestId ?? checkoutData?.checkoutId;
  if (!recovery.checkoutId || recovery.checkoutId !== checkoutId) return false;
  const version = initVersion;
  const { status } = await inspectCheckoutRecovery(recovery);
  if (version !== initVersion) return true;
  const current = readHostedPaymentRecoverySession();
  if (JSON.stringify(current) !== JSON.stringify(recovery)) {
    if (current?.checkoutId === checkoutId) {
      showExistingCheckout(current.href);
      return true;
    }
    return false;
  }
  if (status === "expired") {
    clearHostedPaymentRecoverySession();
    const checkoutId = checkoutData?.checkoutRequestId ?? checkoutData?.checkoutId;
    if (checkoutId === recovery.checkoutId) {
      endExpiredCheckout();
      return true;
    }
    return false;
  }
  if (status === "active" && matchesCheckoutRecoverySession(recovery, checkoutData?.cartItems)) {
    paySubmit.move("redirect");
    window.location.replace(recovery.href);
  } else {
    showExistingCheckout(recovery.href);
  }
  return true;
}

function localizedGatewayPresentation(
  gatewayId: string,
  presentation: GatewayPresentation,
): GatewayPresentation {
  switch (gatewayId) {
    case "cod": {
      // Gift cards paid part: cash on delivery collects only what is left.
      const due = authoritativeTaxQuote && hasGiftCardTender(authoritativeTaxQuote)
        ? quoteAmountDue(authoritativeTaxQuote).amountDue
        : null;
      return {
        ...presentation,
        // At the door, at the pickup counter, or when the service is done.
        buyerLabel: cashOnDeliveryLabel(quoteDeliveryMode(authoritativeTaxQuote), checkoutCopy),
        description: due !== null && authoritativeTaxQuote
          ? checkoutText(giftCopy.giftCardPayOnDeliveryText, {
              amount: currencyFmt(due, authoritativeTaxQuote),
            })
          : cashOnDeliveryDescription(quoteDeliveryMode(authoritativeTaxQuote), checkoutCopy),
      };
    }
    case GIFT_CARD_PAYMENT_METHOD:
      return {
        ...presentation,
        buyerLabel: giftCopy.paidWithGiftCardText,
        description: giftCopy.paidWithGiftCardDescriptionText,
        hosted: false,
      };
    case NO_PAYMENT_METHOD:
      return { ...presentation, buyerLabel: checkoutCopy.nothingToPayText, description: checkoutCopy.nothingToPayDescriptionText, hosted: false };
    default:
      return presentation;
  }
}

function currencyFmt(amount: number | string, quote: CheckoutTaxQuote): string {
  return formatMoney(amount, { code: quote.currencyCode });
}

/** Gift cards pay part or all of this quote. */
function hasGiftCardTender(quote: CheckoutTaxQuote): boolean {
  return (quote.giftCardTenders?.length ?? 0) > 0;
}

/** What a payment started for this quote asks, as the store's quote says it (`due`). */
function paymentRequestFor(quote: CheckoutTaxQuote): CheckoutPaymentRequest {
  return quote.due.type === "deposit"
    ? { paymentType: "deposit", depositAmount: quote.due.now }
    : { paymentType: quote.due.type };
}

/** The path the quote priced: no rate means nothing physical to deliver. */
function quoteDeliveryMode(quote: CheckoutTaxQuote | null): CheckoutDeliveryMode {
  if (!quote) return "delivery";
  if (!quote.shippingMethod) return "none";
  return quote.deliveryMethodKind === "pickup" ? "pickup" : "delivery";
}

function appendTextElement(
  parent: HTMLElement,
  tagName: keyof HTMLElementTagNameMap,
  className: string,
  text: string,
): HTMLElement {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  parent.appendChild(element);
  return element;
}

function appendSummaryRow(
  parent: HTMLElement,
  label: string,
  value: string,
  className = "flex justify-between",
  /** The original amount, struck through before the value (a waived delivery fee). */
  struck?: string,
): HTMLElement {
  const row = document.createElement("div");
  row.className = className;
  appendTextElement(row, "span", "", label);
  const valueElement = appendTextElement(row, "span", "", value);
  if (struck) {
    const original = document.createElement("s");
    original.className = "me-tie text-muted-foreground";
    original.textContent = struck;
    valueElement.prepend(original);
  }
  parent.appendChild(row);
  return row;
}

function displayString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized || null;
}

/** The cart lines (keys) whose product ships free, from the cart the checkout carries. */
function freeDeliveryCartKeys(cartItems: unknown): Set<string> {
  if (typeof cartItems !== "string") return new Set();
  try {
    const parsed = JSON.parse(cartItems) as Record<string, { freeDelivery?: unknown }> | null;
    return new Set(Object.entries(parsed ?? {}).filter(([, line]) => line?.freeDelivery === true).map(([key]) => key));
  } catch {
    return new Set();
  }
}

function appendOrderItems(
  parent: HTMLElement,
  quote: CheckoutTaxQuote,
  shipsFreeLines: ReadonlySet<string>,
): void {
  // The receipt's groups: a mixed order says which lines ship and which
  // arrive digitally ("Delivery", "Digital items"); one shipped group reads as before.
  const groups = checkoutLineGroups(quote.items, checkoutCopy);
  const headed = showsOrderLineGroupHeadings(groups);
  const section = document.createElement("div");
  section.className = "space-y-field border-b border-border pb-inside";
  for (const group of groups) {
    if (headed) appendTextElement(section, "p", "text-sm font-semibold text-muted-foreground", group.heading);
    const list = document.createElement("ul");
    list.className = "space-y-field";
    appendOrderItemRows(list, group.items, quote, shipsFreeLines);
    section.appendChild(list);
  }
  parent.appendChild(section);
}

function appendOrderItemRows(
  list: HTMLElement,
  items: readonly CheckoutTaxQuote["items"][number][],
  quote: CheckoutTaxQuote,
  shipsFreeLines: ReadonlySet<string>,
): void {
  for (const item of items) {
    const row = document.createElement("li");
    row.className = "flex items-start justify-between gap-field";

    const itemCopy = document.createElement("div");
    itemCopy.className = "min-w-0";
    appendTextElement(
      itemCopy,
      "p",
      "font-normal text-foreground",
      item.productName,
    );
    appendTextElement(
      itemCopy,
      "p",
      "text-sm text-muted-foreground",
      [
        item.variantLabel,
        checkoutText(checkoutCopy.quantityShortText, {
          quantity: item.quantity,
        }),
      ].filter(Boolean).join(" · "),
    );
    // A free-delivery product's own delivery is free, as the cart said.
    if (item.fulfillmentType !== "digital" && item.fulfillmentType !== "service" && shipsFreeLines.has(item.cartKey)) {
      appendTextElement(itemCopy, "p", "text-sm font-normal text-foreground", checkoutCopy.cartLineShipsFreeText);
    }
    // How the line is bought, when apps' options ("Subscribe and save", a protection plan).
    for (const option of item.purchaseOptions ?? []) {
      appendTextElement(itemCopy, "p", "break-words text-sm font-normal text-foreground", option.title);
    }
    // Buyer inputs as the order will keep them: "Engraving: Anika (+৳200)",
    // then the apps' add-ons: "Add-on: Gift wrap (+৳50)"; an app-drawn choice
    // its app's add-on states is not printed beside it (`printedLineAnswers`).
    const adjustments = item.adjustments ?? [];
    for (const property of [...printedLineAnswers(item.properties, adjustments.map((adjustment) => adjustment.appId)), ...adjustments]) {
      appendTextElement(
        itemCopy,
        "p",
        "break-words text-sm text-muted-foreground",
        cartLinePropertyText(property, checkoutCopy.customizationSurchargeText, checkoutCopy, quote.currencyCode),
      );
    }
    row.appendChild(itemCopy);

    appendTextElement(
      row,
      "span",
      "shrink-0 font-normal tabular-nums text-foreground",
      currencyFmt(item.unitPrice * item.quantity, quote),
    );
    list.appendChild(row);
  }
}

/** One review row (Contact / Ship to / Delivery) with a way back to change it. */
function appendReviewRow(parent: HTMLElement, label: string, lines: string[]): void {
  const values = lines.filter(Boolean);
  if (values.length === 0) return;
  const row = document.createElement("div");
  row.className = "flex items-start justify-between gap-field py-pair";
  const body = document.createElement("div");
  body.className = "min-w-0";
  appendTextElement(body, "p", "text-sm text-muted-foreground", label);
  for (const value of values) appendTextElement(body, "p", "break-words text-sm text-foreground", value);
  row.appendChild(body);
  const change = document.createElement("a");
  change.href = pagePath("/cart");
  change.className = "shrink-0 text-sm font-normal text-foreground link hover:text-primary";
  change.textContent = checkoutCopy.changeText;
  change.setAttribute("aria-label", `${checkoutCopy.changeText}: ${label}`);
  row.appendChild(change);
  parent.appendChild(row);
}

/** Contact, ship-to and delivery, each with "Change", like Shopify's review block. */
function appendCheckoutReview(
  parent: HTMLElement,
  data: Record<string, unknown>,
  quote: CheckoutTaxQuote,
): void {
  const review = document.createElement("div");
  review.className = "divide-y divide-border border-t border-border pt-tie";
  const phone = displayString(data.customerPhone);
  appendReviewRow(review, checkoutCopy.contactReviewText, [
    displayString(data.customerName) ?? "",
    phone ? pagePhone(phone) : "",
    displayString(data.customerEmail) ?? "",
  ]);
  const mode = quoteDeliveryMode(quote);
  const method = quote.shippingMethod;
  if (mode === "delivery") {
    const location = [...new Set([
      displayString(data.areaName),
      displayString(data.zoneName),
      displayString(data.cityName),
      // Another country's address: the rest of it, so the buyer sees the whole before paying.
      displayString(data.shippingAddressLine2),
      displayString(data.shippingDependentLocality),
      displayString(data.shippingLocality),
      displayString(data.shippingAdminArea),
      displayString(data.shippingPostalCode),
      displayString(data.shippingCountryCode) && !isLocationCountry(String(data.shippingCountryCode))
        ? countryName(String(data.shippingCountryCode), builtInWords())
        : null,
    ].filter((value): value is string => Boolean(value)))].join(", ");
    appendReviewRow(review, checkoutCopy.shipToReviewText, [
      displayString(data.shippingAddress) ?? "",
      location,
    ]);
  } else if (mode === "pickup") {
    // Where and when to collect, from the quote (the store's own words).
    appendReviewRow(review, checkoutCopy.pickupReviewText, [
      quote.pickup?.address ?? "",
      quote.pickup?.hours
        ? checkoutText(checkoutCopy.pickupHoursText, { hours: quote.pickup.hours })
        : "",
    ]);
  } else {
    appendReviewRow(review, checkoutCopy.deliveryReviewText, [checkoutCopy.orderNoDeliveryText]);
  }
  if (method) {
    appendReviewRow(review, mode === "pickup" ? checkoutCopy.deliveryModePickupText : checkoutCopy.deliveryReviewText, [
      method.name,
      deliveryMethodNote(method),
      method.feeWaived
        ? checkoutText(checkoutCopy.waivedShippingFeeText, {
            fee: currencyFmt(method.baseAmountMinor / (10 ** quote.decimalPlaces), quote),
          })
        : "",
    ]);
  }
  if (review.childElementCount > 0) parent.appendChild(review);
}

type CheckoutCartFreshnessResult = {
  valid: boolean;
  issues: CartValidationIssue[];
  /** A store app's rules that block the order; the cart says them in the app's words. */
  ruleErrors?: CartRuleError[];
  message: string;
};

function checkoutFreshnessMessage(
  issues: CartValidationIssue[],
): string {
  if (issues.length > 0) {
    return issues.length === 1
      ? checkoutCopy.oneCartItemChangedText
      : checkoutText(checkoutCopy.cartItemsChangedText, {
          count: issues.length,
        });
  }
  return checkoutCopy.cartAvailabilityReviewText;
}

function redirectToCartForRepair(result: CheckoutCartFreshnessResult): void {
  // Session storage, never the URL: the messages and lines are buyer content.
  writeCartRepairState({
    source: "checkout",
    message: result.message,
    issues: result.issues,
    ...(result.ruleErrors?.length ? { ruleErrors: result.ruleErrors } : {}),
  });
  paySubmit.move("redirect", { overlay: null });
  window.location.href = pagePath("/cart?checkoutIssues=1");
}

/**
 * A quote refused for the cart itself (a changed line, or a store app's rule)
 * is fixed on the cart page: true when the buyer is sent there.
 */
function redirectForCartRefusal(error: unknown): boolean {
  if (error instanceof TaxQuoteCartChangedError) {
    redirectToCartForRepair({
      valid: false,
      issues: error.issues,
      message: checkoutFreshnessMessage(error.issues),
    });
    return true;
  }
  if (error instanceof TaxQuoteCartRulesError) {
    redirectToCartForRepair({
      valid: false,
      issues: [],
      ruleErrors: error.ruleErrors,
      message: checkoutCopy.cartRulesBlockedText,
    });
    return true;
  }
  return false;
}

function readCheckoutAttemptId(data: Record<string, unknown>): string | undefined {
  const value = data.checkoutRequestId ?? data.checkoutId;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** `checkout_payment_submitted` (buyer-events.ts), once per checkout attempt and method: the quoted lines and total. */
function trackAddPaymentInfoForSelection(methodId: string): void {
  const method = methodId.trim();
  if (!checkoutData || !authoritativeTaxQuote || !method) return;
  const checkoutId = readCheckoutAttemptId(checkoutData) ?? null;
  if (!claimOnce(`AddPaymentInfo:${checkoutId ?? "unknown-checkout"}:${method}`)) return;
  const quote = authoritativeTaxQuote;
  const lines = quote.items.map((item) => ({
    merchandise: merchandise({ productId: item.productId, variantId: item.variantId, title: item.productName, price: item.unitPrice, currency: quote.currencyCode }),
    quantity: item.quantity,
  }));
  emitBuyerEvent("checkout_payment_submitted", {
    checkout: buyerCheckout(checkoutId, lines, { amountMinor: quote.totalMinor, currency: quote.currencyCode }),
    payment: { method },
  });
}

// ── Load checkout data ────────────────────────────────────────────────────────

function loadCheckoutData(): boolean {
  const fail = (message: string) => {
    clearCheckoutPresentation();
    showError(message);
    showReturnToCartAction();
    clearCheckoutTransferSession();
    return false;
  };

  let raw: string | null;
  let gwRaw: string | null;
  try {
    raw = sessionStorage.getItem("scalius_checkout_data");
    gwRaw = sessionStorage.getItem("scalius_checkout_gateways");
  } catch {
    return fail(checkoutCopy.checkoutDetailsUnreadableText);
  }

  if (!raw) {
    const placedOrderId = readLastPlacedOrderId();
    // A new cart after the order begins a new checkout, on the cart page.
    if (placedOrderId && Object.keys(syncCartFromStorage().items).length > 0) {
      window.location.replace(pagePath("/cart"));
      return false;
    }
    // Back or reload after the order, with nothing new in the cart: point to it instead of a dead end.
    if (placedOrderId) {
      clearCheckoutPresentation();
      showError(checkoutCopy.orderAlreadyPlacedText);
      const action = document.getElementById("checkoutRecoveryAction") as HTMLAnchorElement | null;
      if (action) {
        action.href = pagePath(`/order-success?${new URLSearchParams({ orderId: placedOrderId })}`);
        action.textContent = checkoutCopy.viewOrderText;
        action.hidden = false;
      }
      return false;
    }
    return fail(
      checkoutCopy.checkoutDetailsMissingText,
    );
  }

  try {
    checkoutData = JSON.parse(raw);
    const transferGateways = gwRaw ? JSON.parse(gwRaw) : storeMethods(checkoutConfig!);
    const freshGatewayMap = new Map(
      storeMethods(checkoutConfig!).map((gateway) => [gateway.id, gateway]),
    );
    gateways = Array.isArray(transferGateways)
      ? transferGateways
          .map((gateway) => {
            const id = typeof gateway?.id === "string" ? gateway.id : "";
            return freshGatewayMap.get(id);
          })
          .filter((gateway): gateway is CheckoutConfig["gateways"][number] => Boolean(gateway))
      : storeMethods(checkoutConfig!);
    if (gwRaw && gateways.length === 0) {
      sessionStorage.removeItem("scalius_checkout_gateways");
      gateways = storeMethods(checkoutConfig!);
    }
    return true;
  } catch {
    return fail(
      checkoutCopy.checkoutDetailsUnreadableText,
    );
  }
}

// ── Render order summary ──────────────────────────────────────────────────────

export function renderOrderSummaryDetails(
  shown: HTMLElement,
  data: Record<string, unknown>,
  quote: CheckoutTaxQuote,
): void {
  // The words the page carries now (an inline script sets them before any module runs).
  if (Object.keys(checkoutCopy).length === 0) readCheckoutLanguage();
  // An add-on row the buyer opened stays open as the summary is drawn again.
  const open = openAddOnKeys(shown);
  const details = document.createElement("div");
  appendOrderItems(details, quote, freeDeliveryCartKeys(data.cartItems));
  // The apps' add-ons as their own rows after the items' subtotal: together they are the quote's subtotal.
  const addOns = addOnRowsOver(quote.subtotalMinor, quote.addOns);
  // Each money row names itself (`data-summary-row`), as on every surface: the private pages' style targets read them.
  appendSummaryRow(details, checkoutCopy.subtotalText, currencyFmt(fromMinor(addOns.itemsSubtotalMinor, quote.decimalPlaces), quote)).dataset.summaryRow = "subtotal";
  for (const row of addOns.rows) {
    appendAddOnRow(details, row, currencyFmt(fromMinor(row.amountMinor, quote.decimalPlaces), quote), "payment", open.has(addOnRowKey(row)));
  }
  // Delivery savings show on the delivery line ("৳80 Free (CODE)"), never as a discount line.
  const deliveryDiscounts = quote.discounts.filter(({ shippingAmount }) => shippingAmount > 0);
  const deliveryCharged = Math.max(
    0,
    quote.shippingAmount - deliveryDiscounts.reduce((total, { shippingAmount }) => total + shippingAmount, 0),
  );
  // Nothing physical: no delivery line at all.
  if (quote.shippingMethod) {
    const deliveryFee = quote.shippingMethod.baseAmountMinor / 10 ** quote.decimalPlaces;
    const delivery = appendSummaryRow(
      details,
      // A pickup order has no shipping: the row names the pickup.
      quoteDeliveryMode(quote) === "pickup" ? checkoutCopy.deliveryModePickupText : checkoutCopy.shippingText,
      [
        deliveryCharged === 0 ? checkoutCopy.freeText : currencyFmt(deliveryCharged, quote),
        deliveryDiscounts.length > 0 ? ` (${deliveryDiscounts.map(({ code, title }) => code ?? title).join(", ")})` : "",
      ].join(""),
      undefined,
      deliveryCharged < deliveryFee ? currencyFmt(deliveryFee, quote) : undefined,
    );
    delivery.dataset.summaryRow = "delivery";
  }
  // One line per discount on the items, named as the buyer knows it (a store
  // app's discount too: it has no promotion, so its key is the app and position).
  quote.discounts.forEach((discount, position) => {
    if (discount.amount <= 0) return;
    const row = appendSummaryRow(
      details,
      formatDiscountLineLabel(checkoutCopy.discountText, discount),
      `-${currencyFmt(discount.amount, quote)}`,
      "flex justify-between gap-field text-primary",
    );
    row.dataset.discountLine = discountLineKey(discount, position);
    row.dataset.summaryRow = "discount";
  });
  // The store apps' charges (a cash fee, a gift box): what the total holds beside the goods and the delivery.
  for (const charge of quote.charges ?? []) {
    appendSummaryRow(details, charge.title, currencyFmt(fromMinor(charge.amountMinor, quote.decimalPlaces), quote)).dataset.summaryRow = "charge";
  }
  if (quote.taxMinor > 0) {
    appendSummaryRow(
      details,
      `${quote.displayLabel}${quote.pricesIncludeTax ? ` (${checkoutCopy.includedText})` : ""}`,
      currencyFmt(quote.taxAmount, quote),
    ).dataset.summaryRow = "tax";
  }
  const total = appendSummaryRow(
    details,
    checkoutCopy.totalText,
    currencyFmt(quote.totalAmount, quote),
    "flex justify-between font-semibold text-foreground pt-pair border-t border-border mt-pair mb-pair",
  );
  total.dataset.summaryRow = "total";
  (total.firstElementChild as HTMLElement).dataset.part = "summary-total-label";

  // Gift cards are payment, not a discount: they follow the total, then what is left.
  if (hasGiftCardTender(quote)) {
    for (const tender of quote.giftCardTenders ?? []) {
      appendSummaryRow(
        details,
        checkoutText(giftCopy.giftCardLineText, { card: giftCardChipLabel(tender.last4) }),
        `-${currencyFmt(tender.applied, quote)}`,
        "flex justify-between gap-field text-primary",
      ).dataset.summaryRow = "paid";
    }
    // What is left to pay ranks with the total (`due`): no theme draws it smaller than another row.
    appendSummaryRow(
      details,
      giftCopy.amountDueText,
      currencyFmt(quoteAmountDue(quote).amountDue, quote),
      "flex justify-between rounded-card border border-primary/20 bg-primary/10 p-pair font-semibold text-primary-ink",
    ).dataset.summaryRow = "due";
  } else {
    dueParts(quote, checkoutCopy).forEach(([label, amount], index) => {
      appendSummaryRow(details, label, currencyFmt(amount, quote), index === 0
        ? "flex justify-between gap-field rounded-card border border-primary/20 bg-primary/10 p-pair font-semibold text-primary-ink"
        : "flex justify-between gap-field border-x border-transparent px-pair text-foreground").dataset.summaryRow = "due";
    });
  }

  appendCheckoutReview(details, data, quote);
  redraw(shown, [...details.childNodes]);
}

/**
 * The summary of the page's quote. Before it arrives, the quote the cart
 * page showed draws it at once (`provisional`, marked busy); the page's own
 * quote then redraws it, and only that quote enables payment.
 */
function renderSummary(quote: CheckoutTaxQuote | null = authoritativeTaxQuote, provisional = false): void {
  if (!checkoutData || !quote) return;
  const section = document.getElementById("orderSummary");
  const details = document.getElementById("summaryDetails");
  if (!section || !details) return;

  renderOrderSummaryDetails(details, checkoutData, quote);

  const mobileTotal = document.getElementById("orderSummaryToggleTotal");
  if (mobileTotal) {
    // With gift cards the collapsed summary shows what is left to pay.
    mobileTotal.textContent = currencyFmt(quoteAmountDue(quote).amountDue, quote);
  }
  const mobileDue = document.getElementById("orderSummaryToggleDue");
  if (mobileDue) {
    const parts = dueParts(quote, checkoutCopy);
    document.getElementById("checkoutPageRoot")?.toggleAttribute("data-deposit", parts.length > 0);
    redraw(mobileDue, parts.map(([label, amount], index) => {
      const row = document.createElement("span");
      row.className = index === 0 ? "flex justify-between gap-field font-semibold" : "flex justify-between gap-field";
      appendTextElement(row, "span", "", label);
      appendTextElement(row, "span", "", currencyFmt(amount, quote));
      return row;
    }));
  }

  section.setAttribute("aria-busy", String(provisional));
  section.classList.remove("hidden");
}

function installOrderSummaryToggle(): void {
  const toggle = document.getElementById("orderSummaryToggle") as HTMLButtonElement | null;
  const panel = document.getElementById("summaryPanel");
  const chevron = document.getElementById("orderSummaryChevron");
  if (!toggle || !panel || toggle.dataset.bound === "true") return;
  toggle.dataset.bound = "true";
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", String(!expanded));
    panel.classList.toggle("hidden", expanded);
    chevron?.classList.toggle("rotate-180", !expanded);
  });
}

// ── Render payment method cards ───────────────────────────────────────────────

function eligibleCheckoutGateways(): CheckoutConfig["gateways"] {
  if (!authoritativeTaxQuote) return [];
  const quote = authoritativeTaxQuote;
  // The order costs nothing: it is placed, with no method to choose.
  if (quote.allowedPaymentMethods.includes(NO_PAYMENT_METHOD)) return [{ id: NO_PAYMENT_METHOD, flow: "cod", name: checkoutCopy.nothingToPayText }];
  // Gift cards cover everything: the only method is placing the order.
  if (hasGiftCardTender(quote) && quoteAmountDue(quote).amountDueMinor === 0) {
    return quote.allowedPaymentMethods.includes(GIFT_CARD_PAYMENT_METHOD)
      ? [{ id: GIFT_CARD_PAYMENT_METHOD, flow: "cod", name: giftCopy.paidWithGiftCardText }]
      : [];
  }
  // The quote names the methods that can pay this order in its own currency, in the store's order
  // (a store app may have moved or hidden some); the page only draws them.
  const byId = new Map(gateways.map((gateway) => [gateway.id, gateway]));
  return quote.allowedPaymentMethods.flatMap((id) => {
    const gateway = byId.get(id);
    return gateway && id !== GIFT_CARD_PAYMENT_METHOD ? [gateway] : [];
  });
}

/**
 * The name a store app gave a method on this quote, when it differs from the
 * store's own (the same name keeps the page's localized wording).
 */
function quotedPaymentMethodName(gateway: CheckoutConfig["gateways"][number]): string | null {
  const quoted = authoritativeTaxQuote?.paymentMethods?.find(({ id }) => id === gateway.id);
  if (!quoted) return null;
  const ownName = typeof gateway.name === "string" ? gateway.name.trim() : "";
  return quoted.name !== ownName ? quoted.name : null;
}

function paymentActionLabel(methodId: string): string {
  if (!checkoutConfig || !authoritativeTaxQuote) return checkoutCopy.continueText;
  // "Place order · ৳1,500", as the cart's button says it: what is owed after gift cards, paid at the door or by invoice.
  if (methodId === "cod" || isSettledAtCheckout(methodId) || isDeferredMethod(methodId)) {
    return `${checkoutCopy.placeOrderText} · ${currencyFmt(quoteAmountDue(authoritativeTaxQuote).amountDue, authoritativeTaxQuote)}`;
  }
  // What is charged is the amount due (after gift cards), never the full total; a deposit's button says so for every way of paying.
  const { due } = authoritativeTaxQuote;
  const amount = currencyFmt(due.now, authoritativeTaxQuote);
  if (due.type === "deposit") return checkoutText(checkoutCopy.payAmountNowText, { amount });
  return isHostedMethod(methodId)
    ? checkoutText(checkoutCopy.continueToProviderText, { provider: providerLabelFor(methodId) })
    : checkoutText(checkoutCopy.payAmountText, { amount });
}

/**
 * An app's wallet (bKash, …) opens the provider's own page: the buyer
 * is told they are leaving the store to pay, and, when the page is slow to
 * open on a phone network, that it is still on its way (so they don't pay
 * twice). Built-in gateways keep their own copy.
 */
function appRedirectOverlay(methodId: string) {
  const provider = { provider: providerLabelFor(methodId) };
  return {
    title: checkoutText(checkoutCopy.openingProviderTitle, provider),
    message: checkoutText(checkoutCopy.leavingToPayMessage, provider),
    slowMessage: checkoutText(checkoutCopy.redirectSlowMessage, provider),
  };
}

function hostedRedirectMessage(methodId: string): string | null {
  return isHostedMethod(methodId)
    ? checkoutText(checkoutCopy.providerRedirectText, { provider: providerLabelFor(methodId) })
    : null;
}

/** A method as this order's buyer reads it: localized, with an app's quoted name. */
function choicePresentation(gw: CheckoutConfig["gateways"][number]): GatewayPresentation {
  const known = getGatewayPresentation(gw.id, gw, checkoutCopy);
  const localized = gw.flow === "deferred" ? deferredPresentation(gw, known) : localizedGatewayPresentation(gw.id, known);
  const quotedName = quotedPaymentMethodName(gw);
  return quotedName ? { ...localized, buyerLabel: quotedName } : localized;
}

/**
 * The methods drawn into the page, in the theme's style (payment-choices.ts):
 * each as the buyer reads it (localized, with an app's quoted name), and what
 * choosing one does.
 */
function drawPaymentChoices(
  container: HTMLElement,
  shown: CheckoutConfig["gateways"],
  choose: (gateway: CheckoutConfig["gateways"][number]) => void,
): void {
  const stripeSection = document.getElementById("stripeSection");
  const singleMethod = shown.length === 1;
  // The arrow keys choose through the same function a click does, never a synthetic click:
  // the theme editor's frame takes clicks for selecting parts (its inspector), not a method.
  const byControl = new Map<HTMLElement, CheckoutConfig["gateways"][number]>();
  const chooseControl = (control: HTMLElement) => {
    const gateway = byControl.get(control);
    if (gateway) choose(gateway);
  };
  shown.forEach((gw, index) => {
    const presentation = choicePresentation(gw);
    const parts = buildPaymentChoice({
      id: gw.id,
      presentation,
      label: presentation.buyerLabel,
      single: singleMethod,
      first: index === 0,
    });
    if (parts.control instanceof HTMLButtonElement) {
      byControl.set(parts.control, gw);
      parts.control.addEventListener("click", () => choose(gw));
      parts.control.addEventListener("keydown", (event) => handlePaymentChoiceKeyDown(event, chooseControl));
    }
    if (gw.id === "stripe" && stripeSection) parts.details.appendChild(stripeSection);
    placePaymentChoice(container, parts);
  });
}

/**
 * What can pay for this order when no method this buyer has can: cash can't
 * pay for its keys, downloads and gift cards, so say what can
 * (`whatCanPayText`, the cart's words); otherwise (no such line, or a listed
 * gateway refuses this order, its amount limits) the neutral words.
 */
function whatCanPayHere(config: CheckoutConfig, quote: CheckoutTaxQuote): string {
  const closed = config.giftCardsLive === true ? null : storeCantTakePaymentText(storeMethods(config), pageBuyerSignedIn(), pageLanguage());
  if (closed) return closed;
  const refused = noMethodText(quote.noPaymentMethod, { currency: quote.currencyCode, amount: quote.due.now }, pageLanguage());
  if (refused) return refused;
  const names = cashUnpayableNames(quote.items, storeMethods(config));
  if (names.length === 0) return checkoutCopy.noPaymentMethodsText;
  return whatCanPayText(checkoutCopy, {
    items: formatList(names, numberLocale(pageLanguage() || "en", storeRegion())),
    gateways: storeMethods(config),
    signedIn: pageBuyerSignedIn(),
    giftCardsLive: config.giftCardsLive === true,
  }) ?? checkoutCopy.noPaymentMethodsText;
}

async function renderGateways(repricedAway = false): Promise<void> {
  if (!checkoutConfig || !checkoutData || !authoritativeTaxQuote) return;
  const container = document.getElementById("paymentMethods");
  if (!container) return;
  const restoreFocus = holdFocus(container);
  parkPaymentControls();
  clearPaymentChoices(container);
  hideReturnToCartAction();
  const eligibleGateways = eligibleCheckoutGateways();
  const singleMethod = eligibleGateways.length === 1;
  container.setAttribute("role", singleMethod ? "group" : "radiogroup");
  container.setAttribute(
    "aria-label",
    singleMethod ? checkoutCopy.paymentMethodText : checkoutCopy.paymentMethodsText,
  );

  if (checkoutConfig.unavailable || eligibleGateways.length === 0) {
    container.setAttribute("aria-busy", "false");
    showError(
      checkoutConfig.unavailable
        ? checkoutConfig.unavailableMessage || checkoutCopy.noPaymentMethodsText
        : whatCanPayHere(checkoutConfig, authoritativeTaxQuote),
    );
    showReturnToCartAction();
    setPayButton(checkoutCopy.checkoutUnavailableText, true);
    return;
  }

  // Only a press makes a method the buyer's own: one the page fell back to gives way again when theirs can be had.
  drawPaymentChoices(container, eligibleGateways, (gw) => {
    writeCheckoutPaymentSelection(gw.id);
    void selectMethod(gw.id, gw);
  });
  restoreFocus();

  container.setAttribute("aria-busy", "false");
  const restoredMethod = readCheckoutPaymentSelection();
  const initialGateway =
    // The buyer's own choice, else the merchant's first.
    eligibleGateways.find((gateway) => gateway.id === restoredMethod) ?? eligibleGateways[0];
  if (initialGateway) await selectMethod(initialGateway.id, initialGateway, repricedAway);
}

// ── Gateway selection ─────────────────────────────────────────────────────────

async function selectMethod(
  methodId: string,
  gw: CheckoutConfig["gateways"][number],
  /** The method chosen before this one could not pay its own price: this choice says so instead of moving on again. */
  repricedAway = false,
): Promise<void> {
  if (submitBusy(paySubmit.state.status)) return;
  if (methodId !== "stripe") samePageStripeRetry = null;
  const selectionId = ++selectionVersion;
  retrySelection = null;
  selectedMethod = null;
  applySelectedPaymentChoice(methodId);
  setPayButton(checkoutCopy.preparingPaymentText, true);
  hideError();
  const handler = handlerFor(methodId);
  const stripeSection = document.getElementById("stripeSection");
  const actionHost = document.getElementById("paymentActionHost");
  const details = paymentChoiceDetails(methodId);
  const testNotice = document.getElementById("testModeNotice");
  const redirectNote = document.getElementById("hostedRedirectNote");
  if (!handler || !details) {
    showError(checkoutCopy.paymentMethodUnavailableMessage);
    setPayButton(checkoutCopy.paymentMethodUnavailableText, true);
    return;
  }
  // Pay stands in its place at once, working, whatever this method still has to load; the last one's notes go.
  const keepsNote = document.getElementById("keepsMethodNote");
  redirectNote?.classList.add("hidden");
  keepsNote?.classList.add("hidden");
  stripeSection?.classList.add("hidden");
  if (actionHost) {
    if (actionHost.parentElement !== details) details.appendChild(actionHost);
    actionHost.classList.remove("hidden");
  }

  // Courier rates may charge differently for cash collection, and a store app
  // may price by the method (a cash fee, 5% off with bKash). Review that
  // quote before enabling the selected payment method.
  const courierCod = methodId === "cod" || (authoritativeTaxQuote?.due.onDeliveryMinor ?? 0) > 0;
  const courierMoves = Boolean(authoritativeTaxQuote?.shippingRateToken) && (checkoutData?.cod === true) !== courierCod;
  const methodMoves = authoritativeTaxQuote?.paymentMethodPrices === true && checkoutData?.quotedPaymentMethod !== methodId;
  if (checkoutData && (courierMoves || methodMoves)) {
    const pricedBy = {
      ...(courierMoves ? { cod: courierCod } : {}),
      ...(methodMoves ? { quotedPaymentMethod: methodId } : {}),
    };
    try {
      const quote = await fetchAuthoritativeTaxQuote({ ...checkoutData, ...pricedBy, ...(courierMoves ? { shippingRateToken: undefined } : {}) });
      if (selectionId !== selectionVersion) return;
      checkoutData = { ...checkoutData, ...pricedBy };
      adoptQuote(quote);
      renderSummary(quote);
      if (!quote.allowedPaymentMethods.includes(methodId)) {
        // At this price another method pays it (gift cards cover it all): the page offers those.
        if (methodMoves && !repricedAway) return void await renderGateways(true);
        showError(checkoutCopy.paymentMethodUnavailableMessage);
        setPayButton(checkoutCopy.paymentMethodUnavailableText, true);
        return;
      }
    } catch {
      if (selectionId !== selectionVersion) return;
      retrySelection = { methodId, gateway: gw };
      showError(checkoutCopy.taxVerificationFailedText);
      setPayButton(checkoutCopy.retryPaymentFormText, false);
      return;
    }
  }

  if (testNotice && testNotice.parentElement !== details) details.prepend(testNotice);
  testNotice?.classList.toggle(
    "hidden",
    methodId === "cod" || gw.flow === "deferred" || gw.testMode !== true,
  );
  const redirectMessage = hostedRedirectMessage(methodId);
  if (redirectNote) {
    redirectNote.textContent = redirectMessage ?? "";
    redirectNote.classList.toggle("hidden", !redirectMessage);
  }

  if (keepsNote) {
    const note = keepsMethodNote(authoritativeTaxQuote?.keepsPaymentMethod, { id: methodId, label: choicePresentation(gw).buyerLabel }, checkoutCopy);
    redraw(keepsNote, []);
    if (note) {
      appendTextElement(keepsNote, "p", "font-semibold", note.title);
      for (const terms of note.terms) appendTextElement(keepsNote, "p", "", terms);
      appendTextElement(keepsNote, "p", "text-muted-foreground", note.help);
    }
    keepsNote.classList.toggle("hidden", !note);
  }

  if (methodId === "stripe") stripeSection?.classList.remove("hidden");

  // Delegate to handler's onSelect if present
  if (handler?.onSelect) {
    try {
      // Pass publishable key via container dataset for Stripe
      const stripeContainer = document.getElementById("stripeSection");
      if (stripeContainer && gw.publishableKey) {
        stripeContainer.dataset.publishableKey = gw.publishableKey as string;
      }
      if (stripeContainer) stripeContainer.dataset.postalCode = displayString(checkoutData?.billingPostalCode) ?? displayString(checkoutData?.shippingPostalCode) ?? "";
      await handler.onSelect(stripeContainer || document.body, checkoutCopy);
      if (selectionId !== selectionVersion) return;
    } catch (err: unknown) {
      if (selectionId !== selectionVersion) return;
      showError(checkoutFailureText(err, checkoutCopy, "cardFormFailedText"));
      selectedMethod = null;
      retrySelection = { methodId, gateway: gw };
      setPayButton(checkoutCopy.retryPaymentFormText, false);
      return;
    }
  }

  if (selectionId !== selectionVersion) return;
  selectedMethod = methodId;
  applySelectedPaymentChoice(methodId);

  setPayButton(
    paymentActionLabel(methodId),
    handler.isReady ? !handler.isReady() : false,
  );
}

// ── Process payment ───────────────────────────────────────────────────────────

/** What the buyer agrees to with Pay, as the page says it: what is owed, the part taken now, and a method kept for later. */
function agreedTo(quote: CheckoutTaxQuote | null): string {
  return JSON.stringify(quote && [quoteAmountDue(quote).amountDueMinor, quote.due.nowMinor, quote.keepsPaymentMethod ?? null]);
}

/**
 * One press on Pay. An answer it took the focus from is priced first; the
 * press then goes on, unless that changed what the buyer agrees to, which they
 * see before they pay it.
 */
function pressPay(): void {
  const seen = agreedTo(authoritativeTaxQuote);
  const pay = () => {
    if (retrySelection) return void selectMethod(retrySelection.methodId, retrySelection.gateway);
    // Off after that re-pricing: its words say why (read from the button, which a card form switches on itself).
    if ((document.getElementById("payButton") as HTMLButtonElement | null)?.disabled) return;
    if (agreedTo(authoritativeTaxQuote) !== seen) return showError(checkoutCopy.totalChangedReviewText);
    void processPayment();
  };
  whenPressEnds(() => {
    if (repricing) void repricing.then(pay, pay);
    else pay();
  });
}

/** A Pay press: taken only when the machine declares it, and every way out of it is a move. */
async function processPayment(): Promise<void> {
  if (!paySubmit.move("press", { step: "start" })) return;
  const pressInitVersion = initVersion;
  try {
    await payForSelection(pressInitVersion);
  } catch (error: unknown) {
    // A check before the order threw or never answered (the order's own failures are said below): Pay comes back.
    if (pressInitVersion !== initVersion || !paySubmit.move("fail", { reason: "error" })) return;
    showError(checkoutCopy.genericErrorText);
    console.error("Checkout press failed:", error);
  }
}

async function payForSelection(pressInitVersion: number): Promise<void> {
  const stop = (reason: string) => void paySubmit.move("fail", { reason });
  // The quote's app fields draw once their renderer loads: their required answers are checked on them.
  if (buyerUiPending()) {
    paySubmit.move("step", { step: "buyer_ui" });
    await withinStepLimit(buyerUiDrawn());
    // The page started again meanwhile: this press is over.
    if (pressInitVersion !== initVersion) return;
  }
  if (
    !selectedMethod ||
    !checkoutData ||
    !checkoutConfig ||
    !authoritativeTaxQuote
  ) return stop("not_ready");

  for (const control of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-buyer-attribute]")) {
    if (!control.reportValidity()) return stop("attributes");
  }
  const processingMethod = selectedMethod;
  const existingRecovery = readHostedPaymentRecoverySession();
  const recoveryMatches = matchesCheckoutRecoverySession(
    existingRecovery,
    checkoutData.cartItems,
  );
  const stripeRetry =
    processingMethod === "stripe" &&
    recoveryMatches &&
    existingRecovery?.gateway === "stripe" &&
    samePageStripeRetry?.orderId === existingRecovery.orderId
      ? samePageStripeRetry
      : null;
  if (existingRecovery && !stripeRetry) {
    paySubmit.move("step", { step: "recovery" });
    // Recovered: the attempt's own move was made (conflict, expired, redirect) or the page started again.
    if (await recoverExistingCheckout(existingRecovery)) return;
  }
  if (giftCardBusy) return stop("gift_card_busy");
  // The store asks for the terms box beside Pay: an order goes only once it is ticked.
  const actionHost = document.getElementById("paymentActionHost");
  if (actionHost && !checkTermsAgreement(actionHost)) return stop("terms");
  const submittedCheckoutData: Record<string, unknown> = {
    ...checkoutData,
    attributes: readBuyerAttributes(),
    [TERMS_ACCEPTED_FIELD]: actionHost?.querySelector<HTMLInputElement>(`input[name="${TERMS_ACCEPTED_FIELD}"]`)?.checked === true,
  };
  const submitInitVersion = initVersion;
  hideError();
  // A press the page no longer holds (it started again) asks for no order.
  if (submitInitVersion !== pressInitVersion || !paySubmit.move("place", {
    overlay: processingMethod === "cod" || isSettledAtCheckout(processingMethod)
      ? {
          title: checkoutCopy.placingOrderTitle,
          message: checkoutCopy.placingOrderMessage,
        }
      : isAppGatewayId(processingMethod)
        ? appRedirectOverlay(processingMethod)
        : {
            title: checkoutCopy.openingSecurePaymentTitle,
            message: checkoutCopy.openingSecurePaymentMessage,
          },
  })) return;
  trackAddPaymentInfoForSelection(processingMethod);

  const handler = handlerFor(processingMethod);
  if (!handler) {
    paySubmit.move("fail", { reason: "unknown_method" });
    showError(checkoutCopy.unknownPaymentMethodText);
    setPayButton(checkoutCopy.paymentMethodUnavailableText, true);
    return;
  }

  try {
    const totalAmount = authoritativeTaxQuote.totalAmount;
    const paymentRequest = stripeRetry?.paymentRequest ?? paymentRequestFor(authoritativeTaxQuote);
    const giftCardsPaidPart = hasGiftCardTender(authoritativeTaxQuote);

    const ctx: PaymentContext = {
      checkoutData: submittedCheckoutData,
      config: checkoutConfig!,
      copy: checkoutCopy,
      orderId: stripeRetry?.orderId ?? "",
      totalAmount,
      advanceAmount: authoritativeTaxQuote.due.now,
      paymentType: paymentRequest.paymentType,
      depositAmount: paymentRequest.depositAmount,
      replaceExistingAttempt: stripeRetry ? false : undefined,
      currency: authoritativeTaxQuote.currencyCode,
      onOrderCreated: (orderId, gateway) => {
        if (submitInitVersion !== initVersion) return;
        if (typeof submittedCheckoutData.cartItems === "string") rememberSubmittedCart(submittedCheckoutData.cartItems);
        // The order holds the cards now; their handles are spent.
        if (giftCardsPaidPart) forgetAppliedGiftCards();
        if (gateway === "stripe") samePageStripeRetry = { orderId, paymentRequest };
        writeHostedPaymentRecoverySession(
          checkoutRecoveryHref(orderId, gateway),
          submittedCheckoutData,
          gateway,
        );
      },
    };

    // Each provider request has its own bounded network deadline. Do not race
    // the complete flow against a UI-only timer: an abandoned promise can
    // still create an order after the controls have been re-enabled.
    const result = await handler.processPayment(ctx);
    if (submitInitVersion !== initVersion) return;

    if (result.success && result.redirectUrl) {
      const redirectUrl = normalizeCheckoutRedirectUrl(
        result.redirectUrl,
        window.location.origin,
      );
      if (!redirectUrl) {
        throw new CheckoutCopyError("unsafeRedirectText");
      }
      writeHostedPaymentRecoverySession(
        result.hostedPaymentRecoveryUrl ?? redirectUrl,
        submittedCheckoutData,
        processingMethod,
      );
      // An order placed here (cash, gift cards, an invoice): its lines leave the
      // cart now, so back or reload never shows the cart just ordered (buyer QA m9).
      // A gateway's page still has the payment to take: the receipt settles that cart.
      const target = new URL(redirectUrl, window.location.origin);
      if (logicalPathname(target.pathname) === "/order-success" && !target.searchParams.has("payment") && typeof submittedCheckoutData.cartItems === "string") {
        try {
          removeOrderedLines(JSON.parse(submittedCheckoutData.cartItems) as Record<string, { variantId?: unknown; quantity?: unknown }>);
        } catch {
          // A malformed snapshot leaves the cart to the receipt.
        }
      }
      paySubmit.move("redirect");
      window.location.replace(redirectUrl);
      return;
    }

    if (!result.success) {
      if (result.errorCode === "checkout_attempt_expired") {
        endExpiredCheckout();
        return;
      }
      if (result.errorCode === "checkout_attempt_conflict") {
        // Do not associate the changed cart with the old order or overwrite its
        // submitted snapshot. The receipt requires its own cookie or account.
        const href = checkoutAttemptRecoveryHref(result.details);
        if (href) {
          const reference = result.details as { paymentMethod?: string | null };
          writeHostedPaymentRecoverySession(href, {
            checkoutId: submittedCheckoutData.checkoutRequestId ?? submittedCheckoutData.checkoutId,
          }, reference.paymentMethod ?? processingMethod);
        }
        showExistingCheckout(href);
        return;
      }
      if (result.cartIssues && result.cartIssues.length > 0) {
        redirectToCartForRepair({
          valid: false,
          issues: result.cartIssues,
          message: result.error || checkoutFreshnessMessage(result.cartIssues),
        });
        return;
      }
      if (result.refusal?.reason === "cart_rules") {
        redirectToCartForRepair({
          valid: false,
          issues: [],
          ruleErrors: result.refusal.ruleErrors,
          message: checkoutCopy.cartRulesBlockedText,
        });
        return;
      }
      // A store app hid this method for the order (the current quote lists the
      // methods left, and the page selects one of them), or the total moved:
      // the page prices the order again before the buyer may press.
      const repriced = result.refusal?.reason === "payment_method_unavailable"
        ? checkoutCopy.paymentMethodUnavailableMessage
        : result.errorCode === "storefront_checkout_quote_conflict"
          ? checkoutCopy.totalChangedReviewText
          : null;
      if (repriced) {
        paySubmit.move("reprice", { step: "reprice" });
        let refreshed: Awaited<ReturnType<typeof fetchQuoteForCheckout>>;
        try {
          refreshed = await fetchQuoteForCheckout();
        } catch (error) {
          if (redirectForCartRefusal(error)) return;
          showReturnToCartAction();
          throw new CheckoutBuyerMessage(quoteFailureText(error));
        }
        adoptQuote(refreshed.quote);
        showGiftCardMessage(refreshed.notice);
        renderSummary();
        paySubmit.move("fail", { reason: "repriced" });
        await renderGateways();
        showError(repriced);
        return;
      }
      if (result.errorCode === "gift_card_changed") {
        // A card's balance, status or expiry moved since the quote: price it again.
        paySubmit.move("fail", { reason: "gift_card_changed" });
        const requoted = await requoteForGiftCards();
        if (submitInitVersion !== initVersion) return;
        // Priced or not, the methods and the cards can be chosen again (a failed price leaves Pay saying why).
        setPaymentControlsDisabled(!checkoutData);
        setGiftCardControlsDisabled(!checkoutData);
        if (requoted) showError(giftCopy.giftCardChangedText);
        return;
      }
      // The form is wrong, or another tab moved this checkout on: the cart is where it goes on.
      if (result.errorCode === "validation_error" || result.status === 409) showReturnToCartAction();
      throw new CheckoutBuyerMessage(getPaymentResultErrorMessage(result));
    }
  } catch (err: unknown) {
    if (submitInitVersion !== initVersion) return;
    paySubmit.move("fail", { reason: "payment" });
    showError(checkoutFailureText(err, checkoutCopy, "genericErrorText"));
    setPayButton(
      paymentActionLabel(processingMethod),
      handler.isReady ? !handler.isReady() : false,
    );
  }
}

// ── Gift cards (tender) ───────────────────────────────────────────────────────
//
// The code goes to the same-origin proxy once (POST body); from then on the
// page holds only the apply handle, in sessionStorage. Every quote and the
// order carry the handles; the quote says what each card pays.

/** The applied handles ride along with every quote and the order. */
function syncGiftCardsIntoCheckoutData(): void {
  if (!checkoutData) return;
  const next: Record<string, unknown> = { ...checkoutData };
  const { giftCards } = giftCardRequestFields(appliedGiftCards);
  if (giftCards) next.giftCards = giftCards;
  else {
    delete next.giftCards;
    delete next.expectedAmountDueMinor;
  }
  checkoutData = next;
}

function forgetAppliedGiftCards(): void {
  appliedGiftCards = [];
  clearStoredGiftCards();
  syncGiftCardsIntoCheckoutData();
}

function setGiftCardControlsDisabled(disabled: boolean): void {
  const busy = disabled || giftCardBusy || submitBusy(paySubmit.state.status);
  const input = document.getElementById("giftCardCode") as HTMLInputElement | null;
  const button = document.getElementById("giftCardApply") as HTMLButtonElement | null;
  if (input) input.disabled = busy;
  if (button) button.disabled = busy;
  document
    .querySelectorAll<HTMLButtonElement>("[data-gift-card-remove]")
    .forEach((remove) => {
      remove.disabled = busy;
    });
}

function showGiftCardMessage(text: string | null, tone: "error" | "status" = "error"): void {
  const message = document.getElementById("giftCardMessage");
  if (!message) return;
  message.textContent = text ?? "";
  message.classList.toggle("hidden", !text);
  message.classList.toggle("text-destructive", tone === "error");
  message.classList.toggle("text-muted-foreground", tone === "status");
}

function renderGiftCardChips(): void {
  const list = document.getElementById("giftCardChips");
  if (!list) return;
  const quote = authoritativeTaxQuote;
  const tenders = new Map((quote?.giftCardTenders ?? []).map((tender) => [tender.handle, tender]));
  redraw(list, appliedGiftCards.map((card) => {
    const chip = document.createElement("li");
    chip.dataset.itemKey = card.handle;
    chip.className =
      "inline-flex min-h-9 items-center gap-tie rounded-full border border-border bg-muted/50 py-0.5 ps-inside pe-0.5 text-sm";
    const label = giftCardChipLabel(card.last4);
    const tender = tenders.get(card.handle);
    appendTextElement(
      chip,
      "span",
      "font-normal tabular-nums text-foreground",
      tender && quote ? `${label} −${currencyFmt(tender.applied, quote)}` : label,
    );
    const remove = document.createElement("button");
    remove.type = "button";
    remove.dataset.giftCardRemove = "true";
    remove.className =
      "inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
    remove.setAttribute(
      "aria-label",
      checkoutText(giftCopy.giftCardRemoveText, { card: label }),
    );
    remove.textContent = "×";
    remove.addEventListener("click", () => void removeGiftCard(card.handle));
    chip.appendChild(remove);
    return chip;
  }));
  setGiftCardControlsDisabled(false);
}

/** One quote with the current handles. */
function quoteWithGiftCards(): Promise<CheckoutTaxQuote> {
  syncGiftCardsIntoCheckoutData();
  checkoutData!.attributes = readBuyerAttributes();
  return fetchAuthoritativeTaxQuote(checkoutData!);
}

/**
 * The authoritative quote for the page. A card the quote refused leaves the
 * list and the page quotes once more without it, so the fingerprint the order
 * carries matches the handles it sends. When gift cards cannot be priced at
 * all, checkout goes on without them rather than dead-ending.
 */
async function fetchQuoteForCheckout(): Promise<{ quote: CheckoutTaxQuote; notice: string | null }> {
  let quote: CheckoutTaxQuote;
  try {
    quote = await quoteWithGiftCards();
  } catch (error) {
    if (appliedGiftCards.length === 0 || !(error instanceof TaxQuoteUnavailableError)) throw error;
    forgetAppliedGiftCards();
    return { quote: await quoteWithGiftCards(), notice: giftCopy.giftCardUnavailableText };
  }
  const refusal = giftCardQuoteRefusal(appliedGiftCards, quote.giftCardIssues, giftCopy);
  if (refusal.dropped.length > 0) {
    appliedGiftCards = refusal.remaining;
    writeStoredGiftCards(appliedGiftCards);
    quote = await quoteWithGiftCards();
  }
  return { quote, notice: refusal.message };
}

/** Makes a quote the page's truth: the order carries its fingerprint and amount due. */
function adoptQuote(quote: CheckoutTaxQuote): void {
  authoritativeTaxQuote = quote;
  void renderBuyerUiWhenNeeded(quote.buyerUi, { onChange: async () => {
    if (!checkoutData || submitBusy(paySubmit.state.status)) return;
    hydrateCartFromStorage();
    const cart = cartStore.get();
    checkoutData = {
      ...checkoutData,
      ...(Object.keys(cart.items).length > 0 ? {
        cartItems: JSON.stringify(cart.items), discountCodes: cart.discountCodes,
      } : {}),
      attributes: readBuyerAttributes(),
    };
    const asked = repricing = requoteForGiftCards();
    await asked.finally(() => { if (repricing === asked) repricing = null; });
  } });
  const next: Record<string, unknown> = {
    ...checkoutData!,
    expectedQuoteFingerprint: quote.quoteFingerprint,
    // The context revision this quote priced: the order is placed at it, or refused.
    expectedRevision: quote.contextRevision,
    shippingRateToken: quote.shippingRateToken ?? null,
  };
  if (appliedGiftCards.length > 0) next.expectedAmountDueMinor = quoteAmountDue(quote).amountDueMinor;
  else delete next.expectedAmountDueMinor;
  checkoutData = next;
  document.getElementById("giftCardSection")?.classList.remove("hidden");
  renderGiftCardChips();
}

let requoteSequence = 0;
/** The re-pricing an app field's new answer began: a press on Pay waits for it (`pressPay`). */
let repricing: Promise<unknown> | null = null;

/** Prices the order again after the cards or app fields changed. */
async function requoteForGiftCards(): Promise<boolean> {
  if (!checkoutData) return false;
  const currentInitVersion = initVersion;
  const sequence = ++requoteSequence;
  setPaymentControlsDisabled(true);
  setPayButton(checkoutCopy.preparingPaymentText, true);
  let result: Awaited<ReturnType<typeof fetchQuoteForCheckout>>;
  try {
    result = await fetchQuoteForCheckout();
  } catch (error) {
    if (currentInitVersion !== initVersion || sequence !== requoteSequence) return false;
    if (redirectForCartRefusal(error)) return false;
    showReturnToCartAction();
    showError(quoteFailureText(error));
    setPayButton(checkoutCopy.totalUnavailableText, true);
    renderGiftCardChips();
    return false;
  }
  if (currentInitVersion !== initVersion || sequence !== requoteSequence) return false;
  adoptQuote(result.quote);
  showGiftCardMessage(result.notice);
  renderSummary();
  await renderGateways();
  return true;
}

async function removeGiftCard(handle: string): Promise<void> {
  if (giftCardBusy || submitBusy(paySubmit.state.status)) return;
  const removed = appliedGiftCards.find((card) => card.handle === handle);
  if (!removed) return;
  giftCardBusy = true;
  setGiftCardControlsDisabled(true);
  appliedGiftCards = removeStoredGiftCards(appliedGiftCards, [handle]);
  try {
    hideError();
    const requoted = await requoteForGiftCards();
    if (requoted) {
      showGiftCardMessage(
        checkoutText(giftCopy.giftCardRemovedText, { card: giftCardChipLabel(removed.last4) }),
        "status",
      );
    }
  } finally {
    giftCardBusy = false;
    setGiftCardControlsDisabled(false);
    document.getElementById("giftCardCode")?.focus();
  }
}

async function applyGiftCardFromForm(event?: SubmitEvent): Promise<void> {
  // The code never becomes a navigation: the form's own POST is the no-script path.
  event?.preventDefault();
  if (giftCardBusy || submitBusy(paySubmit.state.status)) return;
  const input = document.getElementById("giftCardCode") as HTMLInputElement | null;
  const button = document.getElementById("giftCardApply") as HTMLButtonElement | null;
  if (!checkoutData || !authoritativeTaxQuote) {
    // Pressed while the total is still loading: applied as soon as it is
    // ready (`applyQueuedGiftCard`), never dropped (buyer QA M4).
    giftCardApplyQueued = true;
    if (button) button.textContent = giftCopy.giftCardApplyingText;
    return;
  }
  if (!input) return;
  if (appliedGiftCards.length >= MAX_GIFT_CARDS_PER_ORDER) {
    showGiftCardMessage(giftCopy.giftCardLimitText);
    return;
  }

  giftCardBusy = true;
  setGiftCardControlsDisabled(true);
  if (button) button.textContent = giftCopy.giftCardApplyingText;
  showGiftCardMessage(null);
  try {
    const outcome = await requestGiftCardApply(input.value);
    if (!outcome.ok) {
      showGiftCardMessage(giftCardApplyFailureText(outcome, giftCopy));
      input.setAttribute("aria-invalid", "true");
      return;
    }
    input.value = "";
    input.removeAttribute("aria-invalid");
    const added = addStoredGiftCard(appliedGiftCards, outcome.card);
    if (!added.ok) {
      showGiftCardMessage(giftCopy.giftCardLimitText);
      return;
    }
    appliedGiftCards = added.cards;
    hideError();
    const requoted = await requoteForGiftCards();
    if (requoted && appliedGiftCards.some(({ handle }) => handle === outcome.card.handle)) {
      showGiftCardMessage(
        checkoutText(giftCopy.giftCardAppliedText, { card: giftCardChipLabel(outcome.card.last4) }),
        "status",
      );
    }
  } finally {
    giftCardBusy = false;
    if (button) button.textContent = giftCopy.giftCardApplyText;
    setGiftCardControlsDisabled(false);
  }
}

function installGiftCardForm(): void {
  const form = document.getElementById("giftCardForm") as HTMLFormElement | null;
  if (!form || form.dataset.bound === "true") return;
  form.dataset.bound = "true";
  form.addEventListener("submit", (event) => void applyGiftCardFromForm(event as SubmitEvent));
}

/** Apply pressed before the total was ready (or before this script loaded): apply it now. */
function applyQueuedGiftCard(ready: boolean): void {
  const form = document.getElementById("giftCardForm") as HTMLFormElement | null;
  const queued = giftCardApplyQueued || form?.dataset.pending === "true";
  giftCardApplyQueued = false;
  if (form) delete form.dataset.pending;
  if (!queued) return;
  if (ready) {
    void applyGiftCardFromForm();
    return;
  }
  // No total to apply it to: the page says why; the code stays in the field.
  const button = document.getElementById("giftCardApply");
  if (button) button.textContent = giftCopy.giftCardApplyText;
}

// ── Init ──────────────────────────────────────────────────────────────────────

export async function initCheckoutPage(): Promise<void> {
  const currentInitVersion = ++initVersion;
  selectedMethod = null;
  checkoutData = null;
  gateways = [];
  authoritativeTaxQuote = null;
  payReadiness = null;
  paySubmit.move("reset");
  retrySelection = null;
  samePageStripeRetry = null;
  selectionVersion += 1;
  checkoutConfig = (window as unknown as Record<string, CheckoutConfig>).__CHECKOUT_CONFIG__;
  readCheckoutLanguage();
  appliedGiftCards = readStoredGiftCards();
  giftCardBusy = false;
  if (!checkoutConfig) return;

  hideReturnToCartAction();
  installOrderSummaryToggle();
  installGiftCardForm();

  if (!loadCheckoutData()) return;

  const existingRecovery = readHostedPaymentRecoverySession();
  if (existingRecovery && await recoverExistingCheckout(existingRecovery)) return;
  // The summary the buyer just reviewed, at once; the page's quote follows.
  const reviewed = readReviewedCheckoutQuote(checkoutData!.expectedQuoteFingerprint);
  renderSummary(reviewed, true);

  let adopted: CheckoutTaxQuote | null = null;
  try {
    const { quote, notice } = await fetchQuoteForCheckout();
    if (currentInitVersion !== initVersion) return;
    adoptQuote(quote);
    adopted = quote;
    showGiftCardMessage(notice);
  } catch (error) {
    if (redirectForCartRefusal(error)) return;
    applyQueuedGiftCard(false);
    clearCheckoutPresentation();
    showReturnToCartAction();
    showError(quoteFailureText(error));
    setPayButton(checkoutCopy.totalUnavailableText, true);
    return;
  }

  renderSummary();
  await renderGateways();
  if (currentInitVersion !== initVersion) return;
  // The cart page's total moved on the way here: the buyer pays only after seeing the new one.
  if (reviewed && adopted && reviewed.totalMinor !== adopted.totalMinor) {
    showError(checkoutCopy.totalChangedReviewText);
  }
  applyQueuedGiftCard(true);

  const payBtn = document.getElementById("payButton");
  if (payBtn && payBtn.dataset.checkoutBound !== "true") {
    payBtn.dataset.checkoutBound = "true";
    payBtn.addEventListener("click", pressPay);
    keepPress(payBtn, pressPay);
  }
}

/** The checkout words the page carries, completed by the server (lib/api/settings.ts). */
function pageCheckoutCopy(): CheckoutLanguageData {
  const carried = typeof window === "undefined"
    ? undefined
    : (window.__CHECKOUT_LANGUAGE__ as { languageData?: CheckoutLanguageData } | undefined)?.languageData;
  return { ...(carried ?? {}) } as CheckoutLanguageData;
}

/** The page's checkout words from the language the page carries (English where it has none). */
function readCheckoutLanguage(): void {
  const activeLanguage = window.__CHECKOUT_LANGUAGE__ as
    | { languageData?: Partial<CheckoutLanguageData> }
    | undefined;
  checkoutCopy = pageCheckoutCopy();
  giftCopy = giftCardCheckoutCopy(activeLanguage?.languageData);
}

/**
 * The theme editor's sample checkout (`/theme-preview/sample/checkout`): a
 * fixed sample order's summary and the payment methods, drawn by this page's
 * own code in the theme's layout. It reads no buyer's session, quote, cart or
 * storage and writes none; it opens no payment: choosing a method marks it
 * and shows its (disabled) Pay button where the buyer would find it.
 */
export function renderCheckoutSample(sample: {
  config: CheckoutConfig;
  data: Record<string, unknown>;
  quote: CheckoutTaxQuote;
}): void {
  readCheckoutLanguage();
  checkoutConfig = sample.config;
  checkoutData = sample.data;
  authoritativeTaxQuote = sample.quote;
  installOrderSummaryToggle();
  renderSummary(sample.quote);
  const container = document.getElementById("paymentMethods");
  if (!container) return;
  clearPaymentChoices(container);
  const shown = sample.config.gateways;
  container.setAttribute("role", shown.length === 1 ? "group" : "radiogroup");
  container.setAttribute("aria-label", shown.length === 1 ? checkoutCopy.paymentMethodText : checkoutCopy.paymentMethodsText);
  const choose = (gw: CheckoutConfig["gateways"][number]) => {
    applySelectedPaymentChoice(gw.id);
    const details = paymentChoiceDetails(gw.id);
    const actionHost = document.getElementById("paymentActionHost");
    if (details && actionHost) {
      details.appendChild(actionHost);
      actionHost.classList.remove("hidden");
    }
    const redirectNote = document.getElementById("hostedRedirectNote");
    const redirectMessage = hostedRedirectMessage(gw.id);
    if (redirectNote) {
      redirectNote.textContent = redirectMessage ?? "";
      redirectNote.classList.toggle("hidden", !redirectMessage);
    }
    setPayButton(paymentActionLabel(gw.id), true);
  };
  drawPaymentChoices(container, shown, choose);
  container.setAttribute("aria-busy", "false");
  const first = shown[0];
  if (first) choose(first);
}

/** The payment step's page script: start now (or once parsed), and again when restored from history. */
export function startCheckoutPage(): void {
  const start = () => void initCheckoutPage();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
  onHistoryRestore(resumeCheckoutPageFromHistory);
}

export async function resumeCheckoutPageFromHistory(): Promise<void> {
  paySubmit.move("reset");
  retrySelection = null;
  selectionVersion += 1;
  resetStripePaymentElement();
  await initCheckoutPage();
}
