// The storefront order commit: the checkout's policy (authority fence,
// idempotency attempt and receipt, promotions, gift cards, app records,
// outbox claims) around the one order commit (orders/commit-order.ts).
import {
    commitOrder,
    MAX_ORDER_LINE_ITEMS,
    type OrderCommitResult,
    type OrderCustomer,
    type StorefrontOrderCommitPayload,
    buildTermsAcceptedOrderEventInsert,
} from "../orders";
import { buildBatchGuard, chunkRowsForD1, holdRows, isBatchGuardError, type Database } from "@scalius/database/client";
import {
    agentStorefrontContexts,
    agentStorefrontContinuations,
    agentStorefrontOrderGrants,
    checkoutFences,
    orderDiscountAllocations,
    notificationOutbox,
    OrderStatus,
    promotionRedemptions,
    paymentPlans,
    PaymentPlanStatus,
} from "@scalius/database/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { defaultOrderSalesChannelId } from "@scalius/shared/sales-channels";
import { readOrderLineBundle } from "@scalius/shared/line-properties";
import { orderVisitSource } from "@scalius/shared/order-visit";
import { ConflictError, ValidationError } from "../../errors";
import type { PreparedStockReservationBatch } from "../inventory";
import {
    buildMetaPurchaseOutboxClaimInsert,
    isOrderEligibleForMetaPurchase,
} from "../../integrations/meta/purchase-outbox";
import { buildOrderTrackingCommitStatements } from "../../integrations/tracking/signals";
import {
  buildOrderCreatedNotificationDedupeKey,
  orderCreatedNotificationOutboxId,
  createOrderNotificationOutboxInsertValues,
  type NotificationSender,
} from "../notifications";
import { shouldCreateOrderCreatedNotification } from "./created-notification-policy";
import {
  chooseOrderCustomer,
  normalizeContactEmail,
  type OrderContact,
  selectContactCustomerCandidates,
} from "../customers";
import type { StorefrontCartItemIssue } from "./cart-validation";
import { getPromotionRedemptionConstraintError, verifyPromotionCheckoutSnapshot } from "../promotions";
import { type AppliedPromotion } from "../promotions/browser";
import {
    prepareAtomicCheckoutAttemptCommit,
    isCheckoutAttemptCommitConflictError,
    type AtomicCheckoutAttempt,
} from "./attempts";
import { appObjectCommitStatements, isAppObjectCommitConflict, refreshAppObjectCommits } from "../objects";
import { readCheckoutCopy } from "./store-copy";
import type { StorefrontOrderCommitReads, SQLiteBatchItem } from "./reads";
import {
    GiftCardChangedError,
    buildGiftCardRedemptionStatements,
    isGiftCardLedgerError,
} from "../gift-cards";

export interface StorefrontOrderCommitRuntime {
    /** Sends the order_created notification right after the commit. */
    sendNotifications?: NotificationSender;
    STOREFRONT_URL?: string;
    CREDENTIAL_ENCRYPTION_KEY?: string;
}

export type StorefrontOrderCommitResult = OrderCommitResult;

export interface StorefrontOrderCheckoutCommit<TResponse = unknown> {
    attempt: AtomicCheckoutAttempt;
    response: TResponse;
    /**
     * The server-owned storefront context the order was placed from: the
     * commit holds only if it is still active at the revision the buyer
     * reviewed, then clears its cart. A buyer agent's context (its grant)
     * also gets the order's authority grant; a browser's does not need one.
     */
    storefrontContext?: {
        contextId: string;
        /** The buyer agent's grant; null for a browser's context. */
        grantId: string | null;
        expectedRevision: number;
        expiresAt: Date;
        continuation?: {
            id: string;
            kind: "payment";
            expiresAt: Date;
            bootstrapCodeHash: string;
        };
    };
}

