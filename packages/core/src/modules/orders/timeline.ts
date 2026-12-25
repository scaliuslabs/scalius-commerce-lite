import { fromMinor } from "@scalius/shared/money";
import { orderEventData } from "../../utils/agent-attribution";
import { and, desc, eq, notInArray, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "@scalius/database/client";
import { adminOrderCreateAttempts, orderEvents, orders, user } from "@scalius/database/schema";
import { ForbiddenError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { sha256Hex } from "@scalius/shared/hash";
import { encodeListCursor } from "@scalius/shared/pagination";
import { invalidCursor, keysetCondition, readListCursor } from "@scalius/core/utils/keyset";
import { ORDER_APP_FACT_KINDS } from "../order-kernel";

/** What happened to an order. The dashboard words each kind; `data` carries the facts. */
export const ORDER_EVENT_KINDS = [
    "placed",
    "comment",
    "status_changed",
    "details_edited",
    "items_edited",
    "shipment_created",
    /** The online payment never came and the buyer pays in cash at the door instead; `data`: amount, previousMethod. */
    "cod_started",
    "cod_collected",
    "cod_failed",
    "cod_returned",
    /**
     * Staff or an app recorded money received by hand; `data`: amount, via, reference, and `alsoPaid` (an order's
     * number, or its id) when they recorded a transaction that is on another order too.
     */
    "payment_recorded",
    /** A transaction recorded on this order was recorded on another one too; `data`: amount, reference, `alsoPaid`. */
    "payment_shared",
    "refund_recorded",
    /** Staff kept the rest of a return's value (a restocking fee); `data`: amount, amountMinor. Clears that much refund owed. */
    "refund_kept",
    /** Staff settled a provider's payment update the store could not apply; `body` is their reason, `data`: provider. */
    "payment_issue_settled",
    "return_created",
    "return_approved",
    "return_received",
    "parcel_returned",
    "request_submitted",
    "request_resolved",
    "archived",
    "unarchived",
    "invoice_issued",
    "fulfillment_location_changed",
    /** Staff or an app set line prices by hand when placing the order; `data.lines` counts them. */
    "prices_set",
    /**
     * An in-person sale's receipt (orders.channel `pos`), written with the
     * order: `data` is the order's `pointOfSale` facts plus `locationName`.
     */
    "pos_sale",
    /** An app's typed entry (packages/plugin-sdk/docs/apps.md, "Order timeline"): `data` names the app and its kind. */
    "app_event",
    /**
     * A refund cancelled the order but its location refused the stock back:
     * the stock stays held until staff put it back from the order. `data`:
     * `reason` (`STOCK_HELD_REASONS`, order-kernel) and the SKUs; `body` is
     * the server's own words.
     */
    "stock_held",
    /**
     * A provider took money after the order could no longer take it (closed,
     * or already paid). `data`: `amount`, `provider`, and `refund`:
     * `automatic` when it was recorded (the platform refunds it), `failed`
     * when that refund could not be made and staff must return the money.
     */
    "late_payment",
    /**
     * Staff sent or turned off the order's payment links (pay-links.ts), or a
     * message with one was not sent. `data`: `change` (`sent`, `off`,
     * `not_sent`), `via` (`copy`, `email`, `sms`) and why it was not sent,
     * `reason` (`turned_off`, `nothing_due`, `held`); never the link.
     */
    "payment_link",
    /**
     * A dispute (chargeback) on a payment moved (payments/disputes.ts): one
     * line per fact applied. `data`: `disputeId`, `opened`, `change` (the
     * transitions applied), the dispute's `status` and `funds` after it,
     * `amount`, `amountMinor`, `currency`, `reason`, `byHand`.
     */
    "payment_dispute",
    /**
     * Staff added, changed, removed or read a line's delivery message
     * (fulfilment/line-messages.ts), or an order edit removed its line.
     * `data`: `orderItemId`, `change` (`added`, `changed`, `removed`,
     * `read`), `hasLink`, and `reason: "line_removed"` for an edit; never
     * its text or link.
     */
    "delivery_message",
    /**
     * The buyer ticked "I agree to the terms" when placing the order (the
     * store requires it, checkout/terms-acceptance.ts). Written with the
     * order in its commit batch; its time is when they agreed.
     */
    "terms_accepted",
    /**
     * A courier reported another state for a settled parcel and no move of
     * the shipment machine allows it (delivery/courier-report.ts): the
     * shipment waits for staff with the report. `data`: `shipmentId`,
     * `courierName`, `previousStatus`, `reportedStatus` and the courier's
     * own words, `rawStatus`.
     */
    "courier_report",
] as const;
export type OrderEventKind = (typeof ORDER_EVENT_KINDS)[number];

export interface OrderTimelineEvent {
    id: string;
    kind: OrderEventKind;
    body: string | null;
    data: Record<string, unknown> | null;
    actorName: string | null;
    /**
     * Who wrote the line: `app:<id>` for an app's line (its comment, its typed
     * entry, an order it placed), the staff member's id for staff, null for the
     * system or a removed account.
     */
    actorId: string | null;
    /** The viewer wrote this comment and may delete it. */
    own: boolean;
    createdAt: Date;
}

export interface RecordOrderEventInput {
    orderId: string;
    kind: Exclude<OrderEventKind, "placed">;
    /** Who acted: a staff member's id, or `app:<id>` for an app (recorded as the app, `eventActorColumns`). */
    actorId?: string | null;
    body?: string | null;
    data?: Record<string, unknown> | null;
    /**
     * The request key of the action this line describes. A repeated request
     * (double click, retry) records the line once.
     */
    requestKey?: string | null;
}

export const ORDER_COMMENT_MAX_LENGTH = 2000;

/**
 * Time-sortable id, so two events in the same second keep their order. With a
 * request key the id is derived from it instead, so a repeat can't add a line.
 */
async function orderEventId(orderId: string, kind: string, requestKey?: string | null): Promise<string> {
    const key = requestKey?.trim();
    if (!key) return newOrderEventId();
    return `oev_k${(await sha256Hex(`order-event\0${orderId}\0${kind}\0${key}`)).slice(0, 32)}`;
}

/**
 * The id of an order's "created by" line, written with a manual order in its
 * own batch: one per order (a retried create adds nothing), and below every
 * other line of the same second (`oev_00` sorts before any time-sortable id,
 * whose padded time never starts `00`, and any request-keyed or app id), so it
 * reads last, as the first thing that happened.
 */
export function placedOrderEventId(orderId: string): string {
    return `oev_00placed_${orderId}`;
}

/** A time-sortable line id (for a line written in its change's own batch, which needs no request key). */
export function newOrderEventId(): string {
    return `oev_${Date.now().toString(36).padStart(9, "0")}${nanoid(8)}`;
}

/** Whether the action with this request key already logged its line (so it already happened). */
export async function hasOrderEvent(
    db: Database,
    orderId: string,
    kind: Exclude<OrderEventKind, "placed">,
    requestKey: string,
): Promise<boolean> {
    const row = await db.select({ id: orderEvents.id }).from(orderEvents)
        .where(eq(orderEvents.id, await orderEventId(orderId, kind, requestKey)))
        .get();
    return Boolean(row);
}

/** Staff accounts only; an agent or system actor records no name. */
export function knownStaffId(actorId: string | null | undefined) {
    return actorId
        ? sql<string | null>`(SELECT ${user.id} FROM ${user} WHERE ${user.id} = ${actorId})`
        : null;
}

const APP_ACTOR_PREFIX = "app:";

/**
 * The actor columns of a line: an app (`app:<id>`) in `actor_app_id`, a staff
 * account in `actor_id` (which references one), nothing for anyone else.
 */
function eventActorColumns(actor: string | null | undefined) {
    if (actor?.startsWith(APP_ACTOR_PREFIX)) return { actorId: null, actorAppId: actor.slice(APP_ACTOR_PREFIX.length) || null };
    return { actorId: knownStaffId(actor), actorAppId: null };
}

/** The actor a line names: `app:<id>` for an app's line, else the staff account. */
function presentedActorId(row: { actorId: string | null; actorAppId: string | null }): string | null {
    return row.actorAppId ? `${APP_ACTOR_PREFIX}${row.actorAppId}` : row.actorId;
}

function parseData(value: string | null): Record<string, unknown> | null {
    if (!value) return null;
    try {
        const parsed = JSON.parse(value) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

/**
 * Adds one line to the order timeline. Called after the change it describes
 * has committed; a lost timeline line never undoes or blocks the change.
 */
export async function recordOrderEvent(db: Database, input: RecordOrderEventInput): Promise<void> {
    try {
        await db.insert(orderEvents).values({
            id: await orderEventId(input.orderId, input.kind, input.requestKey),
            orderId: input.orderId,
            kind: input.kind,
            body: input.body ?? null,
            data: orderEventData(input.data),
            ...eventActorColumns(input.actorId),
            createdAt: sql`unixepoch()`,
        }).onConflictDoNothing({ target: orderEvents.id });
    } catch (error: unknown) {
        console.error("[orders.timeline] failed to record an order event", {
            kind: input.kind,
            error: error instanceof Error ? error.message : "unknown",
        });
    }
}

/** The id of the line an action with this request key logs (deterministic, so a repeat adds nothing). */
export function orderEventIdForRequest(
    orderId: string,
    kind: Exclude<OrderEventKind, "placed">,
    requestKey: string,
): Promise<string> {
    return orderEventId(orderId, kind, requestKey);
}

/**
 * The timeline line of a change written in the same batch, so the change and
 * its line commit together. It is inserted only when `landed` holds once the
 * batch's earlier statements ran (the change took effect); `id` comes from
 * `orderEventIdForRequest`, so a repeat of the same change adds nothing.
 */
export function buildOrderEventInsert(
    db: Database,
    input: Omit<RecordOrderEventInput, "requestKey"> & { id: string },
    landed: SQL,
) {
    const id = input.id;
    const actor = eventActorColumns(input.actorId);
    // Columns by position: id, order_id, kind, body, data, actor_id, actor_app_id, created_at.
    return db.insert(orderEvents).select(sql`
        SELECT ${id}, ${input.orderId}, ${input.kind}, ${input.body ?? null},
               ${orderEventData(input.data)}, ${actor.actorId ?? sql`NULL`}, ${actor.actorAppId}, unixepoch()
        WHERE ${landed}
    `).onConflictDoNothing({ target: orderEvents.id });
}

/**
 * The lines of a payment recorded by hand, for its own batch: who recorded it
 * on this order and, when its transaction is on another order too, the same
 * on that one, so both say where the rest of the transfer went.
 */
export async function recordedPaymentLines(
    db: Database,
    input: { orderId: string; actorId: string | null; amountMinor: number; via: string; reference: string | null; appId?: string },
    line: {
        paymentId: string; currency: { decimalPlaces: number }; landed: SQL;
        orderNumber: number | null; alsoPaid: { orderId: string; orderNumber: number | null } | null;
    },
): Promise<{ statements: unknown[] }> {
    const { orderId, actorId, reference } = input;
    const { alsoPaid } = line;
    const amount = fromMinor(input.amountMinor, line.currency.decimalPlaces);
    const named = (order: { orderId: string; orderNumber: number | null }) => order.orderNumber ?? order.orderId;
    return {
        statements: [
            buildOrderEventInsert(db, {
                id: await orderEventIdForRequest(orderId, "payment_recorded", line.paymentId),
                orderId,
                kind: "payment_recorded",
                actorId,
                data: { amount, via: input.via, reference, ...(input.appId ? { appId: input.appId } : {}), ...(alsoPaid ? { alsoPaid: named(alsoPaid) } : {}) },
            }, line.landed),
            ...(alsoPaid && alsoPaid.orderId !== orderId ? [buildOrderEventInsert(db, {
                id: await orderEventIdForRequest(alsoPaid.orderId, "payment_shared", line.paymentId),
                orderId: alsoPaid.orderId,
                kind: "payment_shared",
                actorId,
                data: { amount, reference, alsoPaid: named({ orderId, orderNumber: line.orderNumber }) },
            }, line.landed)] : []),
        ],
    };
}

/**
 * A manual order's "created by" line, in the order's own batch (once: the
 * create attempt's guard lets one batch commit): who placed it
 * (a staff member, or an app as `app:<id>`) and, during an agent's request,
 * the agent connection (`data.via`, orderEventData), as every other line.
 */
export function buildPlacedOrderEventInsert(db: Database, input: { orderId: string; actorId: string | null }) {
    return db.insert(orderEvents).values({
        id: placedOrderEventId(input.orderId),
        orderId: input.orderId,
        kind: "placed",
        body: null,
        data: orderEventData(null),
        ...eventActorColumns(input.actorId),
        createdAt: sql`unixepoch()`,
    });
}

/**
 * The buyer agreed to the store's terms: in the order's own commit batch, so
 * the order and the fact commit together (during an agent's request,
 * `data.via` names the agent, orderEventData).
 */
export function buildTermsAcceptedOrderEventInsert(db: Database, orderId: string) {
    return db.insert(orderEvents).values({
        id: newOrderEventId(),
        orderId,
        kind: "terms_accepted",
        body: null,
        data: orderEventData(null),
        ...eventActorColumns(null),
        createdAt: sql`unixepoch()`,
    });
}

/**
 * A staff or app comment ("Customer confirmed by phone at 3pm"). `actor` is
 * the staff member's id or `app:<id>`: an app's comment names the app, so it
 * may delete it. A repeated request key returns the first comment.
 */
export async function addOrderComment(
    db: Database,
    orderId: string,
    body: string,
    actor: string | null,
    requestKey?: string | null,
): Promise<OrderTimelineEvent> {
    const text = body.trim();
    if (!text) throw new ValidationError("Write a comment first.");
    if (text.length > ORDER_COMMENT_MAX_LENGTH) {
        throw new ValidationError(`Keep comments under ${ORDER_COMMENT_MAX_LENGTH} characters.`);
    }
    const order = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    const id = await orderEventId(orderId, "comment", requestKey);
    await db.insert(orderEvents).values({
        id,
        orderId,
        kind: "comment",
        body: text,
        data: orderEventData(null),
        ...eventActorColumns(actor),
        createdAt: sql`unixepoch()`,
    }).onConflictDoNothing({ target: orderEvents.id });
    // A retry can refer to a comment older than the first timeline page.
    const [event] = await readTimelineEvents(db, and(eq(orderEvents.orderId, orderId), eq(orderEvents.id, id))!, actor, 1);
    if (!event) throw new NotFoundError("Comment not found");
    return event;
}

/** The most fields one app timeline entry carries. */
export const ORDER_APP_EVENT_FIELDS_MAX = 10;
export const ORDER_APP_EVENT_MESSAGE_MAX_LENGTH = 500;

export interface AddOrderAppEventInput {
    orderId: string;
    pluginId: string;
    appName: string;
    /** The entry kind the app declares (`manifest.admin.timeline[].kind`) and its title. */
    kind: string;
    title: string;
    /** Plain text for staff. */
    message: string;
    /** Small typed facts (`points: 120`, `tier: "gold"`), shown as written. */
    fields?: Record<string, string | number | boolean>;
    /** A repeat with the same key adds nothing (the app's idempotency key). */
    requestKey?: string | null;
}

/**
 * An app's typed line on the order timeline (`ctx.timeline.add`). It shows
 * in the dashboard's timeline and the agent API with the app's name; it
 * changes nothing on the order and emits no event, so an app reacting to
 * order events cannot loop on its own lines. Returns the line's id.
 */
export async function addOrderAppEvent(db: Database, input: AddOrderAppEventInput): Promise<string> {
    const message = input.message.trim();
    if (!message) throw new ValidationError("Write a message for the timeline entry.");
    if (message.length > ORDER_APP_EVENT_MESSAGE_MAX_LENGTH) {
        throw new ValidationError(`Keep timeline messages under ${ORDER_APP_EVENT_MESSAGE_MAX_LENGTH} characters.`);
    }
    const fields = Object.entries(input.fields ?? {});
    if (fields.length > ORDER_APP_EVENT_FIELDS_MAX) throw new ValidationError(`A timeline entry carries at most ${ORDER_APP_EVENT_FIELDS_MAX} fields.`);
    for (const [key, value] of fields) {
        if (!/^[a-z][a-zA-Z0-9_]{0,39}$/.test(key)) throw new ValidationError(`Field ${key.slice(0, 40)} needs a short camelCase or snake_case name.`);
        const ok = typeof value === "boolean"
            || (typeof value === "number" && Number.isFinite(value))
            || (typeof value === "string" && value.length <= 200);
        if (!ok) throw new ValidationError(`Field ${key} is a number, a boolean or text of at most 200 characters.`);
    }
    const order = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, input.orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    const id = await orderEventId(input.orderId, "app_event", input.requestKey ? `${input.pluginId}\0${input.requestKey}` : null);
    await db.insert(orderEvents).values({
        id,
        orderId: input.orderId,
        kind: "app_event",
        body: message,
        data: JSON.stringify({
            pluginId: input.pluginId,
            appName: input.appName,
            kind: input.kind,
            title: input.title,
            fields: Object.fromEntries(fields),
        }),
        actorId: null,
        actorAppId: input.pluginId,
        createdAt: sql`unixepoch()`,
    }).onConflictDoNothing({ target: orderEvents.id });
    return id;
}

/**
 * Staff and apps may delete their own comments (`actor`: the staff member's id
 * or `app:<id>`), never another's; every other line is a record of what happened.
 */
export async function deleteOrderComment(
    db: Database,
    orderId: string,
    eventId: string,
    actor: string | null,
): Promise<void> {
    const event = await db.select({ kind: orderEvents.kind, actorId: orderEvents.actorId, actorAppId: orderEvents.actorAppId })
        .from(orderEvents)
        .where(and(eq(orderEvents.id, eventId), eq(orderEvents.orderId, orderId)))
        .get();
    // Deleting twice (a double click) is fine: the comment is gone either way.
    if (!event) return;
    if (event.kind !== "comment" || !actor || presentedActorId(event) !== actor) {
        throw new ForbiddenError("You can delete only your own comments.");
    }
    await db.delete(orderEvents).where(and(eq(orderEvents.id, eventId), eq(orderEvents.orderId, orderId)));
}

export const ORDER_TIMELINE_PAGE_SIZE = 50;

/** An app's typed entry written before `actor_app_id` names its app in `data.pluginId`. */
function appEventActor(kind: string, data: string | null): string | null {
    if (kind !== "app_event") return null;
    const pluginId = parseData(data)?.pluginId;
    return typeof pluginId === "string" && pluginId ? `${APP_ACTOR_PREFIX}${pluginId}` : null;
}

export interface OrderTimelinePage {
    events: OrderTimelineEvent[];
    nextCursor: string | null;
}

/** The same projection for a page, legacy readers and an idempotent comment response. */
async function readTimelineEvents(db: Database, condition: SQL, viewerId: string | null | undefined, limit: number): Promise<OrderTimelineEvent[]> {
    const rows = await db.select({
        id: orderEvents.id,
        kind: orderEvents.kind,
        body: orderEvents.body,
        data: orderEvents.data,
        actorName: user.name,
        actorId: orderEvents.actorId,
        actorAppId: orderEvents.actorAppId,
        createdAt: orderEvents.createdAt,
    }).from(orderEvents)
        .leftJoin(user, eq(user.id, orderEvents.actorId))
        // App facts (discounts, risk checks) show in the summary and customer card, not here.
        .where(and(condition, notInArray(orderEvents.kind, [...ORDER_APP_FACT_KINDS])))
        .orderBy(desc(orderEvents.createdAt), desc(orderEvents.id))
        .limit(limit)
        .all();
    return rows.map((row) => ({
        id: row.id,
        kind: row.kind as OrderEventKind,
        body: row.body,
        data: parseData(row.data),
        actorName: row.actorName,
        actorId: presentedActorId(row) ?? appEventActor(row.kind, row.data),
        own: row.kind === "comment" && Boolean(viewerId) && presentedActorId(row) === viewerId,
        createdAt: new Date(Number(row.createdAt) * 1000),
    }));
}

async function readTimelinePage(db: Database, orderId: string, viewerId: string | null | undefined, cursor: string | undefined, limit: number): Promise<OrderTimelinePage> {
    const conditions: SQL[] = [eq(orderEvents.orderId, orderId)];
    if (cursor !== undefined) {
        const position = readListCursor(cursor, { sort: "orderTimeline", direction: "desc", kinds: ["number", "text"] });
        const [createdAt, scope] = position.values;
        if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0 || scope !== orderId) {
            throw invalidCursor("This timeline cursor does not belong to this order.");
        }
        conditions.push(keysetCondition({ column: orderEvents.createdAt, id: orderEvents.id, direction: "desc" }, position));
    }
    // A manual order was created by a staff member, an app or an agent: its stored "created" line
    // names them (and the agent, `data.via`); an order placed before that line was stored, or at
    // the storefront, gets one made from its create attempt.
    const order = await db.select({ createdAt: orders.createdAt, creatorName: user.name, creatorId: adminOrderCreateAttempts.actorId }).from(orders)
        .leftJoin(adminOrderCreateAttempts, eq(adminOrderCreateAttempts.orderId, orders.id))
        .leftJoin(user, eq(user.id, adminOrderCreateAttempts.actorId))
        .where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    const rows = await readTimelineEvents(db, and(...conditions)!, viewerId, limit + 1);
    const events = rows.slice(0, limit);
    const last = events.at(-1);
    const nextCursor = rows.length > limit && last ? encodeListCursor({
        sort: "orderTimeline", direction: "desc", values: [last.createdAt.getTime() / 1000, orderId], id: last.id,
    }) : null;
    if (!nextCursor && !events.some((event) => event.kind === "placed")) events.push({
        id: `placed_${orderId}`, kind: "placed", body: null, data: null,
        actorName: order.creatorName ?? null, actorId: order.creatorId ?? null, own: false, createdAt: order.createdAt,
    });
    return { events, nextCursor };
}

/** Bounded newest-first pages; the placed marker appears only once history is complete. */
export function listOrderTimelinePage(db: Database, orderId: string, viewerId?: string | null, cursor?: string, limit = ORDER_TIMELINE_PAGE_SIZE): Promise<OrderTimelinePage> {
    return readTimelinePage(db, orderId, viewerId, cursor, Math.min(Math.max(Math.floor(limit), 1), 100));
}

/** Compatibility for internal array readers. The dashboard uses the cursor page above. */
export async function listOrderTimeline(db: Database, orderId: string, viewerId?: string | null): Promise<OrderTimelineEvent[]> {
    return (await readTimelinePage(db, orderId, viewerId, undefined, 200)).events;
}
