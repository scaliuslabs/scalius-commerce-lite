// A shop whose messages go late: the real outbox, senders and judgement over
// the database a test opens. Only the two providers are played (Resend's HTTP
// answer and an SMS app's run), and each send is held to what the shop's rows
// say at that very moment, read apart from the code under test.
import { expect, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { saveSmsSettings } from "@scalius/core/integrations/sms";
import { clearNotificationProviderBlocks, DEFAULT_CUSTOMER_NOTIFICATION_CHANNELS, findOrderMessageContext, notificationsDocument, recordAndSendOrderNotification, type NotificationSender } from "@scalius/core/modules/notifications";
import type { OrderNotificationType } from "@scalius/core/modules/notifications/browser";
import { activatePlugin, installPlugin, writePluginSettings } from "@scalius/core/modules/plugins";
import { emailDocument } from "@scalius/core/modules/settings";
import { ORDER_STATUS_TRANSITIONS, type OrderStatusValue } from "@scalius/shared/order-state";
import { PLUGIN_API_VERSION } from "@scalius/shared/plugins/api-version";
import { pluginTestCtx, pluginTestEnv } from "../plugins/testing/fixtures";
import { drainNotificationOutbox, releaseWaitingNotifications, sendNotifications } from "./notifications";

const KEY = Buffer.alloc(32, 7).toString("base64");
const APP = "acme.texts";
const NEVER = 253402300799;
type Channel = "email" | "sms";
type Answer = "taken" | "busy" | "refused_account" | "declined";

interface Told { orderId: string; type: string; channel: Channel; text: string; outboxId: string; untrue: string | null }

export interface LateShop {
  db: Database;
  env: Env;
  ctx: ExecutionContext;
  exec(statements: string): Promise<unknown>;
  /** What reached a buyer, in the order it went. */
  told: Told[];
  /** Several workers send at once: a send is then known by what it says and to whom, not by the one row being sent. */
  together?: boolean;
  /** Orders and messages written so far. */
  written: { orders: number; messages: number };
  /** Sends this test could not judge. */
  broken: string[];
  /** The provider's answer to the next send. */
  answer: (channel: Channel) => Answer;
}

/** What the message says, held to the rows: why it is false, or null. `parcel`: the one it was written about. */
const WORDS: Array<[words: RegExp, untrue: (order: Row, parcel: Row | null) => string | false]> = [
  [/received your order|has been received/, (order) => (gone(order) || out(order)) && `the order is ${order.status}`],
  [/confirmed|is being prepared|preparing your order|is being processed|getting it ready/, (order) => (!["confirmed", "processing"].includes(String(order.status)) || order.pickup_ready_at !== null) && `the order is ${order.status}, ready ${order.pickup_ready_at}`],
  [/on its way/, (order, parcel) => (gone(order) || !["pending", "in_transit", "on_hold"].includes(String(parcel?.status))) && `the order is ${order.status}, its parcel ${parcel?.status}`],
  [/ready for pickup/, (order) => (!["confirmed", "processing"].includes(String(order.status)) || order.pickup_ready_at === null) && `the order is ${order.status}`],
  [/has been delivered|\bdelivered$/, (order) => !["delivered", "completed", "refunded"].includes(String(order.status)) && `the order is ${order.status}`],
  [/completed/, (order) => order.status !== "completed" && `the order is ${order.status}`],
  [/cancelled/, (order) => order.status !== "cancelled" && `the order is ${order.status}`],
  [/come back to us|came back to us/, (order) => !["returned", "refunded"].includes(String(order.status)) && `the order is ${order.status}`],
  [/was updated/, (order) => gone(order) && `the order is ${order.status}`],
  [/received your payment|Payment received/, () => false],
];
type Row = Record<string, string | number | null>;
const gone = (order: Row) => ["cancelled", "returned", "refunded"].includes(String(order.status));
const out = (order: Row) => order.requires_shipping === 1 && ["shipped", "delivered", "completed"].includes(String(order.status));

const rows = async (shop: { db: Database }, statement: string): Promise<Row[]> => await shop.db.all<Row>(sql.raw(statement));

export async function openLateShop(db: Database, exec: LateShop["exec"]): Promise<LateShop> {
  const shop: LateShop = { db, exec, told: [], broken: [], written: { orders: 0, messages: 0 }, answer: () => "taken", env: undefined as never, ctx: undefined as never };
  /** One send: what the provider says of it, and whether it was true. */
  const play = (channel: Channel, text: string): Promise<Answer> => judged(channel, text).catch((error: unknown) => { shop.broken.push(String(error)); throw error; });
  const judged = async (channel: Channel, text: string): Promise<Answer> => {
    const answer = shop.answer(channel);
    if (answer !== "taken") return answer;
    const sending = await rows(shop, "SELECT o.id AS id, o.order_id AS order_id, o.notification_type AS notification_type, o.payload AS payload, orders.order_number AS number FROM notification_outbox o INNER JOIN orders ON orders.id = o.order_id WHERE o.status = 'processing' AND o.claim_expires_at > unixepoch()");
    const [message, ...others] = shop.together ? sending.filter(({ number }) => text.includes(`#${number}`)) : sending;
    if (!message || others.length > 0) throw new Error("one message of an order at a time");
    const [order] = await rows(shop, `SELECT * FROM orders WHERE id = '${message.order_id}'`);
    const shipmentId = (JSON.parse(String(message.payload)) as { data?: { shipmentId?: string } }).data?.shipmentId;
    const [parcel = null] = shipmentId ? await rows(shop, `SELECT * FROM delivery_shipments WHERE id = '${shipmentId}'`) : [];
    const said = WORDS.find(([words]) => words.test(text));
    if (!said) throw new Error(`No judgement for: ${text}`);
    shop.told.push({ orderId: String(message.order_id), type: String(message.notification_type), channel, text, outboxId: String(message.id), untrue: said[1](order!, parcel) || null });
    return "taken";
  };
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
    const answer = await play("email", String((JSON.parse(String(init.body)) as { subject: string }).subject));
    if (answer === "busy") return Response.json({ message: "Try again" }, { status: 503 });
    if (answer === "refused_account") return Response.json({ message: "API key is invalid" }, { status: 401 });
    if (answer === "declined") return Response.json({ message: "Invalid `to` field." }, { status: 422 });
    return Response.json({ id: `re_${shop.told.length}` });
  }));
  const invokeProvider = async (...input: unknown[]) => {
    const text = /"text":"((?:[^"\\]|\\.)*)"/.exec(JSON.stringify(input))?.[1] ?? "";
    const answer = await play("sms", text);
    const result = { value: null, error: null, logs: [], droppedLogs: 0 };
    const category = { busy: "retryable", refused_account: "misconfigured", declined: "declined", taken: "" }[answer];
    return category ? { ...result, ok: false, error: { code: "acme", message: "Acme said no.", category, uncertain: false } } : { ...result, ok: true, value: { providerRef: `sms-${shop.told.length}` } };
  };
  shop.env = pluginTestEnv({} as D1Database, { CREDENTIAL_ENCRYPTION_KEY: KEY, LOADER: { get: () => ({ getEntrypoint: () => ({ invokeProvider }) }) } });
  shop.ctx = { ...pluginTestCtx(), exports: { PluginBridge: () => ({}) } } as unknown as ExecutionContext;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);

  await exec("INSERT INTO \"user\" (id, name, email, email_verified, role, is_super_admin) VALUES ('owner', 'Owner', 'owner@shop.test', 1, 'admin', 1)");
  const manifest = {
    id: APP, name: "Acme Texts", version: "1.0.0", apiVersion: PLUGIN_API_VERSION, description: "Texts.", author: { name: "Acme" }, scopes: ["read_customer_phones"],
    settings: [{ key: "api_key", label: "API key", type: "secret", required: true }], providers: { sms: [{ id: "texts", name: "Texts" }] },
  } as const;
  const installed = await installPlugin(db, { manifest, source: "upload", bundleSha256: "a".repeat(64), actorUserId: "owner" });
  const configured = await writePluginSettings(db, APP, { api_key: "acme-live-key-0123456789" }, { expectedRevision: installed.revision, credentialEncryptionKey: KEY });
  await activatePlugin(db, APP, { actorUserId: "owner", expectedRevision: configured.revision });
  await saveSmsSettings(db, { activeProvider: `${APP}:texts` }, KEY);
  await emailDocument.write(db, { provider: "resend", sender: "orders@shop.test", resendApiKey: "re_live_abcdefghijkl" }, { encryptionKey: KEY });
  await notificationsDocument.write(db, { orderChannels: Object.fromEntries(Object.keys(DEFAULT_CUSTOMER_NOTIFICATION_CHANNELS).map((type) => [type, ["email", "sms"]])) });
  return shop;
}