// The checkout's ledger-v2 reservation identity (movement ids hash it with
// the order id); stable, so movement ids stay what they always were.
const CHECKOUT_RESERVATION_KEY = "checkout-ingest:v1";
const ORDER_DISCOUNT_ALLOCATION_INSERT_PARAMETERS_PER_ROW = 18;
const CHECKOUT_FENCE_MOVED = "checkout_fence_moved";
/** More scopes than any checkout has: the store-wide ones, the settings documents and a full cart's products. */
const MAX_CHECKOUT_FENCE_SCOPES = MAX_ORDER_LINE_ITEMS + 64;
/** An app's offer (a record its function read) changed between the quote and the commit. */
export const APP_OFFER_CHANGED_REASON = "app_offer_changed";
const CHECKOUT_FENCE_MOVED_MESSAGE =
    "Checkout details changed while the order was being placed. Return to your cart to review them and try again.";
const AGENT_CONTEXT_CHECKOUT_CONFLICT = "agent_storefront_context_checkout_conflict";

/** Each guard of the commit batch by its own marker: one never stands in for another. */
function checkoutGuardError(error: unknown): Error | null {
    if (isBatchGuardError(error, CHECKOUT_FENCE_MOVED)) {
        return new ValidationError(CHECKOUT_FENCE_MOVED_MESSAGE);
    }
    // A card spent, disabled or expired since the quote (the ledger guards, G2).
    if (isGiftCardLedgerError(error)) {
        return new GiftCardChangedError();
    }
    if (isBatchGuardError(error, AGENT_CONTEXT_CHECKOUT_CONFLICT)) {
        return new ConflictError(
            "This storefront context changed, closed, or expired before the order was committed. Reload it and retry.",
        );
    }
    return null;
}

/**
 * Signed in: the account (the commit fences it is still live and claimed).
 * Guest: the customer who PROVED the order's phone or email, else the phone's
 * guest record, else a new guest record. A guest checkout never writes to an
 * existing customer's profile (see customers/customer-identity.ts).
 */
async function resolveCustomerForOrder(
    db: Database,
    payload: StorefrontOrderCommitPayload,
    reads?: StorefrontOrderCommitReads,
): Promise<OrderCustomer> {
    if (payload.existingCustomer?.id) {
        const id = payload.existingCustomer.id;
        return { id, accountOwnerCustomerId: id, requireLiveAccount: true };
    }

    const contact: OrderContact = { phone: payload.orderData.customerPhone, email: payload.orderData.customerEmail };
    const candidates = reads
        && reads.contact.phone === contact.phone
        && normalizeContactEmail(reads.contact.email) === normalizeContactEmail(contact.email)
        ? reads.contactCustomers
        : await selectContactCustomerCandidates(db, contact);
    const chosen = chooseOrderCustomer(candidates, contact);
    return chosen
        ? { id: chosen.customerId, accountOwnerCustomerId: chosen.accountOwnerCustomerId, linkedBy: chosen.linkedBy }
        : { id: "cust_" + nanoid(), accountOwnerCustomerId: null, createdBy: { actor: "buyer" } };
}

/** Stock the cart can no longer hold, as the cart's item issues. */
function cartStockError(payload: StorefrontOrderCommitPayload, reservation: PreparedStockReservationBatch): ValidationError {
    const itemIssues = buildReservationItemIssues(payload, reservation.results);
    return new ValidationError("Some items in your cart need attention.", {
        itemIssues: itemIssues.length > 0
            ? itemIssues
            : [{
                index: 0,
                productId: "",
                variantId: null,
                code: "quantity_unavailable",
                action: "remove",
                message: "One or more items are no longer available in the requested quantity.",
                productName: null,
                variantLabel: null,
                requestedQuantity: 0,
            }],
        inventoryError: reservation.error,
    });
}

function buildReservationItemIssues(
    payload: StorefrontOrderCommitPayload,
    results: Array<{ success: boolean; variantId: string; error?: string }>,
): StorefrontCartItemIssue[] {
    return results
        .filter((result) => !result.success)
        .map((result) => {
            const index = payload.items.findIndex((item) => item.variantId === result.variantId);
            const item = index >= 0 ? payload.items[index] : undefined;
            // A kit's item speaks for the kit's line (the buyer bought the kit) and names the item.
            const bundle = item ? readOrderLineBundle(item.properties, item.quantity) : null;
            const kit = bundle?.kind === "kit" ? bundle.parent : null;
            const productName = item?.productName ?? "This item";
            const variantLabel = item?.variantLabel ?? null;
            return {
                index: index >= 0 ? index : 0,
                cartKey: item?.cartKey ?? null,
                productId: kit?.productId ?? item?.productId ?? "",
                variantId: kit?.variantId ?? result.variantId,
                ...(kit ? { componentVariantId: result.variantId } : {}),
                code: "quantity_unavailable",
                action: "remove",
                message: `${productName}${variantLabel ? ` (${variantLabel})` : ""} is no longer available in the requested quantity.`,
                productName,
                variantLabel,
                requestedQuantity: item?.quantity ?? 0,
            };
        });
}

