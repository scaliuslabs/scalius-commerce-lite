import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderItems, orderRefundLines, refundAttempts } from "@scalius/database/schema";
import { qualifiedColumn } from "../../utils/qualified-column";
import { ACTIVE_REFUND_ATTEMPT_STATUSES, buyerLineNames, type ParcelItem, readParcelItems, REFUND_TAKEN_STATUS } from "../order-kernel";
import { paymentMethodLabel } from "./gateways/registry";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor, toMinor } from "@scalius/shared/money";
import type { ActiveRefundOperationView, OrderRefundAttemptView } from "./refund-attempt-views";

type RefundAttemptVisibilityAudience = "admin" | "customer";
type RefundAttemptSeverity = OrderRefundAttemptView["severity"];

const ACTIVE_REFUND_STATUS_SET = new Set<string>(ACTIVE_REFUND_ATTEMPT_STATUSES);

export interface RefundAttemptVisibilityRow {
  id: string;
  orderId: string;
  sourcePaymentId: string;
  refundPaymentId: string;
  gateway: string;
  amountMinor: number;
  currency: string;
  reason: string;
  refundReference: string;
  allocationIndex: number;
  allocationCount: number;
  sourceTransactionId: string | null;
  providerRefundId: string | null;
  providerCorrelationId: string | null;
  providerStatus: string | null;
  status: string;
  attempts: number;
  nextProbeAt: number | null;
  lastProbeAt: number | null;
  lastError: string | null;
  refundedAt: number | null;
  failedAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
  /** The refund's order lines as JSON (its first attempt, staff reads only). */
  linesJson?: string | null;
}

function timestampToIso(timestamp: number | null | undefined): string | null {
  if (!timestamp) return null;
  return new Date(timestamp * 1000).toISOString();
}

function copyForStatus(
  status: string,
  gateway: string,
  audience: RefundAttemptVisibilityAudience,
): { severity: RefundAttemptSeverity; label: string; message: string } {
  const gatewayLabel = paymentMethodLabel(gateway);

  switch (status) {
    case "pending":
      return {
        severity: "info",
        label: audience === "admin" ? "Refund queued" : "Refund request recorded",
        message: audience === "admin"
          ? "The refund was claimed locally and is waiting to be sent. New refunds are blocked until this settles."
          : "The merchant has started a refund. It will update here once processing begins.",
      };
    case "processing":
      return {
        severity: "info",
        label: "Refund processing",
        message: audience === "admin"
          ? `${gatewayLabel} has been contacted. Keep order, shipment, COD, and refund actions paused until the provider outcome is known.`
          : `The refund is being processed through ${gatewayLabel}.`,
      };
    case "provider_unknown":
      return {
        severity: "warning",
        label: audience === "admin" ? "Refund outcome being verified" : "Refund being verified",
        message: audience === "admin"
          ? `${gatewayLabel} did not return a final refund result. Do not retry this refund until reconciliation confirms the provider outcome.`
          : "The payment provider has not returned a final result yet. The merchant is verifying the refund.",
      };
    case "reconcile_required":
      if (gateway.trim().toLowerCase() === "cod") {
        return {
          severity: "warning",
          label: audience === "admin" ? "Manual refund recorded, local update pending" : "Refund recorded",
          message: audience === "admin"
            ? "The COD repayment was confirmed outside Scalius, but the local order still needs reconciliation. Scheduled recovery will retry automatically."
            : "The merchant recorded the manual refund. The order status is being updated.",
        };
      }
      return {
        severity: "warning",
        label: audience === "admin" ? "Refund accepted, local update pending" : "Refund accepted",
        message: audience === "admin"
          ? "The provider accepted the refund, but the local order still needs reconciliation. Scheduled recovery will retry automatically."
          : "The refund was accepted by the payment provider. The order status is being updated.",
      };
    case "refunded":
      return {
        severity: "success",
        label: "Refund completed",
        message: audience === "admin"
          ? "The refund is complete and no longer blocks order actions."
          : "The refund is complete.",
      };
    case "failed":
      return {
        severity: "danger",
        label: "Refund failed",
        message: audience === "admin"
          ? "The provider rejected the refund or the attempt failed before dispatch. Review the error before retrying."
          : "The refund could not be completed. Please contact support if you need help.",
      };
    default:
      return {
        severity: "info",
        label: "Refund update",
        message: audience === "admin"
          ? "Refund status is available for review."
          : "Refund status has changed.",
      };
  }
}

