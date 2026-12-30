// An app changes its own answer on a placed order's line (a booking's date, an
// engraving): `checkout.lineInputs`, `<app id>.<key>`. Nothing about money or
// stock moves, so a line keeps its price, quantity and SKU, and a past order,
// which took no stock, still takes none.
//
// - What was sold stays in `order_items.properties`; the answers of now are in
//   `order_items.answers`, and every reader takes `currentLineEntries`: the
//   receipt, the account, messages, packing and the apps change together.
// - Refused, with the reason in `order_line_locked`: an order that was sent,
//   even in part, is closed, archived or being booked (the rules of every edit
//   of an order), and one whose invoice was issued: the buyer holds a document
//   that names the old answer.
// - `keepsPrice` asks the apps' own pricing with the old and the new answer:
//   one that would charge otherwise refuses the change.
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { deliveryShipments, FulfillmentStatus, orderInvoices, orderItems, currentLineEntries, orders } from "@scalius/database/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { AppError, NotFoundError, OrderRevisionConflictError, ValidationError } from "@scalius/core/errors";
import {
    lineInputConfirmOption, readOrderLineProperties, resolveLineProperties, serializeOrderLineProperties, withAppLineInputs,
    type AppLineInputs, type ResolvedLineProperty,
} from "@scalius/shared/line-properties";
import { appScopedKey } from "@scalius/shared/plugins/ids";
import type { OrderDetailsLockReason } from "../types";
import { nothingHandedOverCondition, orderWriteConflict, writeOrderRows } from "../../order-kernel";
import { buildOrderEventInsert, newOrderEventId } from "../timeline";
import { getOrderEditReadiness, orderEditLockMessage } from "./readiness";
import { OPEN_ORDER_STATUSES, parcelOutCondition, type SQLiteBatchItem } from "./shared";

const LINE_ANSWER_GUARD = "order_line_answer_conflict";

/** A line of the order as the apps price it, with the answers it has. */
interface AnsweredLine {
    id: string;
    productId: string;
    variantId: string | null;
    productName: string | null;
    variantLabel: string | null;
    quantity: number;
    unitPriceMinor: number;
    entries: ResolvedLineProperty[];
}

export interface ChangeLineAnswersInput {
    orderId: string;
    orderItemId: string;
    /** The app, and its line inputs as checkout shows them now. */
    app: AppLineInputs;
    /** The app's own short keys: the new answer, or null to clear one that is optional. */
    answers: Readonly<Record<string, string | null>>;
    expectedVersion: number;
    /** Whether the apps charge the order the same with the lines as they would be. */
    keepsPrice(before: readonly AnsweredLine[], after: readonly AnsweredLine[]): Promise<boolean>;
}

type LockReason = OrderDetailsLockReason | "invoiced";

function locked(reason: LockReason): AppError {
    return new AppError(409, "order_line_locked", reason === "invoiced"
        ? "This order's invoice is issued and names the old answer, so the answer can't change."
        : orderEditLockMessage(reason), { reason });
}

/** The entry an answer becomes: checked as checkout checks it, in the words the input has now. */
function answered(app: AppLineInputs, key: string, value: string | null): ResolvedLineProperty | null {
    const refuse = (message: string) => new ValidationError(message, { issues: [{ path: ["inputs", key], message }] });
    const field = withAppLineInputs(null, [app], () => true)?.fields.find((candidate) => candidate.key === appScopedKey(app.appId, key));
    const declared = app.inputs.find((input) => input.key === key);
    if (!field || !declared) throw refuse("Your app does not declare this input any more.");
    if (value === null || !value.trim()) {
        if (declared.decision) throw refuse("Checkout needs an answer here, so it can't be cleared.");
        return null;
    }
    if (field.type === "file") throw refuse("A buyer's files are changed by the buyer, not by an app.");
    if (lineInputConfirmOption(field, value.trim())) throw refuse("The buyer has to agree to this choice themselves.");
    const resolved = resolveLineProperties({ version: 1, fields: [field] }, [{ key: field.key, value }]);
    if (!resolved.ok) throw refuse(`${field.label}: ${resolved.reason}.`);
    return resolved.properties[0] ?? null;
}

/**
 * Change an app's answers on one line under the order's revision. The same
 * answers again change nothing, so a repeat after a lost response is safe,
 * one that cleared an answer included. A key the line was never sold with is
 * refused (one since cleared can be given again): a bundle's answers are on one
 * of its lines, and that line is the one to name.
 */
