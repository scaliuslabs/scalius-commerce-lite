// Point of sale (`acme.pos`): an in-person till on the stable app API only
// (app operation names through `ctx.api.call`):
//
// - The app declares its own sales channel, `acme.pos:counter`, so its sales
//   sell from it and from the shops linked to it.
// - `cashiers` (GET) lists who can ring up a sale (`staff.list`, active
//   only): names and roles, never an email or a sign-in.
// - `sell` (POST) rings up a sale: `orders.create` with `pointOfSale` (the
//   shop the goods leave from, the cashier, the tenders), under an
//   Idempotency-Key from the till's own sale id, so a retried tap after a
//   lost response sells nothing twice. The answer is the receipt: the order
//   number, the lines, the total and tax, each tender, the change and the
//   cashier's name.
// - `counters` (GET) lists the shops the till sells from: `inventory_locations.list`
//   filtered to the app's channel, active only.
// - `quote` (POST) prices the basket before money changes hands
//   (`orders.quote`: the same pricing path as the sale, nothing written), with
//   the tenders taken so far: the total, tax, discounts, what is still due and
//   the change. `sell` sends the quoted total as `expectedTotalMinor`, so a
//   price that moved in between is refused rather than charged.
// - The till itself is a full screen of the dashboard (`src/screens/till.ts`):
//   `item` (GET) finds what a scanned code sells, and `sell` answers with the
//   store's own status, so the till's queue waits on a busy store and sets a
//   refused sale aside.
// - A seller away from the counter uses the app's own phone app
//   (`src/device/phone.ts`): a device outside the dashboard, which a staff
//   member allows once by a code and which reaches the routes marked
//   `external` as that person. The merchant approves those routes by name.

import { definePlugin, PLUGIN_API_VERSION, type OperationData, type PluginContext, type PluginManifestInput, type StableSchemas } from "@scalius/plugin-sdk";

export const manifest = {
  id: "acme.pos",
  name: "Point of Sale",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Rings up in-person sales at the store's shops.",
  author: { name: "Acme" },
  scopes: ["read_products", "read_orders", "write_orders", "write_payments", "read_staff"],
  admin: { screens: [{ id: "till", title: "Till", placement: "orders" }] },
  salesChannels: [{ id: "counter", name: "Shop counter" }],
  routes: {
    admin: [
      { name: "cashiers", methods: ["GET"], description: "Who can ring up a sale." },
      { name: "counters", methods: ["GET"], external: true, description: "The shops this till sells from." },
      { name: "item", methods: ["GET"], external: true, description: "What a scanned barcode sells." },
      { name: "quote", methods: ["POST"], description: "Price a basket before taking money." },
      { name: "sell", methods: ["POST"], external: true, description: "Ring up an in-person sale and print its receipt." },
    ],
  },
} satisfies PluginManifestInput;

/** The app's own sales channel (`<app id>:<channel>`). */
export const POS_SALES_CHANNEL_ID = `${manifest.id}:counter`;

type Tender = { via: "cash" | "card_terminal" | "mobile_wallet" | "other"; amountMinor: number; reference?: string | null };
export type SaleInput = {
  /** The till's own id for this sale: retrying it rings up nothing twice. */
  saleId: string;
  locationId: string;
  /** Whose sale it is; without one, the person signed in to the till or the phone. */
  cashierId?: string;
  buyer: { name: string; phone: string };
  items: Array<{ productId: string; variantId: string; quantity: number }>;
  tenders: Tender[];
  /** The total the cashier was quoted: another total now is refused (`manual_order_total_changed`). */
  expectedTotalMinor?: number;
};
/** A basket to price: a sale without its id or buyer, tenders so far optional. */
export type QuoteInput = Pick<SaleInput, "locationId" | "items"> & { cashierId?: string; tenders?: Tender[] };
/** `orders.quote`'s answer. */
export type SaleQuote = OperationData<"orders.quote">["quote"];

/** What a scanned code sells. */
export interface TillItem {
  productId: string;
  variantId: string;
  title: string;
  priceMinor: number;
}

/** An order as the app reads it. */
export type SaleOrder = StableSchemas["OrderResource"];

async function cashiers(ctx: PluginContext) {
  const page = await ctx.api.call("staff.list", { query: { active: "true", limit: 50 } });
  if (!page.ok || !page.data) return { error: page.error?.code ?? `http_${page.status}`, cashiers: [] };
  return { error: null, cashiers: page.data.staffMembers.map((member) => ({ id: member.id, name: member.name, roles: member.roles.map((role) => role.displayName) })) };
}

