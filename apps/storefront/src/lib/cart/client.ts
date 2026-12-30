import { readLastPlacedOrderId } from "../checkout/submitted-cart";
import { cartCallAttributes, installCartCalls } from "./cart-calls";
import { checkoutText, pageOrderNumber } from "@/lib/checkout-text";
import { holdFocus, redraw, redrawHtml } from "@/lib/redraw";
import { buyerApiErrorTextNow, loadBuyerApiErrors } from "../buyer-api-error-text-later";
import { readBuyerAttributes } from "@/lib/buyer-ui/state";
import { buyerUiDrawn, prepareBuyerUi, renderBuyerUiWhenNeeded } from "@/lib/buyer-ui/lazy";
import { FIRST_REVEAL_WAIT_MS, cartHasAppBlocks, keepReservedBlockHeights, reserveKnownBlockHeights, settleBlockHeights } from "./reveal";
import { storefrontUiSlotsOn } from "@scalius/shared/plugins/storefront-protocol";
import { buyerUiLocaleHeaders } from "@/lib/buyer-ui/locale";
import { emitBuyerEvent } from "@/lib/buyer-events/bus";
import { buyerCheckout, buyerMoney, cartLines, eventText } from "@/lib/buyer-events/lines";
import type { BuyerMoney } from "@scalius/shared/plugins/buyer-events";
// src/lib/cart/client.ts
import { billingQuoteFields } from "@/lib/checkout/billing-address";
import {
  cartStore,
  hydrateCartFromStorage,
  syncCartFromStorage,
  addToCart,
  startBuyNow,
  addDiscountCode,
  removeCartItemByKey,
  removeDiscountCode,
  updateCartItemByKey,
  getEffectiveCartShippingFee,
  cartShippedSubtotal,
  cartLinePropertyInputs,
  cartLineCheckPrice,
  type CartItem,
  type VariantCartItem,
  cartFollowsAnotherTab,
  cartPricedFor,
  repriceCartForMarket,
} from "@/store/cart";
import { readCheckoutDeliveryMode } from "../checkout/delivery-mode";
import { writeCartLineEdit } from "./line-edit";
import { purchaseOptionsField } from "./purchase-option";
import { cartLineInputsId } from "./line-properties-view";
import { cartEstimate, cartHasMixedFulfilment, cartLineDiscountsOf, cartLineEntries, cartLineIssues, cartLineView, cartPreviewLines, estimableCartLines, type CartLineView } from "./line-view";
import { cartLineHtml, cartLinePending } from "./line-html";
import { binAnswers, binAppeared } from "./stepper";
import { REMOVED_STANDS_MS, closeRemovedLine, linePlace, withRemovedLines, type RemovedLine } from "./removed-lines";
import { undoCartChange } from "./undo";
import { loadLazyScript } from "@/scripts/lazy-script";
import { cartLineInputFacts, NO_LINE_INPUTS, undecidedLineInputs, type CartLineInputFacts } from "./line-inputs";
import type {
  CartRuleError,
  CartValidationIssue,
  CartValidationResult,
} from "@/lib/api/orders";
import type { CheckoutLanguageData } from "@/lib/api/types";
import {
  readCartCheckDiscount,
  saveAbandonedCheckoutFromBrowser as saveAbandonedCheckout,
  type DiscountPreview,
} from "./browser-api";
import { cartCurrencyCode, chosenCartDelivery, formatMoney, getDecimalPlaces } from "./money";
import { fromMinor, toMinor } from "@scalius/shared/money";
import type { SavedCart } from "@scalius/shared/saved-cart";
import { addOnRowsOver, readAddOnRows, type AddOnTotalRow, type AddOnTotals } from "@scalius/shared/add-on-totals";
import type { AddOnRowsShown } from "@/lib/add-on-row";

import { numberLocale } from "@scalius/shared/locale-format";
import { formatList } from "@scalius/shared/locale-words";
import { cartLineCopy } from "@/lib/cart-line-copy";
import { longAnswerWords } from "@/lib/long-answer";
import { readNoPaymentMethod, type NoMethodFacts } from "@/lib/checkout/no-payment-method";
import { cashUnpayableNames, pageBuyerSignedIn, type PayableGateway } from "@/lib/checkout/what-can-pay";
import { pageLanguage, storeRegion } from "@/lib/store-time-zone";
import { nanoid } from "nanoid";
import { applyCheckoutButtonState, storeNotDeliveringMessage } from "./checkout-button-state";
import {
  readAndClearCartRepairState,
  readAndClearInlineCartRepairState,
} from "./repair-state";
import { reconcileValidatedCartSnapshot } from "./validation-reconciliation";
import type { BulkCartRepairAction } from "./bulk-repair-actions";
import { resolveCartKeyForValidatedLine } from "./cart-key-resolution";
import {
  cartLineRuleErrorsId,
  groupCartRuleErrors,
  mergeCartRuleErrors,
  parseCartRuleErrors,
} from "./rule-errors";
import {
  clearCheckoutAttemptSession,
  ensureCheckoutId,
  readCheckoutId,
  clearHostedPaymentRecoverySession,
  readHostedPaymentRecoverySession,
  type HostedPaymentRecoverySession,
  writeReviewedCheckoutQuote,
} from "../checkout/session-state";
import { inspectCheckoutRecovery } from "../checkout/recovery-status";
import type { DeliveryLocationLevel, ItemsDeliveryRefusal } from "../checkout/tax-quote-error-contract";
import type { LocationSelection } from "../checkout/location-select";
import { onTextEdit } from "@/lib/text-edits";

/**
 * The quote's request and answer reading (checkout/tax-quote-client.ts) load beside the page, not before it: the
 * first quote is the first thing that needs them, and `initCartFunctionality` starts the download at once.
 */
let taxQuoteClient: Promise<typeof import("./quoted-cart")> | null = null;
let quotedCart: typeof import("./quoted-cart") | null = null;
function loadTaxQuoteClient(): Promise<typeof import("./quoted-cart")> {
  taxQuoteClient ??= import("./quoted-cart").then((module) => (quotedCart = module));
  taxQuoteClient.catch(() => {
    // A failed download is tried again with the next quote.
    taxQuoteClient = null;
  });
  return taxQuoteClient;
}

/**
 * The merchant removed the city, thana or area the buyer chose: the checkout
 * page clears that choice and asks again at the field (one message, never the
 * connection copy).
 */
function rejectDeliveryLocation(field: DeliveryLocationLevel): void {
  window.dispatchEvent(new CustomEvent("delivery-location-unavailable", { detail: { field } }));
}

/**
 * The checkout refused the chosen delivery option: the options drop it and
 * choose again, from the options still offered when a store app hid it.
 * `forItems`: these items can't take it (a weight or value limit), so it
 * comes back when the cart changes.
 * `refused` is the option the answer is about: once the buyer chose another (or another country), it says nothing.
 */
function rejectDeliveryRate(refused: unknown, shippingRates: QuotedShippingRate[] | null, forItems: ItemsDeliveryRefusal | null = null): void {
  if (refused !== undefined && window.lastShippingEventDetail?.id !== refused) return;
  window.dispatchEvent(new CustomEvent("delivery-rate-rejected", { detail: { shippingRates, forItems } }));
}
import { hasPendingShippingRate, type ShippingMethodDetail } from "../checkout/shipping-methods";
import type {
  CheckoutDiscountFacts,
  CheckoutDiscountOffer,
  CheckoutTaxQuote,
  QuotedShippingRate,
} from "../checkout/tax-quote-contract";
import {
  cartItemVariantLabel as optionVariantLabel,
  cartLineName,
} from "./item-options";
import { fetchWithTransientRetry } from "@/lib/transient-fetch";
import { CART_VALIDATION_TIMEOUT_MS, QUOTE_RETRY_DELAYS_MS } from "../checkout/check-budgets";
import { currentPresence } from "@/lib/presence-url";
import { escapeHtml } from "@scalius/shared/html-escape";

/**
 * Escape HTML entities in user-supplied strings to prevent XSS when
 * interpolating into innerHTML templates.
 */
// Pixel mappers load on first use, off the checkout's critical path.

// cart.astro always serializes the fully resolved active checkout language
// (English fallback included) before this module runs.
const pageCheckoutLanguage = () =>
  window.__CHECKOUT_LANGUAGE__ as CheckoutLanguageData;
const activeCheckoutCopy = () => pageCheckoutLanguage().languageData;
let hasTrackedInitiateCheckout = false;
let cartValidationIssues: Record<string, CartValidationIssue[]> = {};
/**
 * Store app rules that block the order, from the latest availability check
 * and from the latest quote (which knows the address, codes and phone). A
 * later answer without rules clears its own list.
 */
let validationRuleErrors: CartRuleError[] = [];
let quoteRuleErrors: CartRuleError[] = [];
/** The line rules the painted lines show, so a rule answer repaints only on change. */
let paintedLineRuleErrors = "{}";
let cartValidationGlobalError = "";
let cartValidationSummaryMessage = "";
let cartQuantityLimits: Record<string, number | null> = {};
let preserveCartValidationSummaryOnce = false;
/** The check in flight; a newer cart change cancels it. */
let cartValidationAbort: AbortController | null = null;
let cartValidationTimer: ReturnType<typeof setTimeout> | null = null;
let cartValidationSequence = 0;
let isApplyingCartSnapshot = false;
let cartTaxQuoteSequence = 0;
/** The latest quote answered or is on its way: a cart check that changes nothing it priced leaves it alone. */
let quoteStands = false;
/** The lines the latest cart check accepted (`pricedLines`); null: none yet, or it refused them. */
let checkedLines: string | null = null;
/** Stops the quote on its way when the cart asks again. */
let cartQuoteAbort: AbortController | null = null;
/** How often the buyer changed the lines since a total was shown (what a check adopts is not a change of theirs). */
let changesSinceTotal = 0;
/** The last change was a number on its way (more taps may follow); a line taken out or put back is priced at once. */
let numberTapped = false;
/** A cart being changed is checked and quoted once it rests this long: taps on plus are one quote, not one each. */
const QUOTE_REST_MS = 220;
let cartTotalsInFlight: Promise<void> = Promise.resolve();
/**
 * The cart lines a refused quote already sent back to the availability check.
 * That check re-renders the totals, which quote again: without this, a line
 * the buyer has not fixed yet (sold out, too many) re-checks forever.
 */
let quoteRefusalRecheckedLines: string | null = null;
let discountValidationSequence = 0;
let pendingDiscountValidation: number | null = null;
/** The latest server discount facts, for the applied-code list. */
let latestDiscountFacts: CheckoutDiscountFacts | null = null;
/** The cart's discounts as a cart check answered them, with each line's share by cart key. */
interface CartCheckDiscount {
  preview: DiscountPreview;
  sharesByKey: ReadonlyMap<string, number>;
}
/**
 * The cart check that carried the applied codes, for the cart state it priced
 * (`cartDiscountKey`): before an address the estimate reads the cart's
 * discounts from it, and asks for a check only when that state changed.
 */
let cartCheckDiscount: {
  key: string;
  result: Promise<CartCheckDiscount>;
  resolve: (answer: CartCheckDiscount) => void;
  settled: CartCheckDiscount | null;
} | null = null;
const NO_CART_CHECK_DISCOUNT: CartCheckDiscount = { preview: { ok: false, message: null }, sharesByKey: new Map() };
/** A pending answer whose cart is gone (another check replaced it): not a failure, just unanswered. */
const STALE_CART_CHECK_DISCOUNT: CartCheckDiscount = { preview: { ok: false, message: null }, sharesByKey: new Map() };
/** The buyer asked to price the discounts again after a check that could not (Retry). */
let retryFailedCartDiscount = false;
/** The estimate shows the totals and waits for a check to price its discounts: the next check carries the codes. */
let estimateWaitsForCheck = false;
/**
 * Payment methods the server allows for this cart (cash on delivery only when
 * something is shipped, collected or performed); null until it has answered.
 */
let latestAllowedPaymentMethods: string[] | null = null;
/** Why none of them can pay it, with what a payment would charge (known once quoted); null while one can. */
let latestNoPaymentMethod: (NoMethodFacts & { currency: string; amount?: number }) | null = null;
/** The apps' line inputs each line takes, from the last cart check (drawn by line-input-controls.ts). */
let latestLineInputs: CartLineInputFacts = NO_LINE_INPUTS;
/** The apps' blocks from the last cart check: its per-line blocks are drawn again whenever the lines are. */
let latestCartBuyerUi: unknown[] = [];
/** The apps' add-on rows as the last cart check folded them (the page never folds its own); before a check, none known. */
let latestAddOnRows: AddOnTotalRow[] | undefined;
const addOnRowsShown: AddOnRowsShown = {};
let addOnRowsModule: typeof import("@/lib/add-on-row") | undefined;
/** The add-on rows' latest draw: one waiting for the row markup is dropped when a later one came. */
let addOnRowsDraw = 0;
const LINE_SLOTS = storefrontUiSlotsOn("cart");
/** The quote answers checkout's slots only: the lines keep the cart check's blocks. */
const QUOTE_SLOTS = storefrontUiSlotsOn("checkout");
/** The names of the validated lines cash can't pay for (digital items, gift cards): the cart's payment words name them. */
let latestCashUnpayableNames: string[] = [];
let latestCheckoutLocation: LocationSelection | null = null;
let hostedPaymentRecoverySession: HostedPaymentRecoverySession | null = null;
let undoTimer: ReturnType<typeof setTimeout> | null = null;

function pendingCheckoutForThisTab(): HostedPaymentRecoverySession | null {
  try {
    const recovery = readHostedPaymentRecoverySession();
    return recovery?.checkoutId && recovery.checkoutId === readCheckoutId() ? recovery : null;
  } catch {
    return null;
  }
}

function clearExpiredCheckoutAttempt(checkoutId: string): void {
  try {
    if (readCheckoutId() === checkoutId) {
      clearCheckoutAttemptSession({ preserveFormDraft: true });
    }
  } catch {
    // Blocked storage cannot establish which attempt this tab owns.
  }
}

async function refreshCheckoutRecovery(signal: AbortSignal): Promise<void> {
  const recovery = hostedPaymentRecoverySession;
  if (!recovery) return;
  const checkout = await inspectCheckoutRecovery(recovery);
  if (signal.aborted || JSON.stringify(readHostedPaymentRecoverySession()) !== JSON.stringify(recovery)) return;
  if (checkout.status === "active") {
    const reference = document.getElementById("checkoutRecoveryReference");
    if (reference) reference.textContent = pageOrderNumber(checkout.orderNumber, recovery.orderId);
  }
  if (checkout.status !== "expired") return;
  clearHostedPaymentRecoverySession();
  hostedPaymentRecoverySession = null;
  if (recovery.checkoutId) clearExpiredCheckoutAttempt(recovery.checkoutId);
  renderCheckoutRecoveryNotice();
  syncCheckoutIdInput();
  if (Object.keys(cartStore.get().items).length === 0) await renderCartItems();
}

