// Support requests as structured cases on the order thread (Wave A §4.2).
// Moved from orders/order-support-requests.ts: the case keeps its
// one-active-per-order key, return link, refund-blocking rules and merchant
// policy (read side still in `orders`), and gains `conversation_id`. The
// buyer's words become the first public message; status changes become event
// lines. One batch: case row, exact requested items, thread CAS and messages
// commit together.
//
// C5: a case is a record for staff review. It never mutates payments, stock,
// delivery or order status (enforced by scripts/check-source-policies.mjs).

import { isBatchGuardError, isDatabaseError, CONSTRAINT_KINDS, type Database } from "@scalius/database/client";
import { orderSupportRequests } from "@scalius/database/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { CONVERSATION_LIMITS } from "@scalius/shared/conversation";
import { ConflictError, NotFoundError, ValidationError } from "../../errors";
import {
  applyCustomerRequestPolicyToSupportActions,
  buildOrderSupportRequestState,
  buildOrderSupportRequestCommitGuard,
  buildOrderEventInsert,
  formatOrderSupportRequest,
  getActiveSupportRequestTypes,
  getAdminOrderSupportRequestTransition,
  getCustomerOrderSupportRequestActions,
  isSupportRequestType,
  listOrderSupportRequests,
  normalizeAdminSupportRequestStatus,
  orderEventIdForRequest,
  selectSupportRequestOrderState,
  supportRequestSelectFields,
  SUPPORT_REQUEST_ELIGIBILITY_CHANGED,
  type CreateCustomerOrderSupportRequestInput,
  type CustomerOrderSupportRequestAction,
  type ReturnableOrderLine,
  type OrderSupportRequestView,
  type SupportRequestRow,
  type UpdateAdminOrderSupportRequestStatusInput,
} from "../orders";
import { writeOrderRows } from "../order-kernel";
import {
  getOrCreateOrderThread,
  planConversationAppend,
  readThread,
  type ConversationLine,
} from "./threads";

type BatchStatements = Parameters<Database["batch"]>[0];

const CASE_ATTEMPTS = 3;

export interface CaseSubmitResult {
  request: OrderSupportRequestView;
  supportRequests: OrderSupportRequestView[];
  supportRequestActions: CustomerOrderSupportRequestAction[];
  supportRequestIntro: string;
  conversationId: string;
}

/** Any integrity refusal, the conversation sequence triggers' included: a concurrent post won the race. */
function isConstraintError(error: unknown): boolean {
  return isDatabaseError(error, CONSTRAINT_KINDS);
}

function isActiveCaseConflict(error: unknown): boolean {
  return isDatabaseError(error, "unique", ["order_support_requests_active_key_unique", "order_support_requests.active_key"]);
}

async function appendCaseLines(db: Database, orderId: string, lines: ConversationLine[]): Promise<void> {
  let thread = await getOrCreateOrderThread(db, orderId);
  for (let attempt = 1; attempt <= CASE_ATTEMPTS; attempt += 1) {
    try {
      await db.batch(planConversationAppend(db, thread, lines, { notify: false }).statements as unknown as BatchStatements);
      return;
    } catch (error) {
      if (!isConstraintError(error) || attempt === CASE_ATTEMPTS) {
        console.error(`[conversations] Case event not recorded on the thread of order ${orderId}:`, error instanceof Error ? error.message : "unknown error");
        return;
      }
      const fresh = await readThread(db, thread.id);
      if (!fresh) return;
      thread = fresh;
    }
  }
}

export async function createCustomerOrderSupportRequest(
  db: Database,
  customerId: string,
  orderId: string,
  input: CreateCustomerOrderSupportRequestInput,
): Promise<CaseSubmitResult> {
  return createVerifiedOrderSupportRequest(db, orderId, input, {
    actorType: "customer",
    customerId,
  });
}

export async function createReceiptOrderSupportRequest(
  db: Database,
  orderId: string,
  input: CreateCustomerOrderSupportRequestInput,
): Promise<CaseSubmitResult> {
  return createVerifiedOrderSupportRequest(db, orderId, input, {
    actorType: "guest_receipt",
    customerId: null,
  });
}

/**
 * The lines a return asks for, checked against the lines that reached the
 * buyer: each once, at least one unit and no more than was handed over.
 * Only a return names lines; a return from an older client names none.
 */
function requestedReturnLines(
  input: CreateCustomerOrderSupportRequestInput,
  returnable: readonly ReturnableOrderLine[],
): Array<ReturnableOrderLine & { quantity: number }> {
  const items = input.items ?? [];
  if (items.length === 0) return [];
  if (input.type !== "return") throw new ValidationError("Only a return names items.");
  const byId = new Map(returnable.map((line) => [line.orderItemId, line]));
  const seen = new Set<string>();
  return items.map((item) => {
    const line = byId.get(item.orderItemId);
    if (!line || seen.has(item.orderItemId)) {
      throw new ValidationError("Choose items that were delivered to you.", { orderItemId: item.orderItemId });
    }
    seen.add(item.orderItemId);
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > line.quantity) {
      throw new ValidationError(`You can return up to ${line.quantity} of ${line.productName}.`, { orderItemId: item.orderItemId });
    }
    return { ...line, quantity: item.quantity };
  });
}

