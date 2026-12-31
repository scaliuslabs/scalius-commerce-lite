// /account/orders/[id]: where the order is, what was bought, delivery,
// payment (with a link to pay what is due) and order help.

import { builtInWords } from "@/lib/country-name";
import { checkoutText, pageDigits, pageOrderNumber, pagePhone, typedQuantity } from "@/lib/checkout-text";
import { readAddOnRows } from "@scalius/shared/add-on-totals";
import { addOnDocumentRows } from "@scalius/shared/add-on-document";
import { addOnRowHtml } from "@/lib/add-on-row";
import {
  createCustomerOrderSupportRequest,
  getCustomerOrderDetail,
  getCustomerSession,
  type CustomerOrderDetail,
  type CustomerOrderShipment,
  type CustomerOrderSupportRequestType,
} from "@/lib/api/customer-auth";
import {
  accountMoney,
  accountOfflineMessage,
  accountShipmentStatusText,
  formatAccountDate,
  formatOrderPlaces,
  orderPaymentLine,
  presentOrderTracking,
  requestLabel,
  requestReason,
  refundUpdateText,
} from "@/lib/account-format";
import { expectedDeliveryLine } from "@/lib/expected-delivery";
import { orderIsClosed, cashAtTheDoor, orderIsOnItsWay } from "@/lib/order-success-state";
import { accountCopy } from "@/lib/account-copy";
import { formatCount, formatStoreDateTime, pageLanguage, storeRegion } from "@/lib/store-time-zone";
import { presentCheckoutAttributes } from "@scalius/shared/plugins/checkout-attribute-text";
import { buyAgain as putOrderInCart } from "@/lib/account-buy-again";
import { accountPill, orderStatusTone } from "@/lib/account-ui";
import { getProductImageUrl } from "@/lib/product-media";
import { escapeHtml } from "@scalius/shared/html-escape";
import { fromMinor } from "@scalius/shared/money";