function renderCheckoutRecoveryNotice(): void {
  const notice = document.getElementById("checkoutRecoveryNotice");
  const link = document.getElementById(
    "checkoutRecoveryLink",
  ) as HTMLAnchorElement | null;
  const reference = document.getElementById("checkoutRecoveryReference");
  if (!notice || !link || !reference) return;

  if (!hostedPaymentRecoverySession) {
    notice.classList.add("hidden");
    notice.setAttribute("aria-hidden", "true");
    link.removeAttribute("href");
    reference.textContent = "";
    return;
  }

  // The number the buyer knows the order by comes with its state (`refreshCheckoutRecovery`).
  if (notice.dataset.orderId !== hostedPaymentRecoverySession.orderId) reference.textContent = "";
  notice.dataset.orderId = hostedPaymentRecoverySession.orderId;
  link.href = hostedPaymentRecoverySession.href;
  const startOver = notice.querySelector<HTMLFormElement>("form[data-start-over]");
  if (startOver) {
    (startOver.elements.namedItem("orderId") as HTMLInputElement).value = hostedPaymentRecoverySession.orderId;
    startOver.hidden = false;
  }
  notice.classList.remove("hidden");
  notice.setAttribute("aria-hidden", "false");
}

// --- Abandoned Checkout ---
let abandonedCheckoutTimer: ReturnType<typeof setTimeout> | null = null;
let cartRuntimeAbortController: AbortController | null = null;
let cartStoreUnsubscribe: (() => void) | null = null;

function resetCartRuntimeListeners(): AbortSignal {
  const hadPendingDiscountValidation = pendingDiscountValidation !== null;
  cartTaxQuoteSequence += 1;
  quoteStands = false;
  cartQuoteAbort?.abort();
  checkedLines = null;
  changesSinceTotal = 0;
  discountValidationSequence += 1;
  pendingDiscountValidation = null;
  latestDiscountFacts = null;
  settleCartCheckDiscount(null, STALE_CART_CHECK_DISCOUNT);
  cartCheckDiscount = null;
  estimateWaitsForCheck = false;
  estimateAwaitingCheck = null;
  retryFailedCartDiscount = false;
  latestAllowedPaymentMethods = null;
  latestNoPaymentMethod = null;
  // A page opened anew has revealed nothing yet and holds no quote.
  quotedLineDiscounts = new Map();
  latestCashUnpayableNames = [];
  latestCheckoutLocation = null;
  cartQuantityLimits = {};
  validationRuleErrors = [];
  quoteRuleErrors = [];
  cartStoreUnsubscribe?.();
  cartStoreUnsubscribe = null;
  cartRuntimeAbortController?.abort();
  cartRuntimeAbortController = new AbortController();
  cartValidationAbort?.abort();
  cartValidationAbort = null;

  for (const timer of [abandonedCheckoutTimer, cartValidationTimer, undoTimer]) {
    if (timer !== null) clearTimeout(timer);
  }
  abandonedCheckoutTimer = null;
  cartValidationTimer = null;
  undoTimer = null;

  if (hadPendingDiscountValidation) {
    setApplyButtonPending(false);
    notifyDiscountValidationState();
  }

  return cartRuntimeAbortController.signal;
}

export function isDiscountValidationPending(): boolean {
  return pendingDiscountValidation !== null;
}

function notifyDiscountValidationState(): void {
  updateCheckoutButtonState();
  if (typeof document !== "undefined") {
    document.dispatchEvent(new CustomEvent("discount-validation-state"));
  }
}

/** The browser's one checkout for its cart: a new tab continues it, never begins another. */
function getCheckoutId(): string {
  return ensureCheckoutId(() => `chk_session_${nanoid()}`);
}

function setCheckoutIdInputValue(checkoutId: string): void {
  const checkoutIdInput = document.getElementById(
    "checkoutIdInput",
  ) as HTMLInputElement | null;
  if (checkoutIdInput) {
    checkoutIdInput.value = checkoutId;
  }
}

function syncCheckoutIdInput(): void {
  setCheckoutIdInputValue(getCheckoutId());
}

interface CheckoutFormData {
  [key: string]:
    | FormDataEntryValue
    | SavedCart
    | { id: string; fee: number }
    | undefined;
  cart?: SavedCart;
  shipping?: { id: string; fee: number };
  customerPhone?: FormDataEntryValue;
}

function getCheckoutFormData(): CheckoutFormData {
  const form = document.getElementById("checkoutForm") as HTMLFormElement;
  if (!form) return {};

  const formData = new FormData(form);
  const data: CheckoutFormData = {};
  formData.forEach((value, key) => {
    data[key] = value;
  });

  const { items, totalAmount, discountCodes } = cartStore.get();
  data.cart = {
    items: Object.values(items),
    totalAmount,
    discountCodes,
    discountAmount: (latestDiscountFacts?.discounts ?? []).reduce((sum, line) => sum + line.amount, 0),
  };

  const selectedShipping = chosenCartDelivery();
  data.shipping = selectedShipping
    ? {
        ...selectedShipping,
        fee: getEffectiveCartShippingFee(items, selectedShipping.fee, selectedShipping.freeOver, selectedShipping.quoted),
      }
    : undefined;

  if (latestCheckoutLocation) {
    data.cityName = latestCheckoutLocation.cityName;
    data.zoneName = latestCheckoutLocation.zoneName;
    data.areaName = latestCheckoutLocation.areaName;
  }

  // The cart's currency, the page's market and language:
  // an abandoned checkout's recovery message and link follow them.
  data.currency = cartCurrencyCode();
  const presence = currentPresence();
  if (presence) data.presence = presence;
  data.language = pageLanguage().slice(0, 2).toLowerCase();

  return data;
}

function handleAbandonedCheckout() {
  if (abandonedCheckoutTimer !== null) clearTimeout(abandonedCheckoutTimer);
  abandonedCheckoutTimer = setTimeout(() => {
    const checkoutData = getCheckoutFormData();
    if (!checkoutData.cart || checkoutData.cart.items.length === 0) {
      return;
    }

    const phone = checkoutData.customerPhone;
    const payload = {
      checkoutId: getCheckoutId(),
      customerPhone: typeof phone === "string" ? phone : undefined,
      checkoutData: checkoutData,
    };
    void saveAbandonedCheckout(payload);
  }, 1500); // Debounce for 1.5 seconds
}

/** The totals ask again after a quote fails in transit (a cold or restarting API), then say so with a retry button. */

/** The first showing is held for the check's app blocks (lib/cart/reveal.ts says when). */
let firstRevealHeld = false;

function syncCartPagePresentation(shown: boolean): void {
  const root = document.getElementById("cartPageRoot");
  const cartItems = document.getElementById("cartItems");
  const cartSummary = document.getElementById("cartSummary");
  const checkoutPanel = document.getElementById("checkoutPanel");
  const hasItems = Object.keys(cartStore.get().items).length > 0;
  const ready = shown && !(firstRevealHeld && hasItems);

  if (root) {
    root.dataset.cartReady = ready ? "true" : "false";
    root.dataset.cartHasItems = hasItems ? "true" : "false";
    // An empty cart is a centred empty state without checkout steps.
    root.dataset.cartState = !ready ? "loading" : hasItems ? "items" : "empty";
  }
  cartItems?.setAttribute("aria-busy", ready ? "false" : "true");

  const hideOperationalPanels = !ready || !hasItems;
  cartSummary?.classList.toggle("hidden", hideOperationalPanels);
  checkoutPanel?.classList.toggle("hidden", hideOperationalPanels);
}

async function processQuickBuy() {
  try {
    const quickBuyJSON = sessionStorage.getItem("quickBuyData");
    if (quickBuyJSON) {
      // IMPORTANT: Remove the item immediately to prevent re-adding on refresh
      sessionStorage.removeItem("quickBuyData");

      const data = JSON.parse(quickBuyJSON);

      if (data.cartItem) {
        // Buyer inputs (from the product page's no-JS form) come with the
        // line; buyer events never carry them.
        // The quick-buy line joins the existing cart before checkout.
        if (!(await startBuyNow(data.cartItem))) {
          const notice = document.getElementById("quickBuyStorageNotice");
          if (notice) {
            notice.textContent = activeCheckoutCopy().quickBuyFailedText;
            notice.hidden = false;
          }
          return;
        }

        // The add itself was heard (the cart store emits it); buy now begins the checkout.
        if (data.initiateCheckoutEvent) emitCheckoutStarted();
      }
    }
  } catch (e: unknown) {
    console.error("Error processing quick buy data:", e);
  }
}

// --- Discount code field ---

/**
 * The code field's message stays until the buyer edits the field or applies
 * again, so it never disappears before it is read.
 */
function showDiscountMessage(message: string, type: "success" | "error", about: "cart" | "attempt" = "cart") {
  const messageElement = document.getElementById("discountMessage");
  const input = document.getElementById("discountCodeInput");
  if (!messageElement) return;
  messageElement.dataset.tone = type;
  messageElement.dataset.about = about;
  messageElement.textContent = message;
  messageElement.className = `mt-tie text-sm ${type === "error" ? "text-destructive" : "text-foreground"}`;
  messageElement.hidden = !message;
  if (type === "error" && message) input?.setAttribute("aria-invalid", "true");
  else input?.removeAttribute("aria-invalid");
}

function clearDiscountMessage() {
  showDiscountMessage("", "success");
}

/**
 * "SAVE10 applied" and "We couldn't find that code" answered the cart as it
 * was: after a cart change each applied code's own status (under the code)
 * says whether it still applies, and a refused code's message goes. Only an
 * answer about the attempt itself (a wait after too many tries, a failed
 * request) stays until the buyer edits the field or applies again.
 */
function clearDiscountMessageForCartChange() {
  if (document.getElementById("discountMessage")?.dataset.about !== "attempt") clearDiscountMessage();
}

function setApplyButtonPending(pending: boolean) {
  const applyButton = document.getElementById(
    "applyDiscountBtn",
  ) as HTMLButtonElement | null;
  if (!applyButton) return;
  applyButton.textContent = pending
    ? activeCheckoutCopy().processingText
    : activeCheckoutCopy().applyDiscountText;
  applyButton.disabled = pending;
}

function cartItemVariantLabel(item: CartItem): string | null {
  return optionVariantLabel(item.options);
}

function cartValidationPayload(items: Record<string, VariantCartItem>) {
  return Object.entries(items).map(([cartKey, item]) => {
    const properties = cartLinePropertyInputs(item);
    return {
      cartKey,
      productId: item.id,
      variantId: item.variantId,
      quantity: item.quantity,
      ...cartLineCheckPrice(item),
      productName: item.name,
      variantLabel: cartItemVariantLabel(item),
      ...(properties.length > 0 ? { properties } : {}),
      ...purchaseOptionsField(item),
    };
  });
}

function formStringValue(name: string): string | null {
  if (typeof document === "undefined") return null;
  const input = document.querySelector(
    `[name="${name}"]`,
  ) as HTMLInputElement | null;
  const value = input?.value?.trim();
  return value ? value : null;
}

/**
 * The delivery address every cart request carries (the quote and the cart
 * check), read from the form as it is now: another country's region and
 * postal code, never the Bangladesh City/Thana a buyer chose before
 * switching country (MARKETS-DESIGN step 3b); or Bangladesh's
 * City/Thana/Area. Null while the address names no destination yet.
 */
function deliveryDestinationPayload(): Record<string, string | undefined> | null {
  const country = formStringValue("shippingCountryCode")?.toUpperCase() ?? "";
  if (country && country !== "BD") {
    return {
      shippingCountryCode: country,
      shippingAdminArea: formStringValue("shippingAdminArea") || undefined,
      shippingPostalCode: formStringValue("shippingPostalCode") || undefined,
    };
  }
  // The form's own fields win, cleared ones included: a City cleared by a country switch or set by
  // a saved address without a location event is what the buyer sees. The last location event
  // stands in only where the page has no such field.
  const city = addressField("city", latestCheckoutLocation?.cityId);
  const zone = addressField("zone", latestCheckoutLocation?.zoneId);
  if (!city || !zone) return null;
  return { ...(country ? { shippingCountryCode: country } : {}), city, zone, area: addressField("area", latestCheckoutLocation?.areaId) || undefined };
}

/** A Bangladesh address field as the form holds it now ("" when cleared), else `fallback` when the page has no such field. */
function addressField(name: string, fallback: string | undefined): string {
  if (typeof document === "undefined") return fallback ?? "";
  const field = document.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
  return field ? field.value.trim() : fallback ?? "";
}

function formCanonicalPhoneValue(): string | null {
  if (typeof document === "undefined") return null;
  const input = document.querySelector<HTMLInputElement>(
    '[name="customerPhone"]',
  );
  if (!input) return null;

  // The checkout phone field exposes only its validated E.164 value through
  // this dataset; an incomplete number must never reach tax-quote input.
  if (input.dataset.e164Value !== undefined) {
    const canonical = input.dataset.e164Value.trim();
    return /^\+[1-9]\d{6,14}$/.test(canonical) ? canonical : null;
  }

  const legacyValue = input.value.trim();
  return legacyValue.length >= 7 ? legacyValue : null;
}

/**
 * What the authoritative quote needs on each checkout path: delivery needs
 * the address and a delivery rate, pickup only the pickup rate, and a cart
 * with nothing physical nothing at all (no method, no fee, store-wide tax).
 */
/** How the buyer means to pay, as chosen on the page (payment-choice.ts). */
let cartPaymentMethod: string | null = null;
/** The last quote's price depends on how it is paid: another choice asks for another. */
let pricedByPayment = false;

/** The buyer chose a way to pay: the total is asked again where that moves it. */
export function setCartPaymentMethod(method: string | null): void {
  if (method === cartPaymentMethod) return;
  cartPaymentMethod = method;
  if (pricedByPayment) void updateTotals();
}

function cartTaxQuoteInput(): Record<string, unknown> | null {
  const mode = readCheckoutDeliveryMode();
  const method = window.lastShippingEventDetail;
  const cartItems = (
    document.getElementById("cartItemsInput") as HTMLInputElement | null
  )?.value;

  if (!cartItems || cartItems === "{}") return null;
  const common = {
    cartItems,
    attributes: readBuyerAttributes(),
    deliveryMode: mode,
    discountCodes: cartStore.get().discountCodes,
    // A courier may charge for collecting cash, and a store app may price by how the buyer pays: the total is for the way chosen.
    ...(cartPaymentMethod ? { quotedPaymentMethod: cartPaymentMethod, cod: cartPaymentMethod === "cod" } : {}),
  };
  // Nothing physical: taxed at the billing country, region and postal code (MARKETS-DESIGN, 0119).
  if (mode === "none") {
    return {
      ...common,
      ...billingQuoteFields(mode, {
        billingCountryCode: formStringValue("billingCountryCode"),
        billingAdminArea: formStringValue("billingAdminArea"),
        billingPostalCode: formStringValue("billingPostalCode"),
      }),
    };
  }
  if (mode === "pickup") {
    return method?.kind === "pickup" ? { ...common, shippingMethodId: method.id } : null;
  }
  const destination = deliveryDestinationPayload();
  if (!destination || !method || method.kind !== "delivery") return null;
  return { ...common, ...destination, shippingMethodId: method.id };
}