/** Preserve the complete request in bounded messages, preferably split between item lines. */
function caseMessageBodies(text: string): string[] {
  const bodies: string[] = [];
  let remaining = text;
  while (remaining.length > CONVERSATION_LIMITS.bodyLength) {
    let end = remaining.lastIndexOf("\n", CONVERSATION_LIMITS.bodyLength);
    if (end < 1) end = CONVERSATION_LIMITS.bodyLength;
    // Do not split a Unicode surrogate pair when one long line needs cutting.
    const last = remaining.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    bodies.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining) bodies.push(remaining);
  return bodies;
}

async function createVerifiedOrderSupportRequest(
  db: Database,
  orderId: string,
  input: CreateCustomerOrderSupportRequestInput,
  actor: { actorType: "customer" | "guest_receipt"; customerId: string | null },
): Promise<CaseSubmitResult> {
  if (!isSupportRequestType(input.type)) {
    throw new ValidationError("Unsupported support request type.");
  }

  const reason = input.reason.trim();
  const details = input.message?.trim() || null;
  if (reason.length < 3 || reason.length > 500) {
    throw new ValidationError("Please enter a reason between 3 and 500 characters.");
  }
  if (details && details.length > 1000) {
    throw new ValidationError("Request details must be 1000 characters or less.");
  }

  const order = await selectSupportRequestOrderState(db, orderId, actor.customerId ?? undefined);
  if (!order) throw new NotFoundError("Order not found");

  const state = await buildOrderSupportRequestState(db, order);
  if (state.policyInvalid) {
    throw new ValidationError("This store's request policy is unavailable. Please try again later.");
  }
  const activeRequestTypes = getActiveSupportRequestTypes(state.supportRequests);
  const selectedAction = state.allSupportRequestActions.find((action) => action.type === input.type);
  if (!selectedAction?.eligible) {
    const reasonText = selectedAction?.disabledReason ?? "This request is not available for the current order state.";
    if (activeRequestTypes.size > 0 || state.hasActiveRefundOperation) throw new ConflictError(reasonText);
    throw new ValidationError(reasonText);
  }

  const items = requestedReturnLines(input, state.returnableItems);
  const itemsText = items.length > 0
    ? items.map((item) => `${item.productName}${item.variantLabel ? ` (${item.variantLabel})` : ""} × ${item.quantity}`).join("\n")
    : null;
  const requestId = `osr_${nanoid(16)}`;
  const requestCustomerId = actor.actorType === "customer" ? actor.customerId : order.customerId ?? null;
  const authorType = actor.actorType;
  const lines: ConversationLine[] = [
    {
      kind: "event",
      visibility: "public",
      authorType: "system",
      eventKind: "support_request_submitted",
      // Full item identities live on the order event; the conversation event
      // is only the bounded status line rendered by both buyer and staff UI.
      eventData: { requestId, type: input.type, status: "submitted" },
      readBy: ["customer"],
    },
    ...caseMessageBodies([reason, itemsText, details].filter(Boolean).join("\n\n")).map((body): ConversationLine => ({
      kind: "message",
      visibility: "public",
      authorType,
      authorCustomerId: actor.actorType === "customer" ? actor.customerId : null,
      body,
      readBy: ["customer"],
    })),
  ];

  const submittedEventId = await orderEventIdForRequest(orderId, "request_submitted", requestId);
  let thread = await getOrCreateOrderThread(db, orderId);
  let committed = false;
  for (let attempt = 1; attempt <= CASE_ATTEMPTS && !committed; attempt += 1) {
    // Case notifications stay on the order types (support_request_submitted),
    // so the buyer's words raise no second staff message notification.
    const plan = planConversationAppend(db, thread, lines, { notify: false });
    try {
      await writeOrderRows(db, orderId, [
        buildOrderSupportRequestCommitGuard(db, order, {
          type: input.type,
          policyRevision: state.policyRevision,
          expectedCustomerId: actor.customerId,
          items,
        }),
        db.insert(orderSupportRequests).values({
          id: requestId,
          orderId,
          customerId: requestCustomerId,
          conversationId: thread.id,
          type: input.type,
          status: "submitted",
          reason,
          activeKey: `order:${orderId}`,
          submittedAt: sql`unixepoch()`,
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }),
        ...plan.statements,
        // Exact requested identities are durable case data, even when their
        // displayed descriptions match. They must commit with the case.
        buildOrderEventInsert(db, {
          id: submittedEventId,
          orderId,
          kind: "request_submitted",
          body: reason,
          data: { type: input.type, reason, ...(items.length > 0 ? { items: items.map(({ orderItemId, quantity }) => ({ orderItemId, quantity })) } : {}) },
        }, sql`1 = 1`),
      ]);
      committed = true;
    } catch (error) {
      if (isBatchGuardError(error, SUPPORT_REQUEST_ELIGIBILITY_CHANGED)) {
        throw new ConflictError("This order or its request policy changed. Please refresh before submitting a request.");
      }
      if (isActiveCaseConflict(error)) throw new ConflictError("A support request is already open for this order.");
      if (!isConstraintError(error) || attempt === CASE_ATTEMPTS) {
        if (isConstraintError(error)) throw new ConflictError("A support request is already open for this order.");
        throw error;
      }
      const fresh = await readThread(db, thread.id);
      if (!fresh) throw new NotFoundError("Conversation not found");
      thread = fresh;
    }
  }

  const updatedSupportRequests = await listOrderSupportRequests(db, orderId);
  const request = updatedSupportRequests.find((item) => item.id === requestId);
  if (!request) {
    throw new ConflictError("Support request was recorded, but could not be read back. Please refresh.");
  }

  return {
    request,
    supportRequests: updatedSupportRequests,
    supportRequestActions: applyCustomerRequestPolicyToSupportActions(
      state.policy,
      getCustomerOrderSupportRequestActions(order, {
        hasShipment: state.hasShipment,
        hasActiveRefundOperation: state.hasActiveRefundOperation,
        activeRequestTypes: getActiveSupportRequestTypes(updatedSupportRequests),
        returnableItems: state.returnableItems,
      }),
      { order },
    ),
    supportRequestIntro: state.supportRequestIntro,
    conversationId: thread.id,
  };
}