/** The provider took the refund and is completing it: on its way, and the order may move on. */
function takenCopy(gateway: string, audience: RefundAttemptVisibilityAudience): { severity: RefundAttemptSeverity; label: string; message: string } {
  const gatewayLabel = paymentMethodLabel(gateway);
  return {
    severity: "info",
    label: "Refund on its way",
    message: audience === "admin"
      ? `${gatewayLabel} accepted the refund and is completing it. The order can move on; another refund of this money waits until it's done.`
      : `${gatewayLabel} accepted the refund and is sending it to you. It can take a few days to arrive.`,
  };
}

function customerSafeStatus(status: string): string {
  switch (status) {
    case "pending":
      return "queued";
    case "provider_unknown":
      return "checking";
    case "provider_processing":
    case "reconcile_required":
    case "processing":
      return "processing";
    case "refunded":
      return "settled";
    case "failed":
      return "failed";
    default:
      return "processing";
  }
}

export function formatRefundAttemptForVisibility(
  row: RefundAttemptVisibilityRow,
  audience: RefundAttemptVisibilityAudience,
): OrderRefundAttemptView {
  const taken = row.status === REFUND_TAKEN_STATUS;
  const copy = taken ? takenCopy(row.gateway, audience) : copyForStatus(row.status, row.gateway, audience);
  const active = ACTIVE_REFUND_STATUS_SET.has(row.status);
  const base: OrderRefundAttemptView = {
    id: row.id,
    orderId: row.orderId,
    amount: fromMinor(row.amountMinor, getDecimalPlaces(row.currency)),
    currency: row.currency,
    gateway: row.gateway,
    status: audience === "customer" ? customerSafeStatus(row.status) : row.status,
    providerStatus: audience === "customer" ? null : row.providerStatus,
    active,
    severity: copy.severity,
    label: copy.label,
    message: copy.message,
    createdAt: timestampToIso(row.createdAt),
    updatedAt: timestampToIso(row.updatedAt),
    nextProbeAt: timestampToIso(row.nextProbeAt),
    lastProbeAt: timestampToIso(row.lastProbeAt),
    refundedAt: timestampToIso(row.refundedAt),
    failedAt: timestampToIso(row.failedAt),
  };

  if (audience === "customer") {
    return base;
  }

  return {
    ...base,
    providerProcessing: taken,
    locksOrder: active && !taken,
    reason: row.reason,
    ...(row.linesJson ? { lines: JSON.parse(row.linesJson) as NonNullable<OrderRefundAttemptView["lines"]> } : {}),
    refundPaymentId: row.refundPaymentId,
    sourcePaymentId: row.sourcePaymentId,
    sourceTransactionId: row.sourceTransactionId,
    refundReference: row.refundReference,
    providerRefundId: row.providerRefundId,
    providerCorrelationId: row.providerCorrelationId,
    allocationIndex: row.allocationIndex,
    allocationCount: row.allocationCount,
    attempts: row.attempts,
    lastError: row.lastError,
  };
}