/** The codes the latest quote applied; only these go to the order commit. */
function setAcceptedDiscountCodes(facts: CheckoutDiscountFacts | null): void {
  const input = document.getElementById("discountCodesInput") as HTMLInputElement | null;
  if (!input) return;
  const accepted = (facts?.discounts ?? []).flatMap(({ code }) => (code ? [code] : []));
  input.value = accepted.length > 0 ? JSON.stringify(accepted) : "";
}

function renderDiscountFacts(facts: CheckoutDiscountFacts | null): void {
  latestDiscountFacts = facts;
  setAcceptedDiscountCodes(facts);
  // The use is this browser's own order, which the notice above leads to: nothing against the code.
  const shown = facts && pendingCheckoutForThisTab()
    ? { ...facts, rejectedCodes: facts.rejectedCodes.filter(({ reason }) => reason !== "already_used") }
    : facts;
  if (!quotedCart) {
    // Nothing to list, or its code is on its way: the list is drawn once it is here.
    if (facts || cartStore.get().discountCodes.length > 0) void loadTaxQuoteClient().then(() => renderDiscountFacts(latestDiscountFacts), () => undefined);
    return;
  }
  // The page's whole: the codes and offers stand beside their field, the discount rows with the sums.
  quotedCart.renderDiscountPanel(
    document,
    { codes: cartStore.get().discountCodes, facts: shown },
    activeCheckoutCopy(),
    {
      removeCode: (code) => {
        clearDiscountMessage();
        removeDiscountCode(code);
      },
      addOfferProduct,
    },
  );
}

/** One-tap add of a simple product that completes a Buy X get Y. */
function addOfferProduct(offer: CheckoutDiscountOffer, productIndex: number): void {
  const product = offer.products[productIndex];
  if (!product?.variantId || product.price === null) return;
  void addToCart({
    id: product.id,
    slug: product.slug,
    name: product.name,
    price: product.price,
    currency: cartCurrencyCode(),
    variantId: product.variantId,
    quantity: Math.max(1, offer.quantity),
  });
}

type TotalsElements = {
  subtotal: HTMLElement;
  shipping: HTMLElement;
  total: HTMLElement;
  totalLabel: HTMLElement | null;
  taxLabel: HTMLElement | null;
  taxAmount: HTMLElement | null;
  taxStatus: HTMLElement | null;
  taxRow: HTMLElement | null;
};

/**
 * The delivery line: what the buyer pays, with the rate's fee struck through
 * when a free-delivery item, the rate's free-over threshold or a delivery
 * discount lowers it, and the code(s) that did. Never a separate discount line.
 */
function renderShippingLine(
  element: HTMLElement,
  shipping: { baseFee: number; charged: number; discounts: CheckoutDiscountFacts["discounts"] } | null,
  currency = cartCurrencyCode(),
): void {
  const copy = activeCheckoutCopy();
  const decimalPlaces = getDecimalPlaces(currency);
  // Not known yet: cart.astro's styles name what decides it, and "+ Delivery" beside the total.
  document.getElementById("cartPageRoot")?.toggleAttribute("data-delivery-to-come", !shipping);
  if (!shipping) {
    element.textContent = "—";
    return;
  }
  const delivery = shipping.discounts.filter(({ shippingAmount }) => shippingAmount > 0);
  const discountMinor = delivery.reduce((total, { shippingAmount }) => total + toMinor(shippingAmount, decimalPlaces), 0);
  const net = fromMinor(Math.max(0, toMinor(shipping.charged, decimalPlaces) - discountMinor), decimalPlaces);
  const parts: Array<Node | string> = [];
  if (net < shipping.baseFee) {
    const struck = document.createElement("s");
    struck.className = "me-tie text-muted-foreground";
    struck.textContent = formatMoney(shipping.baseFee, { code: currency });
    parts.push(struck);
  }
  const price = net === 0 ? copy.freeText : formatMoney(net, { code: currency });
  parts.push(price);
  if (delivery.length > 0) {
    const codes = document.createElement("span");
    codes.className = "ms-tie text-muted-foreground";
    codes.textContent = `(${delivery.map(({ code, title }) => code ?? title).join(", ")})`;
    parts.push(codes);
  }
  redraw(element, parts);
}

/** "Add ৳500 more for free delivery." while the chosen rate's threshold is not reached. */
function renderFreeDeliveryProgress(
  chargedFee: number,
  subtotal = cartShippedSubtotal(cartStore.get().items),
): void {
  const progress = document.getElementById("shippingProgress");
  if (!progress) return;
  const method = chosenCartDelivery();
  const decimalPlaces = getDecimalPlaces(cartCurrencyCode());
  const shortfall = method && method.freeOver !== null && chargedFee > 0
    ? fromMinor(toMinor(method.freeOver, decimalPlaces) - toMinor(subtotal, decimalPlaces), decimalPlaces)
    : 0;
  progress.textContent = shortfall > 0
    ? checkoutText(activeCheckoutCopy().freeDeliveryProgressText, { amount: formatMoney(shortfall) })
    : "";
  progress.classList.toggle("hidden", shortfall <= 0);
}

/**
 * The apps' add-ons as their own summary rows ("Protection ৳350") after the
 * subtotal, which then counts the items alone: together they are the
 * subtotal the total is built from. Amounts are the store's (the quote's, or
 * each line's add-ons as the last check priced them). `checked`: the rows
 * are the server's (a row new to them opens to its details by itself). The
 * row markup (lib/add-on-row.ts) loads once a row shows; the subtotal waits
 * with it, so the rows always add up.
 */
function renderAddOnRows(subtotal: HTMLElement, addOns: AddOnTotals, currency: string, checked: boolean): void {
  const draw = ++addOnRowsDraw;
  const container = document.getElementById("addOnRows");
  const show = (rows?: typeof import("@/lib/add-on-row")) => {
    if (draw !== addOnRowsDraw) return;
    subtotal.textContent = formatMoney(fromMinor(addOns.itemsSubtotalMinor, getDecimalPlaces(currency)), { code: currency });
    if (!container) return;
    if (rows) {
      const restore = holdFocus(container);
      rows.drawAddOnRows(container, addOns.rows, currency, "cart", addOnRowsShown, checked);
      restore();
    } else if (checked) addOnRowsShown.keys = new Set();
    container.hidden = addOns.rows.length === 0;
  };
  if (addOnRowsModule || addOns.rows.length === 0) show(addOnRowsModule);
  else void import("@/lib/add-on-row").then((rows) => show(addOnRowsModule = rows));
}

/** What only a quote says (the apps' charges, a part due now) goes while the page shows its own estimate. */
function forgetQuoted(): void {
  document.getElementById("cartPageRoot")?.removeAttribute("data-deposit");
  const charges = document.getElementById("chargeRows");
  if (charges) charges.hidden = true;
}

function renderAuthoritativeCartQuote(
  quote: CheckoutTaxQuote,
  elements: TotalsElements,
): void {
  renderAddOnRows(elements.subtotal, addOnRowsOver(quote.subtotalMinor, quote.addOns), quote.currencyCode, true);
  latestAllowedPaymentMethods = quote.allowedPaymentMethods;
  latestNoPaymentMethod = quote.noPaymentMethod && { ...quote.noPaymentMethod, currency: quote.currencyCode, amount: quote.due.now };
  latestQuotedTotal = { amountMinor: quote.totalMinor, currency: quote.currencyCode };
  pricedByPayment = quote.paymentMethodPrices === true || Boolean(quote.shippingRateToken);
  // The page's choice of how to pay keeps to these (lib/cart/payment-choice.ts).
  window.dispatchEvent(new CustomEvent("cart-quote-payment-methods", { detail: quote.allowedPaymentMethods }));
  if (quote.shippingMethod) {
    const quotedFee = quote.shippingMethod.baseAmountMinor / 10 ** quote.decimalPlaces;
    renderShippingLine(elements.shipping, {
      baseFee: quotedFee,
      charged: quote.shippingAmount,
      discounts: quote.discounts,
    }, quote.currencyCode);
  } else {
    // Nothing physical: no delivery line to price (the row is hidden).
    renderShippingLine(elements.shipping, { baseFee: 0, charged: 0, discounts: [] }, quote.currencyCode);
  }
  renderFreeDeliveryProgress(quote.shippingAmount);
  showTotal(elements, quote.totalAmount, quote.currencyCode);
  setTaxStatus(elements, "");
  renderDiscountFacts(quote);
}

function showTotal({ total }: TotalsElements, amount: number, currency = cartCurrencyCode()): void {
  total.textContent = formatMoney(amount, { code: currency });
  total.removeAttribute("aria-busy");
}

function setTaxStatus(elements: TotalsElements, message: string): void {
  const status = elements.taxStatus;
  if (!status) return;
  redraw(status, []);
  status.classList.toggle("hidden", !message);
  if (!message) return;
  status.append(document.createTextNode(`${message} `));
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "font-normal link";
  retry.textContent = activeCheckoutCopy().retryText;
  retry.addEventListener("click", () => {
    // A clear state while it asks again: the button says so and cannot be pressed twice.
    retry.disabled = true;
    retry.textContent = activeCheckoutCopy().calculatingText;
    // The estimate asks the cart check again for discounts it could not price.
    retryFailedCartDiscount = true;
    void updateTotals();
  });
  status.append(retry);
}

/** The page's subfolder presence for a cart check (none at the root). */
function cartPresencePayload(): { presence?: string } {
  const presence = currentPresence();
  return presence ? { presence } : {};
}

function cartValidationDeliveryPayload() {
  const mode = readCheckoutDeliveryMode();
  const method = window.lastShippingEventDetail;
  // Nothing ships: the billing country's market prices the cart, as the quote does.
  if (mode === "none") return { billingCountryCode: formStringValue("billingCountryCode") ?? undefined };
  // The country chosen prices the cart before the address is whole: the form and the prices never name two.
  const country = mode === "delivery" ? formStringValue("shippingCountryCode")?.toUpperCase() : undefined;
  const chosen = country ? { shippingCountryCode: country } : {};
  if (!method) return chosen;
  // A pickup rate is checked on its own: it needs no address.
  if (mode === "pickup") return method.kind === "pickup" ? { shippingMethodId: method.id } : {};
  // Delivery is checked only against a rate chosen for this address, as the quote reads it.
  const destination = deliveryDestinationPayload();
  if (!destination || method.kind !== "delivery") return chosen;
  return { ...chosen, ...destination, shippingMethodId: method.id };
}

/** What the cart check sends; with the applied codes, it answers the cart's discounts too. */
function cartCheckBody(items: Record<string, VariantCartItem>, attributes: Record<string, string>, discountCodes: readonly string[] | null) {
  return {
    items: cartValidationPayload(items),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...cartValidationDeliveryPayload(),
    // The page's market prices the cart (MARKETS-DESIGN D5).
    ...cartPresencePayload(),
    // One-use codes are checked against the phone.
    ...(discountCodes ? { discountCodes: [...discountCodes] } : {}),
  };
}

/** Who a check's body prices for (`cartPricedFor`). */
const pricedForOf = (body: ReturnType<typeof cartCheckBody>) => cartPricedFor({ ...body, pickup: readCheckoutDeliveryMode() === "pickup" });

/** Says once that the lines were priced anew for the country the buyer chose: they asked for it, so nothing stops. */
function sayPricesMoved(pricedFor: string): void {
  if (pricedFor === "pickup") return;
  void loadRefusalWords().then(() => {
    const note = document.getElementById("cartPricesNote");
    if (!note || !refusalWords || cartStore.get().pricedFor !== pricedFor) return;
    note.textContent = refusalWords.pricesForCountryText(pricedFor, pageCheckoutLanguage().code);
    note.dataset.country = pricedFor;
    note.hidden = false;
  });
}

/** The note names one country: it goes when the cart is priced for another, at the same prices too. */
function hidePricesNoteOfOther(pricedFor: string): void {
  const note = document.getElementById("cartPricesNote");
  if (note && note.dataset.country !== pricedFor) note.hidden = true;
}

/** The cart state a check's discounts priced: what the server prices them from (never the page's own prices or names). */
function cartDiscountKey(body: ReturnType<typeof cartCheckBody>): string {
  return JSON.stringify({ ...body, items: body.items.map(({ price: _price, productName: _name, variantLabel: _label, ...line }) => line) });
}

/**
 * The pending discount answer for `key`: the one already asked for, or a new
 * one. A pending answer for another cart state is settled as no answer (its
 * readers are for a cart that is gone), so no total ever waits on it.
 */
function claimCartCheckDiscount(key: string): void {
  if (cartCheckDiscount && !cartCheckDiscount.settled && cartCheckDiscount.key === key) return;
  settleCartCheckDiscount(null, STALE_CART_CHECK_DISCOUNT);
  let resolve!: (answer: CartCheckDiscount) => void;
  const result = new Promise<CartCheckDiscount>((done) => { resolve = done; });
  cartCheckDiscount = { key, result, resolve, settled: null };
}

/** Settles the pending answer (for `key`, or whichever is pending when null). */
function settleCartCheckDiscount(key: string | null, answer: CartCheckDiscount): void {
  if (!cartCheckDiscount || cartCheckDiscount.settled || (key !== null && cartCheckDiscount.key !== key)) return;
  cartCheckDiscount.settled = answer;
  cartCheckDiscount.resolve(answer);
}

/**
 * The discounts of a code being applied (`discountCodes`): the latest cart
 * check's answer when it priced this cart with them, else a new check. A
 * failed answer is not reused.
 */
function cartCheckDiscountFor(discountCodes: readonly string[]): Promise<CartCheckDiscount> {
  const key = cartDiscountKey(cartCheckBody(cartStore.get().items, readBuyerAttributes(), discountCodes));
  const known = cartCheckDiscount?.key === key ? cartCheckDiscount : null;
  if (known && (!known.settled || known.settled.preview.ok)) return known.result;
  void validateCartSnapshot({ renderUnchanged: false, discountCodes });
  // The check claims its answer before its first wait.
  return cartCheckDiscount?.key === key ? cartCheckDiscount.result : Promise.resolve(NO_CART_CHECK_DISCOUNT);
}