/**
 * Staff settle or advance a case. The status change is a public event line on
 * the order thread; a resolution note is an internal note beside it.
 */
export async function updateAdminOrderSupportRequestStatus(
  db: Database,
  orderId: string,
  requestId: string,
  input: UpdateAdminOrderSupportRequestStatusInput,
): Promise<{
  request: OrderSupportRequestView;
  supportRequests: OrderSupportRequestView[];
  statusChanged: boolean;
  previousStatus: string | null;
  newStatus: string;
}> {
  const targetStatus = normalizeAdminSupportRequestStatus(input.status);
  const note = input.note?.trim() || null;
  if (note && note.length > 1000) {
    throw new ValidationError("Resolution note must be 1000 characters or less.");
  }

  const current = await db
    .select(supportRequestSelectFields)
    .from(orderSupportRequests)
    .where(and(eq(orderSupportRequests.id, requestId), eq(orderSupportRequests.orderId, orderId)))
    .get();
  if (!current) throw new NotFoundError("Support request not found");

  const transition = getAdminOrderSupportRequestTransition(current.status, targetStatus);
  if (!transition.changed) {
    if (input.returnId && current.returnId !== input.returnId) {
      const linked = await db.update(orderSupportRequests).set({
        returnId: input.returnId,
        updatedAt: sql`unixepoch()`,
      }).where(and(
        eq(orderSupportRequests.id, requestId),
        eq(orderSupportRequests.orderId, orderId),
        isNull(orderSupportRequests.returnId),
      )).returning(supportRequestSelectFields);
      if (linked[0]) current.returnId = linked[0].returnId;
    }
    return {
      request: formatOrderSupportRequest(current),
      supportRequests: await listOrderSupportRequests(db, orderId),
      statusChanged: false,
      previousStatus: current.status,
      newStatus: current.status,
    };
  }

  const lines: ConversationLine[] = [{
    kind: "event",
    visibility: "public",
    authorType: "system",
    eventKind: "support_request_status",
    eventData: { requestId, type: current.type, fromStatus: current.status, toStatus: targetStatus },
  }];
  if (note && input.actorId) {
    lines.push({
      kind: "message",
      visibility: "internal",
      authorType: "staff",
      authorUserId: input.actorId,
      body: note,
    });
  }

  // The case row is the authority: its status CAS commits first, then the
  // thread records it. A thread write that loses every race leaves the case
  // settled and the event line missing, never the reverse.
  let updatedRows: SupportRequestRow[];
  try {
    const thread = await getOrCreateOrderThread(db, orderId);
    updatedRows = await db.update(orderSupportRequests).set({
      status: targetStatus,
      returnId: input.returnId ?? current.returnId,
      conversationId: thread.id,
      activeKey: transition.active ? `order:${orderId}` : null,
      resolvedAt: transition.terminal ? sql`unixepoch()` : null,
      updatedAt: sql`unixepoch()`,
    }).where(and(
      eq(orderSupportRequests.id, requestId),
      eq(orderSupportRequests.orderId, orderId),
      eq(orderSupportRequests.status, current.status),
    )).returning(supportRequestSelectFields);
  } catch (error) {
    if (isConstraintError(error)) throw new ConflictError("Another support request is already open for this order.");
    throw error;
  }
  const updated = updatedRows[0];
  if (!updated) throw new ConflictError("Support request changed while you were resolving it. Please refresh.");
  await appendCaseLines(db, orderId, lines);

  return {
    request: formatOrderSupportRequest(updated),
    supportRequests: await listOrderSupportRequests(db, orderId),
    statusChanged: true,
    previousStatus: current.status,
    newStatus: targetStatus,
  };
}