export function summarizeActiveRefundOperation(
  attempts: OrderRefundAttemptView[],
  audience: RefundAttemptVisibilityAudience,
): ActiveRefundOperationView | null {
  const activeAttempts = attempts.filter((attempt) => attempt.active);
  if (activeAttempts.length === 0) return null;

  const priority = ["reconcile_required", "provider_unknown", "checking", "processing", "queued", "pending", "provider_processing"];
  const rankOf = (status: string) => {
    const index = priority.indexOf(status);
    return index >= 0 ? index : priority.length;
  };
  // A refund on its way ranks after one whose outcome is open: that one is what staff must see.
  const rank = (attempt: OrderRefundAttemptView) => (attempt.providerProcessing ? priority.length + 1 : 0) + rankOf(attempt.status);
  const primary = [...activeAttempts].sort((a, b) => rank(a) - rank(b))[0] ?? activeAttempts[0]!;
  const decimalPlaces = getDecimalPlaces(primary.currency);
  const amount = fromMinor(
    activeAttempts.reduce((sum, attempt) => sum + toMinor(attempt.amount, decimalPlaces), 0),
    decimalPlaces,
  );

  return {
    active: true,
    status: primary.status,
    severity: primary.severity,
    label: primary.label,
    message: primary.message,
    amount,
    currency: primary.currency,
    gateway: primary.gateway,
    attemptCount: activeAttempts.length,
    nextProbeAt: primary.nextProbeAt,
    lastProbeAt: primary.lastProbeAt,
    providerStatus: primary.providerStatus,
    ...(audience === "admin" ? {
      providerProcessing: primary.providerProcessing === true,
      locksOrder: activeAttempts.some((attempt) => attempt.locksOrder !== false),
      reason: primary.reason ?? null,
      sourceTransactionId: primary.sourceTransactionId ?? null,
      providerRefundId: primary.providerRefundId ?? null,
      providerCorrelationId: primary.providerCorrelationId ?? null,
      refundReference: primary.refundReference ?? null,
      lastError: primary.lastError ?? null,
    } : {}),
  };
}

function toOrderListActiveRefundOperation(
  operation: ActiveRefundOperationView | null,
): ActiveRefundOperationView | null {
  if (!operation) return null;

  return {
    active: true,
    status: operation.status,
    severity: operation.severity,
    label: operation.label,
    message: operation.message,
    amount: operation.amount,
    currency: operation.currency,
    gateway: operation.gateway,
    attemptCount: operation.attemptCount,
    nextProbeAt: operation.nextProbeAt,
    lastProbeAt: operation.lastProbeAt,
    providerStatus: operation.providerStatus,
    providerProcessing: operation.providerProcessing === true,
    locksOrder: operation.locksOrder !== false,
  };
}

export function selectActiveRefundAttemptRowsForOrders(
  db: Database,
  orderIds: readonly string[],
) {
  const uniqueOrderIds = [...new Set(orderIds)].filter(Boolean);
  const orderIdSet = JSON.stringify(uniqueOrderIds);

  return db
    .select({
      id: refundAttempts.id,
      orderId: refundAttempts.orderId,
      sourcePaymentId: refundAttempts.sourcePaymentId,
      refundPaymentId: refundAttempts.refundPaymentId,
      gateway: refundAttempts.gateway,
      amountMinor: refundAttempts.amountMinor,
      currency: refundAttempts.currency,
      reason: refundAttempts.reason,
      refundReference: refundAttempts.refundReference,
      allocationIndex: refundAttempts.allocationIndex,
      allocationCount: refundAttempts.allocationCount,
      sourceTransactionId: refundAttempts.sourceTransactionId,
      providerRefundId: refundAttempts.providerRefundId,
      providerCorrelationId: refundAttempts.providerCorrelationId,
      providerStatus: refundAttempts.providerStatus,
      status: refundAttempts.status,
      attempts: refundAttempts.attempts,
      nextProbeAt: sql<number | null>`CAST(${refundAttempts.nextProbeAt} AS INTEGER)`,
      lastProbeAt: sql<number | null>`CAST(${refundAttempts.lastProbeAt} AS INTEGER)`,
      lastError: refundAttempts.lastError,
      refundedAt: sql<number | null>`CAST(${refundAttempts.refundedAt} AS INTEGER)`,
      failedAt: sql<number | null>`CAST(${refundAttempts.failedAt} AS INTEGER)`,
      createdAt: sql<number | null>`CAST(${refundAttempts.createdAt} AS INTEGER)`,
      updatedAt: sql<number | null>`CAST(${refundAttempts.updatedAt} AS INTEGER)`,
    })
    .from(refundAttempts)
    .where(and(
      uniqueOrderIds.length > 0
        ? sql`${refundAttempts.orderId} IN (
            SELECT CAST(value AS TEXT) FROM json_each(${orderIdSet})
          )`
        : sql`1 = 0`,
      inArray(refundAttempts.status, [...ACTIVE_REFUND_ATTEMPT_STATUSES]),
    ))
    .orderBy(desc(refundAttempts.createdAt));
}