/**
 * The cart's discounts for its current state, never waiting: the latest cart
 * check's answer when it priced this state, else null while a check prices it
 * (started here when none is on its way); the totals redraw when it answers.
 * A failed answer stands until the cart changes or the buyer retries.
 */
function cartCheckDiscountNow(discountCodes: readonly string[]): CartCheckDiscount | null {
  const key = cartDiscountKey(cartCheckBody(cartStore.get().items, readBuyerAttributes(), discountCodes));
  const known = cartCheckDiscount?.key === key ? cartCheckDiscount : null;
  const retry = retryFailedCartDiscount;
  retryFailedCartDiscount = false;
  const settled = known?.settled === STALE_CART_CHECK_DISCOUNT ? null : known?.settled;
  if (settled && (settled.preview.ok || !retry)) return settled;
  estimateWaitsForCheck = true;
  // A check already asked for (pending, or scheduled after an edit) carries the codes.
  if ((!known || known.settled) && cartValidationTimer === null) void validateCartSnapshot({ renderUnchanged: false, discountCodes });
  return null;
}

/** The estimate drawn without its discounts yet, while a check prices them (redrawn, never re-quoted, when it answers). */
let estimateAwaitingCheck: { sequence: number; redraw: () => void } | null = null;

/** The estimate takes a check's discounts for the page's own codes (a code being applied waits until it is). */
function redrawEstimateFor(pricedCodes: readonly string[] | null): void {
  if (JSON.stringify(pricedCodes) !== JSON.stringify(cartStore.get().discountCodes)) return;
  const waiting = estimateAwaitingCheck;
  estimateAwaitingCheck = null;
  if (waiting && waiting.sequence === cartTaxQuoteSequence) waiting.redraw();
}

function issueKeyForCart(
  issue: CartValidationIssue,
  items: Record<string, CartItem>,
): string | null {
  return resolveCartKeyForValidatedLine(issue, items);
}

function setCartValidationIssues(
  issues: CartValidationIssue[],
  items: Record<string, CartItem>,
  summaryMessage = "",
) {
  cartValidationGlobalError = "";
  cartValidationSummaryMessage = summaryMessage;
  // The drawer's grouping (`cartLineIssues`): an "only N left" the line already follows holds nothing back.
  // Each issue in the catalogue's words; until the catalogue has loaded (it loads with the first
  // refusal, never with the page), the checkout language's generic line, then redrawn.
  const fallback = activeCheckoutCopy().cartItemChangedText;
  const grouped = Object.fromEntries(Object.entries(cartLineIssues(issues, items, (issue) => issueKeyForCart(issue, items)))
    .map(([key, lineIssues]) => [key, lineIssues.map((issue) => ({ ...issue, message: buyerApiErrorTextNow(issue) ?? fallback }))]));
  if (Object.keys(grouped).length > 0) {
    void loadBuyerApiErrors().then((loaded) => {
      if (!loaded || cartValidationIssues !== grouped) return;
      for (const lineIssues of Object.values(grouped)) {
        for (const issue of lineIssues) issue.message = loaded.buyerApiErrorText(issue);
      }
      updateCartValidationMessage();
      paintCartLines();
    });
  }
  // The estimate counts only buyable units: a line that sold out (or came
  // back) changes the totals, so they are drawn again.
  const estimateBefore = JSON.stringify(estimableCartLines(items, cartValidationIssues).items);
  cartValidationIssues = grouped;
  updateCartValidationMessage();
  if (JSON.stringify(estimableCartLines(items, grouped).items) !== estimateBefore) void updateTotals();
}

function updateCartQuantityLimits(
  result: CartValidationResult,
  issues: CartValidationIssue[],
  items: Record<string, CartItem>,
): void {
  const next: Record<string, number | null> = {};
  for (const cartKey of Object.keys(items)) {
    if (Object.prototype.hasOwnProperty.call(cartQuantityLimits, cartKey)) {
      next[cartKey] = cartQuantityLimits[cartKey] ?? null;
    }
  }
  for (const item of result.items) {
    const cartKey = resolveCartKeyForValidatedLine(item, items);
    if (cartKey) next[cartKey] = item.availableQuantity;
  }
  for (const issue of issues) {
    const cartKey = issueKeyForCart(issue, items);
    if (cartKey && typeof issue.availableQuantity === "number") {
      next[cartKey] = Math.max(0, Math.floor(issue.availableQuantity));
    }
  }
  cartQuantityLimits = next;
}

function clearCartValidationSummary() {
  cartValidationSummaryMessage = "";
  preserveCartValidationSummaryOnce = false;
}

function cartIssueCount(): number {
  return Object.values(cartValidationIssues).reduce(
    (count, issues) => count + issues.length,
    0,
  );
}

/** The store's payment methods as the page lists them (`checkout-meta`). */
function pageGateways(): PayableGateway[] {
  try {
    const gateways = JSON.parse(document.getElementById("checkout-meta")?.dataset.gateways ?? "[]") as unknown;
    return Array.isArray(gateways) ? gateways as PayableGateway[] : [];
  } catch {
    return [];
  }
}

/** Whether the store holds a live gift card (checkout configuration's `giftCardsLive`, on `checkout-meta`). */
function pageGiftCardsLive(): boolean {
  return document.getElementById("checkout-meta")?.dataset.giftCardsLive === "true";
}

/** No method this buyer has can pay for this cart, or none this page can place (it places cash, and cash can't). */
function noMethodForCart(methods = latestAllowedPaymentMethods): boolean {
  if (typeof document === "undefined" || methods === null) return false;
  return methods.length === 0
    || (document.getElementById("checkout-meta")?.dataset.codOnly === "true" && !methods.includes("cod") && !methods.includes("none"));
}

/**
 * The cart stops, beside its button, and says what can pay (sign in, another
 * address): the payment step would only refuse it. A buyer with a gift card
 * takes the action under the form ("Pay with a gift card"), and the cart then
 * only says it: the payment step takes the card (cart.astro, `codPaymentStep`).
 */
function paymentRefusedForCart(): boolean {
  return noMethodForCart() && document.getElementById("checkout-meta")?.dataset.giftCardChosen !== "true";
}

/** The gift card action shows where the buyer has cash alone, or nothing, to pay with, until they take it. */
function paintGiftCardStep(): void {
  const action = document.getElementById("giftCardCheckoutStep");
  const meta = document.getElementById("checkout-meta")?.dataset;
  if (action) action.hidden = meta?.giftCardChosen === "true" || !(meta?.codOnly === "true" || noMethodForCart());
}

type RefusalWords = typeof import("./refusal-words");
let refusalWords: RefusalWords | null = null;
let refusalWordsLoading: Promise<void> | null = null;

/** The words of a refused line or payment, loaded with the first answer that needs them; the generic words stay when they can't load. */
function loadRefusalWords(): Promise<void> {
  return (refusalWordsLoading ??= import("./refusal-words").then(
    (module) => { refusalWords = module; },
    () => { refusalWordsLoading = null; },
  ));
}

/** The words if they are here; else null, and what says them is drawn again once they are. */
function refusalWordsNow(): RefusalWords | null {
  if (!refusalWords && !refusalWordsLoading) {
    void loadRefusalWords().then(() => {
      if (!refusalWords) return;
      paintCartLines();
      updateCartValidationMessage();
    });
  }
  return refusalWords;
}

/** What can pay for this cart (`cartPaymentText`). */
function paymentMessage(): string {
  return refusalWordsNow()?.cartPaymentText({
    copy: activeCheckoutCopy(),
    language: pageCheckoutLanguage().code,
    names: latestCashUnpayableNames,
    none: latestNoPaymentMethod,
    gateways: pageGateways(),
    signedIn: pageBuyerSignedIn(),
    giftCardsLive: pageGiftCardsLive(),
    country: formStringValue("shippingCountryCode")?.toUpperCase() ?? "",
  }) ?? activeCheckoutCopy().paymentMethodUnavailableText;
}

function cartRuleErrors(): CartRuleError[] {
  return mergeCartRuleErrors(validationRuleErrors, quoteRuleErrors);
}

function hasCartRuleErrors(): boolean {
  return validationRuleErrors.length > 0 || quoteRuleErrors.length > 0;
}

/**
 * What is wrong with the cart is known and stands there to be fixed (a line, a rule, a payment). A check that did
 * not answer (no connection), or a refusal of the whole cart that names nothing to fix, leaves the button on: the
 * next press asks again, instead of a grey button only a reload gets past.
 */
const cartHoldsButton = (): boolean =>
  cartIssueCount() > 0 || hasCartRuleErrors() || paymentRefusedForCart();

function hasBlockingCartIssues(): boolean {
  return Boolean(cartValidationGlobalError) || cartIssueCount() > 0 || hasCartRuleErrors() || paymentRefusedForCart();
}

/** The banner above the checkout action, repainted only when what it says changes. */
function renderCartRuleBanner(): boolean {
  const banner = document.getElementById("cartRuleErrors");
  if (!banner) return false;
  if (!hasCartRuleErrors()) {
    redraw(banner, []);
    banner.classList.add("hidden");
    delete banner.dataset.ruleKey;
    return false;
  }
  // Until its words are here the generic line says that the cart is held back.
  const words = refusalWordsNow();
  if (!words) return false;
  const groups = groupCartRuleErrors(cartRuleErrors(), cartStore.get().items);
  const key = JSON.stringify([groups.cart, Object.keys(groups.lines)]);
  if (banner.dataset.ruleKey !== key) {
    banner.dataset.ruleKey = key;
    words.fillCartRuleBanner(banner, groups, activeCheckoutCopy());
  }
  return !banner.classList.contains("hidden");
}

/** What to do about the one line that holds the cart back, by name ("Remove Mug to go on"); the generic line until the words have loaded. */
function oneLineBlockedMessage(): string {
  const generic = activeCheckoutCopy().cartItemChangedText;
  const cartKey = Object.keys(cartValidationIssues)[0]!;
  const item = cartStore.get().items[cartKey];
  return item && refusalWordsNow()?.stoppedLineText(item.name, cartLineIssueText(cartKey, currentCartLineView(cartKey, item, false)), generic, cartValidationIssues[cartKey]?.[0]) || generic;
}

/** Why the cart stops; `named`: a single line by its name and its own words, where there is room for them. */
function cartBlockedMessage(named = true): string {
  if (cartValidationGlobalError) return cartValidationGlobalError;
  if (cartIssueCount() === 0 && hasCartRuleErrors()) return activeCheckoutCopy().cartRulesBlockedText;
  if (cartIssueCount() === 0 && paymentRefusedForCart()) return paymentMessage();
  const count = Object.keys(cartValidationIssues).length;
  if (count <= 0) return "";
  if (cartValidationSummaryMessage) return cartValidationSummaryMessage;
  return count === 1
    ? named ? oneLineBlockedMessage() : activeCheckoutCopy().cartItemChangedText
    : checkoutText(activeCheckoutCopy().cartItemsNeedAttentionText, { count });
}

let repairWords: ReturnType<typeof setTimeout> | undefined;

/**
 * On phones the order summary folds the lines and their repairs away: a cart
 * that needs something fixed ("only 1 left", a store rule, a payment it cannot
 * take) says so on the folded bar, in place of "Show order summary", and one
 * press opens it. It never opens by itself: a page's worth of lines once
 * pushed the form away from under a buyer already typing in it. A check in
 * flight clears the needs for a moment: the bar keeps its words that long.
 * Its two lines never grow, or the form under it would move: a single line is not named here.
 */
function markCartRepairs(): void {
  const bar = document.querySelector("[data-fold-needs]");
  if (!bar) return;
  const needs = Object.keys(cartStore.get().items).length > 0 && hasBlockingCartIssues() ? cartBlockedMessage(false) : "";
  clearTimeout(repairWords);
  repairWords = setTimeout(() => {
    bar.closest("#cartPageRoot")?.toggleAttribute("data-cart-needs", needs !== "");
    bar.textContent = needs;
  }, needs ? 0 : 1_200);
}

/**
 * The cart's message, and the reason under Place order: both say
 * `cartBlockedMessage()`, so they are redrawn together. A refusal's own words
 * arrive after its generic line (the catalogue loads with it), and the reason
 * under the button once kept "Could not verify cart availability" while the
 * message above it said the cart had too many answers.
 */
function updateCartValidationMessage() {
  paintCartValidationMessage();
  updateCheckoutButtonState();
}

function paintCartValidationMessage() {
  const ruleBannerShown = renderCartRuleBanner();
  markCartRepairs();
  paintGiftCardStep();
  const message = document.getElementById("cartValidationMessage");
  if (!message) return;

  // Rules alone are said once, by the banner above the checkout action.
  const rulesOnly = ruleBannerShown && !cartValidationGlobalError && cartIssueCount() === 0 && !paymentRefusedForCart();
  // One line in the way says what is wrong with it itself, and the button under it what to do: no third time here.
  const oneLine = cartIssueCount() > 0 && Object.keys(cartValidationIssues).length === 1 && !cartValidationGlobalError && !cartValidationSummaryMessage && !hasCartRuleErrors();
  if (hasBlockingCartIssues() && !rulesOnly && !oneLine) {
    message.textContent = cartBlockedMessage();
    if (!cartValidationGlobalError) {
      message.insertAdjacentHTML(
        "beforeend",
        refusalWordsNow()?.renderBulkCartRepairActions(cartValidationIssues) ?? "",
      );
    }
    message.classList.remove("hidden");
  } else if (!rulesOnly && !oneLine && noMethodForCart()) {
    // Not a stop: what can pay for this cart; the buyer goes on with their gift card.
    message.textContent = paymentMessage();
    message.classList.remove("hidden");
  } else {
    message.textContent = "";
    message.classList.add("hidden");
  }
}

function applyPendingCartRepairState(): boolean {
  const state =
    readAndClearCartRepairState() ?? readAndClearInlineCartRepairState();
  if (!state) return false;

  // A rejected validation does not prove that an earlier submit failed to
  // commit. Keep its identity even when its response/recovery pointer was lost.

  if (state.issues.length > 0) {
    setCartValidationIssues(state.issues, cartStore.get().items, state.message);
    preserveCartValidationSummaryOnce = true;
  } else if (state.ruleErrors?.length) {
    // What the checkout's quote or order said; this page's next quote replaces it.
    cartValidationIssues = {};
    clearCartValidationSummary();
    quoteRuleErrors = state.ruleErrors;
    updateCartValidationMessage();
  } else {
    cartValidationIssues = {};
    clearCartValidationSummary();
    cartValidationGlobalError = state.message;
    updateCartValidationMessage();
  }
  updateCheckoutButtonState();
  return true;
}

async function refreshBuyerUi(): Promise<void> {
  await validateCartSnapshot();
}

