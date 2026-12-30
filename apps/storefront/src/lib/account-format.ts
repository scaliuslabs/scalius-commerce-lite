// Display rules shared by the account pages: one date format, one money format,
// one place order, one payment line and the buyer's words for open requests.

import { formatStoreDateTime } from "./store-time-zone";
import { formatMoney } from "@/lib/currency";
import { countryName } from "@/lib/country-name";
import { getOrderPaymentPresentation } from "@/lib/order-success-state";
import type { ServedGateway } from "@/lib/checkout/gateway-presentation";
import { ENGLISH_CHECKOUT_LANGUAGE_DATA, type CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { addressPlaces } from "@scalius/shared/address";
import { accountCopy } from "./account-copy";
import type { CustomerOrderProgress, CustomerOrderTimelineEvent } from "./api/customer-auth";
import { parcelContentsText } from "./order-tracking-markup";
import { relabelOrderProgress, relabelOrderTimeline, type OrderFulfilmentView } from "./order-line-groups";

export function accountMoney(amount: number, currencyCode?: string | null): string {
  return formatMoney(amount, currencyCode ? { code: currencyCode } : undefined);
}

type PaymentFacts = Parameters<typeof getOrderPaymentPresentation>[0] & { currencyCode?: string | null };

/**
 * How an order is paid and what, if anything, the buyer still owes, in the
 * checkout language's words (`copy`: the page's checkout language), from the
 * server's payment word: the receipt says the same. `gateways`: the store's methods, whose names an app's method reads by.
 */
export function orderPaymentLine(order: PaymentFacts, copy: CheckoutLanguageData = ENGLISH_CHECKOUT_LANGUAGE_DATA, gateways?: readonly ServedGateway[] | null): {
  method: string;
  state: string;
  balanceDue: number;
  balanceLabel: string;
} {
  const payment = getOrderPaymentPresentation(order, copy, gateways);
  const state = payment.word === "failed"
    ? accountCopy().format.paymentNeedsAttention
    : payment.balanceDue > 0
      ? `${accountMoney(payment.balanceDue, order.currencyCode)} ${payment.balanceLabel.toLowerCase()}`
      : payment.statusLabel;
  return { method: payment.methodLabel, state, balanceDue: payment.balanceDue, balanceLabel: payment.balanceLabel };
}

/** "Sep 24, 2026, 5:46 AM" in the store's time zone and country, or "Sep 24, 2026" without the time. */
export function formatAccountDate(
  iso: string | null | undefined,
  options: { time?: boolean; timeZone?: string } = {},
): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return formatStoreDateTime(date, options.time === false ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" }, options.timeZone);
}

/** Area, zone, then city: "Mirpur 1, Mirpur, Dhaka". */
export function formatDeliveryArea(place: {
  areaName?: string | null;
  zoneName?: string | null;
  cityName?: string | null;
}): string {
  return [place.areaName, place.zoneName, place.cityName].filter(Boolean).join(", ");
}

/** A saved or shipped address as card lines: a Bangladesh one as always (line, then area, thana, city). */
export function formatAddressLines(address: {
  countryCode?: string | null;
  line1?: string | null;
  line2?: string | null;
  dependentLocality?: string | null;
  locality?: string | null;
  adminArea?: string | null;
  postalCode?: string | null;
  areaName?: string | null;
  zoneName?: string | null;
  cityName?: string | null;
}, words: string): string[] {
  if (!address.countryCode || address.countryCode === "BD") {
    return [address.line1, address.line2, formatDeliveryArea(address)].filter((line): line is string => Boolean(line?.trim()));
  }
  return [
    address.line1,
    address.line2,
    addressPlaces(address).join(", "),
    countryName(address.countryCode, words),
  ].filter((line): line is string => Boolean(line?.trim()));
}

/** The order snapshot's places after its first line (Bangladesh: area, thana, city, as always). */
export interface OrderShippingPlaces {
  shippingCountryCode?: string | null;
  shippingAddressLine2?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  areaName?: string | null;
  zoneName?: string | null;
  cityName?: string | null;
}

export function formatOrderPlaces(order: OrderShippingPlaces, words: string): string {
  if (!order.shippingCountryCode || order.shippingCountryCode === "BD") return formatDeliveryArea(order);
  return formatAddressLines({
    countryCode: order.shippingCountryCode,
    line2: order.shippingAddressLine2,
    dependentLocality: order.shippingDependentLocality,
    locality: order.shippingLocality,
    adminArea: order.shippingAdminArea,
    postalCode: order.shippingPostalCode,
  }, words).join(", ");
}

export function openRequestLabel(type: string | null | undefined): string | null {
  if (!type) return null;
  const words = accountCopy().format;
  return type === "cancel_pre_shipment" ? words.cancellationRequested
    : type === "return" ? words.returnRequested
      : type === "refund" ? words.refundRequested
        : words.requestOpen;
}

/** Shown wherever a buyer-facing read cannot reach the store, in the page's language. */
export function accountOfflineMessage(): string {
  return accountCopy().shell.unavailable;
}

type Milestone = keyof ReturnType<typeof accountCopy>["tracking"]["milestones"];

function isMilestone(value: unknown): value is Milestone {
  return typeof value === "string" && value in accountCopy("en").tracking.milestones;
}

type DatedUpdate = keyof ReturnType<typeof accountCopy>["tracking"]["events"];

function isDatedUpdate(value: unknown): value is DatedUpdate {
  return typeof value === "string" && value in accountCopy("en").tracking.events;
}

/** A courier status in the page's language; booking and sync states read "Booked with courier". */
export function accountShipmentStatusText(status: string): string {
  const words = accountCopy().tracking;
  return (words.shipments as Record<string, string>)[status] ?? words.booked;
}

interface TrackingStep { key: string; label: string }
type TrackingEvent = Pick<CustomerOrderTimelineEvent, "requestType" | "status" | "label" | "details" | "amount" | "currency" | "items"> & { type: string };

/**
 * The API's progress and dated updates, worded by their keys in the page's
 * language; a refund says how much, and for what.
 */
export function wordOrderTracking<P extends { steps: TrackingStep[]; outcome: TrackingStep | null }, E extends TrackingEvent>(
  progress: P | null | undefined,
  timeline: readonly E[],
  courier: string | null,
): { progress: P | null; timeline: E[] } {
  const words = accountCopy().tracking;
  const label = <T extends TrackingStep>(step: T): T => (isMilestone(step.key) ? { ...step, label: words.milestones[step.key] } : step);
  const details: Partial<Record<Milestone, string>> = {
    placed: words.placedDetails,
    confirmed: words.confirmedDetails,
    shipped: courier ? words.withCourier(courier) : words.shippedDetails,
  };
  return {
    progress: progress ? { ...progress, steps: progress.steps.map(label), outcome: progress.outcome ? label(progress.outcome) : null } : null,
    timeline: timeline.map((event) => {
      if (event.type === "order" && isDatedUpdate(event.status)) {
        // The update says what happened ("Shipped"); the tracker step above it says where the order is ("On its way").
        return { ...event, label: words.events[event.status], details: details[event.status] ?? null };
      }
      if (event.type === "payment" && (event.status === "confirmed" || event.status === "failed")) {
        return { ...event, label: event.status === "confirmed" ? words.paymentReceived : words.paymentFailed };
      }
      if (event.type === "request" && event.requestType) {
        return { ...event, label: requestLabel(event.requestType, event.status), details: requestReason(event.details) };
      }
      if (event.type === "refund" && event.amount !== undefined && event.currency) {
        return { ...event, label: refundUpdateText(event.status, event.amount, event.currency), details: parcelContentsText(event.items) };
      }
      return event;
    }),
  };
}

/** "৳390 refunded", by the refund's state. */
export function refundUpdateText(status: string, amount: number, currency: string): string {
  const words = accountCopy().tracking.refunds;
  return (words[status as keyof typeof words] ?? words.processing)(accountMoney(amount, currency));
}

/** "Cancellation request submitted", in the page's language. */
export function requestLabel(type: string, status: string): string {
  const words = accountCopy().tracking;
  const state = (words.requestStates as Record<string, string>)[status];
  const name = (words.requestTypes as Record<string, string>)[type] ?? words.requestTypes.refund;
  return state ? `${name} ${state}` : name;
}

/** A reason chosen from the page's list, in this page's language whichever it was sent in; a note stays as typed. */
export function requestReason<T extends string | null | undefined>(reason: T): T | string {
  const page = accountCopy().order;
  for (const list of ["cancelReasons", "returnReasons"] as const) {
    for (const language of ["en", "bn"]) {
      const words = accountCopy(language).order[list];
      const chosen = words.findIndex((each) => reason === each || reason?.startsWith(`${each}: `));
      if (chosen >= 0) return `${page[list][chosen]}${reason!.slice(words[chosen]!.length)}`;
    }
  }
  return reason;
}

/**
 * An order's tracker and dated updates as every order-status surface shows
 * them (order success, the account order page, track order): in the page's
 * words by their keys, then in pickup or no-delivery words ("Ready for
 * pickup", "Completed"), and each shipment's state by its key ("Booked with
 * courier"). The one path: a surface that skipped it showed English steps on
 * a Bangla page.
 */
export function presentOrderTracking<S extends { status?: string | null; statusLabel: string; courierName?: string | null; providerName?: string | null }>(
  tracking: { progress: CustomerOrderProgress | null | undefined; timeline: readonly CustomerOrderTimelineEvent[]; shipments?: readonly S[] },
  order: OrderFulfilmentView,
  copy: CheckoutLanguageData,
): { progress: CustomerOrderProgress | null; timeline: CustomerOrderTimelineEvent[]; shipments: S[] } {
  // Named only when one courier carried everything: two parcels' couriers did not both leave at the update's time.
  const couriers = new Set((tracking.shipments ?? []).map((shipment) => shipment.providerName || shipment.courierName || null));
  const worded = wordOrderTracking(tracking.progress, tracking.timeline, couriers.size === 1 ? [...couriers][0]! : null);
  return {
    progress: worded.progress ? relabelOrderProgress(worded.progress, order, copy) : null,
    timeline: relabelOrderTimeline(worded.timeline, order, copy),
    shipments: (tracking.shipments ?? []).map((shipment) => shipment.status ? { ...shipment, statusLabel: accountShipmentStatusText(shipment.status) } : shipment),
  };
}