/** Two rows of one moment sort by the millisecond in their ids. */
const aMomentLater = () => new Promise((resolve) => setTimeout(resolve, 2));

export async function placeOrder(shop: LateShop, id: string, { ships = true } = {}): Promise<void> {
  await shop.exec(`INSERT INTO orders (id, customer_name, customer_phone, customer_email, shipping_address, city, zone, order_number, status, requires_shipping, shipping_method_kind, currency_code, currency_decimal_places, total_amount_minor, subtotal_amount_minor, balance_due_minor)
    VALUES ('${id}', 'Rahim', '+8801711111111', 'rahim@example.test', 'House 1', 'c', 'z', ${1500 + (shop.written.orders += 1)}, 'pending', ${ships ? 1 : 0}, '${ships ? "delivery" : "pickup"}', 'BDT', 2, 50000, 50000, 50000)`);
}

export const at = async (shop: LateShop, id: string, change: string) => { await shop.exec(`UPDATE orders SET ${change} WHERE id = '${id}'`); };
export const parcel = async (shop: LateShop, id: string, orderId: string, status: string) => {
  await shop.exec(`INSERT INTO delivery_shipments (id, order_id, status, tracking_id) VALUES ('${id}', '${orderId}', '${status}', 'T-${id}') ON CONFLICT (id) DO UPDATE SET status = excluded.status`);
};