export function resolveActiveRefundOperationsForOrders(
  rows: readonly RefundAttemptVisibilityRow[],
): Map<string, ActiveRefundOperationView> {
  const operations = new Map<string, ActiveRefundOperationView>();

  const attemptsByOrderId = new Map<string, OrderRefundAttemptView[]>();
  for (const row of rows) {
    const attempts = attemptsByOrderId.get(row.orderId) ?? [];
    attempts.push(formatRefundAttemptForVisibility(row, "admin"));
    attemptsByOrderId.set(row.orderId, attempts);
  }

  for (const [orderId, attempts] of attemptsByOrderId) {
    const operation = toOrderListActiveRefundOperation(
      summarizeActiveRefundOperation(attempts, "admin"),
    );
    if (operation) operations.set(orderId, operation);
  }

  return operations;
}

/** One refund as its buyer reads it: however many payments it went back to, how much and for what. */
export interface BuyerRefund {
  id: string;
  status: "queued" | "checking" | "processing" | "settled" | "failed";
  label: string;
  amount: number;
  currency: string;
  /** The items it was for; none for money given for no item. */
  items: ParcelItem[];
  active: boolean;
  happenedAt: string | null;
}

const BUYER_REFUND_LABELS: Readonly<Record<BuyerRefund["status"], string>> = {
  queued: "Refund started", checking: "Refund being checked", processing: "Refund on its way", settled: "Refunded", failed: "Refund didn't go through",
};

/** The order's refunds, and the payments each went back to, as its buyer sees them. */
export async function listBuyerRefunds(db: Database, orderId: string): Promise<{ attempts: OrderRefundAttemptView[]; refunds: BuyerRefund[] }> {
  const rows = await readRefundAttemptRows(db, orderId, "customer");
  const groups = new Map<string, { itemsJson: string | null; attempts: OrderRefundAttemptView[] }>();
  const attempts = rows.map((row) => {
    const attempt = formatRefundAttemptForVisibility(row, "customer");
    const group = groups.get(row.groupId) ?? { itemsJson: null, attempts: [] };
    group.itemsJson ??= row.linesJson ?? null;
    group.attempts.push(attempt);
    groups.set(row.groupId, group);
    return attempt;
  });
  const refunds = [...groups].map(([id, group]): BuyerRefund => {
    // Part of it still under way: the refund is. Part of it failed: what went back is what was refunded.
    const status = (["checking", "processing", "queued", "settled"] as const).find((each) => group.attempts.some((attempt) => attempt.status === each)) ?? "failed";
    const counted = status === "failed" ? group.attempts : group.attempts.filter((attempt) => attempt.status !== "failed");
    const { currency } = group.attempts[0]!;
    const places = getDecimalPlaces(currency);
    const latest = (of: (attempt: OrderRefundAttemptView) => string | null) => counted.map(of).filter((at) => at !== null).sort().at(-1) ?? null;
    return {
      id,
      status,
      label: BUYER_REFUND_LABELS[status],
      amount: fromMinor(counted.reduce((sum, attempt) => sum + toMinor(attempt.amount, places), 0), places),
      currency,
      items: readParcelItems(group.itemsJson),
      active: group.attempts.some((attempt) => attempt.active),
      happenedAt: (status === "settled" ? latest((attempt) => attempt.refundedAt) : status === "failed" ? latest((attempt) => attempt.failedAt) : null) ?? latest((attempt) => attempt.createdAt),
    };
  });
  return { attempts, refunds };
}