/**
 * The checkout's facts after the order's own rows: the order-created
 * notification claim, promotion allocations, app record writes, the gift-card
 * hold, the Meta claim, the terms agreement and the tracking snapshot. `last`:
 * the redemption of a code, whose use all its orders count in one row. The
 * payload's discounts must agree with its lines and tax quote.
 */
function checkoutOrderFacts(
    db: Database,
    payload: StorefrontOrderCommitPayload,
    customer: OrderCustomer,
    appliedPromotion: AppliedPromotion | null,
): { after: SQLiteBatchItem[]; last: SQLiteBatchItem[] } {
    const od = payload.orderData;
    const writes: SQLiteBatchItem[] = [];
    const last: SQLiteBatchItem[] = [];

    if (wantsOrderCreatedNotification(payload)) {
        writes.push(
            db.insert(notificationOutbox).values({
                ...createOrderNotificationOutboxInsertValues({
                    dedupeKey: buildOrderCreatedNotificationDedupeKey(od.id),
                    orderId: od.id,
                    notificationType: "order_created",
                    source: "storefront-order",
                }),
                id: orderCreatedNotificationOutboxId(od.id),
            }),
        );
    }

    // An app that asked for all of it leaves nothing to plan: its row, done from the start, says that the payment
    // page asks for all of it whatever the store's own advance is by then.
    if (payload.deposit) {
        writes.push(db.insert(paymentPlans).values({
            id: `plan_${od.id}`,
            orderId: od.id,
            totalAmountMinor: od.totalAmountMinor,
            depositAmountMinor: payload.deposit.nowMinor,
            agreedDepositMinor: payload.deposit.laterMinor > 0 ? payload.deposit.nowMinor : null,
            balanceDueMinor: payload.deposit.laterMinor,
            status: payload.deposit.laterMinor > 0 ? PaymentPlanStatus.PENDING : PaymentPlanStatus.COMPLETED,
            rest: "later",
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }));
    }

    // An order is priced by its promotion or by its quantity bundles, never
    // both (checkout/bundle-discounts.ts): its line discounts must stay equal
    // to its promotion allocations, which refunds and receipts reconcile. The
    // product's checkout fence covers the tiers bundles were priced from.
    let bundleDiscountTotal = 0;
    const bundleByLine = new Map<string, number>();
    for (const item of payload.items) {
        const amount = item.bundleDiscountMinor ?? 0;
        if (!Number.isSafeInteger(amount) || amount < 0 || amount > item.discountAmountMinor) {
            throw new ValidationError("Committed bundle discount is invalid.");
        }
        bundleDiscountTotal += amount;
        bundleByLine.set(item.taxAllocationLineId, amount);
    }
    if (appliedPromotion && bundleDiscountTotal > 0) {
        throw new ValidationError("Committed discounts combine a promotion with bundle pricing.");
    }

    // App discounts sit on top of either (checkout/app-functions.ts): line
    // discount = platform part + app part, recorded as `app_discount` facts.
    const appDiscounts = payload.appDiscounts ?? [];
    const itemIdByLineId = new Map(payload.items.map((item) => [item.taxAllocationLineId, item.id]));
    const appLineDiscounts = new Map<string, number>();
    let appShippingDiscountMinor = 0;
    for (const discount of appDiscounts) {
        const lineTotal = discount.lines.reduce((total, line) => {
            if (!itemIdByLineId.has(line.lineId) || !Number.isSafeInteger(line.amountMinor) || line.amountMinor <= 0) {
                throw new ValidationError("Committed app discount is invalid.");
            }
            appLineDiscounts.set(line.lineId, (appLineDiscounts.get(line.lineId) ?? 0) + line.amountMinor);
            return total + line.amountMinor;
        }, 0);
        if (
            lineTotal !== discount.amountMinor
            || !Number.isSafeInteger(discount.shippingAmountMinor)
            || discount.shippingAmountMinor < 0
            || (discount.target === "shipping") !== (discount.lines.length === 0)
            || discount.amountMinor + discount.shippingAmountMinor <= 0
        ) {
            throw new ValidationError("Committed app discount is invalid.");
        }
        appShippingDiscountMinor += discount.shippingAmountMinor;
    }
    const appDiscountTotal = [...appLineDiscounts.values()].reduce((total, amount) => total + amount, appShippingDiscountMinor);
    if (!appliedPromotion && appDiscountTotal > 0) {
        if (
            bundleDiscountTotal + appDiscountTotal !== od.discountAmountMinor
            || od.discountAmountMinor !== payload.taxQuote.discountMinor
            || appShippingDiscountMinor !== payload.taxQuote.shipping.discountMinor
            || payload.taxQuote.lines.some((line) =>
                (bundleByLine.get(line.lineId) ?? 0) + (appLineDiscounts.get(line.lineId) ?? 0) !== line.discountMinor)
        ) {
            throw new ValidationError("Committed app discounts do not match the order total.");
        }
    }

    if (appliedPromotion) {
        if (appliedPromotion.discounts.some(({ method, promotionCode }) => (method === "code") !== Boolean(promotionCode))) {
            throw new ValidationError("Committed promotion authority is invalid.");
        }
        const allocationTotal = appliedPromotion.allocations.reduce(
            (total, allocation) => total + allocation.discountAmountMinor,
            0,
        );
        if (
            allocationTotal !== appliedPromotion.totalDiscountMinor
            || allocationTotal + appDiscountTotal !== od.discountAmountMinor
            || allocationTotal + appDiscountTotal !== payload.taxQuote.discountMinor
        ) {
            throw new ValidationError("Committed promotion allocation does not match the order total.");
        }
        const itemByAllocationLineId = new Map(payload.items.map((item) => [
            item.taxAllocationLineId,
            item,
        ]));
        const lineDiscounts = new Map<string, number>();
        let shippingDiscountMinor = 0;
        for (const allocation of appliedPromotion.allocations) {
            if (allocation.target === "shipping") {
                shippingDiscountMinor += allocation.discountAmountMinor;
                continue;
            }
            if (!allocation.lineId || !itemByAllocationLineId.has(allocation.lineId)) {
                throw new ValidationError("Committed promotion allocation references an unknown order line.");
            }
            lineDiscounts.set(
                allocation.lineId,
                (lineDiscounts.get(allocation.lineId) ?? 0) + allocation.discountAmountMinor,
            );
        }
        for (const line of payload.taxQuote.lines) {
            if ((lineDiscounts.get(line.lineId) ?? 0) + (appLineDiscounts.get(line.lineId) ?? 0) !== line.discountMinor) {
                throw new ValidationError("Promotion and tax line allocations do not match.");
            }
        }
        if (shippingDiscountMinor + appShippingDiscountMinor !== payload.taxQuote.shipping.discountMinor) {
            throw new ValidationError("Promotion and shipping tax allocations do not match.");
        }

        const allocationRows = appliedPromotion.allocations.map((allocation) => {
            const item = allocation.lineId
                ? itemByAllocationLineId.get(allocation.lineId) ?? null
                : null;
            return {
                id: `oda_${nanoid()}`,
                orderId: od.id,
                orderItemId: item?.id ?? null,
                promotionId: allocation.promotionId,
                effectId: allocation.effectId,
                promotionRevision: allocation.promotionRevision,
                evaluatorVersion: allocation.evaluatorVersion,
                method: allocation.method,
                promotionName: allocation.promotionName,
                promotionCode: allocation.promotionCode,
                effectKind: allocation.effectKind,
                target: allocation.target,
                currencyCode: allocation.currencyCode,
                baseAmountMinor: allocation.baseAmountMinor,
                discountAmountMinor: allocation.discountAmountMinor,
                quantity: item?.quantity ?? null,
                createdAt: sql`unixepoch()`,
            };
        });
        for (const chunk of chunkRowsForD1(
            allocationRows,
            ORDER_DISCOUNT_ALLOCATION_INSERT_PARAMETERS_PER_ROW,
        )) {
            writes.push(db.insert(orderDiscountAllocations).values(chunk));
        }
        // The immutable allocations precede the claim so the D1 claim trigger
        // can prove their exact sum and identity in this same atomic batch.
        // Only the (single) code discount carries usage limits and a claim;
        // automatic allocations still fail on a concurrent rule edit (revision).
        for (const discount of appliedPromotion.discounts) {
            if (!discount.promotionCode) continue;
            last.push(db.insert(promotionRedemptions).values({
                id: `pred_${nanoid()}`,
                promotionId: discount.promotionId,
                orderId: od.id,
                customerId: customer.id,
                promotionRevision: discount.promotionRevision,
                promotionCode: discount.promotionCode,
                currencyCode: od.currencyCode,
                discountAmountMinor: discount.totalDiscountMinor,
                createdAt: sql`unixepoch()`,
            }));
        }
    }

    // App record writes (a balance a discount spends, a slot a hold takes)
    // commit with the order, each at the revision its app saw: a lost race
    // fails the order. A discount's write needs that app's applied discount.
    const storageCommits = payload.appObjectCommits ?? [];
    if (storageCommits.length > 0) {
        const discounted = new Set([...appDiscounts, ...payload.promotion?.cart.claims ?? []].map(({ pluginId }) => pluginId));
        if (storageCommits.some((commit) => commit.point === "checkout.discounts" && !discounted.has(commit.pluginId))) {
            throw new ValidationError("Committed app storage write has no applied discount.");
        }
        const { guards, writes: commitWrites } = appObjectCommitStatements(db, storageCommits, od.id);
        writes.push(...guards as SQLiteBatchItem[], ...commitWrites as SQLiteBatchItem[]);
    }

    // The gift-card hold (§4.3): after the order row, which it references.
    const redemptions = payload.giftCardRedemptions ?? [];
    if (redemptions.length > 0) {
        const redeemedMinor = redemptions.reduce((total, redemption) => total + redemption.appliedMinor, 0);
        if (redeemedMinor !== od.paidAmountMinor || od.paidAmountMinor + od.balanceDueMinor !== od.totalAmountMinor) {
            throw new ValidationError("Committed gift-card tender does not match the order payment state.");
        }
        writes.push(...buildGiftCardRedemptionStatements(db, {
            orderId: od.id,
            currencyCode: od.currencyCode,
            orderFx: od.fx ?? null,
            redemptions,
        }) as SQLiteBatchItem[]);
    }

    if (
        payload.checkoutSideEffects?.metaPurchase !== false
        && isOrderEligibleForMetaPurchase({ status: od.status, deletedAt: null })
    ) {
        writes.push(buildMetaPurchaseOutboxClaimInsert(db, {
            orderId: od.id,
            source: "storefront-order",
        }));
    }

    // The buyer's agreement to the store's terms, when it was required: with the order.
    if (payload.termsAccepted) writes.push(buildTermsAcceptedOrderEventInsert(db, od.id));

    // The order's consent snapshot and match signals (audit spec S4): with the
    // order or not at all, so a server Purchase never runs without its consent.
    if (payload.trackingSnapshot) {
        writes.push(...buildOrderTrackingCommitStatements(db, od.id, payload.trackingSnapshot, {
            awaitingPayment: od.status === OrderStatus.INCOMPLETE,
        }));
    }

    return { after: writes, last };
}

