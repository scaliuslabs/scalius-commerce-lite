// Test-only: a random store history written as portable SQL (D1, Turso and
// PostgreSQL run the same text), one step at a time through the triggers, so
// every projection is moved the way a live store moves it. It mixes what a
// merchant's numbers must survive: part refunds, returns, disputes, cancelled
// and unfinished orders, cash on delivery, market currencies, an older store
// currency, tax in and on top of the price, shipping discounts, gift cards
// sold and spent, deleted products, merged and deleted customers, edited lines
// and days sealed in between.
import { deriveOrderPaymentState, notForgivenOf } from "../../payments";
const DAY = 86_400;

export interface HistoryStore {
  /** Runs one statement. */
  run(statement: string): Promise<void>;
  /** Raw rows of a SELECT, bigints as numbers. */
  all<T>(query: string): Promise<T[]>;
  /** Seals finished days, as the maintenance sweep does. */
  seal(): Promise<void>;
}

/** Seeded randomness: one seed replays one history. */
export class Dice {
  private state: number;
  constructor(seed: string) {
    let h = 2166136261 >>> 0;
    for (const char of seed) h = Math.imul(h ^ char.charCodeAt(0), 16777619) >>> 0;
    this.state = h;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), this.state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number { return min + Math.floor(this.next() * (max - min + 1)); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(items: readonly T[]): T { return items[Math.floor(this.next() * items.length)]!; }
}

const q = (value: string | number | null) => value === null ? "NULL" : typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
const insert = (table: string, row: Record<string, string | number | null>) =>
  `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(q).join(", ")})`;

const PRODUCTS = 7;
const CUSTOMERS = 9;
const hasCost = (product: number) => product % 4 !== 3;
const COSTED = Array.from({ length: PRODUCTS }, (_, product) => product).filter(hasCost);
/** Market currencies: code, decimal places, taka per unit (locked per order, moved a little). */
const MARKETS = [["USD", 2, 119.37], ["JPY", 0, 0.7913], ["KWD", 3, 388.21]] as const;
const COLLECTIONS = [
  ["col_manual", { source: "manual", productIds: ["prod_0", "prod_3"], categoryIds: [] }],
  ["col_dynamic", { source: "dynamic", productIds: [], categoryIds: ["cat_0"] }],
] as const;

/** The shop, before its first order. */
async function openShop(store: HistoryStore, dice: Dice, at: number): Promise<void> {
  const statements = [
    ...[0, 1].map((n) => insert("categories", { id: `cat_${n}`, name: `Category ${n}`, slug: `cat-${n}`, status: "published" })),
    insert("brands", { id: "brd_000000", name: "Brand 0", slug: "brand-0", status: "published" }),
    ...COLLECTIONS.map(([id, config]) => insert("collections", { id, name: id, presentation: "grid", config: JSON.stringify(config), is_active: 1 })),
    insert("inventory_locations", { id: "loc_b", name: "Second shop", code: "B" }),
    ...[1, 2, 3].map((n) => insert("places", { id: `city_${n}`, name: `City ${n}`, country_code: "BD", level: 1, external_ids: "{}", metadata: "{}", is_active: 1 })),
    insert("places", { id: "thana_1", name: "Thana 1", country_code: "BD", level: 2, parent_id: "city_1", external_ids: "{}", metadata: "{}", is_active: 1 }),
    insert("places", { id: "area_1", name: "Area 1", country_code: "BD", level: 3, parent_id: "thana_1", external_ids: "{}", metadata: "{}", is_active: 1 }),
    insert("delivery_zones", { id: "dz_in", name: "Inside" }),
    insert("delivery_zones", { id: "dz_out", name: "Outside" }),
    insert("delivery_zones", { id: "dz_eu", name: "Germany" }),
    insert("delivery_zone_regions", { country_code: "DE", zone_id: "dz_eu" }),
    insert("delivery_zone_regions", { country_code: "DE", postal_prefix: "10", zone_id: "dz_out" }),
    insert("delivery_zone_regions", { country_code: "DE", postal_prefix: "1", zone_id: "dz_in" }),
    insert("delivery_zone_regions", { country_code: "US", admin_area: "CA", zone_id: "dz_eu" }),
    insert("delivery_zone_regions", { country_code: "BD", zone_id: "dz_eu" }),
    insert("delivery_zone_locations", { location_id: "city_1", zone_id: "dz_in" }),
    insert("delivery_zone_locations", { location_id: "area_1", zone_id: "dz_out" }),
    insert("delivery_zone_locations", { location_id: "city_2", zone_id: "dz_out" }),
    insert("shipping_methods", { id: "sm_in", name: "Inside", fee_minor: 6000, zone_id: "dz_in" }),
    insert("shipping_methods", { id: "sm_out", name: "Outside", fee_minor: 12000, zone_id: "dz_out" }),
    // A rate from before zones were required: gone from checkout, still on its orders.
    insert("shipping_methods", { id: "sm_old", name: "Everywhere", fee_minor: 9000, deleted_at: at }),
    insert("shipping_methods", { id: "sm_pick", name: "Pickup", fee_minor: 0, kind: "pickup", pickup_address: "Shop 1" }),
    ...["code", "automatic"].flatMap((method) => [
      insert("promotions", { id: `promo_${method}`, name: `Sale ${method}`, method, status: "active" }),
      insert("promotion_effects", { id: `eff_${method}`, promotion_id: `promo_${method}`, kind: "percentage_off", target: "line", allocation: "across", config: '{"basisPoints":1000}', position: 0 }),
    ]),
    ...["EID10", "WELCOME"].map((code) => insert("promotion_codes", { id: `code_${code}`, promotion_id: "promo_code", code, normalized_code: code })),
    insert("products", { id: "prod_card", name: "Gift card", slug: "prod-card", price_minor: 0, is_active: 1 }),
  ];
  for (let n = 0; n < PRODUCTS; n += 1) {
    statements.push(insert("products", {
      id: `prod_${n}`, name: `Product ${n}`, slug: `prod-${n}`, price_minor: 0, is_active: 1,
      category_id: n % 3 === 2 ? null : `cat_${n % 3}`, brand_id: n % 2 ? "brd_000000" : null,
    }));
    statements.push(insert("product_variants", {
      id: `var_${n}`, product_id: `prod_${n}`, sku: `SKU-${n}`, price_minor: dice.int(50, 900) * 100, stock: dice.int(0, 40), is_default: 1,
      track_inventory: 1, low_stock_threshold: n % 2 ? 60 : null, cost_minor: hasCost(n) ? dice.int(20, 400) * 100 : null,
    }));
  }
  for (let n = 0; n < CUSTOMERS; n += 1) {
    statements.push(insert("customers", { id: `cus_${n}`, name: `Buyer ${n}`, phone: `+8801700000${String(n).padStart(3, "0")}`, created_at: at - (n % 3) * 5 * DAY }));
  }
  for (const statement of statements) await store.run(statement);
}

interface Placed {
  id: string;
  at: number;
  total: number;
  method: string;
  currency: string;
  status: string;
  /** Received (a payment set aside is not), given back, and taken by a bank. */
  paid: number;
  given: number;
  /** The part of it that is owed again (payment-state.ts). */
  notForgiven: number;
  disputed: number;
  lines: Array<{ id: string; quantity: number; accepted: number }>;
  /** Gift card lines not refunded yet. */
  cards: Array<{ id: string; quantity: number; paid: number }>;
}

/**
 * Builds the history: `orders` orders placed between `from` and `to` (epoch
 * seconds; `edges` are instants worth placing one beside: midnights, clock
 * changes), each followed by random moves on any order so far.
 */
export async function writeHistory(store: HistoryStore, seed: string, options: { orders: number; from: number; to: number; edges: readonly number[] }): Promise<void> {
  const dice = new Dice(seed);
  await openShop(store, dice, options.from - 30 * DAY);
  const placed: Placed[] = [];
  const customers = Array.from({ length: CUSTOMERS }, (_, n) => `cus_${n}`);
  const cards: Array<{ id: string; balance: number }> = [];
  let serial = 0;
  const id = (prefix: string) => `${prefix}_${String(serial++).padStart(9, "0")}`;

  const place = async () => {
    const orderId = `ord_${String(placed.length).padStart(4, "0")}`;
    const at = dice.chance(0.25) ? dice.pick(options.edges) + dice.int(-1, 1) : dice.int(options.from, options.to);
    const market = dice.chance(0.25) ? dice.pick(MARKETS) : null;
    const shop = dice.chance(0.05) ? "EUR" : "BDT";
    const foreign = market && shop === "BDT" ? market : null;
    const currency = foreign ? foreign[0] : shop;
    const rate = foreign ? (foreign[2] * (0.95 + dice.next() / 10)).toFixed(5) : "1";
    const scale = foreign ? 10 ** foreign[1] / foreign[2] / 100 : 1;
    const incl = dice.chance(0.4) ? 1 : 0;
    const taxed = dice.chance(0.6);
    const lines = Array.from({ length: dice.int(1, 4) }, (_, n) => {
      const card = dice.chance(0.08);
      const quantity = dice.int(1, 5);
      const unit = Math.max(1, Math.round(dice.int(3_000, 90_000) * scale));
      const subtotal = unit * quantity;
      const discount = !card && dice.chance(0.4) ? dice.int(0, Math.floor(subtotal / 3)) : 0;
      const tax = taxed && !card ? Math.round((subtotal - discount) * (incl ? 0.15 / 1.15 : 0.15)) : 0;
      const product = dice.int(0, PRODUCTS - 1);
      return { id: `${orderId}_${n}`, card, quantity, unit, subtotal, discount, tax, product };
    });
    const ships = dice.chance(0.85);
    // An order desk ships abroad too, with an address zones know by country, region or postal code.
    const abroad = ships && dice.chance(0.25) ? dice.pick([
      ["DE", "Berlin", null, "10115"], ["DE", "Hamburg", null, "20095"], ["US", "Oakland", "CA", "94601"], ["US", "Austin", "TX", "73301"], ["FR", "Paris", null, "75001"],
    ] as const) : null;
    const pickup = ships && dice.chance(0.1);
    const shipping = ships && !pickup ? Math.round(dice.pick([6_000, 9_000, 12_000]) * scale) : 0;
    const shippingDiscount = dice.chance(0.2) ? Math.floor(shipping / 2) : 0;
    const shippingTax = taxed && shipping > 0 ? Math.round((shipping - shippingDiscount) * (incl ? 0.15 / 1.15 : 0.15)) : 0;
    const sum = (of: (line: (typeof lines)[number]) => number) => lines.reduce((total, line) => total + of(line), 0);
    const subtotal = sum((line) => line.subtotal);
    const discount = sum((line) => line.discount) + shippingDiscount;
    // What apps charge beside goods and delivery: a cash fee taxed as delivery is, a tip that is not.
    const charges = dice.chance(0.3) ? [
      { key: "cash_fee", amount: Math.round(2_000 * scale), taxed: true }, ...(dice.chance(0.4) ? [{ key: "tip", amount: Math.round(dice.int(100, 5_000) * scale), taxed: false }] : []),
    ].filter(({ amount }) => amount > 0).map((charge) => ({ ...charge, tax: charge.taxed && taxed ? Math.round(charge.amount * (incl ? 0.15 / 1.15 : 0.15)) : 0 })) : [];
    const tax = sum((line) => line.tax) + shippingTax + charges.reduce((all, charge) => all + charge.tax, 0);
    const total = subtotal + shipping - discount + charges.reduce((all, charge) => all + charge.amount, 0) + (incl ? 0 : tax);
    const method = dice.pick(["cod", "cod", "cod", "stripe", "manual", "acme-pay:card"]);
    const inShop = (minor: number) => foreign ? Math.round(minor * Number(rate) * 10 ** (2 - foreign[1])) : minor;
    const buyer = dice.chance(0.9) && customers.length > 0 ? dice.pick(customers) : null;
    const rated = ships && !pickup && dice.chance(0.6);
    const status = method === "cod" ? "pending" : dice.pick(["incomplete", "confirmed", "confirmed"]);
    // Some invoices are paid in part, and some orders with a deposit.
    const paid = method === "cod" || status === "incomplete" ? 0 : (method === "manual" ? dice.chance(0.4) : dice.chance(0.15)) ? Math.ceil(total * 0.4) : total;
    await store.run(insert("orders", {
      id: orderId, customer_name: "Buyer", customer_phone: buyer ? `+8801700000${buyer.slice(4).padStart(3, "0")}` : `+88019${String(placed.length).padStart(8, "0")}`,
      customer_id: buyer, shipping_address: ships ? "Road 1" : null,
      ...(abroad
        ? { shipping_country_code: abroad[0], shipping_locality: abroad[1], shipping_admin_area: abroad[2], shipping_postal_code: abroad[3], shipping_validation_skipped: 1, city_name: abroad[1] }
        : { city: ships ? dice.pick(["city_1", "city_2", "city_3"]) : null, zone: ships ? "thana_1" : null, area: ships && dice.chance(0.3) ? "area_1" : null,
          city_name: ships ? dice.pick(["Dhaka", "Sylhet", "O'Neil & Co"]) : null, ...(ships && dice.chance(0.5) ? { shipping_country_code: "BD" } : {}) }),
      currency_code: currency, currency_decimal_places: foreign ? foreign[1] : 2, shop_currency: shop, fx_rate: rate, fx_source: foreign ? "manual" : "same_currency",
      subtotal_amount_minor: subtotal, shipping_amount_minor: shipping, discount_amount_minor: discount, tax_amount_minor: tax, total_amount_minor: total,
      subtotal_shop_minor: inShop(subtotal), shipping_shop_minor: inShop(shipping), discount_shop_minor: inShop(discount), tax_shop_minor: inShop(tax), total_shop_minor: inShop(total),
      prices_include_tax: incl, status, payment_method: method, payment_kind: method === "acme-pay:card" ? "online" : null,
      payment_status: paid ? "paid" : "unpaid", paid_amount_minor: paid, balance_due_minor: total - paid,
      requires_shipping: ships ? 1 : 0, shipping_method_kind: pickup ? "pickup" : rated ? "delivery" : null,
      shipping_method_id: pickup ? "sm_pick" : rated ? dice.pick(["sm_in", "sm_out", "sm_old"]) : null,
      fulfillment_location_id: dice.chance(0.3) ? "loc_b" : null,
      ...dice.pick([{ channel: "online_store", channel_source: null }, { channel: "admin", channel_source: "facebook" }, { channel: "pos", channel_source: null }]),
      created_at: at, updated_at: at,
    }));
    for (const line of lines) {
      await store.run(insert("order_items", {
        id: line.id, order_id: orderId, product_id: line.card ? "prod_card" : `prod_${line.product}`, variant_id: line.card ? null : `var_${line.product}`,
        quantity: line.quantity, product_name: line.card ? "Gift card" : `Product ${line.product}`, unit_price_minor: line.unit, line_subtotal_minor: line.subtotal,
        discount_amount_minor: line.discount, tax_amount_minor: line.tax, fulfillment_type: line.card ? "gift_card" : "ship", fulfilled_quantity: line.card ? 0 : line.quantity, created_at: at,
      }));
      if (line.tax > 0 && dice.chance(0.7)) {
        await store.run(insert("order_item_tax_snapshots", { order_item_id: line.id, order_id: orderId, tax_class_id: "standard", tax_class_name: "Standard", prices_include_tax: incl, rate_snapshot: "[]" }));
      }
      // Some of the discount came from a promotion; the rest is staff's own.
      if (line.discount > 1 && dice.chance(0.7)) {
        const promo = dice.pick(["code", "automatic"] as const);
        await store.run(insert("order_discount_allocations", {
          id: id("alloc"), order_id: orderId, order_item_id: line.id, promotion_id: `promo_${promo}`, effect_id: `eff_${promo}`, promotion_revision: 1, evaluator_version: 1,
          method: promo, promotion_name: `Sale ${promo}`, promotion_code: promo === "code" ? dice.pick(["EID10", "WELCOME"]) : null, effect_kind: "percentage_off", target: "line",
          currency_code: currency, base_amount_minor: line.subtotal, discount_amount_minor: dice.chance(0.5) ? line.discount : dice.int(1, line.discount), quantity: line.quantity,
        }));
      }
    }
    for (const [position, charge] of charges.entries()) {
      await store.run(insert("order_charges", { order_id: orderId, position, app_id: "acme.charges", key: charge.key, title: charge.key, amount_minor: charge.amount, tax_minor: charge.tax, taxable: charge.taxed ? 1 : 0 }));
    }
    if (method === "cod") await store.run(insert("cod_tracking", { id: `cod_${orderId}`, order_id: orderId, cod_status: "pending" }));
    else await store.run(insert("order_payments", { id: `pay_${orderId}`, order_id: orderId, amount_minor: paid || total, currency, payment_method: method, payment_type: "full", status: paid ? "succeeded" : "pending", created_at: at, updated_at: at }));
    placed.push({ id: orderId, at, total, method, currency, status, paid, given: 0, notForgiven: 0, disputed: 0, lines: lines.filter((line) => !line.card).map((line) => ({ id: line.id, quantity: line.quantity, accepted: 0 })), cards: lines.filter((line) => line.card).map((line) => ({ id: line.id, quantity: line.quantity, paid: line.subtotal })) });
    // A shopper's checkouts left behind first, sometimes two before one order.
    if (dice.chance(0.3)) {
      for (let n = dice.int(1, 2); n > 0; n -= 1) {
        const left = at - dice.int(60, 9 * DAY);
        const phone = dice.chance(0.8) ? buyer ? `+8801700000${buyer.slice(4).padStart(3, "0")}` : `+88019${String(placed.length - 1).padStart(8, "0")}` : null;
        const key = id("ab");
        await store.run(insert("abandoned_checkouts", { id: key, checkout_id: key, customer_phone: phone, checkout_data: "{}", created_at: left, updated_at: left + 60 }));
      }
    }
  };

  const setStatus = async (order: Placed, status: string) => {
    order.status = status;
    await store.run(`UPDATE orders SET status = ${q(status)} WHERE id = ${q(order.id)}`);
  };
  const ledgerOf = (order: Placed) => ({ receivedMinor: order.paid, returnedMinor: order.given, notForgivenMinor: order.notForgiven, withdrawnMinor: order.disputed, unsettledGoodsMinor: 0 });
  /** The money of its row, as every writer keeps it. */
  const setPaid = (order: Placed) => {
    const money = deriveOrderPaymentState({ totalAmountMinor: order.total, deferred: order.method === "manual", ledger: ledgerOf(order) });
    return store.run(`UPDATE orders SET paid_amount_minor = ${money.paidAmountMinor}, disputed_minor = ${money.disputedMinor}, balance_due_minor = ${money.balanceDueMinor}, payment_status = ${q(money.paymentStatus)} WHERE id = ${q(order.id)}`);
  };

  /** Units of a line that live refunds name. */
  const named = new Map<string, number>();
  const moves: Record<string, (order: Placed) => Promise<void>> = {
    async deliver(order) {
      if (!["pending", "confirmed", "shipped"].includes(order.status)) return;
      if (dice.chance(0.6)) {
        await store.run(insert("delivery_shipments", {
          id: id("shp"), order_id: order.id, provider_type: dice.pick(["manual", "pathao"]), courier_name: dice.pick(["Pathao", " Steadfast ", null]),
          status: dice.pick(["delivered", "returned", "in_transit", "cancelled"]), created_at: order.at + DAY, updated_at: order.at + DAY,
        }));
      }
      await setStatus(order, dice.pick(["shipped", "delivered", "completed"]));
    },
    async collect(order) {
      if (order.method !== "cod" || order.paid > 0 || order.status === "cancelled") return;
      order.paid = order.total;
      await store.run(`UPDATE cod_tracking SET cod_status = 'collected', collected_amount_minor = ${order.total}, collected_at = ${order.at + 3 * DAY} WHERE order_id = ${q(order.id)}`);
      await store.run(insert("order_payments", { id: `pay_${order.id}`, order_id: order.id, amount_minor: order.total, currency: order.currency, payment_method: "cod", payment_type: "full", status: "succeeded", created_at: order.at, updated_at: order.at }));
      await setPaid(order);
    },
    async finishPayment(order) {
      if (order.status !== "incomplete") return;
      order.paid = order.total;
      await store.run(`UPDATE order_payments SET status = 'succeeded' WHERE id = 'pay_${order.id}'`);
      await setStatus(order, "confirmed");
      await setPaid(order);
    },
    async payTwice(order) {
      // A second payment lands on an order that has its money: the ordinary refund returns it, all or in part.
      if (order.method === "cod" || order.paid < order.total || order.status === "refunded") return;
      const key = id("dup");
      await store.run(insert("order_payments", { id: key, order_id: order.id, amount_minor: order.total, currency: order.currency, payment_method: order.method, payment_type: "full", status: "succeeded", created_at: order.at + DAY, updated_at: order.at + DAY }));
      order.paid += order.total;
      await setPaid(order);
    },
    async setAside(order) {
      // A payment for an amount the order did not ask for: never its money, and neither is its return.
      if (order.method === "cod" || order.paid === 0) return;
      const key = id("late");
      const amount = dice.int(1, order.total);
      await store.run(insert("order_payments", { id: key, order_id: order.id, amount_minor: amount, currency: order.currency, payment_method: order.method, payment_type: "full", status: "succeeded",
        metadata: '{"latePayment":{"reason":"amount","counts":"no","refund":"retry"}}', created_at: order.at + DAY, updated_at: order.at + DAY }));
      if (dice.chance(0.2)) return;
      await store.run(insert("order_payments", { id: id("ref"), order_id: order.id, amount_minor: amount, currency: order.currency, payment_method: order.method, payment_type: "refund", status: "refunded",
        metadata: JSON.stringify({ sourcePaymentId: key }), created_at: order.at + DAY, updated_at: order.at + DAY }));
    },
    async buyerHasIt(order) {
      // All its money went back and the order was over; then the parcel reached the buyer. It asks for its price again: the
      // sale counts once, and the money that left the account stays in the reports of payments and refunds.
      if (order.method === "cod" || order.given === 0 || order.given !== order.paid || !["cancelled", "refunded"].includes(order.status)) return;
      await store.run(`UPDATE order_payments SET metadata = '{"latePayment":{"reason":"back before","counts":"no"}}' WHERE order_id = ${q(order.id)} AND payment_type <> 'refund' AND status = 'succeeded'`);
      await store.run(`UPDATE order_payments SET metadata = '${JSON.stringify({ sourcePaymentId: `pay_${order.id}` })}' WHERE order_id = ${q(order.id)} AND payment_type = 'refund' AND metadata IS NULL`);
      Object.assign(order, { paid: 0, given: 0, notForgiven: 0 });
      await setStatus(order, "delivered");
      await setPaid(order);
    },
    async refundCard(order) {
      // Staff refund a gift card by its line, sometimes with goodwill on top; the refund settles after its rows, or fails.
      const card = order.cards.pop();
      if (!card || order.paid - order.given - order.disputed < card.paid) return;
      const key = id("rfd");
      const extra = dice.chance(0.3) ? Math.min(dice.int(1, 5_000), order.paid - order.given - order.disputed - card.paid) : 0;
      await store.run(insert("order_refunds", { id: key, order_id: order.id, status: "pending", currency: order.currency, amount_minor: card.paid + extra }));
      await store.run(insert("order_refund_lines", { id: `${key}_l`, refund_id: key, order_id: order.id, order_item_id: card.id, quantity: card.quantity }));
      if (dice.chance(0.2)) return store.run(`UPDATE order_refunds SET status = 'failed' WHERE id = ${q(key)}`);
      const settle = () => store.run(`UPDATE order_refunds SET status = 'refunded' WHERE id = ${q(key)}`);
      const first = dice.chance(0.5);
      if (first) await settle();
      await store.run(insert("order_payments", { id: `${key}_p`, order_id: order.id, amount_minor: card.paid + extra, currency: order.currency, payment_method: order.method, payment_type: "refund", status: "refunded", created_at: order.at + DAY, updated_at: order.at + DAY }));
      order.given += card.paid + extra;
      await setPaid(order);
      if (!first) await settle();
    },
    async refund(order) {
      const left = order.paid - order.given - order.disputed;
      if (left <= 0) return;
      const amount = dice.chance(0.25) ? left : dice.int(1, left);
      const outcome = dice.pick(["refunded", "refunded", "refunded", "pending", "failed"]);
      const key = id("ref");
      // A refund is recorded pending, then settles.
      await store.run(insert("order_payments", { id: key, order_id: order.id, amount_minor: amount, currency: order.currency, payment_method: order.method, payment_type: "refund", status: "pending", created_at: order.at + DAY, updated_at: order.at + DAY }));
      // Some name the units they are for.
      const line = dice.chance(0.6) ? dice.pick(order.lines.length ? order.lines : [undefined]) : undefined;
      const open = line ? line.quantity - (named.get(line.id) ?? 0) : 0;
      if (line && open > 0) {
        const units = dice.int(1, open);
        await store.run(insert("order_refunds", { id: `${key}_r`, order_id: order.id, status: "pending", currency: order.currency, amount_minor: amount }));
        await store.run(insert("order_refund_lines", { id: `${key}_l`, refund_id: `${key}_r`, order_id: order.id, order_item_id: line.id, quantity: units }));
        if (outcome !== "failed") named.set(line.id, (named.get(line.id) ?? 0) + units);
        if (outcome !== "pending") await store.run(`UPDATE order_refunds SET status = '${outcome}' WHERE id = ${q(`${key}_r`)}`);
      }
      if (outcome === "pending") return;
      await store.run(`UPDATE order_payments SET status = '${outcome}' WHERE id = ${q(key)}`);
      if (outcome === "failed") return;
      const { balanceDueMinor } = deriveOrderPaymentState({ totalAmountMinor: order.total, deferred: order.method === "manual", ledger: ledgerOf(order) });
      order.notForgiven += notForgivenOf({
        amountMinor: amount, balanceDueMinor, owedForGoodsMinor: 0, beyondMinor: Math.max(0, order.paid - order.notForgiven - order.disputed - order.total), namedValueMinor: null, goodwill: false,
      });
      order.given += amount;
      await setPaid(order);
      if (order.given === order.paid && order.status !== "cancelled" && dice.chance(0.8)) await setStatus(order, "refunded");
    },
    async takeBack(order) {
      const line = dice.pick(order.lines.length ? order.lines : [{ id: "", quantity: 0, accepted: 0 }]);
      const left = line.quantity - line.accepted;
      if (left <= 0 || !["shipped", "delivered", "completed"].includes(order.status)) return;
      const key = id("ret");
      const units = dice.int(1, left);
      await store.run(insert("order_returns", { id: key, order_id: order.id, status: "requested", reason: "Size", actor_type: "admin", source: "admin" }));
      await store.run(insert("order_return_lines", { id: `${key}_l`, return_id: key, order_id: order.id, order_item_id: line.id, inventory_tracked: 0, requested_quantity: units, approved_quantity: 0 }));
      if (dice.chance(0.2)) return store.run(`UPDATE order_returns SET status = 'rejected' WHERE id = ${q(key)}`);
      await store.run(`UPDATE order_return_lines SET approved_quantity = ${units} WHERE return_id = ${q(key)}`);
      await store.run(`UPDATE order_returns SET status = 'approved' WHERE id = ${q(key)}`);
      line.accepted += units;
      if (dice.chance(0.6)) {
        await store.run(`UPDATE order_return_lines SET received_quantity = ${units}, untracked_quantity = ${units} WHERE return_id = ${q(key)}`);
        await store.run(`UPDATE order_returns SET status = 'completed' WHERE id = ${q(key)}`);
      }
    },
    async dispute(order) {
      const left = order.paid - order.given - order.disputed;
      if (order.method === "cod" || left <= 0) return;
      const key = id("dsp");
      const amount = dice.int(1, left);
      await store.run(insert("payment_disputes", { id: key, order_id: order.id, payment_id: `pay_${order.id}`, gateway: order.method, dispute_ref: key, status: "needs_response", funds: "held", amount_minor: amount, counted_minor: amount, currency: order.currency }));
      if (!dice.chance(0.8)) return;
      await store.run(`UPDATE payment_disputes SET funds = 'withdrawn' WHERE id = ${q(key)}`);
      order.disputed += amount;
      await setPaid(order);
      if (!dice.chance(0.4)) return;
      await store.run(`UPDATE payment_disputes SET status = 'won', funds = 'reinstated' WHERE id = ${q(key)}`);
      order.disputed -= amount;
      await setPaid(order);
    },
    async cancel(order) { if (dice.chance(0.4) && ["pending", "confirmed", "incomplete"].includes(order.status)) await setStatus(order, "cancelled"); },
    async sendBack(order) {
      if (order.status !== "shipped" || order.paid > 0) return;
      await store.run(`UPDATE cod_tracking SET cod_status = 'returned' WHERE order_id = ${q(order.id)}`);
      await setStatus(order, "returned");
    },
    async edit(order) {
      // Staff change a line of an unsettled cash order: its subtotal and the order's follow.
      if (order.method !== "cod" || order.status !== "pending" || order.paid > 0) return;
      const [line] = await store.all<{ id: string; unit: number; quantity: number }>(`SELECT id, unit_price_minor AS unit, quantity FROM order_items WHERE order_id = ${q(order.id)} AND fulfillment_type = 'ship' AND discount_amount_minor = 0 AND tax_amount_minor = 0 ORDER BY id LIMIT 1`);
      if (!line) return;
      order.total += Number(line.unit);
      // The added unit has not left the shop, so no return takes it: `order.lines` keeps what was sent.
      await store.run(`UPDATE order_items SET quantity = quantity + 1, line_subtotal_minor = line_subtotal_minor + unit_price_minor WHERE id = ${q(line.id)}`);
      await store.run(`UPDATE orders SET subtotal_amount_minor = subtotal_amount_minor + ${line.unit}, total_amount_minor = ${order.total}, balance_due_minor = ${order.total} WHERE id = ${q(order.id)}`);
    },
    async trash(order) { if (dice.chance(0.2)) await store.run(`UPDATE orders SET deleted_at = ${order.at + DAY} WHERE id = ${q(order.id)}`); },
    async mergeCustomers() {
      if (customers.length < 4 || !dice.chance(0.1)) return;
      const [gone] = customers.splice(dice.int(0, customers.length - 1), 1);
      await store.run(`UPDATE orders SET customer_id = ${q(dice.pick(customers))} WHERE customer_id = ${q(gone!)}`);
      await store.run(`DELETE FROM customers WHERE id = ${q(gone!)}`);
    },
    async eraseCustomer() {
      if (customers.length < 4 || !dice.chance(0.05)) return;
      const [gone] = customers.splice(dice.int(0, customers.length - 1), 1);
      // The foreign key keeps the orders, with no customer.
      await store.run(`DELETE FROM customers WHERE id = ${q(gone!)}`);
    },
    async deleteProduct(order) {
      if (!dice.chance(0.05)) return;
      const n = dice.int(0, PRODUCTS - 1);
      await store.run(`UPDATE products SET deleted_at = ${order.at} WHERE id = 'prod_${n}'`);
      await store.run(`UPDATE product_variants SET deleted_at = ${order.at} WHERE id = 'var_${n}'`);
    },
    // Never of the product without a cost: every history sells one whose cost nobody knows.
    async changeCost() { await store.run(`UPDATE product_variants SET cost_minor = ${dice.int(20, 400) * 100} WHERE id = 'var_${dice.pick(COSTED)}'`); },
    async giftCard(order) {
      if (cards.length < 3) {
        const key = id("gc");
        const amount = dice.int(100, 900) * 100;
        await store.run(insert("gift_cards", { id: key, code_hash: key, code_ciphertext: key, code_last4: "ABCD", currency_code: "BDT", initial_amount_minor: amount, status: "active", source: "manual", created_at: order.at, updated_at: order.at }));
        await store.run(insert("gift_card_transactions", { id: id("gct"), gift_card_id: key, kind: "issue", amount_minor: amount, balance_after_minor: amount, idempotency_key: key, actor_type: "admin", created_at: order.at }));
        cards.push({ id: key, balance: amount });
        return;
      }
      const card = dice.pick(cards);
      if (order.currency !== "BDT" || card.balance < 2) return;
      const amount = dice.int(1, card.balance);
      const ledger = async (kind: "redeem" | "release", minor: number) => {
        card.balance += minor;
        const key = id("gct");
        await store.run(insert("gift_card_transactions", { id: key, gift_card_id: card.id, kind, amount_minor: minor, balance_after_minor: card.balance, order_id: order.id, idempotency_key: key, actor_type: "system", created_at: order.at }));
      };
      await ledger("redeem", -amount);
      if (dice.chance(0.3)) await ledger("release", amount);
    },
    async moveZone() { await store.run(`UPDATE shipping_methods SET zone_id = ${q(dice.pick(["dz_in", "dz_out"]))} WHERE id = 'sm_in'`); },
    async seal() { await store.seal(); },
  };
  const names = [
    ...Object.keys(moves), "deliver", "deliver", "deliver", "collect", "collect", "refund", "refund", "takeBack", "takeBack", "dispute", "refundCard", "refundCard", "payTwice", "finishPayment", "sendBack",
  ];
  while (placed.length < options.orders) {
    await place();
    for (let n = dice.int(4, 12); n > 0; n -= 1) await moves[dice.pick(names)]!(dice.pick(placed));
  }
}