import { ENGLISH_CHECKOUT_LANGUAGE_DATA, type CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { placedOrderRows } from "@/lib/placed-order-rows";
import { isFreeOrderLine } from "@scalius/shared/order-money-presentation";
import { orderShowsLineDiscounts, presentedLineTotalMinor } from "@/lib/order-line-discounts";
import { lineExtrasMarkup } from "@/lib/order-line-extras";
import {
  orderProgressMarkup,
  orderShipmentMarkup,
  orderTimelineMarkup,
  parcelContentsText,
  safeTrackingUrl,
  type OrderTrackingText,
} from "@/lib/order-tracking-markup";
import {
  groupOrderLines,
  orderLineGroupStatusText,
  orderLinePropertyRows,
  resolveOrderDeliveryBlock,
  showsOrderLineGroupHeadings,
  cancellationRequestText,
} from "@/lib/order-line-groups";
import { buyerLineAddOnRows, readBuyerLineAddOns, rowItemsOnly } from "@scalius/shared/buyer-line-add-on-text";
import { orderEntries, withoutBundleEntry, type OrderEntry } from "@/lib/order-bundles";
import { payCopy } from "@/lib/pay-copy";
import { pagePath } from "@/lib/presence-url";
import { longAnswerHtml, longAnswerWords } from "@/lib/long-answer";
import type { MoneySummaryRow } from "@/lib/money-summary-order";
import { getOrderReceiptReturnAddressText, getOrderReceiptSupportActionLabel } from "@/lib/order-success-localization";
import type { ServedGateway } from "@/lib/checkout/gateway-presentation";
import { writeWishDays } from "@/lib/order-wish-days";
import { renderBuyerUiWhenNeeded } from "@/lib/buyer-ui/lazy";
import { buyerOrderStatusText } from "@/lib/buyer-order-words";
import { groundAttribute } from "@/lib/photo-ground";

/** The customer order-detail payload, including the buyer tracking fields. */
export type AccountOrderDetail = CustomerOrderDetail;

/**
 * The order's payment facts plus the detail's `giftCardTenders` (optional:
 * read defensively until every client carries it).
 */
function paymentFacts(detail: AccountOrderDetail) {
  return { ...detail.order, charges: detail.charges, buyerView: detail.buyerView, giftCardTenders: (detail as { giftCardTenders?: unknown }).giftCardTenders };
}

type DetailWindow = Window & {
  __scaliusOrderDetailRun?: number;
};
const detailWindow = window as DetailWindow;

/**
 * The checkout language the page embeds (`#orderCheckoutCopy`, the store's
 * language with the merchant's wording); English when it is missing.
 */
let copy: CheckoutLanguageData = ENGLISH_CHECKOUT_LANGUAGE_DATA;

/** The store's methods by name (`#orderGateways`): an app's method reads by its own. */
let gateways: ServedGateway[] | null = null;
function readCheckoutCopy(): void {
  try {
    const parsed = JSON.parse(document.getElementById("orderCheckoutCopy")?.textContent ?? "null") as Partial<CheckoutLanguageData> | null;
    copy = parsed && typeof parsed === "object" ? { ...ENGLISH_CHECKOUT_LANGUAGE_DATA, ...parsed } : ENGLISH_CHECKOUT_LANGUAGE_DATA;
  } catch {
    copy = ENGLISH_CHECKOUT_LANGUAGE_DATA;
  }
  try {
    gateways = JSON.parse(document.getElementById("orderGateways")?.textContent ?? "null") as ServedGateway[] | null;
  } catch {
    gateways = null;
  }
}

let currentDetail: AccountOrderDetail | null = null;
let supportLoading = false;
let selectedSupportType: CustomerOrderSupportRequestType | null = null;
function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function writeError(result: { status?: number; error?: string }, fallback: string): string {
  return !result.status || result.status >= 500 ? accountOfflineMessage() : result.error || fallback;
}

function trackingText(): OrderTrackingText {
  return {
    done: copy.orderTrackingStepDoneText,
    trackingId: copy.orderTrackingIdText,
    trackWithCourier: copy.orderTrackWithCourierText,
    formatDate: (iso) => formatAccountDate(iso),
  };
}

/** The courier's page the API gives with the shipment (couriers declare it; the store never guesses one). */
function trackingUrl(shipment: CustomerOrderShipment): string | null {
  return safeTrackingUrl(shipment.trackingUrl, window.location.origin);
}

// ---------- order help ----------

function supportReasons(type: CustomerOrderSupportRequestType): readonly string[] {
  const words = accountCopy().order;
  return type === "cancel_pre_shipment" ? words.cancelReasons : words.returnReasons;
}

function setSupportError(message: string | null): void {
  const el = byId("orderSupportFormError");
  if (!el) return;
  el.textContent = message ?? "";
  el.classList.toggle("hidden", !message);
}

function setSupportButton(label: string, disabled = false): void {
  const button = byId<HTMLButtonElement>("orderSupportSubmit");
  if (!button) return;
  button.textContent = label;
  button.disabled = disabled;
}

function hideSupportForm(): void {
  selectedSupportType = null;
  supportLoading = false;
  setSupportError(null);
  setSupportButton(accountCopy().order.submit);
  const message = byId<HTMLTextAreaElement>("orderSupportMessage");
  if (message) message.value = "";
  byId("orderSupportForm")?.classList.add("hidden");
}

function openSupportForm(type: CustomerOrderSupportRequestType): void {
  const action = currentDetail?.supportRequestActions.find((item) => item.type === type);
  if (!action?.eligible || supportLoading) return;
  selectedSupportType = type;
  setSupportError(null);
  setSupportButton(accountCopy().order.submit);
  const title = byId("orderSupportFormTitle");
  if (title) title.textContent = getOrderReceiptSupportActionLabel(action.type, copy);
  const reasons = byId("orderSupportReasons");
  if (reasons) {
    reasons.innerHTML = supportReasons(type).map((reason) => `
      <label class="flex min-h-control items-center gap-field text-sm text-foreground">
        <input type="radio" name="orderSupportReason" value="${escapeHtml(reason)}" class="h-4 w-4 accent-foreground" />
        ${escapeHtml(reason)}
      </label>`).join("");
  }
  // A return names its items: each delivered line, with how many come back (buyer QA m4).
  const lines = type === "return" ? action.returnableItems ?? [] : [];
  const itemsField = byId("orderSupportItemsField");
  const itemsList = byId("orderSupportItems");
  if (itemsField) itemsField.hidden = lines.length === 0;
  if (itemsList) {
    const words = accountCopy().order;
    itemsList.innerHTML = lines.map((line) => {
      const name = line.variantLabel ? `${line.productName} (${line.variantLabel})` : line.productName;
      return `
      <div class="flex min-h-control items-center gap-field text-sm text-foreground">
        <input type="checkbox" name="orderSupportItem" value="${escapeHtml(line.orderItemId)}" id="returnItem-${escapeHtml(line.orderItemId)}" class="h-4 w-4 accent-foreground" />
        <label for="returnItem-${escapeHtml(line.orderItemId)}" class="min-w-0 flex-1">${escapeHtml(name)}</label>
        ${line.quantity > 1 ? `<input inputmode="numeric" autocomplete="off" value="${pageDigits("1")}" data-return-max="${line.quantity}" data-return-quantity="${escapeHtml(line.orderItemId)}" aria-label="${escapeHtml(words.returnQuantityFor.replace("{name}", name))}" class="${RETURN_QUANTITY_CLASS}" />` : ""}
      </div>`;
    }).join("");
  }
  const message = byId<HTMLTextAreaElement>("orderSupportMessage");
  if (message) message.value = "";
  byId("orderSupportForm")?.classList.remove("hidden");
  (itemsList?.querySelector("input") ?? reasons?.querySelector("input"))?.focus();
}

const RETURN_QUANTITY_CLASS = "h-11 w-20 rounded-control border border-input bg-background px-pair text-end tabular-nums";

/** The chosen return lines; null when the form names items but none is chosen. */
function chosenReturnItems(): Array<{ orderItemId: string; quantity: number }> | null | undefined {
  const field = byId("orderSupportItemsField");
  if (!field || field.hidden) return undefined;
  const chosen = [...document.querySelectorAll<HTMLInputElement>('input[name="orderSupportItem"]:checked')].map((box) => {
    const quantityInput = document.querySelector<HTMLInputElement>(`input[data-return-quantity="${CSS.escape(box.value)}"]`);
    return { orderItemId: box.value, quantity: quantityInput ? typedQuantity(quantityInput.value, Number(quantityInput.dataset.returnMax)) : 1 };
  });
  return chosen.length > 0 ? chosen : null;
}

/** What a request asks of the store, in the page's language: the API's own sentences are English. */
function requestText(action: AccountOrderDetail["supportRequestActions"][number], order: AccountOrderDetail["order"]): string {
  const words = accountCopy().order;
  if (!action.eligible) return words.requestUnavailable;
  if (action.type === "cancel_pre_shipment") return cancellationRequestText(order, copy);
  return action.type === "return" ? words.returnRequestHelp : words.refundRequestHelp;
}

function renderSupport(detail: AccountOrderDetail): void {
  // A closed order (cancelled, refunded) offers no request: no "Send a request" line for it.
  const canRequest = detail.supportRequestActions.length > 0;
  const intro = byId("orderSupportIntro");
  if (intro) {
    // The store's own words, else the page language's.
    intro.textContent = canRequest ? detail.supportRequestIntro ?? accountCopy().order.helpIntro : "";
    intro.hidden = !canRequest;
  }
  const requests = byId("orderSupportRequests");
  if (requests) {
    const returnAddress = (request: { goodsAwaited?: boolean }) => {
      const text = getOrderReceiptReturnAddressText(request, requests.dataset.storeAddress, copy);
      return text ? `<p class="mt-tie text-foreground">${escapeHtml(text)}</p>` : "";
    };
    requests.innerHTML = detail.supportRequests.map((request) => `
      <article class="rounded-card border border-border p-inside text-sm">
        <h3 class="font-normal text-foreground">${escapeHtml(requestLabel(request.type, request.status))}</h3>
        <p class="mt-tie text-muted-foreground">${escapeHtml(requestReason(request.reason))}</p>${returnAddress(request)}
        <time class="mt-tie block text-muted-foreground" datetime="${escapeHtml(request.submittedAt || request.createdAt || "")}">${escapeHtml(formatAccountDate(request.submittedAt || request.createdAt))}</time>
      </article>`).join("");
  }
  const actions = byId("orderSupportActions");
  if (actions) {
    actions.hidden = !canRequest;
    actions.innerHTML = detail.supportRequestActions.map((action) => `
      <button type="button" data-support-request-type="${escapeHtml(action.type)}" ${action.eligible ? "" : "disabled"} class="min-h-control rounded-card border border-border px-inside py-pair text-start text-sm transition-colors ${action.eligible ?"text-foreground hover:bg-muted" : "cursor-not-allowed text-muted-foreground"}">
        <span class="font-normal">${escapeHtml(getOrderReceiptSupportActionLabel(action.type, copy))}</span>
        <span class="mt-0.5 block text-muted-foreground">${escapeHtml(requestText(action, detail.order))}</span>
      </button>`).join("");
  }
  const selected = detail.supportRequestActions.find((action) => action.type === selectedSupportType);
  if (!selected?.eligible) hideSupportForm();
}

async function submitSupportRequest(): Promise<void> {
  const detail = currentDetail;
  if (!detail || supportLoading || !selectedSupportType) return;
  const reason = document.querySelector<HTMLInputElement>('input[name="orderSupportReason"]:checked')?.value ?? "";
  const message = byId<HTMLTextAreaElement>("orderSupportMessage")?.value.trim() || null;
  const words = accountCopy().order;
  const items = chosenReturnItems();
  if (items === null) {
    setSupportError(words.chooseReturnItems);
    document.querySelector<HTMLInputElement>('input[name="orderSupportItem"]')?.focus();
    return;
  }
  if (!reason) {
    setSupportError(words.chooseReason);
    return;
  }
  if (reason === words.other && !message) {
    setSupportError(words.tellStore);
    byId("orderSupportMessage")?.focus();
    return;
  }
  supportLoading = true;
  setSupportError(null);
  setSupportButton(words.submitting, true);
  const result = await createCustomerOrderSupportRequest(detail.order.id, { type: selectedSupportType, reason, message, ...(items ? { items } : {}) });
  supportLoading = false;
  if (!result.success) {
    setSupportError(writeError(result, words.requestFailed));
    setSupportButton(words.submit);
    return;
  }
  hideSupportForm();
  await loadOrderDetail();
}

// ---------- buy again ----------

/** The order list's Buy again link lands here with this hash. */
const BUY_AGAIN_HASH = "#buy-again";

async function buyAgain(): Promise<void> {
  const button = byId<HTMLButtonElement>("orderBuyAgain");
  const message = byId("orderBuyAgainMessage");
  if (!currentDetail || !button || button.ariaBusy === "true") return;
  // Not `disabled`: that would take the keyboard's place, which the cart gives back when it closes.
  button.ariaBusy = "true";
  if (message) message.textContent = "";
  const status = await putOrderInCart({ currencyCode: currentDetail.order.currencyCode ?? null, lines: currentDetail.items });
  button.ariaBusy = null;
  if (message) message.textContent = status;
}

// ---------- page ----------

function renderProgress(detail: AccountOrderDetail): void {
  const progress = byId("orderProgress");
  // The API's steps and updates in the page's words (by their keys), then
  // pickup and no-delivery orders track as "Ready for pickup"/"Picked up" or "Preparing"/"Completed".
  const worded = presentOrderTracking(detail, detail.order, copy);
  if (progress && worded.progress) progress.innerHTML = orderProgressMarkup(worded.progress, trackingText());
  renderNext(detail);
  const timeline = byId("orderTimeline");
  if (timeline) timeline.innerHTML = orderTimelineMarkup(worded.timeline, trackingText());
}

/** "Quantity: 2 × ৳2,450", as the receipt says it. */
const quantityTimes = (count: number, unit: string): string => `${checkoutText(copy.orderReceiptQuantityText, { quantity: formatCount(count) })} × ${unit}`;

/** An order on its way to the door: its day, the cash to have ready, and one press to change either; else none of it. */
function renderNext(detail: AccountOrderDetail): void {
  const next = byId("orderNext");
  if (!next) return;
  const { order, buyerView } = detail;
  const onItsWay = orderIsOnItsWay({ ...order, buyerView });
  const cash = cashAtTheDoor({ buyerView, balanceDue: orderPaymentLine(paymentFacts(detail), copy, gateways).balanceDue });
  const say = (id: string, line: string) => {
    const element = byId(id);
    if (!element) return;
    element.textContent = line;
    element.classList.toggle("hidden", !line);
  };
  say("orderExpectedDelivery", onItsWay ? expectedDeliveryLine(order, detail.progress) : "");
  say("orderHaveReady", onItsWay && cash > 0 ? checkoutText(byId("orderHaveReady")?.dataset.text ?? "", { amount: accountMoney(cash, order.currencyCode) }) : "");
  // An order that waits for its payment: that is what the buyer has to do, so it stands first and its button in the box.
  const awaited = Boolean(buyerView.paymentAction) && (buyerView.kind === "payment_pending" || buyerView.kind === "payment_issue");
  say("orderToPay", awaited ? orderPaymentLine(paymentFacts(detail), copy, gateways).state : "");
  const pay = byId("orderPay");
  if (pay) (awaited ? next : byId("orderPayment")?.parentElement)?.append(pay);
  next.querySelector<HTMLElement>("[data-order-wishes]")?.toggleAttribute("hidden", !onItsWay);
  // Another day begins where the promise does.
  if (onItsWay) writeWishDays(next, order.expectedDelivery);
  // The shop reads at once which order the chat is about.
  const chat = next.querySelector<HTMLAnchorElement>("[data-order-wishes] a");
  if (chat) chat.href = chat.href.replace(encodeURIComponent("{orderNumber}"), encodeURIComponent(pageOrderNumber(order.orderNumber, order.id)));
  next.classList.toggle("hidden", !onItsWay && !awaited);
}

function renderItemsAndSummary(detail: AccountOrderDetail): void {
  const { order } = detail;
  const places = order.currencyDecimalPlaces;
  const minor = (value: number) => accountMoney(fromMinor(value, places), order.currencyCode);
  const items = byId("orderItems");
  // An order-level promotion is one line in the summary, never a discount on each item.
  const showsLineDiscounts = orderShowsLineDiscounts(detail.discounts);
  const words = accountCopy().order;
  // The apps' add-ons as their own summary rows (the server's, from the order's frozen lines): the rows then show the items alone.
  // One decision for the order, and the receipt's, emails' and invoices' rows and words (`addOnDocumentRows`):
  // rows only when every row's add-ons fit its amount; lib/add-on-row.ts draws each.
  const addOns = addOnDocumentRows(order.subtotalAmountMinor ?? 0, readAddOnRows(detail.addOns), {
    money: minor,
    language: pageLanguage(),
    lines: detail.items.map((item) => ({ grossSubtotalMinor: item.lineSubtotalMinor ?? null, addOns: (item as { addOns?: unknown }).addOns })),
  });
  const addOnsInSummary = addOns.rows.length > 0;
  if (items) {
    type Row = AccountOrderDetail["items"][number];
    const answerWords = longAnswerWords(pageLanguage());
    /** A row's own amounts: what the apps charged on it is a summary row, never part of its price. */
    const amountsOf = (item: Row) => rowItemsOnly(item.lineSubtotalMinor != null
      ? { unitPriceMinor: item.unitPriceMinor ?? null, grossSubtotalMinor: item.lineSubtotalMinor, discountMinor: item.discountAmountMinor ?? 0 }
      : null, item, addOnsInSummary);
    const rowsMarkup = (rows: ReturnType<typeof orderLinePropertyRows>) => rows.length > 0
      ? `<ul class="text-muted-foreground">${rows.map((row) => `<li class="break-words">${longAnswerHtml(row.text, answerWords, `<span class="text-foreground">${escapeHtml(row.label)}:</span> ${escapeHtml(row.value)}${row.surcharge ? ` (${escapeHtml(row.surcharge)})` : ""}`)}</li>`).join("")}</ul>`
      : "";
    const addOnRowsOf = (rows: readonly Row[]) => buyerLineAddOnRows(
      rows.flatMap((row) => readBuyerLineAddOns((row as { addOns?: unknown }).addOns)),
      { label: copy.lineAddOnText, money: minor, language: pageLanguage() },
    );
    const nameMarkup = (item: Row) => {
      const name = escapeHtml(item.productName || words.product);
      return item.productSlug
        ? `<a href="${escapeHtml(pagePath(`/products/${encodeURIComponent(item.productSlug)}`))}" class="link text-foreground" data-part="line-title">${name}</a>`
        : `<p class="font-normal text-foreground" data-part="line-title">${name}</p>`;
    };
    // The image in its box, as the cart draws it: a theme sizes the box and fits the image in it.
    const image = (item: Row) => `<div class="h-16 w-16 shrink-0 overflow-hidden rounded-control photo-table" data-part="line-image"${groundAttribute(item.productImage)}><img src="${escapeHtml(getProductImageUrl(item.productImage, 128))}" alt="" class="photo" loading="lazy" /></div>`;
    // The apps' blocks for one row (`order.line.after`, keyed by the row's id as the API keys them), under it.
    const lineTarget = (item: Row) => {
      const name = item.productName || words.product;
      return `<div data-buyer-ui-target="order.line.after" data-buyer-ui-line="${escapeHtml(item.id)}" data-buyer-ui-line-name="${escapeHtml(item.variantLabel ? `${name} (${item.variantLabel})` : name)}" class="mt-pair grid gap-pair" hidden></div>`;
    };
    // Files, keys, card codes, the store's message and the review form get the line's full width.
    const extrasOf = (item: Row) => lineExtrasMarkup(item, { orderId: order.id, access: "account", languageData: copy });
    const priceMarkup = (amounts: ReturnType<typeof amountsOf>, fallback: number) => {
      const total = amounts ? minor(presentedLineTotalMinor(amounts, showsLineDiscounts)) : accountMoney(fallback, order.currencyCode);
      // A free gift reads its full price struck, then zero.
      const struck = amounts && isFreeOrderLine(amounts) ? `<s class="me-tie text-muted-foreground">${escapeHtml(minor(amounts.grossSubtotalMinor))}</s>` : "";
      return `<p class="shrink-0 text-sm font-normal tabular-nums text-foreground" data-part="line-price">${struck}${escapeHtml(total)}</p>`;
    };
    const lineMarkup = (item: Row) => {
      // A kit's item charged as two lines is one row here, its unit price null when its total does not divide.
      const amounts = amountsOf(item);
      const unit = amounts?.unitPriceMinor != null ? minor(amounts.unitPriceMinor) : amounts
        ? minor(Math.round(amounts.grossSubtotalMinor / Math.max(1, item.quantity)))
        : accountMoney(item.unitPrice, order.currencyCode);
      // Buyer inputs (display only, escaped), then what the apps charged on the row: its `addOns`, the one place a row says it.
      const properties = [
        ...orderLinePropertyRows(item.properties, (property) => minor(property.priceMinor), copy, (item as { addOns?: unknown }).addOns),
        ...addOnRowsOf([item]),
      ];
      const extras = extrasOf(item);
      return `<li class="py-inside first:pt-0 last:pb-0" data-part="line"><div class="flex gap-field">
        ${image(item)}
        <div class="min-w-0 flex-1 text-sm">
          ${nameMarkup(item)}
          <div data-part="line-details">
            ${item.variantLabel ? `<p class="text-muted-foreground">${escapeHtml(item.variantLabel)}</p>` : ""}
            ${rowsMarkup(properties)}
            <p class="text-muted-foreground">${escapeHtml(quantityTimes(item.quantity, unit))}</p>
            ${showsLineDiscounts && (item.discountAmountMinor ?? 0) > 0 ? `<p class="text-muted-foreground">${escapeHtml(words.lineDiscount(minor(item.discountAmountMinor!)))}</p>` : ""}
          </div>
        </div>
        ${priceMarkup(amounts, item.lineTotal)}
      </div>${extras ? `<div class="text-sm sm:ps-19">${extras}</div>` : ""}${lineTarget(item)}</li>`;
    };
    /**
     * One bundle as the buyer bought it: its name, sets and price once, the
     * add-ons charged on it once, then each item with what only it has (how
     * many each set holds, its inputs, its delivery state, its keys, the
     * store's message, its review).
     */
    const bundleMarkup = (entry: Extract<OrderEntry<Row>, { kind: "bundle" }>) => {
      const rows = entry.rows;
      const amounts = rows.map(amountsOf);
      const exact = amounts.every((amount) => amount !== null);
      const totalMinor = exact ? amounts.reduce((sum, amount) => sum + presentedLineTotalMinor(amount!, showsLineDiscounts), 0) : null;
      const total = totalMinor ?? rows.reduce((sum, row) => sum + row.lineTotal, 0);
      const units = entry.units;
      const perSet = units && totalMinor !== null && totalMinor % units === 0 ? minor(totalMinor / units) : null;
      const quantity = units ? (perSet ? quantityTimes(units, perSet) : words.sets(formatCount(units))) : "";
      const itemMarkup = (item: Row) => {
        const status = orderLineGroupStatusText(groupOrderLines([item], order, copy)[0] ?? { statusLabel: null, progressLabel: null });
        // How many each set holds; the row's units when the sets are not known.
        const each = item.bundle?.perUnit && entry.units ? words.perSet(formatCount(item.bundle.perUnit)) : words.sets(formatCount(item.quantity));
        const extras = extrasOf(item);
        return `<li class="py-inside first:pt-0 last:pb-0" data-bundle-item><div class="flex gap-field">
          ${image(item)}
          <div class="min-w-0 flex-1 text-sm">
            ${nameMarkup(item)}
            <div data-part="line-details">
              ${item.variantLabel ? `<p class="text-muted-foreground">${escapeHtml(item.variantLabel)}</p>` : ""}
              ${rowsMarkup(orderLinePropertyRows(withoutBundleEntry(item.properties), (property) => minor(property.priceMinor), copy, rows.flatMap((row) => { const addOns = (row as { addOns?: unknown }).addOns; return Array.isArray(addOns) ? addOns : []; })))}
              <p class="text-muted-foreground">${escapeHtml([each, status].filter(Boolean).join(" · "))}</p>
            </div>
          </div>
        </div>${extras ? `<div class="text-sm sm:ps-19">${extras}</div>` : ""}${lineTarget(item)}</li>`;
      };
      return `<li class="py-inside first:pt-0 last:pb-0" data-order-bundle="${escapeHtml(entry.bundle.id)}" data-part="line">
        <div class="flex gap-field">
          <div class="min-w-0 flex-1 text-sm">
            <p class="font-normal text-foreground" data-part="line-title">${escapeHtml(entry.bundle.title)}</p>
            <div data-part="line-details">
              ${rowsMarkup(addOnRowsOf(rows))}
              ${quantity ? `<p class="text-muted-foreground">${escapeHtml(quantity)}</p>` : ""}
            </div>
          </div>
          <p class="shrink-0 text-sm font-normal tabular-nums text-foreground" data-part="line-price">${escapeHtml(totalMinor !== null ? minor(totalMinor) : accountMoney(total, order.currencyCode))}</p>
        </div>
        <ul class="mt-field divide-y divide-border border-s-2 border-border ps-inside">${rows.map(itemMarkup).join("")}</ul>
      </li>`;
    };
    const entryMarkup = (entry: OrderEntry<Row>) => entry.kind === "row" ? lineMarkup(entry.row) : bundleMarkup(entry);
    const entries = orderEntries(detail.items);
    const groups = groupOrderLines(detail.items, order, copy);
    // A bundle sits whole in the group of its first item, never split across groups.
    const typeOf = (entry: OrderEntry<Row>) => groupOrderLines([entry.kind === "row" ? entry.row : entry.rows[0]!], order, copy)[0]?.type;
    items.innerHTML = showsOrderLineGroupHeadings(groups)
      ? groups.flatMap((group) => {
          const members = entries.filter((entry) => typeOf(entry) === group.type);
          if (members.length === 0) return [];
          const status = orderLineGroupStatusText(group);
          return [`<li class="py-inside first:pt-0 last:pb-0" data-order-line-group="${escapeHtml(group.type)}">
        <div class="mb-field flex flex-wrap items-baseline justify-between gap-x-field gap-y-tie">
          <h3 class="text-sm font-semibold text-foreground">${escapeHtml(group.heading)}</h3>
          ${status ? `<p class="text-sm text-muted-foreground">${escapeHtml(status)}</p>` : ""}
        </div>
        <ul class="divide-y divide-border">${members.map(entryMarkup).join("")}</ul>
      </li>`];
        }).join("")
      : entries.map(entryMarkup).join("");
  }

  const summary = byId("orderSummary");
  if (summary) {
    const cell = (value: string, className = "") => `<span${className ? ` class="${className}"` : ""}>${escapeHtml(value)}</span>`;
    // Rows of label and amount, as on every money summary (an add-on row may open to its app's lines, a
    // <details>: so the summary is plain rows, never a <dl>, which holds only its terms and descriptions).
    const row = (label: string, valueHtml: string, kind: MoneySummaryRow) =>
      `<div class="flex justify-between gap-group ${kind ==="total" ? "border-t border-border pt-pair font-semibold text-foreground" : kind === "due" ? "font-semibold text-foreground" : "text-muted-foreground"}" data-summary-row="${kind}"><span${kind === "total" ? ' data-part="summary-total-label"' : ""}>${escapeHtml(label)}</span><span class="text-end tabular-nums">${valueHtml}</span></div>`;
    const money = (value: number) => accountMoney(value, order.currencyCode);
    const tax = order.taxAmountMinor ?? 0;
    const paymentLine = orderPaymentLine(paymentFacts(detail), copy, gateways);
    const paidInPart = paymentLine.balanceDue > 0 && order.paidAmount > 0;
    const { delivery, discounts, charges, giftCards, returned, refunded } = placedOrderRows(paymentFacts(detail), {
      shippingMinor: order.shippingAmountMinor ?? 0,
      discountMinor: order.discountAmountMinor ?? 0,
      discounts: detail.discounts,
      decimalPlaces: places,
    }, copy, minor);
    summary.innerHTML = [
      row(copy.subtotalText, cell(minor(addOns.itemsSubtotalMinor)), "subtotal"),
      ...addOns.rows.map((addOn) => addOnRowHtml(addOn, addOn.amount, "account")),
      !delivery ? "" : row(
        delivery.label,
        [
          delivery.struck ? `<s class="me-tie">${escapeHtml(delivery.struck)}</s>` : "",
          cell(delivery.value, "text-foreground"),
          delivery.codes ? ` ${cell(`(${delivery.codes})`)}` : "",
        ].join(""),
        "delivery",
      ),
      ...discounts.map((line) => row(line.label, cell(line.value, "text-foreground"), "discount")),
      ...charges.map((charge) => row(charge.label, cell(charge.value, "text-foreground"), "charge")),
      tax > 0 ? row(order.pricesIncludeTax ? words.taxIncluded(order.taxLabel || words.tax) : order.taxLabel || words.tax, cell(minor(tax)), "tax") : "",
      row(copy.totalText, cell(minor(order.totalAmountMinor ?? 0)), "total"),
      returned ? row(returned.label, cell(returned.value, "text-foreground"), "returned") : "",
      refunded ? row(refunded.label, cell(refunded.value, "text-foreground"), "refunded") : "",
      // What was paid follows the total (gift cards are payment: one row a card), then what is left.
      ...(paidInPart && giftCards.length === 0 ? [{ label: copy.orderReceiptPaidText, value: money(order.paidAmount) }] : giftCards)
        .map((paid) => row(paid.label, cell(paid.value, "text-foreground"), "paid")),
      paidInPart
        ? row(paymentLine.balanceLabel, cell(money(paymentLine.balanceDue)), "due")
        : "",
    ].join("");
  }
}

function renderDelivery(detail: AccountOrderDetail): void {
  const { order } = detail;
  const words = accountCopy().order;
  const block = resolveOrderDeliveryBlock(order, copy);
  const heading = byId("deliveryHeading");
  if (heading) {
    heading.textContent = block.mode === "pickup" ? block.heading : block.mode === "none" ? copy.orderReceiptDeliveryText : copy.orderReceiptDeliveryDetailsText;
  }
  const address = byId("orderAddress");
  if (address) {
    const lines = block.mode === "pickup"
      ? [
          order.shippingMethodName,
          block.location,
          block.hours ? `${block.hoursLabel}: ${block.hours}` : null,
          block.notReady,
        ]
      : block.mode === "none"
        ? [block.text]
        : [
            block.address,
            formatOrderPlaces(order, builtInWords()),
            order.shippingMethodName ? words.deliveryMethod(order.shippingMethodName) : null,
          ];
    address.innerHTML = [
      order.customerName,
      order.customerPhone ? pagePhone(order.customerPhone) : null,
      ...lines,
    ].filter(Boolean).map((line) => `<p>${escapeHtml(String(line))}</p>`).join("");
  }
  const note = byId("orderNote");
  if (note) {
    note.classList.toggle("hidden", !order.notes);
    note.innerHTML = order.notes
      ? `<p class="font-normal text-foreground">${escapeHtml(copy.orderReceiptNoteText)}</p><p class="whitespace-pre-line break-words text-muted-foreground">${escapeHtml(order.notes)}</p>`
      : "";
  }
  // The apps' answers the buyer gave (a delivery day and window), under the apps' words, in the page's language.
  const answers = byId("orderAppAnswers");
  if (answers) {
    const language = pageLanguage();
    answers.innerHTML = presentCheckoutAttributes(detail.appAnswers ?? {}, detail.attributeApps ?? [], {
      locale: language, defaultLocale: language, words: copy, numbers: { language: pageLanguage(), region: storeRegion() },
    }).map((group) => `<div class="mt-field border-t border-border pt-inside"><p class="font-normal text-foreground">${escapeHtml(group.appName)}</p>${group.entries
      .map((entry) => `<p class="break-words text-muted-foreground">${escapeHtml(entry.label)}: <span class="text-foreground">${escapeHtml(entry.value)}</span></p>`).join("")}</div>`).join("");
  }
  const shipments = byId("orderShipments");
  if (shipments) {
    shipments.innerHTML = detail.shipments.map((shipment) => {
      // Since when the courier says this: asking it again is no news to the buyer.
      const updated = formatAccountDate(shipment.updatedAt || shipment.createdAt);
      return orderShipmentMarkup({
        statusLabel: accountShipmentStatusText(shipment.status),
        courier: shipment.providerName || shipment.courierName,
        trackingId: shipment.trackingId,
        trackingUrl: trackingUrl(shipment),
        contents: parcelContentsText(shipment.items),
        updated: updated ? words.updated(updated) : null,
      }, trackingText());
    }).join("");
  }
}

function renderPayment(detail: AccountOrderDetail): void {
  const { order } = detail;
  // "Gift card + Cash on delivery" and "৳800 due on delivery" when cards paid part.
  const line = orderPaymentLine(paymentFacts(detail), copy, gateways);
  const words = accountCopy().order;
  const money = (value: number) => accountMoney(value, order.currencyCode);
  const payment = byId("orderPayment");
  if (payment) {
    payment.innerHTML = [
      `<p class="font-normal text-foreground">${escapeHtml(line.method)}</p>`,
      // Handed over, nothing is "due on delivery" any more, whether or not the shop has booked the cash yet.
      orderIsClosed(detail.buyerView.status) && detail.buyerView.cashDue ? "" : `<p class="text-muted-foreground">${escapeHtml(line.state)}</p>`,
      // An invoice still owed: "Payment due by November 20, 2026 (30 days to pay)", as the receipt says it.
      order.paymentTerms && line.balanceDue > 0
        ? `<p class="text-muted-foreground" data-payment-terms>${escapeHtml(checkoutText(order.paymentTerms.overdue ? copy.invoiceOverdueText : copy.invoiceDueText, {
          date: formatStoreDateTime(new Date(order.paymentTerms.dueAt), { dateStyle: "long" }),
          days: formatCount(order.paymentTerms.days),
        }))}</p>`
        : "",
      detail.cod?.collectedAmount ? `<p class="text-muted-foreground">${escapeHtml(words.collected(money(detail.cod.collectedAmount)))}</p>` : "",
      // The advance still to come; once it is here the summary says it as paid.
      detail.paymentPlan && order.paidAmount === 0 ? `<p class="text-muted-foreground">${escapeHtml(words.advance(money(detail.paymentPlan.depositAmount)))}</p>` : "",
    ].join("");
  }
  // Paid on its own page (/pay): the link shows when the store would take a payment now.
  const pay = byId("orderPay");
  if (pay) {
    pay.hidden = !detail.buyerView.paymentAction;
    // What is paid in cash is owed by nobody now: the button says that paying online is a choice, and looks like one, as on the receipt.
    const awaited = detail.buyerView.kind === "payment_pending" || detail.buyerView.kind === "payment_issue";
    const cashInHand = Boolean(detail.buyerView.cashDue) && !awaited;
    const words = payCopy(pageLanguage());
    pay.textContent = words[cashInHand ? "payInstead" : detail.buyerView.paymentAction === "pay_balance" && order.paidAmount > 0 ? "payRest" : "pay"](money(detail.paymentRecovery.amountDue));
    pay.classList.toggle("button-main", awaited);
    pay.classList.toggle("button-line", !awaited);
  }
  const refundNotice = byId("orderRefundNotice");
  if (refundNotice) {
    const active = detail.activeRefundOperation;
    refundNotice.classList.toggle("hidden", !active);
    refundNotice.innerHTML = active
      ? `<p class="font-normal">${escapeHtml(refundUpdateText(active.status, active.amount, active.currency))}</p>`
      : "";
  }
}

export function renderOrderDetail(detail: AccountOrderDetail): void {
  currentDetail = detail;
  const buyAgainMessage = byId("orderBuyAgainMessage");
  if (buyAgainMessage) buyAgainMessage.textContent = "";
  const { order } = detail;
  const words = accountCopy().order;
  const title = byId("orderTitle");
  if (title) title.textContent = words.title(pageOrderNumber(order.orderNumber, order.id));
  const subtitle = byId("orderSubtitle");
  if (subtitle) subtitle.textContent = words.placed(formatAccountDate(order.createdAt));
  const status = byId("orderStatus");
  // A finished pickup order reads "Picked up"; a service/digital-only one "Completed", never "Delivered".
  if (status) {
    // Beside the heading, on the page: it reads the page's row (the account's pill row is its cards').
    status.className = accountPill(orderStatusTone(detail.buyerView.status));
    status.textContent = buyerOrderStatusText(detail.buyerView.status, copy);
  }
  renderProgress(detail);
  renderItemsAndSummary(detail);
  renderDelivery(detail);
  renderPayment(detail);
  renderSupport(detail);
  void renderBuyerUiWhenNeeded(detail.buyerUi ?? [], { root: document, onChange: loadOrderDetail });
}

function showOnly(state: "loading" | "unauth" | "error" | "content"): void {
  for (const [id, key] of [["orderLoading", "loading"], ["orderUnauthenticated", "unauth"], ["orderError", "error"], ["orderContent", "content"]] as const) {
    byId(id)?.classList.toggle("hidden", state !== key);
  }
}

/** A missing order can't be retried; an outage can. */
function showError(title: string, message: string, retry = true): void {
  currentDetail = null;
  const titleEl = byId("orderErrorTitle");
  const messageEl = byId("orderErrorMessage");
  if (titleEl) titleEl.textContent = title;
  if (messageEl) messageEl.textContent = message;
  // The hidden attribute, not the class: the button's `inline-flex` utility
  // sorts after `hidden` and would keep it on screen.
  const retryButton = byId("orderRetry");
  if (retryButton) retryButton.hidden = !retry;
  showOnly("error");
}

export async function loadOrderDetail(): Promise<void> {
  const root = document.querySelector<HTMLElement>("[data-order-detail-page]");
  if (!root) return;
  const run = (detailWindow.__scaliusOrderDetailRun ?? 0) + 1;
  detailWindow.__scaliusOrderDetailRun = run;
  readCheckoutCopy();
  const words = accountCopy().order;
  showOnly("loading");
  const orderId = root.dataset.orderId ?? "";
  if (!orderId) return showError(words.notFound, words.linkIncomplete, false);

  const session = await getCustomerSession();
  if (detailWindow.__scaliusOrderDetailRun !== run) return;
  if (session.unavailable) return showError(words.unreachable, accountOfflineMessage());
  if (!session.authenticated) {
    currentDetail = null;
      return showOnly("unauth");
  }

  const result = await getCustomerOrderDetail(orderId, { buyerUi: true });
  if (detailWindow.__scaliusOrderDetailRun !== run) return;
  if (!result.success || !result.detail) {
    if (result.status === 401) return showOnly("unauth");
    return result.status === 404
      ? showError(words.notFound, words.notInAccount, false)
      : showError(words.unreachable, accountOfflineMessage());
  }
  try {
    renderOrderDetail(result.detail as AccountOrderDetail);
    showOnly("content");
    // "Buy again" on the order list that opened this page (before its own
    // script could add the lines): add them now, once (buyer QA m6).
    if (window.location.hash === BUY_AGAIN_HASH) {
      history.replaceState(history.state, "", window.location.pathname + window.location.search);
      void buyAgain();
    }
  } catch (error) {
    console.error("[customer-order-detail] render failed", error);
    showError(words.wentWrong, words.couldNotShow);
  }
}

/** Wires the page's controls once per page view. */
export function bindOrderDetailPage(): void {
  const on = (id: string, handler: (event: MouseEvent) => void) => {
    const element = byId(id);
    if (element) element.onclick = handler;
  };
  on("orderRetry", () => void loadOrderDetail());
  on("orderSupportActions", (event) => {
    const type = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-support-request-type]")?.dataset.supportRequestType;
    if (type === "cancel_pre_shipment" || type === "return" || type === "refund") openSupportForm(type);
  });
  on("orderSupportCancel", () => hideSupportForm());
  on("orderBuyAgain", () => void buyAgain());
  on("orderSupportSubmit", () => void submitSupportRequest());
}