const sentNow = (shop: LateShop): NotificationSender => (ids) => sendNotifications(shop.db, shop.env, shop.ctx, ids, 1);

/** Writes one message of the order; `now`: its request also sends it, as every request does while the store has room. */
export async function tell(shop: LateShop, orderId: string, type: OrderNotificationType, { data, now = false }: { data?: Record<string, unknown>; now?: boolean } = {}): Promise<string> {
  await aMomentLater();
  const { outboxId } = await recordAndSendOrderNotification({
    db: shop.db, send: now ? sentNow(shop) : undefined,
    notification: { orderId, notificationType: type, dedupeKey: `late:${orderId}:${(shop.written.messages += 1)}`, source: "test", data },
  });
  return outboxId;
}

export const drain = (shop: LateShop, limit: number) => drainNotificationOutbox(shop.db, shop.env, shop.ctx, limit);

/** The clock of every waiting thing moves on: what was due in `seconds` is due now. */
export async function timePasses(shop: LateShop, seconds: number): Promise<void> {
  await shop.exec(`UPDATE notification_outbox SET next_attempt_at = CASE WHEN next_attempt_at = ${NEVER} THEN next_attempt_at ELSE next_attempt_at - ${seconds} END,
      claim_expires_at = claim_expires_at - ${seconds}, created_at = created_at - ${seconds}, queued_at = queued_at - ${seconds};
    UPDATE notification_delivery_receipts SET next_attempt_at = next_attempt_at - ${seconds}, claim_expires_at = claim_expires_at - ${seconds}`);
  // The text stays the store's own otherwise: json_set would write it anew, differently on each engine, and the store compares it.
  await shop.exec(`UPDATE settings SET value = replace(value, '"blockedAt":', '"blockedAt":1,"was":') WHERE category = 'notification_provider_health'`);
}

/** Every channel works and all time passes, until nothing is left to send. */
export async function settle(shop: LateShop): Promise<void> {
  shop.answer = () => "taken";
  for (const channel of ["email", "sms"] as const) await clearNotificationProviderBlocks(shop.db, { channel });
  for (let tick = 0; tick < 60; tick += 1) {
    // Noon in the store, so that what waited may go.
    await releaseWaitingNotifications(shop.db, { ...shop.env, PLATFORM_CONFIG: { timeZone: noon() } } as unknown as Env, 20);
    await drain(shop, 20);
    const [open] = await rows(shop, "SELECT count(*) AS n FROM notification_outbox WHERE status NOT IN ('sent', 'dead_lettered')");
    if (Number(open!.n) === 0) return;
    await timePasses(shop, 3_600);
  }
  throw new Error("messages are still waiting");
}

function noon(): string {
  const offset = 12 - new Date().getUTCHours();
  return offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}

export const outcomes = async (shop: LateShop, orderId: string) => (await rows(shop, `SELECT o.notification_type AS type, r.channel AS channel, r.status AS status, r.last_error AS why
  FROM notification_outbox o LEFT JOIN notification_delivery_receipts r ON r.outbox_id = o.id WHERE o.order_id = '${orderId}' ORDER BY o.created_at, o.id, r.channel`))
  .map(({ type, channel, status, why }) => [type, channel, why ?? status].join(" "));

const MESSAGE_OF: Partial<Record<OrderStatusValue, OrderNotificationType>> = {
  confirmed: "order_confirmed", processing: "order_processing", shipped: "order_shipped", delivered: "order_delivered",
  completed: "order_completed", cancelled: "order_cancelled", returned: "order_returned",
};

/** mulberry32: the same walk for the same seed. */
function dice(seed: number) {
  let state = seed;
  const roll = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { roll, one: <T,>(from: readonly T[]): T => from[Math.floor(roll() * from.length)]! };
}