async function counters(ctx: PluginContext) {
  const page = await ctx.api.call("inventory_locations.list", {
    query: { salesChannelId: POS_SALES_CHANNEL_ID, status: "active", limit: 100 },
  });
  if (!page.ok || !page.data) return { error: page.error?.code ?? `http_${page.status}`, counters: [] };
  return { error: null, counters: page.data.locations.map((location) => ({ id: location.id, name: location.name })) };
}

async function item(ctx: PluginContext, code: string): Promise<TillItem | null> {
  const page = await ctx.api.call("products.list", { query: { barcode: code, status: "active", limit: 1 } });
  const product = page.ok ? page.data?.products[0] : undefined;
  const variant = product?.variants.find((entry) => entry.barcode?.toLowerCase() === code.toLowerCase());
  return product && variant ? { productId: product.id, variantId: variant.id, title: product.name, priceMinor: variant.priceMinor } : null;
}

async function quote(ctx: PluginContext, basket: QuoteInput) {
  const priced = await ctx.api.call("orders.quote", {
    body: {
      items: basket.items,
      shippingMinor: 0,
      salesChannelId: POS_SALES_CHANNEL_ID,
      pointOfSale: { locationId: basket.locationId, staffMemberId: basket.cashierId ?? null, tenders: basket.tenders ?? [] },
    },
  });
  if (!priced.ok || !priced.data) return { error: priced.error?.code ?? `http_${priced.status}`, quote: null };
  return { error: null, quote: priced.data.quote };
}

async function sell(ctx: PluginContext, sale: SaleInput, staffId: string | null) {
  const placed = await ctx.api.call("orders.create", {
    body: {
      contact: sale.buyer,
      items: sale.items,
      shippingMinor: 0,
      salesChannelId: POS_SALES_CHANNEL_ID,
      pointOfSale: { locationId: sale.locationId, staffMemberId: sale.cashierId ?? staffId, tenders: sale.tenders },
      ...(sale.expectedTotalMinor !== undefined ? { expectedTotalMinor: sale.expectedTotalMinor } : {}),
    },
    idempotencyKey: `acme-pos-sale-${sale.saleId}`,
  });
  if (!placed.ok || !placed.data) return { status: placed.status, body: { error: placed.error?.code ?? `http_${placed.status}`, order: null, receipt: null } };
  const order = placed.data.order;
  let cashier: string | null = null;
  if (order.pointOfSale?.staffMemberId) {
    const member = await ctx.api.call("staff.get", { path: { id: order.pointOfSale.staffMemberId } });
    cashier = member.ok && member.data ? member.data.staffMember.name : null;
  }
  const receipt = {
    orderNumber: order.orderNumber,
    currency: order.currency,
    lines: order.lines.map((line) => ({ title: line.title, quantity: line.quantity, unitPriceMinor: line.unitPriceMinor })),
    taxMinor: order.taxMinor,
    totalMinor: order.totalMinor,
    tenders: order.pointOfSale?.tenders ?? [],
    changeMinor: order.pointOfSale?.changeMinor ?? 0,
    cashier,
  };
  return { body: { error: null, order, receipt } };
}

export default definePlugin({
  manifest,
  routes: {
    admin: {
      cashiers: async (_request, ctx) => ({ body: await cashiers(ctx) }),
      counters: async (_request, ctx) => ({ body: await counters(ctx) }),
      item: async (request, ctx) => ({ body: { item: request.query.code ? await item(ctx, request.query.code) : null } }),
      quote: async (request, ctx) => {
        const body = (request.body ?? {}) as Partial<QuoteInput>;
        if (!body.locationId || !body.items?.length) return { status: 400, body: { error: "locationId and items are required" } };
        return { body: await quote(ctx, body as QuoteInput) };
      },
      sell: async (request, ctx) => {
        const body = (request.body ?? {}) as Partial<SaleInput>;
        if (!body.saleId || !body.locationId || !body.buyer || !body.items?.length || !body.tenders?.length) {
          return { status: 400, body: { error: "saleId, locationId, buyer, items and tenders are required" } };
        }
        return sell(ctx, body as SaleInput, request.staffId);
      },
    },
  },
});