/** What a cart check sends now: before an address it prices the applied codes (once a quote can be asked, the quote prices them). */
function cartCheckRequest(discountCodes?: readonly string[]) {
  const { items, discountCodes: appliedCodes } = cartStore.get();
  const attributes = readBuyerAttributes();
  const pricedCodes = discountCodes ?? (cartTaxQuoteInput() && !estimateWaitsForCheck ? null : appliedCodes);
  return { attributes, pricedCodes, body: cartCheckBody(items, attributes, pricedCodes) };
}

/** The latest cart check: what it sent and its run, so a caller for the same cart joins it. */
let latestCartCheck: { body: string; items: string; run: Promise<boolean>; done: boolean } | null = null;

function validateCartSnapshot(
  options: {
    /** Re-render the lines even when the check changed nothing (a page shown again). */
    renderUnchanged?: boolean;
    /** Ask for the total again even where a quote stands (a page shown again, an app that changed); as `renderUnchanged` by default. */
    quoteAgain?: boolean;
    /** The codes to price (a code being applied); absent: the applied ones, when the estimate shows the totals. */
    discountCodes?: readonly string[];
  } = {},
): Promise<boolean> {
  const request = cartCheckRequest(options.discountCodes);
  const check = { body: JSON.stringify(request.body), items: JSON.stringify(request.body.items), run: runCartCheck(options.renderUnchanged ?? true, options.quoteAgain ?? options.renderUnchanged ?? true, request), done: false };
  latestCartCheck = check;
  const done = () => { check.done = true; };
  check.run.then(done, done);
  return check.run;
}

/**
 * The cart check for the cart as it is now: the one in flight for it (the totals may have asked already), else a
 * new one. Where a quote answers for the delivery, a check of the same lines before it was chosen is enough.
 */
function checkCartNow(): Promise<boolean> {
  const latest = latestCartCheck;
  const { body } = cartCheckRequest();
  const quoted = cartTaxQuoteInput() !== null;
  if (latest && !latest.done && (latest.body === JSON.stringify(body) || (quoted && latest.items === JSON.stringify(body.items)))) return latest.run;
  if (quoted && checkedLines === pricedLines()) return Promise.resolve(!hasBlockingCartIssues());
  return validateCartSnapshot({ quoteAgain: false });
}

/** What the lines cost: what a quote is asked with, and their prices. Pictures, stock limits and free delivery (the quote prices it) are not in it. */
const pricedLines = () => JSON.stringify(Object.entries(cartStore.get().items).map(([key, line]) =>
  [key, line.id, line.variantId, line.quantity, line.price, line.properties, line.purchaseOptions, line.adjustments ?? [], line.fulfillmentKind ?? "physical"]));

async function runCartCheck(renderUnchanged: boolean, quoteAgain: boolean, { attributes, pricedCodes, body }: ReturnType<typeof cartCheckRequest>): Promise<boolean> {
  const attributesInput = document.getElementById("attributesInput") as HTMLInputElement | null;
  if (attributesInput) attributesInput.value = JSON.stringify(attributes);
  const payloadItems = body.items;
  const pricedFor = pricedForOf(body);
  const delivery = JSON.stringify(cartValidationDeliveryPayload());
  const discountKey = pricedCodes ? cartDiscountKey(body) : null;
  if (discountKey) claimCartCheckDiscount(discountKey);
  else settleCartCheckDiscount(null, STALE_CART_CHECK_DISCOUNT);
  if (JSON.stringify(pricedCodes) === JSON.stringify(cartStore.get().discountCodes)) estimateWaitsForCheck = false;
  const sequence = ++cartValidationSequence;
  cartValidationAbort?.abort();
  const controller = new AbortController();
  cartValidationAbort = controller;

  if (payloadItems.length === 0) {
    settleCartCheckDiscount(null, STALE_CART_CHECK_DISCOUNT);
    latestCartBuyerUi = [];
    latestAddOnRows = [];
    void renderBuyerUiWhenNeeded([]);
    cartValidationIssues = {};
    validationRuleErrors = [];
    quoteRuleErrors = [];
    cartValidationGlobalError = "";
    clearCartValidationSummary();
    updateCartValidationMessage();
    updateCheckoutButtonState();
    return true;
  }

  try {
    const response = await fetchWithTransientRetry(
      fetch,
      "/api/checkout/validate-cart",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...await buyerUiLocaleHeaders() },
        body: JSON.stringify(body),
      },
      QUOTE_RETRY_DELAYS_MS,
      { timeoutMs: CART_VALIDATION_TIMEOUT_MS, signal: controller.signal },
    );
    const json = (await response.json().catch(() => null)) as {
      success?: boolean;
      error?: string;
      data?: CartValidationResult;
      details?: { itemIssues?: CartValidationIssue[]; message?: string };
    } | null;

    if (sequence !== cartValidationSequence) {
      return !hasBlockingCartIssues();
    }
    // The cart's discounts, for the estimate (and a code being applied), before the lines redraw it.
    if (discountKey) {
      const preview = await readCartCheckDiscount(response, json, payloadItems.length);
      if (sequence !== cartValidationSequence) return !hasBlockingCartIssues();
      settleCartCheckDiscount(discountKey, {
        preview,
        sharesByKey: new Map(preview.ok ? payloadItems.map((line, index) => [line.cartKey, preview.lineDiscountsMinor?.[index] ?? 0]) : []),
      });
    }

    // What a refused check says about the delivery and the rules is read by the quote's own reader.
    const refused = response.ok ? null : await loadTaxQuoteClient().catch(() => null);
    const ruleErrors = response.ok && json?.success && json.data ? parseCartRuleErrors(json.data.ruleErrors) : refused?.cartRuleRefusal(json) ?? [];
    // The words of a refusal load before it is drawn, so no generic line shows first.
    if (!refusalWords && (ruleErrors.length > 0 || (json?.data?.issues ?? json?.details?.itemIssues ?? []).length > 0 || noMethodForCart(json?.data?.allowedPaymentMethods ?? null))) {
      await loadRefusalWords();
    }
    if (sequence !== cartValidationSequence) return !hasBlockingCartIssues();

    // What the lines and the summary show: a check that changes none of it re-renders (and
    // re-prices) nothing, so choosing a delivery option quotes once; new add-on rows draw at once.
    const shown = () => JSON.stringify([cartStore.get().items, cartValidationIssues, cartRuleErrors(), cartValidationGlobalError, cartQuantityLimits, latestAllowedPaymentMethods, latestNoPaymentMethod, latestAddOnRows]);
    const shownBefore = shown();
    const pricedBefore = pricedLines();
    const rawIssues = json?.data?.issues ?? json?.details?.itemIssues ?? [];
    let issues = Array.isArray(rawIssues) ? rawIssues : [];
    // A cart moved to another country takes its new prices at once,
    // and is checked again so its lines' add-ons come back with them.
    let revalidate = false;
    if (response.ok && json?.success && json.data) {
      isApplyingCartSnapshot = true;
      try {
        const repriced = repriceCartForMarket(json.data, issues, pricedFor);
        ({ issues, revalidate } = repriced);
        hidePricesNoteOfOther(pricedFor);
        if (repriced.moved) sayPricesMoved(pricedFor);
        // Discounts priced in the old currency say nothing about these lines.
        if (revalidate) latestDiscountFacts = null;
      } finally {
        isApplyingCartSnapshot = false;
      }
    }
    const summaryMessage =
      issues.length > 0 && preserveCartValidationSummaryOnce
        ? cartValidationSummaryMessage
        : "";
    preserveCartValidationSummaryOnce = false;
    // Rules are checked only once nothing else is wrong; no rules clears them.
    validationRuleErrors = ruleErrors;
    if (response.ok && json?.success && json.data) {
      isApplyingCartSnapshot = true;
      try {
        reconcileValidatedCartSnapshot(json.data);
      } finally {
        isApplyingCartSnapshot = false;
      }
      // A quote on its way or here decides who can pay: it knows the delivery chosen since this check was sent.
      if (Array.isArray(json.data.allowedPaymentMethods) && !quoteStands) {
        latestAllowedPaymentMethods = json.data.allowedPaymentMethods;
        // Which ways can pay for these items, before an address: the page's choice follows it before the cart is judged.
        window.dispatchEvent(new CustomEvent("cart-check-payment-methods", { detail: latestAllowedPaymentMethods }));
        const none = readNoPaymentMethod(json.data.noPaymentMethod);
        latestNoPaymentMethod = none && { ...none, currency: json.data.currencyCode ?? cartCurrencyCode() };
      }
      latestCashUnpayableNames = cashUnpayableNames(json.data.items, pageGateways());
      latestLineInputs = cartLineInputFacts(json.data, issues);
      updateCartQuantityLimits(json.data, issues, cartStore.get().items);
      latestCartBuyerUi = Array.isArray(json.data.buyerUi) ? json.data.buyerUi : [];
      latestAddOnRows = readAddOnRows((json.data as { addOns?: unknown }).addOns);
      void renderBuyerUiWhenNeeded(json.data.buyerUi, { onChange: refreshBuyerUi, lineInputs: () => latestLineInputs });
    }
    setCartValidationIssues(issues, cartStore.get().items, summaryMessage);
    const deliveryRateRefused =
      issues.length === 0 && refused?.isDeliveryRateUnavailable(json) === true;
    if (refused && deliveryRateRefused) rejectDeliveryRate((body as { shippingMethodId?: string }).shippingMethodId, refused.refusedDeliveryRates(json), refused.refusedForItems(json));
    const locationGone = issues.length === 0 ? refused?.unavailableDeliveryLocation(json) ?? null : null;
    if (locationGone) rejectDeliveryLocation(locationGone);
    if (!response.ok || !json?.success) {
      // Refusals use catalogue copy selected by code and status.
      // A refused rate or a removed thana is said at its own field instead.
      const failedText = activeCheckoutCopy().cartAvailabilityFailedText;
      const refusal = { status: response.status, fallback: failedText };
      cartValidationGlobalError =
        issues.length > 0 || deliveryRateRefused || locationGone
          ? ""
          : buyerApiErrorTextNow(json, refusal) ?? failedText;
      // The catalogue loads with this refusal: its words replace the generic line once it has.
      if (cartValidationGlobalError === failedText) {
        void loadBuyerApiErrors().then((loaded) => {
          if (!loaded || cartValidationGlobalError !== failedText || sequence !== cartValidationSequence) return;
          cartValidationGlobalError = loaded.buyerApiErrorText(json, refusal);
          updateCartValidationMessage();
        });
      }
      if (issues.length === 0) clearCartValidationSummary();
      updateCartValidationMessage();
    }
    // A quote that stands is asked again only for lines that cost something else: the same request cannot change it.
    if (renderUnchanged || shown() !== shownBefore) await renderCartItems(quoteAgain || !quoteStands || pricedLines() !== pricedBefore);
    else {
      // The check names the inputs each line takes, whether or not the lines changed.
      paintLineInputs();
      // Lines that did not redraw did not re-price: the estimate reads the new discounts now.
      if (discountKey) redrawEstimateFor(pricedCodes);
    }
    updateCheckoutButtonState();

    const accepted = response.ok && json?.success === true && json.data?.valid !== false && !hasBlockingCartIssues();
    checkedLines = accepted ? pricedLines() : null;
    // A refusal may be about a delivery choice made over since this check was sent: ask about the one shown.
    if (!accepted && delivery !== JSON.stringify(cartValidationDeliveryPayload())) scheduleCartValidation();
    if (!response.ok || !json?.success) {
      return false;
    }
    // The lines now carry the new country's prices: this check prices their add-ons and discounts, and both are drawn.
    if (revalidate) return validateCartSnapshot({ renderUnchanged: true });

    return accepted;
  } catch (error) {
    // A newer check (or a page reset) replaced this one; it speaks for itself (and for its discounts).
    if (sequence !== cartValidationSequence || controller.signal.aborted) return !hasBlockingCartIssues();
    if (discountKey) {
      settleCartCheckDiscount(discountKey, NO_CART_CHECK_DISCOUNT);
      redrawEstimateFor(pricedCodes);
    }
    console.warn("Could not refresh cart availability before checkout.", error);
    cartValidationIssues = {};
    validationRuleErrors = [];
    clearCartValidationSummary();
    cartValidationGlobalError =
      activeCheckoutCopy().cartAvailabilityFailedText;
    updateCartValidationMessage();
    updateCheckoutButtonState();
    return false;
  }
}

function scheduleCartValidation() {
  cartValidationSequence += 1;
  cartValidationAbort?.abort();
  if (cartValidationTimer) clearTimeout(cartValidationTimer);
  cartValidationTimer = setTimeout(() => {
    cartValidationTimer = null;
    void validateCartSnapshot({ renderUnchanged: false });
  }, QUOTE_REST_MS);
}

/** The cart is checked once the buyer comes back to this tab. */
function checkOnReturn(signal: AbortSignal): void {
  window.removeEventListener("focus", scheduleCartValidation);
  window.addEventListener("focus", scheduleCartValidation, { once: true, signal });
}

function renderIssueAction(
  cartKey: string,
  issue: CartValidationIssue,
  describedBy = "",
): string {
  return refusalWordsNow()?.renderCartIssueAction(cartKey, issue, cartStore.get().items[cartKey], describedBy) ?? "";
}

/** What stops a line, when it is its stock, in the drawer's words; null for any other issue. */
const cartLineStockIssueText = (view: CartLineView) =>
  view.stock && view.stock.state !== "at-limit" ? refusalWordsNow()?.cartLineStockText(view) ?? null : null;

const cartLineIssueText = (cartKey: string, view: CartLineView) =>
  cartLineStockIssueText(view) ?? [...new Set((cartValidationIssues[cartKey] ?? []).map((entry) => entry.message))].join(" ");

/**
 * A line's issue under its quantity and price, whole (never clipped), with the
 * first issue's repair. A stock issue says the line's stock in the words the
 * drawer uses (`cartLineStockText`); any other issue, the catalogue's words.
 */
function renderCartItemIssues(cartKey: string, describedBy: string, view: CartLineView): string {
  const issues = cartValidationIssues[cartKey] ?? [];
  const issue = issues[0];
  if (!issue) return "";
  const stock = cartLineStockIssueText(view);
  const message = cartLineIssueText(cartKey, view);
  // Units his own unpaid order holds need no repair: that order is paid, or ended from the notice above the cart.
  const action = stock && refusalWordsNow()?.heldInOwnOrder() ? "" : renderIssueAction(cartKey, issue, describedBy);
  return `<div class="mt-tie flex flex-wrap items-center justify-between gap-x-field" role="alert" data-cart-line-issue data-part="line-issue">
        <p class="min-w-0 flex-1 basis-40 break-words text-sm font-normal text-destructive"${stock ? ` data-cart-line-stock="${view.stock!.state}"` : ""}>${escapeHtml(message)}</p>
        <div class="shrink-0">${action}</div>
      </div>`;
}

