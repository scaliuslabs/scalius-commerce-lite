import { formatOrderDate } from "~/components/admin/orderview/formatters";
import { formatList } from "@scalius/shared/locale-words";
import { getLocale, translate } from "~/i18n";
import { shipmentStatusLabel, shipmentStatusMessages } from "~/i18n/shipment-status";
import { saidByCourier, type CourierVocabulary } from "./courier-words";
import { orderDetailLabel } from "~/i18n/order-detail";
import { seededName } from "~/lib/seeded-names";
import type { OrderTimelineMessageKey } from "~/i18n/order-timeline";
import { orderStatusLabel, type OrderMessageKey } from "~/i18n/orders";
import type { OrderTimelineEvent } from "./api-query-options/orders";

type Vars = Record<string, string | number>;
type DetailT = (key: OrderTimelineMessageKey, vars?: Vars) => string;
type OrderT = (key: OrderMessageKey, vars?: Vars) => string;

export interface TimelineLine {
  /** What happened, in one sentence. */
  text: string;
  /** Staff comment, failed-delivery note or reason, shown under the sentence. */
  detail: string | null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
/** Another order as a line names it: "#1201", or its id when it has no number. */
const orderNamed = (value: unknown): string => (typeof value === "number" ? `#${value}` : text(value) ?? "");

/** A courier's report staff set aside: what "apply after all" sends back, or null for any other line. */
export function dismissedCourierReport(event: Pick<OrderTimelineEvent, "kind" | "data">): {
  shipmentId: string; previousStatus: string; reportedStatus: string; rawStatus: string;
} | null {
  if (event.kind !== "courier_report") return null;
  const data = event.data ?? {};
  const shipmentId = text(data.shipmentId);
  const previousStatus = text(data.previousStatus);
  const reportedStatus = text(data.reportedStatus);
  // The courier's own words are sent back exactly as stored: the server compares them.
  const rawStatus = typeof data.rawStatus === "string" ? data.rawStatus : null;
  if (text(data.outcome) !== "dismissed" || !shipmentId || !previousStatus || !reportedStatus || rawStatus === null) return null;
  return { shipmentId, previousStatus, reportedStatus, rawStatus };
}

/** What an edit changed beside the items: the contact and addresses by name, and the delivery charge. */
function editDetail(data: Record<string, unknown>, t: DetailT, money: (amount: number) => string): string | null {
  const fields = Array.isArray(data.fields) ? data.fields.map(String) : [];
  const parts = ([
    ["timeline.field.name", (field) => field === "customerName"],
    ["timeline.field.phone", (field) => field === "customerPhone"],
    ["timeline.field.email", (field) => field === "customerEmail"],
    ["timeline.field.address", (field) => field.startsWith("shipping") || field === "city" || field === "zone" || field === "area"],
    ["timeline.field.billing", (field) => field.startsWith("billing")],
  ] as const satisfies ReadonlyArray<readonly [string, (field: string) => boolean]>)
    .filter(([, names]) => fields.some(names)).map(([label]) => t(label));
  const delivery = data.delivery as { from?: unknown; to?: unknown; method?: unknown } | undefined;
  const charge = delivery ? { from: money(count(delivery.from)), to: money(count(delivery.to)) } : null;
  const method = text(delivery?.method);
  // What came, went or changed in number, by name.
  const items = (Array.isArray(data.items) ? data.items : []) as Array<{ name?: unknown; from?: unknown; to?: unknown }>;
  const discount = data.discount as { from?: unknown; to?: unknown } | undefined;
  // An app moved its own answer: "From: 10 Jan → 12 Jan".
  const answers = (Array.isArray(data.answers) ? data.answers : []) as Array<{ label?: unknown; from?: unknown; to?: unknown }>;
  return [
    ...items.map((item) => {
      const [from, to] = [count(item.from), count(item.to)];
      return t(from === 0 ? "timeline.itemAdded" : to === 0 ? "timeline.itemRemoved" : "timeline.itemUnits", { name: text(item.name) ?? "", from, to });
    }),
    ...(discount ? [t("timeline.staffDiscount", { from: money(count(discount.from)), to: money(count(discount.to)) })] : []),
    ...answers.map((answer) => `${text(answer.label) ?? ""}: ${text(answer.from) ?? "—"} → ${text(answer.to) ?? "—"}`),
    ...(parts.length > 0 ? [t("timeline.changed", { fields: formatList(parts, getLocale()) })] : []),
    ...(charge ? [method ? t("timeline.deliveryChargeMethod", { ...charge, method }) : t("timeline.deliveryCharge", charge)] : []),
  ].join(" · ") || null;
}

/**
 * Words every timeline kind; `money` formats a major-unit amount in the
 * order's currency, and `actor` is who wrote the line, already worded
 * (`timelineActor`, lib/actor.ts), when it names anyone.
 */
export function describeTimelineEvent(
  event: Pick<OrderTimelineEvent, "kind" | "body" | "data"> & { actor?: string | null },
  t: DetailT,
  o: OrderT,
  money: (amount: number) => string,
  couriers?: readonly CourierVocabulary[],
): TimelineLine {
  const data = event.data ?? {};
  const body = text(event.body);
  switch (event.kind) {
    case "placed": {
      // A manual order names whoever created it (a staff member or an app); a storefront order has no actor.
      const actor = text(event.actor);
      return { text: actor ? t("timeline.createdBy", { name: actor }) : t("timeline.placed"), detail: typeof data.enteredAt === "number" ? t("timeline.enteredLater", { when: formatOrderDate(data.enteredAt) ?? "" }) : null };
    }
    case "comment":
      return { text: body ?? "", detail: null };
    case "status_changed": {
      const to = text(data.to) ?? "";
      const reason = text(data.reason);
      if (data.buyerHasIt === true) {
        const returned = count(data.returned);
        const counted = count(data.countedOut);
        return {
          text: returned > 0 ? t("timeline.buyerHasItRefunded", { amount: money(returned) }) : t("timeline.buyerHasIt"),
          detail: counted > 0 ? t("timeline.countedOut", { count: counted }) : null,
        };
      }
      // A hand-over (service done, picked up) is said as what happened, with
      // the delivery it completed, never as a status that did not change.
      const handedOver = text(data.fulfilment);
      if (handedOver === "service" || handedOver === "pickup") {
        const quantity = count(data.quantity);
        const done = t(handedOver === "service" ? "timeline.serviceDone" : "timeline.pickedUp", { count: quantity });
        return { text: to === "delivered" ? t("timeline.handedOverDelivered", { action: done }) : done, detail: null };
      }
      return {
        text: to === "cancelled"
          ? t("timeline.cancelled")
          : t("timeline.statusChanged", { status: orderStatusLabel(o, to) }),
        detail: reason ? orderDetailLabel(t, "cancel.reason.", reason) : null,
      };
    }
    case "details_edited":
      return {
        text: Array.isArray(data.answers) || data.orderItemId !== undefined ? t("timeline.answersChanged", { item: text(data.item) ?? "" })
          : data.total === undefined ? t("timeline.detailsEdited")
          : t("timeline.orderEdited", { from: money(count(data.previousTotal)), to: money(count(data.total)) }),
        detail: editDetail(data, t, money),
      };
    case "items_edited":
      return {
        text: t("timeline.itemsEdited", { from: money(count(data.previousTotal)), to: money(count(data.total)) }),
        detail: editDetail(data, t, money),
      };
    case "shipment_created": {
      // No courier typed means the merchant's own rider, named in the merchant's language.
      const courier = text(data.courierName) ?? t("fulfill.defaultCourier");
      const quantity = count(data.quantity);
      const tracking = text(data.trackingId);
      return {
        text: quantity > 0
          ? t(quantity === 1 ? "timeline.sentItem" : "timeline.sentItems", { count: quantity, courier })
          : t("timeline.sentWith", { courier }),
        detail: tracking ? t("timeline.tracking", { id: tracking }) : null,
      };
    }
    case "cod_started":
      return { text: t("timeline.codStarted", { amount: money(count(data.amount)) }), detail: null };
    case "cod_collected":
      return {
        text: t("timeline.codCollected", { amount: money(count(data.amount)) }),
        detail: text(data.collectedBy) ? t("cod.collectedByName", { name: text(data.collectedBy)! }) : null,
      };
    case "cod_failed":
      return {
        text: t("timeline.codFailed", { reason: orderDetailLabel(t, "cod.reason.", text(data.reason) ?? "other") }),
        detail: body,
      };
    case "cod_returned":
      return { text: t("timeline.codReturned"), detail: null };
    case "payment_recorded":
      return {
        text: t("timeline.paymentRecorded", {
          amount: money(count(data.amount)),
          via: orderDetailLabel(t, "netTerms.via.", text(data.via) ?? "other"),
        }),
        detail: [
          text(data.reference) ? t("timeline.paymentReference", { reference: text(data.reference)! }) : null,
          data.alsoPaid ? t("timeline.paymentAlsoOn", { order: orderNamed(data.alsoPaid) }) : null,
        ].filter(Boolean).join(" · ") || null,
      };
    case "payment_shared":
      return {
        text: t("timeline.paymentShared", { order: orderNamed(data.alsoPaid), amount: money(count(data.amount)) }),
        detail: text(data.reference) ? t("timeline.paymentReference", { reference: text(data.reference)! }) : null,
      };
    case "payment_link": {
      const via = text(data.via);
      if (text(data.change) === "not_sent") {
        const reason = text(data.reason);
        return {
          text: t("timeline.paymentLinkNotSent"),
          detail: reason === "turned_off" || reason === "nothing_due" || reason === "held" || reason === "not_payable" ? t(`timeline.paymentLinkNotSent.${reason}`) : null,
        };
      }
      return {
        text: t(text(data.change) === "off" ? "timeline.paymentLinksOff"
          : via === "email" ? "timeline.paymentLinkEmailed" : via === "sms" ? "timeline.paymentLinkTexted" : via === "chat" ? "timeline.paymentLinkChatted" : "timeline.paymentLinkCopied"),
        detail: null,
      };
    }
    case "pos_sale": {
      // An in-person sale: the counter it was handed over at, and the change given back.
      const named = text(data.locationName);
      const location = named ? seededName({ name: named }) : null;
      const change = count(data.change);
      return {
        text: location ? t("timeline.posSale", { location }) : t("timeline.posSaleUnnamed"),
        detail: change > 0 ? t("timeline.posChange", { amount: money(change) }) : null,
      };
    }
    case "refund_kept":
      return { text: t("timeline.refundKept", { amount: money(count(data.amount)) }), detail: null };
    case "payment_issue_settled":
      return { text: t("timeline.paymentIssueSettled"), detail: body };
    case "delivery_message": {
      // Never the text: only that a line's message was added, changed or removed.
      const change = text(data.change);
      return {
        text: t(change === "changed" ? "timeline.deliveryMessageChanged"
          : change === "removed" ? "timeline.deliveryMessageRemoved"
            : change === "read" ? "timeline.deliveryMessageRead" : "timeline.deliveryMessageAdded"),
        detail: text(data.reason) === "line_removed" ? t("timeline.deliveryMessageLineRemoved")
          : data.hasLink === true && change !== "removed" && change !== "read" ? t("timeline.deliveryMessageLink") : null,
      };
    }
    case "stock_held": {
      // A refund cancelled the order; why the location refused, worded here (its server words stay in `body`).
      const reason = ["location_short", "stock_changed", "refused"].includes(text(data.reason) ?? "") ? text(data.reason)! : "refused";
      const skus = Array.isArray(data.skus) ? data.skus.filter((sku): sku is string => typeof sku === "string") : [];
      return {
        text: t("timeline.stockHeld"),
        detail: t(`timeline.stockHeldReason.${reason}` as OrderTimelineMessageKey, { skus: skus.length > 0 ? ` (${skus.join(", ")})` : "" }),
      };
    }
    case "late_payment":
      // Money a provider took or held that the order did not owe: given back automatically, or (failed) for staff to return.
      return {
        text: t(data.cash === true ? "timeline.lateCash" : data.held === true
          ? text(data.refund) === "failed" ? "timeline.lateHoldUnreleased" : "timeline.lateHold"
          : text(data.refund) === "failed" ? "timeline.latePaymentUnrefunded" : text(data.refund) === "kept" ? "timeline.latePaymentKept" : "timeline.latePayment", { amount: money(count(data.amount)) }),
        detail: count(data.heldUntil) > 0 ? t("timeline.lateHoldUntil", { date: formatOrderDate(count(data.heldUntil)) ?? "" }) : null,
      };
    case "payment_dispute": {
      // One line per dispute fact applied: its weightiest change says what happened.
      const change = Array.isArray(data.change) ? data.change.filter((each): each is string => typeof each === "string") : [];
      const amount = money(count(data.amount));
      const line = change.includes("lost") ? t("timeline.disputeLost", { amount })
        : change.includes("won") ? t("timeline.disputeWon", { amount })
          : change.includes("funds_reinstated") ? t("timeline.disputeReinstated", { amount })
            : data.opened === true
              ? t(change.includes("funds_withdrawn") ? "timeline.disputeOpenedWithdrawn" : "timeline.disputeOpened", { amount })
              : change.includes("funds_withdrawn") ? t("timeline.disputeWithdrawn", { amount })
                : t("timeline.disputeReviewing");
      const detail = data.returnOwed === true
        ? t("timeline.disputeReturnOwed")
        : data.byHand === true ? [t("timeline.disputeByHand"), text(data.reason)].filter(Boolean).join(": ") : null;
      return { text: line, detail };
    }
    case "refund_recorded":
      return {
        text: t(data.cancelled === true ? "timeline.refundedAndCancelled" : "timeline.refunded", { amount: money(count(data.amount)) }),
        detail: body ? orderDetailLabel(t, "refund.reason.", body) : null,
      };
    case "return_created":
      return { text: t("timeline.returnCreated", { count: count(data.quantity) }), detail: body };
    case "return_approved": {
      const approved = count(data.approved);
      const rejected = count(data.rejected);
      if (approved === 0) return { text: t("timeline.returnRejected"), detail: null };
      return {
        text: approved === 1 ? t("timeline.returnApprovedOne") : t("timeline.returnApprovedMany", { count: approved }),
        detail: rejected > 0 ? t("timeline.rejectedCount", { count: rejected }) : null,
      };
    }
    case "return_received":
      return {
        text: count(data.damaged) > 0
          ? t("timeline.returnReceivedDamaged", { count: count(data.received), damaged: count(data.damaged) })
          : t("timeline.returnReceived", { count: count(data.received) }),
        detail: count(data.restocked) > 0 ? t("returns.qtyRestocked", { count: count(data.restocked) }) : null,
      };
    case "parcel_returned":
      if (data.received !== undefined) {
        return { text: t("timeline.parcelIsBack", { count: count(data.restocked) }), detail: count(data.damaged) > 0 ? t("timeline.parcelIsBackDamaged", { count: count(data.damaged) }) : body };
      }
      return {
        text: count(data.quantity) === 1
          ? t("timeline.parcelReturnedOne")
          : t("timeline.parcelReturnedMany", { count: count(data.quantity) }),
        detail: null,
      };
    case "courier_report": {
      // A courier's report over a settled parcel (its words are the courier's own): held for staff, recorded, or set aside.
      const said = saidByCourier(text(data.rawStatus), text(data.courierName), couriers);
      const vars = {
        courier: text(data.courierName) ?? t("fulfill.defaultCourier"),
        words: said ?? shipmentStatusLabel((key) => translate(shipmentStatusMessages, key), text(data.reportedStatus) ?? "unknown"),
      };
      const outcome = text(data.outcome);
      // Staff asked the courier to cancel the booking: its answer, and its own words.
      if (outcome === "cancel_cancelled" || outcome === "cancel_refused" || outcome === "cancel_requested" || outcome === "cancel_no_answer" || outcome === "cancel_moved") {
        return { text: t(`timeline.${outcome}`, vars), detail: said };
      }
      if (outcome === "not_delivered") return { text: t("timeline.courierNotDelivered", vars), detail: null };
      if (outcome === "coming_back") return { text: t("timeline.courierComingBack", vars), detail: null };
      if (outcome === "says_back") return { text: t("timeline.courierSaysBack", vars), detail: null };
      if (outcome === "recorded") return { text: t("timeline.courierReportLate", vars), detail: null };
      if (outcome === "dismissed") return { text: t("timeline.courierReportDismissed", vars), detail: null };
      return { text: t("timeline.courierReport", vars), detail: t("timeline.courierReportDetail") };
    }
    case "request_submitted": {
      const type = text(data.type);
      return {
        text: type === "cancel_pre_shipment" || type === "return" || type === "refund"
          ? t(`timeline.requestSubmitted.${type}`)
          : t("timeline.request"),
        detail: text(data.reason) ?? body,
      };
    }
    case "request_resolved": {
      const type = text(data.type);
      const request = type === "cancel_pre_shipment" || type === "return" || type === "refund"
        ? o(`request.${type}`)
        : t("timeline.request");
      return {
        text: t("timeline.requestResolved", {
          request,
          status: orderDetailLabel(t, "requests.status.", text(data.status) ?? ""),
        }),
        detail: body,
      };
    }
    case "archived":
      return { text: t("timeline.archived"), detail: null };
    case "unarchived":
      return { text: t("timeline.unarchived"), detail: null };
    case "invoice_issued":
      return { text: t("timeline.invoiceIssued", { number: text(data.number) ?? "" }), detail: null };
    case "fulfillment_location_changed": {
      // Names as they were when it changed; the order may follow the store default.
      const to = text(data.toName);
      const from = text(data.fromName);
      return {
        text: to ? t("timeline.locationChanged", { location: to }) : t("timeline.locationChangedUnnamed"),
        detail: from && from !== to ? t("timeline.locationWas", { location: from }) : null,
      };
    }
    case "terms_accepted":
      // The buyer ticked "I agree to the terms" when placing the order (the store requires it).
      return { text: t("timeline.termsAccepted"), detail: null };
    case "prices_set":
      // Staff or an app priced lines by hand when placing the order.
      return { text: t("timeline.pricesSet"), detail: null };
    case "app_event": {
      // An app's typed line: its name and the kind's title, then its message and facts as written.
      const fields = data.fields && typeof data.fields === "object" && !Array.isArray(data.fields)
        ? Object.entries(data.fields as Record<string, unknown>)
          .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
          .map(([key, value]) => `${key}: ${String(value)}`)
        : [];
      return {
        text: t("timeline.appEvent", { app: text(data.appName) ?? text(data.pluginId) ?? "", title: text(data.title) ?? text(data.kind) ?? "" }),
        detail: [body, fields.join(" · ")].filter((part): part is string => Boolean(part)).join(" · ") || null,
      };
    }
    default:
      return { text: body ?? "", detail: null };
  }
}