/** Three orders live their lives while their messages go late, fail, wait for a blocked channel and are overtaken. */
export async function walkLateLives(shop: LateShop, seed: number, steps: number): Promise<void> {
  const { roll, one } = dice(seed);
  const orders = ["a", "b", "c"].map((name) => ({ id: `ord_${seed}_${name}`, ships: name !== "c", parcels: 0 }));
  shop.answer = () => { const at = roll(); return at < 0.6 ? "taken" : at < 0.82 ? "busy" : at < 0.92 ? "refused_account" : "declined"; };
  for (const order of orders) {
    await placeOrder(shop, order.id, order);
    await tell(shop, order.id, "order_created", { now: roll() < 0.5 });
  }
  for (let step = 0; step < steps; step += 1) {
    const kind = roll();
    const order = one(orders);
    const now = roll() < 0.5;
    if (kind < 0.47) {
      const [row] = await rows(shop, `SELECT status, pickup_ready_at FROM orders WHERE id = '${order.id}'`);
      if (!order.ships && row!.status === "confirmed" && row!.pickup_ready_at === null) {
        await at(shop, order.id, "pickup_ready_at = unixepoch()");
        await tell(shop, order.id, "order_ready_for_pickup", { now });
        continue;
      }
      const next = one(ORDER_STATUS_TRANSITIONS[row!.status as OrderStatusValue] ?? []) as OrderStatusValue | undefined;
      if (!next || (next === "shipped" && !order.ships)) continue;
      const last = `ship_${order.id}_${order.parcels}`;
      if (next === "shipped") {
        order.parcels += 1;
        await parcel(shop, `ship_${order.id}_${order.parcels}`, order.id, "in_transit");
      } else if (order.parcels > 0) await parcel(shop, last, order.id, next === "returned" ? "returned" : ["delivered", "completed", "refunded"].includes(next) ? "delivered" : "cancelled");
      await at(shop, order.id, `status = '${next}'${next === "confirmed" ? ", pickup_ready_at = NULL" : ""}`);
      const type = MESSAGE_OF[next];
      if (type) await tell(shop, order.id, type, { now, ...(next === "shipped" ? { data: { shipmentId: `ship_${order.id}_${order.parcels}` } } : {}) });
    } else if (kind < 0.55) await tell(shop, order.id, "payment_balance_paid", { now, data: { amount: 100 } });
    else if (kind < 0.6) await tell(shop, order.id, "order_updated", { now });
    else if (kind < 0.8) await drain(shop, one([1, 1, 2, 5]));
    else if (kind < 0.95) await timePasses(shop, one([30, 90, 600, 4_000]));
    else for (const channel of ["email", "sms"] as const) await clearNotificationProviderBlocks(shop.db, { channel });
    if (roll() < 0.15) await releaseWaitingNotifications(shop.db, shop.env, 2);
  }
  await settle(shop);
}

/** What every walk owes its buyers. Answers how the walk's messages ended, for the test to see that it met each case. */
export async function expectNothingFalseOrOutOfOrder(shop: LateShop): Promise<Record<string, number>> {
  expect(shop.broken).toEqual([]);
  expect(shop.told.filter((told) => told.untrue)).toEqual([]);
  const written = new Map((await rows(shop, "SELECT id FROM notification_outbox ORDER BY created_at, id")).map((row, index) => [String(row.id), index]));
  const last = new Map<string, number>();
  for (const { orderId, channel, outboxId, text } of shop.told) {
    const inbox = `${orderId} ${channel}`;
    expect(written.get(outboxId), `${inbox}: ${text} came after a later message`).toBeGreaterThan(last.get(inbox) ?? -1);
    last.set(inbox, written.get(outboxId)!);
  }
  // A receipt for money is never let go: it was sent, refused for good by its provider, or given up after every try.
  const receipts = await rows(shop, `SELECT r.last_error AS why FROM notification_delivery_receipts r INNER JOIN notification_outbox o ON o.id = r.outbox_id
    WHERE o.notification_type = 'payment_balance_paid' AND r.last_error LIKE 'overtaken:%'`);
  expect(receipts).toEqual([]);
  const ends = await rows(shop, `SELECT CASE WHEN r.last_error LIKE 'overtaken:%' THEN r.last_error ELSE r.status END AS ending, count(*) AS n
    FROM notification_delivery_receipts r GROUP BY 1`);
  return Object.fromEntries(ends.map(({ ending, n }) => [String(ending), Number(n)]));
}

/** What the message's own context says of it now. */
export async function overtakenOf(shop: LateShop, orderId: string, type: OrderNotificationType, message: { data?: Record<string, unknown>; dedupeKey?: string }): Promise<string | null> {
  return (await findOrderMessageContext({ orderId, type, ...message }, shop.db))!.overtaken;
}