/** Says which lines the estimate leaves out, or nothing when it counts them all. */
function renderEstimateNote(leftOut: readonly string[]): void {
  const note = document.getElementById("estimateNote");
  if (!note) return;
  const names = [...new Set(leftOut.map((name) => name.trim()).filter(Boolean))];
  note.textContent = names.length > 0
    ? checkoutText(activeCheckoutCopy().estimateLeavesOutText, {
        items: formatList(names, numberLocale(pageCheckoutLanguage().code || "en", storeRegion())),
      })
    : "";
  note.classList.toggle("hidden", names.length === 0);
}

/**
 * Totals are always the server's: the authoritative tax quote once a
 * destination is chosen, otherwise the cart check's discounts (the check
 * prices the applied codes). Applied codes stay applied through every cart edit.
 */
export function updateTotals(): Promise<void> {
  const run = refreshTotals();
  cartTotalsInFlight = run.catch(() => undefined);
  return run;
}

/**
 * Resolves once the totals in flight (and any started meanwhile) have their
 * quote: placing the order waits for it instead of finding no fingerprint
 * while the quote for a just-chosen thana is on its way (buyer QA M6).
 */
async function cartTotalsSettled(): Promise<void> {
  let current: Promise<void>;
  do {
    current = cartTotalsInFlight;
    await current;
  } while (current !== cartTotalsInFlight);
}

/**
 * Place order's one question about the cart: a fresh quote, which checks the lines, the apps' rules and the
 * delivery as it prices them. True when it stands; false when only the cart check can say what is wrong, or
 * these lines were never checked (their inputs and limits are the check's to tell).
 */
async function quoteCartForOrder(): Promise<boolean> {
  if (checkedLines !== pricedLines() || hasBlockingCartIssues() || !cartTaxQuoteInput()) return false;
  void updateTotals();
  await cartTotalsSettled();
  return quoteStands && !quoteMovedPrices && !hasBlockingCartIssues();
}

/**
 * Place order found lines whose price the store changed since the buyer put them in the cart, and nothing else
 * wrong: they take the new price at once, and the answer says which and how (the next press confirms the new
 * total). Null: something else needs the buyer first.
 */
async function takeMovedPrices(): Promise<string | null> {
  if (hasCartRuleErrors() || paymentRefusedForCart()) return null;
  await loadRefusalWords();
  return (await refusalWords?.takeMovedPrices(cartValidationIssues, async () => {
    await validateCartSnapshot();
    await cartTotalsSettled();
    return !hasBlockingCartIssues();
  })) ?? null;
}

/** The last quote prices a line otherwise than the cart does: only the cart check can name it. */
let quoteMovedPrices = false;

async function refreshTotals() {
  const quoteSequence = ++cartTaxQuoteSequence;
  quoteStands = false;
  cartQuoteAbort?.abort();
  const { signal } = cartQuoteAbort = new AbortController();
  const { items: cartItems, discountCodes } = cartStore.get();
  // The estimate counts only what can be bought now (the quote refuses the rest):
  // the drawer's subtotal is the same `cartEstimate`.
  const estimable = cartEstimate(cartItems, cartValidationIssues, 0);
  const items = estimable.items;
  const totalAmount = estimable.subtotal;
  const selectedMethod = chosenCartDelivery();
  const pendingShipping = selectedMethod ? hasPendingShippingRate(selectedMethod) : false;
  const shippingFee = selectedMethod
    ? getEffectiveCartShippingFee(items, selectedMethod.fee, selectedMethod.freeOver, selectedMethod.quoted)
    : 0;

  const subtotalEl = document.getElementById("subtotal");
  const shippingEl = document.getElementById("shippingCost");
  const totalEl = document.getElementById("total");
  const expectedQuoteFingerprintInput = document.getElementById(
    "expectedQuoteFingerprint",
  ) as HTMLInputElement | null;

  if (expectedQuoteFingerprintInput) expectedQuoteFingerprintInput.value = "";
  updateCheckoutButtonState();

  if (!subtotalEl || !shippingEl || !totalEl) return;
  const elements: TotalsElements = {
    subtotal: subtotalEl,
    shipping: shippingEl,
    total: totalEl,
    totalLabel: document.getElementById("totalLabel"),
    taxLabel: document.getElementById("taxLabel"),
    taxAmount: document.getElementById("taxAmount"),
    taxStatus: document.getElementById("taxStatus"),
    taxRow: document.getElementById("taxRow"),
  };

  const currency = cartCurrencyCode();
  renderAddOnRows(subtotalEl, addOnRowsOver(toMinor(totalAmount, getDecimalPlaces(currency)), latestAddOnRows), currency, latestAddOnRows !== undefined);
  renderEstimateNote(estimable.leftOut);
  // Before a delivery option applies to the address, shipping isn't known yet.
  const estimateShipping = (discounts: CheckoutDiscountFacts["discounts"]) =>
    renderShippingLine(shippingEl, selectedMethod && !pendingShipping
      ? { baseFee: selectedMethod.fee, charged: shippingFee, discounts }
      : null);
  estimateShipping(latestDiscountFacts?.discounts ?? []);
  renderFreeDeliveryProgress(selectedMethod ? shippingFee : 0, totalAmount);
  // Every line is sold out or gone: the button that is off names no amount to place (cart.astro's styles).
  document.getElementById("cartPageRoot")?.toggleAttribute("data-nothing-sells", Object.keys(items).length === 0 && Object.keys(cartItems).length > 0);
  if (Object.keys(items).length === 0) {
    // Nothing left to buy: the total says so instead of keeping a stale amount.
    elements.taxRow?.classList.add("hidden");
    forgetQuoted();
    if (Object.keys(cartItems).length > 0) showTotal(elements, 0);
    return;
  }

  // The drawer prices the same lines (`cartPreviewLines`): the estimate's.
  const previewLines = cartPreviewLines(cartItems, cartValidationIssues);
  const renderEstimate = async (failure: string) => {
    // The cart check prices the applied codes with its own lines and delivery (no request of its own);
    // until it answers the totals stay as they are, and it draws them again when it does.
    const answer = cartCheckDiscountNow(discountCodes);
    if (quoteSequence !== cartTaxQuoteSequence) return;
    if (!answer) {
      estimateAwaitingCheck = { sequence: quoteSequence, redraw: () => void renderEstimate(failure) };
      return;
    }
    const { preview, sharesByKey } = answer;
    const discount = preview.ok ? preview.totalDiscount : 0;
    if (preview.ok) {
      estimateShipping(preview.discounts);
      setLineDiscounts(cartLineDiscountsOf(previewLines, previewLines.map(([key]) => sharesByKey.get(key) ?? 0)));
    }
    elements.taxRow?.classList.add("hidden");
    forgetQuoted();
    showTotal(elements, Math.max(0, totalAmount + shippingFee - discount));
    changesSinceTotal = 0;
    // No quote, so no buyer's methods: the cart page keeps its payment step.
    window.dispatchEvent(new CustomEvent("cart-quote-payment-methods", { detail: null }));
    if (elements.totalLabel) elements.totalLabel.textContent = activeCheckoutCopy().estimatedTotalText;
    setTaxStatus(elements, failure || (preview.ok ? "" : activeCheckoutCopy().taxVerificationFailedText));
    renderDiscountFacts(preview.ok ? preview : latestDiscountFacts);
  };

  const quoteInput = cartTaxQuoteInput();
  if (!quoteInput) {
    await renderEstimate("");
    return;
  }

  // The last total and its tax stay until the new ones are here; a first total, and one more than a change behind the cart, says it is being worked out.
  quoteStands = true;
  totalEl.setAttribute("aria-busy", "true");
  if (changesSinceTotal > 1 || !/\p{Nd}/u.test(totalEl.textContent ?? "")) totalEl.textContent = activeCheckoutCopy().calculatingText;
  try {
    if (changesSinceTotal > 0 && numberTapped) await new Promise((resolve) => setTimeout(resolve, QUOTE_REST_MS));
    if (signal.aborted) return;
    const { fetchAuthoritativeTaxQuote, drawQuoted, quotedLineShares, quoteMovesPrices } = await loadTaxQuoteClient();
    const quote = await fetchAuthoritativeTaxQuote(quoteInput, fetch, QUOTE_RETRY_DELAYS_MS, signal);
    if (!refusalWords && noMethodForCart(quote.allowedPaymentMethods)) await loadRefusalWords();
    if (quoteSequence !== cartTaxQuoteSequence) return;
    changesSinceTotal = 0;
    if (expectedQuoteFingerprintInput) {
      expectedQuoteFingerprintInput.value = quote.quoteFingerprint;
    }
    writeReviewedCheckoutQuote(quote);
    quoteMovedPrices = quoteMovesPrices(quote, cartStore.get().items, cartCurrencyCode());
    setQuoteRuleErrors([]);
    // The address moved the cart to another market: the check brings its lines and discounts into the quote's prices.
    if (quote.currencyCode !== cartCurrencyCode()) scheduleCartValidation();
    renderAuthoritativeCartQuote(quote, elements);
    drawQuoted(quote, activeCheckoutCopy(), elements);
    // Who can pay is the quote's answer: the message and the button say it now.
    updateCartValidationMessage();
    setLineDiscounts(quotedLineShares(quote));
    void renderBuyerUiWhenNeeded(quote.buyerUi, { onChange: refreshBuyerUi, targets: QUOTE_SLOTS, lineInputs: () => latestLineInputs });
  } catch (error) {
    if (quoteSequence !== cartTaxQuoteSequence) return;
    quoteStands = false;
    // An item that changed is shown on its line and a refused delivery rate
    // re-reads the address's rates; only a real outage asks for a retry.
    const quoteClient = await loadTaxQuoteClient().catch(() => null);
    const cartChanged = quoteClient !== null && error instanceof quoteClient.TaxQuoteCartChangedError;
    const rulesRefused = quoteClient !== null && error instanceof quoteClient.TaxQuoteCartRulesError;
    const rateRefused = quoteClient !== null && error instanceof quoteClient.TaxQuoteDeliveryRateError;
    const locationGone = quoteClient !== null && error instanceof quoteClient.TaxQuoteDeliveryLocationError;
    if (cartChanged) {
      const lines = JSON.stringify(cartStore.get().items);
      if (lines !== quoteRefusalRecheckedLines) {
        quoteRefusalRecheckedLines = lines;
        scheduleCartValidation();
      }
    }
    // A store app's rule is said at its line or above the checkout action.
    if (rulesRefused) setQuoteRuleErrors(error.ruleErrors);
    if (rateRefused) rejectDeliveryRate(quoteInput.shippingMethodId, error.shippingRates ?? null, error.forItems ?? null);
    if (locationGone) rejectDeliveryLocation(error.field);
    await renderEstimate(cartChanged || rulesRefused || rateRefused || locationGone ? "" : activeCheckoutCopy().taxVerificationFailedText);
    updateCheckoutButtonState();
  }
}

/** The quote's rules changed: say so on the lines and above the checkout action. */
function setQuoteRuleErrors(next: CartRuleError[]): void {
  if (JSON.stringify(next) === JSON.stringify(quoteRuleErrors)) return;
  quoteRuleErrors = next;
  const lineRules = JSON.stringify(groupCartRuleErrors(cartRuleErrors(), cartStore.get().items).lines);
  // Only the lines repaint (no new quote); the totals already have this answer.
  if (lineRules !== paintedLineRuleErrors) paintCartLines();
  updateCartValidationMessage();
  updateCheckoutButtonState();
}

/** Each line's share of the discounts on the latest quote, by cart key, for the quantity it was quoted at. */
let quotedLineDiscounts = new Map<string, { discountMinor: number; quantity: number; currency: string }>();

/**
 * Keeps the line shares of the latest quote, or before an address the cart
 * check's, so a free gift reads free before the quote too; the lines repaint
 * when one changes.
 */
function setLineDiscounts(next: Map<string, { discountMinor: number; quantity: number; currency: string }>): void {
  const changed = JSON.stringify([...next]) !== JSON.stringify([...quotedLineDiscounts]);
  quotedLineDiscounts = next;
  if (changed) paintCartLines();
}

/** A line as the latest check, quote and limits show it. */
function currentCartLineView(cartKey: string, item: VariantCartItem, mixed: boolean): CartLineView {
  const copy = activeCheckoutCopy();
  return cartLineView(cartKey, item, {
    discount: quotedLineDiscounts.get(cartKey),
    quantityLimit: Object.prototype.hasOwnProperty.call(cartQuantityLimits, cartKey) ? cartQuantityLimits[cartKey] ?? null : "checking",
    mixedFulfilment: mixed,
    words: copy,
    surchargeText: copy.customizationSurchargeText,
    issues: cartValidationIssues[cartKey] ?? [],
  });
}

function renderCartLine(
  cartKey: string,
  item: VariantCartItem,
  position: number,
  ruleErrors: CartRuleError[],
  /** Some lines ship and some don't: the ones that don't say so. */
  mixed = false,
): string {
  const copy = activeCheckoutCopy();
  const view = currentCartLineView(cartKey, item, mixed);
  // A store app's rule about this line: under its controls, which name it for assistive technology.
  const ruleErrorsId = cartLineRuleErrorsId(position);
  const ruleBlock = ruleErrors.length > 0 ? refusalWordsNow()?.renderCartLineRuleErrors(ruleErrors, ruleErrorsId) ?? "" : "";
  // The line's buyer inputs describe its controls too: two engravings of one SKU are two lines.
  const inputsId = cartLineInputsId(position);
  const descriptions = [view.inputs.length > 0 ? inputsId : "", ruleBlock ? ruleErrorsId : ""].filter(Boolean);
  const describedBy = descriptions.length > 0 ? ` aria-describedby="${descriptions.join(" ")}"` : "";
  const named = { item: view.lineName };
  return cartLineHtml(view, {
    words: {
      remove: checkoutText(copy.removeFromCartText, named),
      removeWord: cartLineCopy().remove,
      decrease: checkoutText(copy.decreaseQuantityText, named),
      increase: checkoutText(
        view.increaseBlocked === "checking"
          ? copy.checkingAvailableQuantityText
          : view.increaseBlocked === "at-limit"
            ? copy.maximumAvailableQuantityText
            : copy.increaseQuantityText,
        named,
      ),
      edit: copy.editLineText,
      editLabel: checkoutText(copy.editLineLabelText, named),
      each: copy.eachText,
      digital: copy.cartLineDigitalText,
      service: copy.cartLineServiceText,
      shipsFree: copy.cartLineShipsFreeText,
      freeLine: cartLineCopy().freeLine,
      stock: view.stock ? refusalWordsNow()?.cartLineStockText(view) ?? null : null,
      answer: longAnswerWords(pageLanguage()),
    },
    cartKey,
    inputsId,
    describedBy,
    issueBlock: renderCartItemIssues(cartKey, describedBy, view),
    ruleBlock,
  });
}