/**
 * The checkout authority snapshot says whether any order-created channel is
 * configured; the notifications document is in the checkout's fence, so a
 * channel switched on before the batch runs refuses the commit instead of
 * losing the skipped outbox row.
 */
export function wantsOrderCreatedNotification(payload: StorefrontOrderCommitPayload): boolean {
    return payload.checkoutSideEffects?.orderCreatedNotification !== false
        && shouldCreateOrderCreatedNotification(payload.orderData);
}

/**
 * The storefront's (and a buyer agent's) order commit: the checkout's policy
 * around `commitOrder()`. First: the authority fence, the
 * idempotency attempt and the agent context; after the order: the checkout's
 * facts, the receipt and the agent's grant.
 */
export async function commitStorefrontOrderPayload(
    db: Database,
    payload: StorefrontOrderCommitPayload,
    checkoutCommit?: StorefrontOrderCheckoutCommit,
    prefetchedReads?: StorefrontOrderCommitReads,
): Promise<StorefrontOrderCommitResult> {
    if (payload.items.length > MAX_ORDER_LINE_ITEMS) {
        throw new ValidationError(
            `Checkout supports at most ${MAX_ORDER_LINE_ITEMS} line items.`,
        );
    }
    if (
        checkoutCommit
        && (
            checkoutCommit.attempt.orderId !== payload.orderData.id
            || checkoutCommit.attempt.checkoutToken !== payload.checkoutToken
        )
    ) {
        throw new ValidationError("Checkout attempt identity does not match the prepared order.");
    }
    const fence = payload.checkoutFence;
    if (
        !fence
        || !Array.isArray(fence.scopes)
        || fence.scopes.length === 0
        || fence.scopes.length > MAX_CHECKOUT_FENCE_SCOPES
        || fence.scopes.some((scope) => typeof scope !== "string" || scope.length === 0)
        || !Number.isSafeInteger(fence.revision)
        || fence.revision < 0
    ) {
        throw new ValidationError("Checkout fence is unavailable. Please retry checkout.");
    }

    // A buyer agent's checkout carries its storefront context; every other
    // commit is the storefront's own checkout.
    const channel = checkoutCommit?.storefrontContext?.grantId ? "agent" : "online_store";
    // Prefetched rows serve the first attempt only; a retry re-reads.
    let reads = prefetchedReads;

    return commitOrder(db, {
        channel,
        channelSource: payload.visit ? orderVisitSource(payload.visit) : null,
        visit: payload.visit,
        salesChannelId: defaultOrderSalesChannelId(channel),
        order: payload.orderData,
        marketCountry: payload.marketCountry,
        lines: payload.items,
        taxQuote: payload.taxQuote,
        appDiscounts: payload.appDiscounts,
        pricedForMethod: payload.pricedForMethod,
        reservationKey: CHECKOUT_RESERVATION_KEY,
        // The buyer's checkout session: its abandoned snapshot ends with the order.
        abandonedCheckoutId: checkoutCommit?.attempt.checkoutRequestId ?? null,
    }, {
        variantStates: prefetchedReads?.variantStates,
        async prepare() {
            const customer = await resolveCustomerForOrder(db, payload, reads);
            reads = undefined;
            const [appliedPromotion, attemptPlan] = await Promise.all([
                payload.promotion
                    ? verifyPromotionCheckoutSnapshot(db, payload.promotion, {
                        customerId: customer.id,
                        // The account the checkout was prepared for, never a record matched by contact.
                        segmentCustomerId: payload.existingCustomer?.id ?? null,
                    })
                    : null,
                checkoutCommit
                    ? prepareAtomicCheckoutAttemptCommit(db, checkoutCommit.attempt, {
                        paymentMethod: payload.orderData.paymentMethod,
                        totalAmountMinor: payload.orderData.totalAmountMinor,
                        response: checkoutCommit.response,
                    })
                    : null,
            ]);
            const agentPlan = checkoutCommit?.storefrontContext
                ? prepareStorefrontContextCheckoutCommit(db, payload, checkoutCommit.storefrontContext)
                : null;
            // Revisions only rise, so an equal sum is every scope unchanged.
            const fenceGuard = buildBatchGuard(db, sql`(
                SELECT coalesce(sum(${checkoutFences.revision}), 0) FROM ${checkoutFences}
                WHERE ${checkoutFences.scope} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(fence.scopes)}))
            ) = ${fence.revision}`, CHECKOUT_FENCE_MOVED) as SQLiteBatchItem;
            const facts = checkoutOrderFacts(db, payload, customer, appliedPromotion);
            return {
                customer,
                before: [
                    fenceGuard,
                    ...(attemptPlan?.writesBeforeOrder ?? []),
                    ...(agentPlan?.writesBeforeOrder ?? []),
                ],
                after: [
                    ...facts.after,
                    ...(attemptPlan?.writesAfterOrder ?? []),
                    ...(agentPlan?.writesAfterOrder ?? []),
                ],
                last: facts.last,
            };
        },
        stockUnavailable: (reservation) => cartStockError(payload, reservation),
        refresh: (error) => refreshAppObjectCommits(db, payload.appObjectCommits ?? [], error),
        async mapError(error) {
            // Checked first: its marker is specific; the others' fallbacks are not.
            if (isAppObjectCommitConflict(error)) {
                return new ValidationError(await readCheckoutCopy(db, "checkoutAppOfferChangedText"), { reason: APP_OFFER_CHANGED_REASON });
            }
            return checkoutGuardError(error)
                ?? getPromotionRedemptionConstraintError(error)
                ?? (checkoutCommit && isCheckoutAttemptCommitConflictError(error)
                    ? new ConflictError("Checkout attempt changed before the order could be committed. Please retry.")
                    : null);
        },
    });
}