export async function listOrderRefundAttempts(db: Database, orderId: string): Promise<OrderRefundAttemptView[]> {
  return (await readRefundAttemptRows(db, orderId, "admin")).map((row) => formatRefundAttemptForVisibility(row, "admin"));
}

/** The items a refund names: as staff's page reads them, or in the words the buyer bought them by. */
function refundItemsSql(audience: RefundAttemptVisibilityAudience) {
  const group = qualifiedColumn(refundAttempts.refundGroupId);
  if (audience === "admin") {
    return sql<string | null>`(
      SELECT json_group_array(json_object('orderItemId', line.order_item_id, 'quantity', line.quantity))
      FROM ${orderRefundLines} AS line WHERE line.refund_id = ${group}
    )`;
  }
  const names = buyerLineNames("line");
  return sql<string | null>`(
    SELECT json_group_array(json_object('name', named.name, 'variantLabel', named.label, 'quantity', named.units)) FROM (
      SELECT ${names.productName} AS name, ${names.variantLabel} AS label, refunded.quantity AS units FROM ${orderRefundLines} AS refunded
      INNER JOIN ${orderItems} AS line ON line.id = refunded.order_item_id
      WHERE refunded.refund_id = ${group} ORDER BY line.created_at, line.id
    ) AS named
  )`;
}

function readRefundAttemptRows(db: Database, orderId: string, audience: RefundAttemptVisibilityAudience) {
  return db
    .select({
      id: refundAttempts.id,
      orderId: refundAttempts.orderId,
      sourcePaymentId: refundAttempts.sourcePaymentId,
      refundPaymentId: refundAttempts.refundPaymentId,
      gateway: refundAttempts.gateway,
      amountMinor: refundAttempts.amountMinor,
      currency: refundAttempts.currency,
      reason: refundAttempts.reason,
      refundReference: refundAttempts.refundReference,
      allocationIndex: refundAttempts.allocationIndex,
      allocationCount: refundAttempts.allocationCount,
      sourceTransactionId: refundAttempts.sourceTransactionId,
      providerRefundId: refundAttempts.providerRefundId,
      providerCorrelationId: refundAttempts.providerCorrelationId,
      providerStatus: refundAttempts.providerStatus,
      status: refundAttempts.status,
      attempts: refundAttempts.attempts,
      nextProbeAt: sql<number | null>`CAST(${refundAttempts.nextProbeAt} AS INTEGER)`,
      lastProbeAt: sql<number | null>`CAST(${refundAttempts.lastProbeAt} AS INTEGER)`,
      lastError: refundAttempts.lastError,
      refundedAt: sql<number | null>`CAST(${refundAttempts.refundedAt} AS INTEGER)`,
      failedAt: sql<number | null>`CAST(${refundAttempts.failedAt} AS INTEGER)`,
      createdAt: sql<number | null>`CAST(${refundAttempts.createdAt} AS INTEGER)`,
      updatedAt: sql<number | null>`CAST(${refundAttempts.updatedAt} AS INTEGER)`,
      groupId: refundAttempts.refundGroupId,
      linesJson: sql<string | null>`CASE WHEN ${refundAttempts.allocationIndex} = 0 THEN ${refundItemsSql(audience)} END`,
    })
    .from(refundAttempts)
    .where(eq(refundAttempts.orderId, orderId))
    .orderBy(desc(refundAttempts.createdAt));
}