/** The lines, each with its availability issue and any store app rule about it. */
function paintCartLines(): void {
  const container = document.getElementById("cartItems");
  const { items } = cartStore.get();
  if (!container || Object.keys(items).length === 0) return;
  // A theme's line draws once it loaded (line-html.ts): the lines paint then.
  const pending = cartLinePending();
  if (pending) {
    void pending.then(paintCartLines);
    return;
  }
  const lineRules = groupCartRuleErrors(cartRuleErrors(), items).lines;
  paintedLineRuleErrors = JSON.stringify(lineRules);
  // A cart that ships some lines says which ones don't (the receipt groups them the same way).
  const mixed = cartHasMixedFulfilment(items);
  const lines = cartLineEntries(items).map(([cartKey, item], position) => renderCartLine(cartKey, item, position, lineRules[cartKey] ?? [], mixed));
  redrawHtml(container, `<ul class="divide-y divide-border">${withRemovedLines(lines, removedLines)
    .map((line) => (typeof line === "string" ? line : removedLineHtml(line)))
    .join("")}</ul>`);
  // By the element, never in the markup: the page's policy takes no inline style.
  for (const { key, height } of removedLines) {
    container.querySelector<HTMLElement>(`[data-removed-key="${CSS.escape(key)}"]`)?.style.setProperty("min-block-size", `${height}px`);
  }
  keepReservedBlockHeights(container);
  paintLineInputs();
}

/**
 * The apps' line inputs on the lines and their bulk actions: the controls'
 * module loads only once a cart check names an input some line takes. Before
 * it lands (or if it cannot load), each answer shows as a text row with the
 * line's Edit link, as before.
 */
function paintLineInputs(): void {
  const root = document.getElementById("cartPageRoot") ?? document;
  // The apps' blocks under each line, drawn again into the lines just drawn.
  if (latestCartBuyerUi.length > 0) void renderBuyerUiWhenNeeded(latestCartBuyerUi, { onChange: refreshBuyerUi, targets: LINE_SLOTS, lineInputs: () => latestLineInputs });
  const facts = latestLineInputs;
  if (facts.inputs.size === 0) {
    for (const mount of root.querySelectorAll<HTMLElement>("[data-cart-line-input-bulk]")) mount.hidden = true;
    return;
  }
  lineInputBar();
  void import("./line-input-controls").then(({ mountCartLineInputs }) => {
    if (facts === latestLineInputs) mountCartLineInputs(root, facts);
  }).catch(() => undefined);
}

/** Some line leaves an app input that needs a decision unanswered (as the last cart check named them). */
export function hasUndecidedCartLines(): boolean {
  return undecidedLineInputs(cartStore.get().items, latestLineInputs).length > 0;
}

/**
 * Place order with undecided lines: asks once and sets each input's
 * `proceedWith` choice on them (`decided`), or says why the order waits:
 * the buyer went back (`cancelled`), a line must be chosen on itself
 * (`undecided`: its control is focused and the reason shown), or the cart
 * could not change (`failed`).
 */
export async function decideUndecidedCartLines(opener?: HTMLElement): Promise<{ decided: boolean; message?: string; focus?: HTMLElement | null }> {
  const facts = latestLineInputs;
  const root = document.getElementById("cartPageRoot") ?? document;
  const controls = await import("./line-input-controls");
  const result = await controls.decideUndecidedLines(facts, { ...(opener ? { opener } : {}) });
  if (result.ok) return { decided: true };
  const copy = controls.cartLineInputCopy();
  if (result.reason === "undecided") return { decided: false, message: copy.chooseFirst, focus: controls.lineInputControl(root, result.first.lineKey, result.first.key) };
  return result.reason === "failed" ? { decided: false, message: copy.failed } : { decided: false };
}

/**
 * The bar of the apps' bulk actions ("Add protection to all eligible items")
 * and its live region, above the lines: made once some line takes an app
 * input, so a cart without one draws exactly as before.
 */
function lineInputBar(): void {
  const items = document.getElementById("cartItems");
  if (!items || document.querySelector("[data-cart-line-input-bulk]")) return;
  const bar = document.createElement("div");
  bar.className = "flex flex-wrap gap-pair px-inside pt-inside group-data-[cart-state=loading]:hidden";
  bar.dataset.cartLineInputBulk = "";
  bar.hidden = true;
  const status = document.createElement("p");
  status.className = "sr-only";
  status.setAttribute("role", "status");
  status.dataset.cartLineInputStatus = "";
  items.before(bar, status);
}

export async function renderCartItems(reprice = true) {
  const lang = pageCheckoutLanguage();
  const cartItemsContainer = document.getElementById("cartItems");
  const cartItemsInput = document.getElementById(
    "cartItemsInput",
  ) as HTMLInputElement;

  if (!cartItemsContainer || !cartItemsInput) return;

  const { items } = cartStore.get();
  cartItemsInput.value =
    Object.keys(items).length > 0 ? JSON.stringify(items) : "{}";

  if (Object.keys(items).length === 0) {
    // The empty state is the page's own markup, shown by the cart state; the lazy file only adds
    // (or takes back) a link to the payment or to the order just placed, so a file that cannot load still leaves the state.
    redraw(cartItemsContainer, []);
    renderDiscountFacts(null);
    syncCartPagePresentation(true);
    const pendingCheckout = pendingCheckoutForThisTab();
    const placedOrderId = readLastPlacedOrderId();
    if (pendingCheckout || placedOrderId || document.querySelector("[data-cart-empty-recovery]")) {
      await loadLazyScript(() => import("./empty-state"), { draftRestores: true }).then(
        ({ renderEmptyCartState }) => renderEmptyCartState(lang, pendingCheckout, placedOrderId),
        () => undefined,
      );
    }
    return;
  }
  renderCheckoutRecoveryNotice();

  // The lines show with the summary: a theme's line loads first.
  const pending = cartLinePending();
  if (pending) await pending;
  paintCartLines();
  // Without a new quote the cart still settles with the one on its way.
  await (reprice ? updateTotals() : cartTotalsInFlight);
  syncCartPagePresentation(true);
}

/**
 * Re-reads the page's payment facts after the cart page changes them (the
 * buyer chose the gift-card step, so a cart cash cannot pay is no longer
 * blocked here: the payment step prices it).
 */
export function refreshCartBlockingState() {
  updateCartValidationMessage();
  updateCheckoutButtonState();
}

/** Whether a press of the checkout button is under way (the cart page's submit machine answers). */
let checkoutSubmitBusy = (): boolean => false;
export function holdCheckoutButtonWhile(busy: () => boolean): void {
  checkoutSubmitBusy = busy;
}

export function updateCheckoutButtonState() {
  const submitButton = document.getElementById(
    "submitButton",
  ) as HTMLButtonElement;
  if (!submitButton) return;
  // A press holds the button until it ends; the press's end draws it again.
  if (checkoutSubmitBusy()) {
    submitButton.disabled = true;
    return;
  }
  const meta = document.getElementById("checkout-meta") as HTMLElement | null;
  const checkoutUnavailable = meta?.dataset.checkoutUnavailable === "true";
  const unavailableMessage =
    meta?.dataset.checkoutUnavailableMessage ||
    activeCheckoutCopy().checkoutUnavailableMessage;
  const cartReady =
    document.getElementById("cartPageRoot")?.dataset.cartReady !== "false";
  const isEmpty = Object.keys(cartStore.get().items).length === 0;
  const copy = activeCheckoutCopy();
  const cartBlocked = cartHoldsButton();
  applyCheckoutButtonState(submitButton, {
    checkoutUnavailable,
    unavailableMessage,
    isEmpty: isEmpty || !cartReady,
    emptyMessage: copy.cartEmptyErrorText,
    cartBlocked,
    openMessage: cartValidationGlobalError,
    cartBlockedMessage: cartBlockedMessage(),
    cartAttentionMessage: copy.cartAttentionText,
    cartRulesBlocked: hasCartRuleErrors(),
    cartRulesBlockedMessage: copy.cartRulesBlockedText,
    checkoutPending: pendingCheckoutForThisTab() !== null,
    checkoutPendingMessage: copy.existingCheckoutTitle,
    discountValidationPending: isDiscountValidationPending(),
    discountValidationPendingMessage: copy.processingText,
    // The store delivers nowhere this cart can go, or no delivery option takes it
    // to the address (each said beside the form too).
    deliveryBlockedMessage: storeNotDeliveringMessage()
      || document.querySelector<HTMLElement>("[data-shipping-methods]")?.dataset.deliveryBlocked || "",
    reasonElement: document.getElementById("submitButtonReason"),
  });
}

// --- Buyer events ---
let cartViewed = false;
/** The checkout's total as last quoted (buyer events' `checkout.total`). */
let latestQuotedTotal: BuyerMoney | null = null;

/**
 * The checkout form's steps as the buyer submits it (one form holds the
 * contact, the address and the delivery choice): `checkout_contact_submitted`,
 * then `checkout_address_submitted` when something ships to an address and
 * `checkout_shipping_submitted` when an option is chosen. `fields` are the
 * form's values; nothing else of them is read.
 */
export function emitCheckoutFormSubmitted(fields: Readonly<Record<string, string | undefined>>): void {
  const checkout = buyerCheckout(fields.checkoutId, cartLines(cartStore.get().items), latestQuotedTotal);
  const value = (name: string) => eventText(fields[name]) || null;
  emitBuyerEvent("checkout_contact_submitted", { checkout, contact: { email: value("customerEmail"), phone: value("customerPhone") } });
  const mode = readCheckoutDeliveryMode();
  if (mode === "delivery") {
    emitBuyerEvent("checkout_address_submitted", {
      checkout,
      address: {
        name: value("customerName"),
        line1: value("shippingAddress"),
        line2: value("shippingAddressLine2"),
        locality: value("shippingLocality") ?? value("cityName"),
        adminArea: value("shippingAdminArea") ?? value("zoneName"),
        postalCode: value("shippingPostalCode"),
        countryCode: value("shippingCountryCode"),
      },
    });
  }
  const chosen = mode === "none" ? undefined : window.lastShippingEventDetail;
  if (chosen) {
    const fee = getEffectiveCartShippingFee(cartStore.get().items, chosen.fee, chosen.freeOver, chosen.quoted);
    emitBuyerEvent("checkout_shipping_submitted", {
      checkout,
      shipping: { kind: chosen.kind, methodId: chosen.id || null, title: eventText(chosen.name), cost: buyerMoney(fee, chosen.currencyCode ?? cartCurrencyCode()) },
    });
  }
}

/** `cart_viewed`, once per page. */
function emitCartViewed(): void {
  if (cartViewed) return;
  cartViewed = true;
  const { items, totalAmount } = cartStore.get();
  emitBuyerEvent("cart_viewed", { lines: cartLines(items), total: buyerMoney(totalAmount, cartCurrencyCode()) });
}

/** `checkout_started` (buyer-events.ts), once per page: the cart's lines and total. */
function emitCheckoutStarted(): void {
  if (hasTrackedInitiateCheckout) return;
  const { items, totalAmount } = cartStore.get();
  if (Object.keys(items).length === 0) return;
  hasTrackedInitiateCheckout = true;
  emitBuyerEvent("checkout_started", { checkout: buyerCheckout(null, cartLines(items), buyerMoney(totalAmount, cartCurrencyCode())) });
}

/** The checkout begins once the cart has lines and the buyer gave a phone number. */
function attemptToTrackInitiateCheckout() {
  const customerPhoneInput = document.querySelector<HTMLInputElement>(
    '[name="customerPhone"]',
  );
  const phone =
    customerPhoneInput?.dataset.e164Value || customerPhoneInput?.value;
  if (phone && phone.trim().length >= 7) emitCheckoutStarted();
}

// --- Discount Logic ---
const DISCOUNT_CODE_INPUT = /^[A-Z0-9_-]{1,50}$/;

/**
 * Checks a new code together with the codes already applied. A code the
 * buyer can still qualify for (a minimum, a missing free item, a phone) is
 * kept and shown as pending; a code that can never apply is refused.
 */
async function handleApplyDiscount() {
  const codeInput = document.getElementById(
    "discountCodeInput",
  ) as HTMLInputElement;
  const copy = activeCheckoutCopy();
  const code = codeInput.value.trim().toUpperCase();
  codeInput.value = code;
  if (!code) {
    showDiscountMessage(copy.enterDiscountCodeText, "error");
    return;
  }
  if (!DISCOUNT_CODE_INPUT.test(code)) {
    showDiscountMessage(copy.invalidDiscountCodeText, "error");
    return;
  }
  const { items, discountCodes } = cartStore.get();
  if (Object.keys(items).length === 0) {
    showDiscountMessage(copy.emptyCartText, "error");
    return;
  }
  if (discountCodes.includes(code)) {
    showDiscountMessage(checkoutText(copy.discountAlreadyAppliedText, { code }), "error");
    return;
  }
  if (isDiscountValidationPending()) return;

  const requestSequence = ++discountValidationSequence;
  pendingDiscountValidation = requestSequence;
  clearDiscountMessage();
  setApplyButtonPending(true);
  notifyDiscountValidationState();

  try {
    // The cart check prices the code with the cart, as the estimate will show it once applied.
    const { preview } = await cartCheckDiscountFor([...discountCodes, code]);
    if (pendingDiscountValidation !== requestSequence) return;
    if (!preview.ok) {
      showDiscountMessage(preview.message || copy.discountApplyFailedText, "error", "attempt");
      return;
    }
    const rejection = preview.rejectedCodes.find((candidate) => candidate.code === code);
    const words = rejection ? quotedCart ?? await loadTaxQuoteClient().catch(() => null) : null;
    if (pendingDiscountValidation !== requestSequence) return;
    // A code the bundle saving beats is kept: it wins again if the cart changes.
    if (rejection && !words?.isPendingCodeReason(rejection.reason) && !rejection.bundleSavesMore) {
      showDiscountMessage(words?.describeRejectedCode(rejection, copy, cartCurrencyCode()) ?? copy.discountApplyFailedText, "error");
      return;
    }
    codeInput.value = "";
    addDiscountCode(code);
    if (rejection) {
      // A kept code that adds nothing now says why under the code itself.
      showDiscountMessage("", "success");
    } else {
      showDiscountMessage(checkoutText(copy.discountAppliedText, { code }), "success");
    }
  } finally {
    if (pendingDiscountValidation === requestSequence) {
      pendingDiscountValidation = null;
      setApplyButtonPending(false);
      notifyDiscountValidationState();
    }
  }
}