function prepareStorefrontContextCheckoutCommit(
    db: Database,
    payload: StorefrontOrderCommitPayload,
    context: NonNullable<StorefrontOrderCheckoutCommit["storefrontContext"]>,
): { writesBeforeOrder: SQLiteBatchItem[]; writesAfterOrder: SQLiteBatchItem[] } {
    if (!Number.isInteger(context.expectedRevision) || context.expectedRevision < 1) {
        throw new ValidationError("Storefront context revision is invalid.");
    }
    const activeContext = and(
        eq(agentStorefrontContexts.id, context.contextId),
        context.grantId === null
            ? isNull(agentStorefrontContexts.grantId)
            : eq(agentStorefrontContexts.grantId, context.grantId),
        eq(agentStorefrontContexts.status, "active"),
        isNull(agentStorefrontContexts.closedAt),
        eq(agentStorefrontContexts.revision, context.expectedRevision),
        sql`${agentStorefrontContexts.expiresAt} > unixepoch()`,
    );
    const guard = buildBatchGuard(
        db,
        sql`EXISTS (SELECT 1 FROM ${agentStorefrontContexts} WHERE ${activeContext})`,
        AGENT_CONTEXT_CHECKOUT_CONFLICT,
    ) as SQLiteBatchItem;
    const contextWrite = db
        .update(agentStorefrontContexts)
        .set({
            revision: sql`${agentStorefrontContexts.revision} + 1`,
            cartJson: "[]",
            discountCodesJson: "[]",
            // The phone kept with the codes leaves with them (the order keeps its own contact).
            customerPhone: null,
            lastUsedAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        })
        .where(activeContext) as SQLiteBatchItem;
    const orderGrantWrite = context.grantId === null ? null : db
        .insert(agentStorefrontOrderGrants)
        .values({
            contextId: context.contextId,
            orderId: payload.orderData.id,
            authorityKind: "created",
            expiresAt: context.expiresAt,
            createdAt: sql`unixepoch()`,
        })
        .onConflictDoNothing() as SQLiteBatchItem;
    const continuationWrite = context.continuation
        ? db.insert(agentStorefrontContinuations).values({
            id: context.continuation.id,
            contextId: context.contextId,
            kind: context.continuation.kind,
            orderId: payload.orderData.id,
            status: "pending",
            expiresAt: context.continuation.expiresAt,
            bootstrapCodeHash: context.continuation.bootstrapCodeHash,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }).onConflictDoNothing() as SQLiteBatchItem
        : null;
    return {
        // One cart in two tabs: the second waits here, and then finds the cart ordered.
        writesBeforeOrder: [...holdRows(db, agentStorefrontContexts, context.contextId), guard],
        writesAfterOrder: [
            contextWrite,
            ...(orderGrantWrite ? [orderGrantWrite] : []),
            ...(continuationWrite ? [continuationWrite] : []),
        ],
    };
}