export async function changeOrderLineAnswers(db: Database, input: ChangeLineAnswersInput): Promise<{ version: number; changed: boolean }> {
    const { orderId, app } = input;
    const [order, rows] = await Promise.all([
        db.select({ version: orders.version }).from(orders).where(and(eq(orders.id, orderId), isNull(orders.deletedAt))).get(),
        db.select({
            id: orderItems.id, productId: orderItems.productId, variantId: orderItems.variantId, productName: orderItems.productName,
            variantLabel: orderItems.variantLabel, quantity: orderItems.quantity, unitPriceMinor: orderItems.unitPriceMinor, properties: currentLineEntries, sold: orderItems.soldProperties,
        }).from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(orderItems.id).all(),
    ]);
    const row = rows.find((candidate) => candidate.id === input.orderItemId);
    if (!order || !row) throw new NotFoundError("Order line not found");
    const before = rows.map(({ properties, sold: _sold, ...line }): AnsweredLine => ({ ...line, entries: readOrderLineProperties(properties) }));
    const line = before.find((candidate) => candidate.id === row.id)!;

    const sold = readOrderLineProperties(row.sold).map((entry) => entry.key);
    let entries = line.entries;
    const changes: Array<{ label: string; from: string | null; to: string | null }> = [];
    for (const [key, value] of Object.entries(input.answers)) {
        const scoped = appScopedKey(app.appId, key);
        const current = line.entries.find((entry) => entry.key === scoped);
        if (!current && !sold.includes(scoped)) {
            const message = "This line carries no such answer of your app.";
            throw new ValidationError(message, { issues: [{ path: ["inputs", key], message }] });
        }
        if ((value?.trim() || null) === (current?.value ?? null)) continue;
        const next = answered(app, key, value);
        if (next?.value === current?.value) continue;
        // In the order the line was sold with, wherever a cleared one is given again.
        entries = [...entries.filter((entry) => entry.key !== scoped), ...(next ? [next] : [])]
            .sort((left, right) => sold.indexOf(left.key) - sold.indexOf(right.key));
        changes.push({ label: (current ?? next)!.label, from: current?.displayValue ?? null, to: next?.displayValue ?? null });
    }
    if (changes.length === 0) return { version: order.version, changed: false };
    if (order.version !== input.expectedVersion) throw new OrderRevisionConflictError();

    const [readiness, invoice] = await Promise.all([
        getOrderEditReadiness(db, orderId),
        db.select({ id: orderInvoices.id }).from(orderInvoices).where(eq(orderInvoices.orderId, orderId)).limit(1).get(),
    ]);
    if (!readiness?.details.allowed) throw locked(readiness?.details.reason ?? "closed");
    if (invoice) throw locked("invoiced");
    if (!await input.keepsPrice(before, before.map((candidate) => candidate.id === line.id ? { ...candidate, entries } : candidate))) {
        throw new AppError(409, "line_input_changes_price", "This answer would change what the order costs, so it can't be changed on the order.");
    }

    const resultingVersion = order.version + 1;
    // Everything decided above still holds as the batch commits; the line's entries can only have moved with the version.
    const editable = and(
        eq(orders.id, orderId),
        eq(orders.version, order.version),
        isNull(orders.deletedAt),
        isNull(orders.archivedAt),
        inArray(orders.status, [...OPEN_ORDER_STATUSES]),
        eq(orders.fulfillmentStatus, FulfillmentStatus.PENDING),
        isNull(orders.shipmentClaimId),
        nothingHandedOverCondition(orderId),
        sql`NOT EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${orderId} AND ${parcelOutCondition()})`,
        sql`NOT EXISTS (SELECT 1 FROM ${orderInvoices} WHERE ${orderInvoices.orderId} = ${orderId})`,
    );
    const statements: SQLiteBatchItem[] = [
        buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${editable})`, LINE_ANSWER_GUARD),
        db.update(orderItems).set({ answers: serializeOrderLineProperties(entries) ?? "[]" }).where(and(eq(orderItems.id, line.id), eq(orderItems.orderId, orderId))),
        db.update(orders).set({ version: resultingVersion, updatedAt: sql`unixepoch()` }).where(eq(orders.id, orderId)),
        buildOrderEventInsert(db, {
            id: newOrderEventId(),
            orderId,
            kind: "details_edited",
            actorId: `app:${app.appId}`,
            data: { fields: ["lineAnswers"], orderItemId: line.id, item: line.productName, answers: changes },
        }, sql`1 = 1`) as unknown as SQLiteBatchItem,
    ];
    try {
        await writeOrderRows(db, orderId, statements);
    } catch (error) {
        if (isBatchGuardError(error, LINE_ANSWER_GUARD)) throw await orderWriteConflict(db, orderId, input.expectedVersion);
        throw error;
    }
    return { version: resultingVersion, changed: true };
}