// --- Undo for removals ---

/** "Item removed · Undo" for 10 seconds, instead of a silent removal. */
function offerUndo(message: string, before: ReturnType<typeof cartStore.get>): void {
  const after = cartStore.get();
  const status = document.getElementById("cartUndo");
  if (!status) return;
  if (undoTimer !== null) clearTimeout(undoTimer);
  redraw(status, [`${message} · `]);
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "link press-area font-semibold text-foreground";
  undo.textContent = activeCheckoutCopy().undoText;
  undo.addEventListener("click", () => {
    undoCartChange(before, after);
    hideUndo();
  });
  status.append(undo);
  status.hidden = false;
  undoTimer = setTimeout(hideUndo, 10_000);
}

function hideUndo(): void {
  const status = document.getElementById("cartUndo");
  if (status) {
    redraw(status, []);
    status.hidden = true;
  }
  if (undoTimer !== null) clearTimeout(undoTimer);
  undoTimer = null;
}

/** The lines taken out whose places still stand among the others (removed-lines.ts). */
let removedLines: RemovedLine[] = [];

function closeRemovedPlace(cartKey: string): void {
  removedLines = closeRemovedLine(removedLines, cartKey);
  paintCartLines();
}

function removeLineWithUndo(cartKey: string): void {
  const before = cartStore.get();
  const item = before.items[cartKey];
  if (!item) return;
  const list = document.getElementById("cartItems");
  const place: RemovedLine = { key: cartKey, ...linePlace(list, cartKey), name: cartLineName(item), before, after: before };
  const others = removedLines.filter(({ key }) => key !== cartKey);
  const lastOne = Object.keys(before.items).length === 1;
  const held = list?.contains(document.activeElement) === true;
  // The last line leaves the empty cart's own words, with its way back under them.
  removedLines = lastOne ? [] : [...others, place];
  if (!removeCartItemByKey(cartKey)) {
    removedLines = others;
    return;
  }
  place.after = cartStore.get();
  if (lastOne) return offerUndo(checkoutText(activeCheckoutCopy().itemRemovedText, { item: place.name }), before);
  if (held) list?.querySelector<HTMLElement>(`[data-removed-key="${CSS.escape(cartKey)}"] button`)?.focus({ preventScroll: true });
  setTimeout(() => {
    // The same line may have come back and gone again since: that is another place.
    if (removedLines.some(({ key, after }) => key === cartKey && after === place.after)) closeRemovedPlace(cartKey);
  }, REMOVED_STANDS_MS);
}

/** A removed line's place: what went, and the way back. The way back stands at the row's end, apart from the bin and the link that removed it: a second quick press does not take it back. */
function removedLineHtml({ key, name }: RemovedLine): string {
  const copy = activeCheckoutCopy();
  return `<li class="flex items-center justify-between gap-field py-field text-sm text-muted-foreground first:pt-0" data-removed-key="${escapeHtml(key)}" data-part="lines-undo"><p role="status" class="min-w-0 break-words">${escapeHtml(checkoutText(copy.itemRemovedText, { item: name }))}</p><button type="button" class="link press-area shrink-0 font-semibold text-foreground"${cartCallAttributes("undoCartRemoval", key)}>${escapeHtml(copy.undoText)}</button></li>`;
}

// --- Initialization ---
export async function initCartFunctionality() {
  const runtimeSignal = resetCartRuntimeListeners();
  quoteRefusalRecheckedLines = null;
  // A page start knows no add-on rows yet: the first check's are the page's, never one the buyer just added.
  latestAddOnRows = undefined;
  addOnRowsShown.keys = undefined;
  removedLines = [];
  hydrateCartFromStorage();
  if (Object.keys(cartStore.get().items).length > 0) loadTaxQuoteClient().catch(() => undefined);
  hostedPaymentRecoverySession = readHostedPaymentRecoverySession();
  const expiredCheckoutId = document.getElementById("cartPageRoot")?.dataset.expiredCheckoutId;
  if (expiredCheckoutId) {
    clearExpiredCheckoutAttempt(expiredCheckoutId);
    if (hostedPaymentRecoverySession?.checkoutId === expiredCheckoutId) {
      clearHostedPaymentRecoverySession();
      hostedPaymentRecoverySession = null;
    }
  }
  renderCheckoutRecoveryNotice();
  const recoveryCheck = refreshCheckoutRecovery(runtimeSignal);

  await processQuickBuy();
  syncCheckoutIdInput();
  emitCartViewed();

  window.handleAbandonedCheckout = handleAbandonedCheckout;
  window.validateCartSnapshot = validateCartSnapshot;
  window.cartTotalsSettled = cartTotalsSettled;
  window.quoteCartForOrder = quoteCartForOrder;
  window.takeMovedPrices = takeMovedPrices;
  window.hasCartValidationIssues = () => hasBlockingCartIssues();
  window.hasCartRuleErrors = () => hasCartRuleErrors();
  window.getCartBlockedMessage = () => cartBlockedMessage();

  window.updateCartQuantity = (cartKey, qty) => {
    const currentQuantity = cartStore.get().items[cartKey]?.quantity ?? 0;
    if (
      !Object.prototype.hasOwnProperty.call(cartQuantityLimits, cartKey) &&
      qty > currentQuantity
    ) {
      return;
    }
    const quantityLimit = cartQuantityLimits[cartKey];
    const nextQuantity =
      typeof quantityLimit === "number" ? Math.min(qty, quantityLimit) : qty;
    clearCartValidationSummary();
    if (nextQuantity === 1 && currentQuantity > 1) binAppeared(cartKey);
    if (nextQuantity <= 0) removeLineWithUndo(cartKey);
    else updateCartItemByKey(cartKey, { quantity: nextQuantity });
  };
  window.removeFromCart = (cartKey) => {
    if (!binAnswers(cartKey)) return;
    clearCartValidationSummary();
    delete cartQuantityLimits[cartKey];
    removeLineWithUndo(cartKey);
  };
  window.undoCartRemoval = (cartKey) => {
    const place = removedLines.find(({ key }) => key === cartKey);
    if (!place) return;
    removedLines = removedLines.filter((each) => each !== place);
    undoCartChange(place.before, place.after);
  };
  window.editCartLine = (cartKey) => {
    const item = cartStore.get().items[cartKey];
    if (item) {
      // Session storage, not the URL: the inputs are buyer content.
      writeCartLineEdit({
        lineKey: cartKey,
        productId: item.id,
        variantId: item.variantId,
        quantity: item.quantity,
        properties: cartLinePropertyInputs(item),
        ...purchaseOptionsField(item),
      });
    }
    return true;
  };
  window.removeCartIssueItem = (cartKey) => {
    clearCartValidationSummary();
    delete cartValidationIssues[cartKey];
    delete cartQuantityLimits[cartKey];
    removeCartItemByKey(cartKey);
  };
  window.reduceCartIssueItem = (cartKey) => {
    const issue = (cartValidationIssues[cartKey] ?? []).find(
      (item) => item.action === "reduce_quantity",
    );
    clearCartValidationSummary();
    if (
      typeof issue?.availableQuantity !== "number" ||
      issue.availableQuantity < 1
    ) {
      delete cartValidationIssues[cartKey];
      removeCartItemByKey(cartKey);
      return;
    }
    delete cartValidationIssues[cartKey];
    updateCartItemByKey(cartKey, { quantity: issue.availableQuantity });
  };
  window.refreshCartIssueItem = (cartKey) => {
    const issue = (cartValidationIssues[cartKey] ?? []).find(
      (item) => item.action === "refresh_item",
    );
    if (typeof issue?.currentPrice !== "number") return;
    clearCartValidationSummary();
    delete cartValidationIssues[cartKey];
    updateCartItemByKey(cartKey, {
      price: issue.currentPrice,
      name: issue.productName || undefined,
    });
  };
  const applyBulkCartRepair = (action: BulkCartRepairAction) => {
    // Its buttons were drawn by the same words.
    const keys = refusalWords?.selectCartKeysForBulkRepair(cartValidationIssues, action) ?? [];
    keys.forEach((cartKey) => {
      if (action === "remove") {
        window.removeCartIssueItem?.(cartKey);
      } else if (action === "reduce_quantity") {
        window.reduceCartIssueItem?.(cartKey);
      } else {
        window.refreshCartIssueItem?.(cartKey);
      }
    });
    if (keys.length > 0) {
      void validateCartSnapshot();
    }
  };
  window.bulkRemoveCartIssueItems = () => applyBulkCartRepair("remove");
  window.bulkReduceCartIssueItems = () =>
    applyBulkCartRepair("reduce_quantity");
  window.bulkRefreshCartIssueItems = () => applyBulkCartRepair("refresh_item");
  // The drawn lines' controls call these by name (no inline handlers).
  installCartCalls();

  let cartSubscriptionIsLive = false;
  let lastItemsJson = JSON.stringify(cartStore.get().items);
  let lines = Object.keys(cartStore.get().items).length;
  cartStoreUnsubscribe = cartStore.subscribe((state) => {
    // Nanostores invokes subscribers once immediately. Initialization already
    // renders and validates the hydrated cart below, so treating that first
    // observation as a mutation schedules a duplicate serial validation.
    if (!cartSubscriptionIsLive) {
      cartSubscriptionIsLive = true;
      return;
    }
    const itemsJson = JSON.stringify(state.items);
    const itemsChanged = itemsJson !== lastItemsJson;
    // A check's own prices are what is known too: another tab putting its own back is then a change.
    lastItemsJson = itemsJson;
    const linesNow = Object.keys(state.items).length;
    if (itemsChanged) numberTapped = linesNow === lines;
    lines = linesNow;
    if (isApplyingCartSnapshot) return;
    if (itemsChanged) changesSinceTotal += 1;
    // Two tabs may stand in two countries: only the one the buyer is in prices the cart they share, or each
    // answer would wake the other for ever. This one shows the lines, and asks once the buyer is back.
    const waits = cartFollowsAnotherTab() && !document.hasFocus();
    void renderCartItems(!waits);
    updateCheckoutButtonState();
    handleAbandonedCheckout();
    // A code change only needs a new quote; stock needs checking only when lines change.
    if (itemsChanged) {
      clearDiscountMessageForCartChange();
      if (waits) checkOnReturn(runtimeSignal);
      else scheduleCartValidation();
    }
  });

  // A lost connection is back: what could not be checked is checked, without a press or a reload.
  window.addEventListener("online", scheduleCartValidation, { signal: runtimeSignal });
  window.addEventListener(
    "shippingLocationChange",
    (e) => {
      const detail = (e as CustomEvent<ShippingMethodDetail | null>).detail;
      window.lastShippingEventDetail = detail ?? undefined;
      void updateTotals();
      handleAbandonedCheckout();
      // The quote prices and checks the new choice. A refusal on screen may belong to the previous one, and
      // without an address nothing is quoted: only then the cart check asks too.
      if (detail && (hasBlockingCartIssues() || !cartTaxQuoteInput())) scheduleCartValidation();
    },
    { signal: runtimeSignal },
  );

  window.addEventListener(
    "checkout-location-change",
    (event) => {
      latestCheckoutLocation = (event as CustomEvent<LocationSelection>).detail;
      if (latestCheckoutLocation.zoneId) attemptToTrackInitiateCheckout();
      // Totals follow the delivery options, which re-read the rates for this
      // address and announce the choice with `shippingLocationChange`.
      handleAbandonedCheckout();
    },
    { signal: runtimeSignal },
  );

  document.getElementById("discountForm")?.addEventListener(
    "submit",
    (e) => {
      e.preventDefault();
      void handleApplyDiscount();
    },
    { signal: runtimeSignal },
  );
  const discountCodeInput = document.getElementById("discountCodeInput");
  if (discountCodeInput) onTextEdit(discountCodeInput, clearDiscountMessage, { signal: runtimeSignal });
  document.getElementById("customerPhone-input")?.addEventListener(
    "blur",
    () => attemptToTrackInitiateCheckout(),
    { signal: runtimeSignal },
  );

  const checkoutForm = document.getElementById("checkoutForm");
  if (checkoutForm) onTextEdit(checkoutForm, () => handleAbandonedCheckout(), { signal: runtimeSignal });

  // Lines paint straight from the saved cart; the availability check's
  // answer lands inside each line's fixed status slot and below the totals.
  // Its app blocks are drawn with the lines when it answers within
  // FIRST_REVEAL_WAIT_MS; a slower check never holds the lines longer.
  // Only a store with an app that draws a block on the page holds the lines, and only until the room of each
  // block is known (remembered from the last view) or the check's blocks are drawn, at most FIRST_REVEAL_WAIT_MS.
  const pageRoot = document.getElementById("cartPageRoot");
  const blocksRoot = pageRoot && cartHasAppBlocks(pageRoot) && Object.keys(cartStore.get().items).length > 0 ? pageRoot : null;
  firstRevealHeld = blocksRoot !== null;
  if (blocksRoot) prepareBuyerUi();
  let checked: Promise<boolean> | null = null;
  try {
    await renderCartItems();
    if (applyPendingCartRepairState()) {
      await renderCartItems();
    }
    // The totals may have asked for this check already (the cart's discounts before an address).
    checked = checkCartNow();
    if (blocksRoot && !reserveKnownBlockHeights(blocksRoot)) {
      await Promise.race([checked.then(() => buyerUiDrawn()), new Promise((done) => setTimeout(done, FIRST_REVEAL_WAIT_MS))]).catch(() => undefined);
    }
  } finally {
    if (blocksRoot) {
      firstRevealHeld = false;
      syncCartPagePresentation(true);
    }
  }
  // The rooms go once the check's and the first quote's blocks are drawn; their heights are remembered for the next view.
  if (blocksRoot) void checked?.then(() => buyerUiDrawn()).then(() => cartTotalsSettled()).then(() => buyerUiDrawn()).then(() => settleBlockHeights(blocksRoot), () => undefined);
  await (checked ?? checkCartNow());
  await recoveryCheck;
  updateCheckoutButtonState();
}

export async function resumeCartPageFromHistory(): Promise<void> {
  hostedPaymentRecoverySession = readHostedPaymentRecoverySession();
  isApplyingCartSnapshot = true;
  try {
    syncCartFromStorage();
  } finally {
    isApplyingCartSnapshot = false;
  }
  renderCheckoutRecoveryNotice();
  const recoveryCheck = refreshCheckoutRecovery(cartRuntimeAbortController?.signal ?? new AbortController().signal);
  syncCheckoutIdInput();
  if (Object.keys(cartStore.get().items).length > 0) {
    await validateCartSnapshot();
  } else {
    await renderCartItems();
  }
  await recoveryCheck;
  updateCheckoutButtonState();
}

// Window augmentations for cart handlers are declared in env.d.ts
