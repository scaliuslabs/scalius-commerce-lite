// Checkout app functions (packages/plugin-sdk/docs/apps.md, "Functions"): the cart an
// app sees and the rules that merge what apps return into checkout. The API
// runs the apps (apps/api/src/plugins/checkout-functions.ts); everything here
// is either one bounded read or pure.
//
// Discount stacking (`checkout.discounts`), one rule for the quote, the order
// and the cart's discount preview:
//
// 1. Platform pricing first: promotions (automatic and typed codes) or
//    quantity bundles, whichever `resolveBundlePromotionInterplay` picks.
//    Apps see each line's total after that (`lineTotalMinor`).
// 2. App discounts apply after it, apps in priority order (lower first, then
//    app id), each app's discounts in the order it returned them.
// 3. Each discount is taken from what is left after everything before it, so
//    no line and no delivery charge ever goes below zero.
// 4. Percentage: of what is left, half-up to the market's price increment (a
//    BDT store's default: whole taka). Fixed amount: floored to the increment.
//    `maxAmountMinor` caps the discount's total (also floored to it).
// 5. Targets: `order` spreads over every line that can take a discount by
//    what is left on it (largest remainder, in increments); `lines` over the
//    listed lines the same way; `shipping` lowers the delivery charge only.
// 6. Gift-card lines never take an app discount (a gift card is money).
// 7. A code-driven discount (`code`) applies only when the buyer entered that
//    code. A code that only an app answers to is no longer "not found".
// 8. A discount naming a line that is not in the cart is skipped and logged
//    for the merchant; nothing is guessed.
// 9. Tax is calculated after every discount: the tax quote takes the
//    platform and app allocations together.
// 10. Classes and combinations (Shopify's discount classes): a discount's
//    class comes from its target (`lines`: product, `order`: order,
//    `shipping`: shipping). A discount says which classes it
//    `combinesWith`; one that combines with all three stacks exactly as
//    rules 1-9 say. Two discounts are compatible
//    when each combines with the other's class. Candidates are taken in the
//    order of rule 2; one is applied only when it is compatible with every
//    discount already applied, the platform's included: promotions count as
//    the classes they applied (product, order, shipping), quantity bundles
//    as product, a staff discount on a manual order as order, and platform
//    discounts combine with everything. A skipped candidate claims no code
//    and spends no `commit`, and constrains nothing after it; neither does
//    a discount that takes nothing (nothing was left to take).

import type { PresentmentMoney } from "@scalius/shared/presentment";
import { normalizeDiscountCode } from "@scalius/shared/discount-code";
import { addressCountry } from "@scalius/shared/place-fields";
import { MARKET_COUNTRY_PATTERN } from "@scalius/shared/markets";
import type { Database } from "@scalius/database/client";
import { BACKUP_MARKET_ID, categoryClosure, collections, customerOrderStats, customerTagLinks, customers, productVariants, products } from "@scalius/database/schema";
import {
  PLUGIN_EXTENSION_RUN,
  functionCartSchema,
  functionDiscountClass,
  type FunctionDiscountClass,
  type FunctionCart,
  type CheckoutAttribute,
  type BuyerUiBlock,
  type BuyerUiInput,
  type BuyerUiLine,
  type StorefrontUiSlot,
  type BuyerUiOrderLine,
  type PluginFunctionInput,
  type PluginFunctionOutput,
  type PluginRunPoint,
  type PurchaseOptionDeclaration,
} from "@scalius/shared/plugins";
import { APP_SCOPED_KEY_MAX_LENGTH, purchaseOptionId } from "@scalius/shared/plugins/ids";
import { isLineInputEntry, type AppLineInputs, type BundleParent } from "@scalius/shared/line-properties";
import { buyerLineAddOns } from "@scalius/shared/add-on-folding";
import { LINE_ADD_ONS_MAX } from "@scalius/shared/line-identity";
import { parseQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { floorToIncrementMinor, percentOfMinor, roundToIncrementMinor } from "@scalius/shared/money";
import { defaultOrderSalesChannelId } from "@scalius/shared/sales-channels";
import { and, eq, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { collectionMembershipForConfig } from "../collections";
import { DEFAULT_SHIPPING_PROFILE_ID, summarizeDeliveryShares } from "../delivery/browser";
import { orderMarketIdSql } from "../markets";
import { allocateMinorAmount, type TaxDiscountAllocationInput } from "../tax";
import { storeAmountMinor, type StoreAmountConversion } from "@scalius/shared/market-pricing";
import type { AppDiscountTarget, AppliedAppDiscount, AppliedOrderCharge, AppObjectCommit, CheckoutRateOption, DiscountCodeClaim } from "@scalius/shared/checkout-app-facts";
import { planAppFunctionReads, type AppFunctionReadContext, type AppFunctionReadRequest, type AppReadsCache } from "./app-reads";
export type { AppDiscountTarget, AppliedAppDiscount, AppliedOrderCharge, AppObjectCommit, CheckoutRateOption, DiscountCodeClaim };

// ── The runner checkout is given ────────────────────────────────────────────

/** Checkout refused because an app registered with `onError: "block"` could not answer. */
export const CHECKOUT_APP_UNAVAILABLE_REASON = "checkout_app_unavailable";

export interface CheckoutAppFunctionResult<P extends PluginRunPoint> {
  pluginId: string;
  /** The app's name, as the merchant sees it (manifest `name`). */
  appName: string;
  priority: number;
  output: PluginFunctionOutput<P>;
  /** checkout.discounts and cart.validate: the writes of read records the answer commits with the order, checked by the platform. */
  commits?: AppObjectCommit[];
}

/**
 * The apps a checkout request asks. Built once per request by the API from
 * one read (no module state); `points` is empty when no active app
 * implements a point, and then checkout does no app work at all. `run`
 * returns the valid outputs in priority order; an app that throws, times out
 * or returns an invalid output is left out and logged (fail-open). The same
 * point with the same input returns the same outcome within the request.
 */
export interface CheckoutAppFunctions {
  readonly points: ReadonlySet<PluginRunPoint>;
  /**
   * An active app prices by how the buyer pays (`uses: ["paymentMethod"]` at
   * checkout.discounts or checkout.charges): the quote is asked again when
   * the method changes, and an online order placed at that price is paid by
   * that method alone. Absent: the method moves no price.
   */
  readonly usesPaymentMethod?: boolean;
  readonly attributes?: ReadonlyArray<{ appId: string; fields: CheckoutAttribute[] }>;
  /** The purchase options each active app declares (manifest `checkout.purchaseOptions`). */
  readonly purchaseOptions?: ReadonlyArray<{ appId: string; options: ReadonlyArray<PurchaseOptionDeclaration> }>;
  /** The line inputs each active app declares (manifest `checkout.lineInputs`). */
  readonly lineInputs?: ReadonlyArray<AppLineInputs>;
  /**
   * The buyer's language: the attributes, line inputs and purchase options
   * above speak it (each app's `translations` through `translationChain()`),
   * and every run hears it (`input.language`).
   */
  readonly language?: string;
  /** The apps approved to draw a UI slot (an extension for it, in their grant). */
  buyerUiApps?(target: StorefrontUiSlot): string[];
  /**
   * The apps' buyer UI blocks for `targets`, one run per app and slot. The
   * cart's slots read `lines`, an order's slots `orderLines` (every app's
   * inputs: each app sees its own); a per-line slot
   * (`STOREFRONT_UI_LINE_SLOTS`) answers a block per line, each naming its line.
   */
  buyerUi?(input: Partial<Omit<BuyerUiInput, "target" | "lines" | "orderLines">> & {
    targets: readonly StorefrontUiSlot[];
    currency: string;
    lines?: readonly BuyerUiLine[];
    orderLines?: readonly BuyerUiOrderLine[];
  }): Promise<BuyerUiBlock[]>;
  /**
   * `cart.line_prices` of the named apps alone, for an offer's price: never
   * blocking, outside the failure circuits, and never part of the quote.
   */
  runOffers?(appIds: ReadonlySet<string>, input: Omit<PluginFunctionInput<"cart.line_prices">, "reads">): Promise<Array<CheckoutAppFunctionResult<"cart.line_prices">>>;
  /** `reads` is the platform's: each app gets its own declared reads. */
  run<P extends PluginRunPoint>(point: P, input: Omit<PluginFunctionInput<P>, "reads">): Promise<Array<CheckoutAppFunctionResult<P>>>;
  /** The declared reads of the apps at these points (none: no read). */
  readRequests?(points: readonly PluginRunPoint[]): AppFunctionReadRequest[];
  /** The request's resolved reads: a facts batch remembers what it read, `run` takes them from here. */
  readonly reads?: AppReadsCache;
  /** A valid-looking output checkout could not use (an unknown line or rate): logged for the merchant. */
  report(pluginId: string, point: PluginRunPoint, message: string): void;
}

export const NO_CHECKOUT_APP_FUNCTIONS: CheckoutAppFunctions = {
  points: new Set(),
  run: async () => [],
  report: () => undefined,
};

/** Points that need the app cart. */
/** The customer row of the facts read, qualified so a correlated subquery cannot bind its own `id`. */
const OUTER_CUSTOMER_ID = sql.raw('"customers"."id"');

const CART_POINTS: readonly PluginRunPoint[] = [
  "cart.validate",
  "checkout.discounts",
  "checkout.shipping_rates",
  "checkout.payment_methods",
  "checkout.charges",
  "checkout.deposit",
  PLUGIN_EXTENSION_RUN,
];

/**
 * The purchase options a cart line may name, `<app id>.<key>` → title: the
 * declarations of the request's active apps (no read: they came with the
 * registrations). Empty without apps, so a line naming one is refused.
 */
export function checkoutPurchaseOptions(apps: Pick<CheckoutAppFunctions, "purchaseOptions"> | undefined): ReadonlyMap<string, string> {
  const options = new Map<string, string>();
  for (const app of apps?.purchaseOptions ?? []) {
    for (const option of app.options) options.set(purchaseOptionId(app.appId, option.key), option.title);
  }
  return options;
}

/** What each option's app says of it (how often it bills, how it ends): shown before a payment method is kept for it, and frozen with it. */
export function purchaseOptionTexts(apps: Pick<CheckoutAppFunctions, "purchaseOptions"> | undefined): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  for (const app of apps?.purchaseOptions ?? []) {
    for (const option of app.options) if (option.description) texts.set(purchaseOptionId(app.appId, option.key), option.description);
  }
  return texts;
}

/**
 * The line inputs a cart line may carry beside the product's own: the
 * declarations of the request's active apps (no read). Empty without apps,
 * so a line naming one is refused as an unknown input.
 */
export function checkoutLineInputs(apps: Pick<CheckoutAppFunctions, "lineInputs"> | undefined): readonly AppLineInputs[] {
  return apps?.lineInputs ?? [];
}

export function wantsAppCart(apps: CheckoutAppFunctions | undefined, points: readonly PluginRunPoint[] = CART_POINTS): boolean {
  return Boolean(apps && points.some((point) => apps.points.has(point)));
}

// ── The cart an app sees ────────────────────────────────────────────────────

export interface AppFunctionCartFacts {
  products: Map<string, { categoryIds: string[]; collectionIds: string[]; brandId: string | null; isGiftCard?: boolean; shippingProfileId?: string | null }>;
  skus: Map<string, string | null>;
  /** Per SKU: its weight in grams and whether it is a physical good (absent: unknown, read as physical). */
  variants?: Map<string, { weightGrams: number | null; physical: boolean }>;
  /** The signed-in buyer's facts; the cart adds `segmentIds` from the checkout's own price scope. */
  customer: Omit<NonNullable<FunctionCart["customer"]>, "segmentIds"> | null;
  market: FunctionCart["market"];
}

/** Where the cart ships, as the checkout knows it (the country is absent in Bangladesh's delivery hierarchy). */
export interface AppCartDestinationSource {
  country?: string | null;
  city: string | null;
  zone: string | null;
}

/** The destination an app sees: regions only, or null when nothing ships. */
function appCartDestination(source: AppCartDestinationSource | null): FunctionCart["destination"] {
  if (!source || !(source.city || source.zone || source.country)) return null;
  return {
    country: addressCountry(source.country),
    city: source.city?.slice(0, 120) ?? null,
    zone: source.zone?.slice(0, 120) ?? null,
  };
}

/**
 * The country that places the order in a market: the shipping country, else
 * (an order that ships nothing) the billing country, else none. Same rule as
 * the order insert (`orderMarketIdSql`).
 */
export function appCartMarketCountry(destination: AppCartDestinationSource | null, billingCountry?: string | null): string | null {
  const country = (appCartDestination(destination)?.country ?? billingCountry ?? "").trim().toUpperCase();
  return MARKET_COUNTRY_PATTERN.test(country) ? country : null;
}

function idList(column: AnyColumn, ids: readonly string[]): SQL {
  return sql`${column} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`;
}

/**
 * The catalog and customer facts an app cart needs, in one read batch: each
 * product's category (with its ancestors), collections, brand and gift-card
 * flag, each SKU with its weight and fulfilment kind, the signed-in
 * customer's tags, order count and spend, and the market of the order's
 * country. Called only when an active app implements a point.
 *
 * With `apps` and `points`, the same batch carries the declared reads of the
 * apps at those points (app-reads.ts): more statements, never another wave.
 * They are remembered in `apps.reads` for the calls that follow.
 */
export async function loadAppFunctionCartFacts(
  db: Database,
  input: {
    productIds: readonly string[];
    variantIds: readonly string[];
    customerId?: string | null;
    /** `appCartMarketCountry()` of the cart: names its market (null: the backup market). */
    marketCountry: string | null;
    /** The line-pricing authority; supplied by checkout so every hook sees one market. */
    market?: FunctionCart["market"];
    /** The apps whose declared reads at `points` ride this batch. */
    apps?: Pick<CheckoutAppFunctions, "readRequests" | "reads"> | undefined;
    points?: readonly PluginRunPoint[];
    /** The validated checkout attributes the cart will carry (`attribute.<key>` reads). */
    attributes?: Record<string, string>;
    /** The codes the cart will carry (`discountCode` reads). */
    discountCodes: readonly string[];
    /** The cart's lines as the apps will see their answers (`line.input.<key>` reads). */
    lineInputs?: AppFunctionReadContext["lineInputs"];
  },
): Promise<AppFunctionCartFacts> {
  const productIds = [...new Set(input.productIds)];
  const variantIds = [...new Set(input.variantIds)];
  const customerId = input.customerId?.trim() || null;
  const statements = [
    db.select({ id: products.id, categoryId: products.categoryId, brandId: products.brandId, isGiftCard: products.isGiftCard, shippingProfileId: products.shippingProfileId })
      .from(products).where(idList(products.id, productIds)),
    db.select({ productId: products.id, ancestorId: categoryClosure.ancestorId, depth: categoryClosure.depth })
      .from(products)
      .innerJoin(categoryClosure, eq(categoryClosure.descendantId, products.categoryId))
      .where(idList(products.id, productIds)),
    db.select({ id: collections.id, config: collections.config })
      .from(collections)
      .where(and(eq(collections.isActive, true), isNull(collections.deletedAt))),
    db.select({ id: productVariants.id, sku: productVariants.sku, weight: productVariants.weight, fulfillmentKind: productVariants.fulfillmentKind })
      .from(productVariants).where(idList(productVariants.id, variantIds)),
    // The customer's order count and spend are the stored facts the customer
    // list, segments and the dashboard read (`customer_order_stats`): placed
    // orders, and what they paid net of refunds and of money banks took in
    // disputes, in the store's currency. One definition of a customer's spend.
    // The outer row is named in full: Drizzle writes a single-table select's
    // columns bare, and a bare "id" inside the tag subquery is the inner row's.
    db.select({
      id: customers.id,
      orderCount: sql<number>`COALESCE(${customerOrderStats.ordersCount}, 0)`,
      totalSpentMinor: sql<number>`COALESCE(${customerOrderStats.totalSpentMinor}, 0)`,
      // Tags never contain a comma (customer_tag_links_tag_shape), so the join is lossless.
      tags: sql<string | null>`(SELECT group_concat(tag_link.tag, ',') FROM (
        SELECT ${customerTagLinks.tag} AS tag FROM ${customerTagLinks}
        WHERE ${customerTagLinks.customerId} = ${OUTER_CUSTOMER_ID} ORDER BY ${customerTagLinks.tag} LIMIT 50) AS tag_link)`,
    }).from(customers)
      .leftJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
      .where(and(eq(customers.id, customerId ?? ""), isNull(customers.deletedAt))),
    // Legacy/direct callers may have no priced cart. Checkout reuses its scope.
    ...(input.market ? [] : [db.select({ id: orderMarketIdSql(input.marketCountry) }).from(sql`(SELECT 1) AS order_market_scope`)]),
  ];
  const cache = input.apps?.reads;
  const reads = cache && input.apps?.readRequests && input.points?.length
    ? planAppFunctionReads(input.apps.readRequests(input.points), { customerId, variantIds, productIds, attributes: input.attributes ?? {}, discountCodes: input.discountCodes, ...(input.lineInputs ? { lineInputs: input.lineInputs } : {}) })
    : null;
  const readStatements = reads?.statements(db) ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle batch tuple typing
  const batched = await db.batch([...statements, ...readStatements] as any) as unknown[][];
  const [productRows, ancestorRows, collectionRows, variantRows, customerRows, marketRows] = batched as [
    Array<{ id: string; categoryId: string | null; brandId: string | null; isGiftCard: boolean | number | null; shippingProfileId?: string | null }>,
    Array<{ productId: string; ancestorId: string; depth: number }>,
    Array<{ id: string; config: unknown }>,
    Array<{ id: string; sku: string | null; weight: number | null; fulfillmentKind: string | null }>,
    Array<{ id: string; orderCount: number; totalSpentMinor: number; tags: string | null }>,
    Array<{ id: string }>,
  ];

  const ancestors = new Map<string, Array<{ id: string; depth: number }>>();
  for (const row of ancestorRows) {
    const list = ancestors.get(row.productId) ?? [];
    list.push({ id: row.ancestorId, depth: Number(row.depth) });
    ancestors.set(row.productId, list);
  }
  const memberships = collectionRows.map((row) => ({ id: row.id, ...collectionMembershipForConfig(row.config) }));
  const facts: AppFunctionCartFacts = {
    products: new Map(),
    skus: new Map(),
    variants: new Map(),
    customer: null,
    market: input.market ?? { id: marketRows?.[0]?.id ?? BACKUP_MARKET_ID, country: input.marketCountry },
  };
  for (const row of productRows) {
    // The product's own category first, then its ancestors nearest first.
    const categoryIds = (ancestors.get(row.id) ?? [])
      .sort((left, right) => left.depth - right.depth || left.id.localeCompare(right.id))
      .map((entry) => entry.id);
    if (row.categoryId && !categoryIds.includes(row.categoryId)) categoryIds.unshift(row.categoryId);
    const collectionIds = memberships
      .filter((collection) => collection.productIds.includes(row.id)
        || (row.categoryId !== null && collection.categoryIds.includes(row.categoryId)))
      .map((collection) => collection.id)
      .sort();
    facts.products.set(row.id, { categoryIds: categoryIds.slice(0, 20), collectionIds: collectionIds.slice(0, 50), brandId: row.brandId, isGiftCard: Boolean(row.isGiftCard), shippingProfileId: row.shippingProfileId ?? null });
  }
  for (const row of variantRows) {
    facts.skus.set(row.id, row.sku?.trim() ? row.sku.trim().slice(0, 128) : null);
    const weight = row.weight === null || row.weight === undefined ? null : Number(row.weight);
    facts.variants!.set(row.id, {
      weightGrams: weight !== null && Number.isFinite(weight) && weight >= 0 ? weight : null,
      physical: (row.fulfillmentKind ?? "physical") === "physical",
    });
  }
  const customer = customerRows[0];
  if (customer) {
    facts.customer = {
      id: customer.id,
      tags: (customer.tags ?? "").split(",").filter(Boolean).slice(0, 50),
      orderCount: Math.max(0, Number(customer.orderCount) || 0),
      totalSpentMinor: Math.max(0, Number(customer.totalSpentMinor) || 0),
      // Each app's own roles are filled in per app by the function runner (apps/api plugins/functions.ts).
      roles: [],
    };
  }
  // A buyer the batch did not find is a guest to the cart: those reads are not kept (a call reads them as a guest's).
  if (reads && cache && (!customerId || facts.customer)) cache.remember(reads.resolve(batched.slice(statements.length)));
  return facts;
}

/**
 * Each bundle's anchor line id: an expanded bundle's component holding the
 * fewest per bundle unit (the first such), where the order freezes the
 * bundle's inputs and add-on (`bundleAnchors`); a merged bundle's first line.
 */
function functionBundleAnchors(lines: readonly AppCartLineSource[]): Map<string, { lineId: string; perUnit: number }> {
  const anchors = new Map<string, { lineId: string; perUnit: number }>();
  for (const line of lines) {
    const bundle = line.bundle;
    if (!bundle?.id) continue;
    const perUnit = (bundle.kind === "expand" || bundle.kind === "kit") && bundle.units ? line.quantity / bundle.units : Number.POSITIVE_INFINITY;
    const current = anchors.get(bundle.id);
    if (!current || perUnit < current.perUnit) anchors.set(bundle.id, { lineId: line.lineId, perUnit });
  }
  return anchors;
}

/**
 * A cart's lines with each store kit as one line, as the buyer chose and pays
 * it: the buyer's kit line id (its bundle id), the kit's SKU and product, the
 * kits bought, the kit's price (its items' line totals over its units, add-ons
 * included), the platform's discount summed, the bundle's inputs and options.
 * `members` names each kit line's item lines, for answers to land on them.
 */
export function mergeKitLines(lines: readonly AppCartLineSource[]): { lines: AppCartLineSource[]; members: Map<string, string[]> } {
  const members = new Map<string, string[]>();
  const groups = new Map<string, AppCartLineSource[]>();
  for (const line of lines) {
    const bundle = line.bundle;
    if (!isKitBundle(bundle) || bundle.merged) continue;
    groups.set(bundle.id, [...(groups.get(bundle.id) ?? []), line]);
  }
  if (groups.size === 0) return { lines: [...lines], members };
  const merged: AppCartLineSource[] = [];
  for (const line of lines) {
    const bundle = line.bundle;
    const group = isKitBundle(bundle) ? groups.get(bundle.id) : undefined;
    if (!group || !isKitBundle(bundle)) {
      merged.push(line);
      continue;
    }
    if (members.has(bundle.id)) continue;
    members.set(bundle.id, group.map((member) => member.lineId));
    const units = Math.max(1, bundle.units ?? 1);
    const totalMinor = group.reduce((sum, member) => sum + member.unitPriceMinor * member.quantity, 0);
    // The kit's anchor item (the one holding the fewest per kit) carries its add-ons: their step.
    const anchorPerUnit = Math.min(...group.map((member) => member.quantity / units));
    const addOns = new Map<string, { value: string; priceMinor: number; appId?: string }>();
    for (const member of group) {
      for (const adjustment of member.adjustments ?? []) {
        const key = `${adjustment.appId ?? ""}\u0000${adjustment.value}`;
        const current = addOns.get(key);
        addOns.set(key, { ...adjustment, priceMinor: (current?.priceMinor ?? 0) + Math.round((adjustment.priceMinor * member.quantity) / units) });
      }
    }
    merged.push({
      lineId: bundle.id,
      ...bundle.parent,
      title: bundle.title ?? line.title,
      quantity: units,
      unitPriceMinor: Math.round(totalMinor / units),
      discountMinor: group.reduce((sum, member) => sum + member.discountMinor, 0),
      properties: [],
      ...(line.purchaseOptions ? { purchaseOptions: line.purchaseOptions } : {}),
      bundle: { ...bundle, merged: true, units, anchorPerUnit },
      ...(addOns.size > 0 ? { adjustments: [...addOns.values()] } : {}),
    });
  }
  return { lines: merged, members };
}

/** The lines app answers name, by line id: each line's request index and cart key, a kit's one line its first item's. */
export function appLineTargets(
  items: ReadonlyArray<{ index: number; variantId: string; cartKey?: string | null; bundle?: AppCartLineSource["bundle"] }>,
  lineIds: readonly string[],
): Map<string, { index: number; cartKey: string | null }> {
  const targets = new Map<string, { index: number; cartKey: string | null }>();
  items.forEach((item, position) => {
    const target = { index: item.index, cartKey: item.cartKey ?? null };
    targets.set(lineIds[position]!, target);
    if (isKitBundle(item.bundle) && !targets.has(item.bundle.id)) targets.set(item.bundle.id, target);
  });
  return targets;
}

/** A store kit's bundle: its lines are one line to the buyer-facing functions (`mergeKitLines`). */
function isKitBundle<Bundle extends NonNullable<AppCartLineSource["bundle"]>>(bundle: Bundle | null | undefined): bundle is Bundle & { id: string; parent: BundleParent } {
  return Boolean(bundle?.id && bundle.parent && (bundle.kind === "kit" || bundle.kit));
}

export interface AppCartLineSource {
  /** The tax allocation line id (`cart:<index>:<variantId>`): stable from quote to order. */
  lineId: string;
  productId: string;
  variantId: string;
  title: string;
  quantity: number;
  unitPriceMinor: number;
  /** The platform's discount on the line (promotions or bundles). */
  discountMinor: number;
  /** Resolved entries: an app input whose words the merchant writes carries `textRevision` and the answered `revision`. */
  properties: ReadonlyArray<{ key: string; value: string; textRevision?: string; revision?: string }>;
  /** The line's purchase options (`<app id>.<key>`, one per app), already checked against the active apps' declarations. */
  purchaseOptions?: readonly string[];
  /**
   * The bundle the line belongs to: an expanded bundle's buyer inputs are
   * the bundle's (`CartLineBundle.properties`), shown on each of its
   * component lines after the line's own, as the buyer's line carried them.
   */
  bundle?: {
    id?: string; title?: string; kind?: "expand" | "merge" | "kit"; units?: number | null;
    properties?: ReadonlyArray<{ key: string; value: string; textRevision?: string; revision?: string }>;
    /** The SKU and product the buyer chose (an expanded bundle's, a store kit's); null or absent on merged lines. */
    parent?: BundleParent | null;
    /** Set on a store kit's lines while checkout prices them (`CartLineBundle.kit`); a frozen one is `kind: "kit"`. */
    kit?: object;
    /** This line is a kit's one line (merged), not one of its items. */
    merged?: boolean;
    /** A kit's one line: how many units of its anchor item one kit holds (its add-ons' step). */
    anchorPerUnit?: number;
  } | null;
  /** The apps' add-ons priced into `unitPriceMinor` (`lineAdjustmentProperty` entries); absent before pricing. */
  adjustments?: ReadonlyArray<{ value: string; priceMinor: number; appId?: string }>;
}

/** A bundle line's units and its own units per bundle unit (null on a merged bundle); a kit's one line holds 1 a kit. */
function bundleUnitsOf(line: AppCartLineSource): { units: number | null; perUnit: number | null } {
  const units = line.bundle?.kind === "merge" ? null : line.bundle?.units ?? null;
  if (!units) return { units: null, perUnit: null };
  const perUnit = line.bundle?.merged ? 1 : line.quantity / units;
  return { units, perUnit: Number.isSafeInteger(perUnit) && perUnit >= 1 ? perUnit : null };
}

/** How many units the line carrying this line's add-ons holds per bundle unit: 1 on a plain or merged line. */
function anchorPerUnitOf(line: AppCartLineSource, anchors: ReadonlyMap<string, { perUnit: number }>): number {
  const bundle = line.bundle;
  const perUnit = !bundle?.id || bundle.kind === "merge" ? 1 : bundle.merged ? bundle.anchorPerUnit ?? 1 : anchors.get(bundle.id)?.perUnit ?? 1;
  return Number.isSafeInteger(perUnit) && perUnit >= 1 ? perUnit : 1;
}

/** A function cart line's add-ons in the one contract shape (`LineAddOn`), from the per-unit entries checkout priced. */
function functionLineAddOns(line: AppCartLineSource): FunctionCart["lines"][number]["addOns"] {
  if (!line.adjustments?.length) return [];
  const kind = isKitBundle(line.bundle) ? "kit" : line.bundle?.kind ?? null;
  const bundle = kind ? { kind, units: line.bundle?.units ?? null } : null;
  return buyerLineAddOns([{ entries: line.adjustments, quantity: line.quantity, bundle }], bundle)
    .slice(0, LINE_ADD_ONS_MAX)
    .map(({ details: _details, ...addOn }) => ({ ...addOn, title: addOn.title.slice(0, 80) }));
}

/**
 * Entries an order line freezes beside its buyer inputs that are not inputs:
 * add-ons, purchase options (each its own fact of the line) and a gift
 * card's recipient (contact data, which function inputs never carry).
 */
function isFrozenOnlyLineProperty(key: string): boolean {
  return !isLineInputEntry(key);
}

/** The app cart (`functionCartSchema`) from the authoritative checkout state. */
type LineAnswer = { key: string; value: string; textRevision?: string; revision?: string };

/**
 * What a buyer answered on a line, as the apps see it, each input once: the
 * line's own answers, then its bundle's. Frozen entries that are not buyer
 * inputs (add-ons, purchase options, gift-card recipients) stay out. The value
 * is exactly what the order line freezes: an app prices what the buyer gets.
 */
export function buyerAnswers(line: { properties: readonly LineAnswer[]; bundle?: { properties?: readonly LineAnswer[] } | null }): LineAnswer[] {
  const seen = new Set<string>();
  return [...line.properties, ...(line.bundle?.properties ?? [])].filter(({ key }) => {
    if (!key || key.length > APP_SCOPED_KEY_MAX_LENGTH || isFrozenOnlyLineProperty(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The store's own currency of a checkout's money: what a function's `currency: "store"` amounts are in. */
export function functionStoreCurrency(money: Pick<PresentmentMoney, "shopCurrencyCode" | "shopDecimalPlaces">): { code: string; decimalPlaces: number } {
  return { code: money.shopCurrencyCode, decimalPlaces: money.shopDecimalPlaces };
}

export function buildAppFunctionCart(input: {
  /** The cart's currency, with the market's price increment (absent: 1, every minor unit). */
  currency: { code: string; decimalPlaces: number; priceIncrementMinor?: number };
  /**
   * The store's own currency (`functionStoreCurrency(money)`): what a
   * function's `currency: "store"` amounts are in. Required on every path,
   * so a cart in a market's currency never claims the store's is the same.
   */
  storeCurrency: { code: string; decimalPlaces: number };
  channel: FunctionCart["channel"];
  /** The order's sales channel; absent: the channel's default (`defaultOrderSalesChannelId`), as the order commit derives it. */
  salesChannelId?: string | null;
  /** The signed-in buyer's segments that price this cart (the checkout price scope's); absent: none. */
  segmentIds?: readonly string[];
  lines: readonly AppCartLineSource[];
  facts: AppFunctionCartFacts;
  /**
   * The shipping country (absent: Bangladesh) and its city and (in Bangladesh)
   * thana names; null when nothing ships (pickup, digital, service).
   */
  destination: AppCartDestinationSource | null;
  discountCodes: readonly string[];
  attributes?: Record<string, string>;
  /**
   * How a store kit reads: `line` (the default), one line, as the buyer chose and pays it (`mergeKitLines`);
   * `items`, its item lines, each naming the kit (shipping weights, fulfilment).
   */
  kits?: "line" | "items";
}): FunctionCart {
  const sources = input.kits === "items" ? input.lines : mergeKitLines(input.lines).lines;
  const incrementMinor = input.currency.priceIncrementMinor ?? 1;
  const anchors = functionBundleAnchors(sources);
  const lines = sources.map((line) => {
    const product = input.facts.products.get(line.productId);
    const variant = input.facts.variants?.get(line.variantId);
    const grossMinor = line.unitPriceMinor * line.quantity;
    const properties: Record<string, string> = {};
    const inputRevisions: Record<string, { answered: string | null; current: string }> = {};
    for (const { key, value, textRevision, revision } of buyerAnswers(line)) {
      properties[key] = value;
      if (textRevision) inputRevisions[key] = { answered: revision ?? null, current: textRevision };
    }
    return {
      lineId: line.lineId,
      productId: line.productId,
      variantId: line.variantId,
      sku: input.facts.skus.get(line.variantId) ?? null,
      title: line.title.slice(0, 300),
      quantity: line.quantity,
      unitPriceMinor: line.unitPriceMinor,
      lineTotalMinor: Math.max(0, grossMinor - Math.min(grossMinor, line.discountMinor)),
      categoryIds: product?.categoryIds ?? [],
      collectionIds: product?.collectionIds ?? [],
      brandId: product?.brandId ?? null,
      properties,
      inputRevisions,
      // A physical SKU that is not a gift card (the rule `summarizeStorefrontCartFulfilment` reads).
      // Which bundle the line is part of, and whether it is the one line the bundle's answers count on.
      bundle: line.bundle?.id && line.bundle.kind
        ? {
          id: line.bundle.id,
          title: (line.bundle.title ?? "").slice(0, 300),
          kind: isKitBundle(line.bundle) ? "kit" as const : line.bundle.kind,
          anchor: line.bundle.merged === true || anchors.get(line.bundle.id)?.lineId === line.lineId,
          ...bundleUnitsOf(line),
          parent: line.bundle.parent ? { ...line.bundle.parent, sku: input.facts.skus.get(line.bundle.parent.variantId) ?? null } : null,
        }
        : null,
      requiresShipping: (variant?.physical ?? true) && product?.isGiftCard !== true,
      weightGrams: variant?.weightGrams ?? null,
      shippingProfileId: product?.shippingProfileId ?? DEFAULT_SHIPPING_PROFILE_ID,
      purchaseOptions: [...new Set(line.purchaseOptions ?? [])].sort(),
      // Each with the app that added it: like the price, every app sees them. A bundle's
      // (an expanded bundle's anchor, a kit's line) is once per bundle unit (`per: "bundle"`).
      addOns: functionLineAddOns(line),
      addOnStepMinor: incrementMinor * anchorPerUnitOf(line, anchors),
    };
  });
  const customer = input.facts.customer
    ? { ...input.facts.customer, segmentIds: [...new Set(input.segmentIds ?? [])].sort().slice(0, 50) }
    : null;
  const cart: FunctionCart = {
    currency: input.currency.code.toUpperCase(),
    decimalPlaces: input.currency.decimalPlaces,
    priceIncrementMinor: incrementMinor,
    storeCurrency: {
      code: input.storeCurrency.code.toUpperCase(),
      decimalPlaces: input.storeCurrency.decimalPlaces,
    },
    channel: input.channel,
    salesChannelId: input.salesChannelId || defaultOrderSalesChannelId(input.channel),
    lines,
    subtotalMinor: lines.reduce((total, line) => total + line.lineTotalMinor, 0),
    customer,
    // Regions only, never an address: the country, its city and, in
    // Bangladesh's delivery hierarchy, the thana.
    destination: appCartDestination(input.destination),
    discountCodes: [...new Set(input.discountCodes.map((code) => code.trim().toUpperCase()).filter(Boolean))]
      .slice(0, 10)
      .map((code) => code.slice(0, 64)),
    market: input.facts.market,
    attributes: input.attributes ?? {},
  };
  // A cart that fails its own schema is a platform bug, not an app's.
  return functionCartSchema.parse(cart);
}

// ── cart.validate ───────────────────────────────────────────────────────────

/** An app rule the cart breaks; any one blocks checkout. */
export interface CheckoutRuleError {
  code: string;
  /** Written by the app for the buyer; shown as text. */
  message: string;
  /** The cart line it is about (its request index), or null for the whole cart. */
  index: number | null;
  cartKey: string | null;
}

/** `details.reason` of the refusal when an app rule blocks checkout. */
export const CHECKOUT_RULES_FAILED_REASON = "cart_rules";

export function collectCheckoutRuleErrors(
  results: ReadonlyArray<CheckoutAppFunctionResult<"cart.validate">>,
  lines: ReadonlyMap<string, { index: number; cartKey: string | null }>,
  apps?: Pick<CheckoutAppFunctions, "report">,
): CheckoutRuleError[] {
  const errors: CheckoutRuleError[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    for (const error of result.output.errors) {
      const line = error.lineId ? lines.get(error.lineId) : undefined;
      if (error.lineId && !line) apps?.report(result.pluginId, "cart.validate", `Error ${error.code} names line ${error.lineId}, which is not in the cart; shown for the whole cart.`);
      const entry: CheckoutRuleError = {
        code: error.code,
        message: error.message,
        index: line?.index ?? null,
        cartKey: line?.cartKey ?? null,
      };
      const key = `${entry.index}\u0000${entry.code}\u0000${entry.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errors.push(entry);
    }
  }
  return errors;
}

/** `details.reason` when one app's hold and its discount write the same record (the app's answers disagree). */
export const APP_COMMITS_CONFLICT_REASON = "app_commits_conflict";

/**
 * The record writes an order commits for its apps: every cart.validate hold
 * (an order is placed only when no rule error remains, so each answer's
 * holds go with it) and the discount writes of apps whose discounts applied.
 * One app writing one record from both answers is refused: the second write
 * would silently replace the first. Null when the apps' answers disagree.
 */
export function checkoutAppObjectCommits(
  validations: ReadonlyArray<CheckoutAppFunctionResult<"cart.validate">>,
  discountCommits: readonly AppObjectCommit[],
  apps?: Pick<CheckoutAppFunctions, "report">,
): AppObjectCommit[] | null {
  const holds = validations.flatMap((result) => result.commits ?? []);
  const held = new Set(holds.map((commit) => `${commit.pluginId}\u0000${commit.object}\u0000${commit.id}`));
  const clash = discountCommits.find((commit) => held.has(`${commit.pluginId}\u0000${commit.object}\u0000${commit.id}`));
  if (clash) {
    apps?.report(clash.pluginId, "checkout.discounts", `Its discount and its cart.validate hold both commit ${clash.object} record ${clash.id ?? "of the order"}; checkout was refused. Commit a record from one answer only.`);
    return null;
  }
  return [...holds, ...discountCommits];
}

// ── checkout.discounts ──────────────────────────────────────────────────────

export interface AppDiscountLineInput {
  lineId: string;
  /** A store kit's item line: apps see the kit as one line (this id); its discount lands on the items by what each has left. */
  kit?: string;
  /** Unit price × quantity. */
  grossMinor: number;
  /** What the platform already took off the line. */
  platformDiscountMinor: number;
  /** Gift-card lines never take an app discount. */
  giftCard?: boolean;
}



export interface AppDiscountResolution {
  applied: AppliedAppDiscount[];
  /** The record writes (read, then committed) of apps whose discounts applied: committed with the order, or the order fails. */
  commits: AppObjectCommit[];
  /** Codes an app discount answered to: not "not found" any more. */
  claimedCodes: string[];
  /** Off the items, all app discounts. */
  merchandiseMinor: number;
  /** Off delivery, all app discounts. */
  shippingMinor: number;
}

type DiscountCombinations = Readonly<Record<FunctionDiscountClass, boolean>>;
const COMBINES_WITH_EVERYTHING: DiscountCombinations = { product: true, order: true, shipping: true };

/** The discount's total on `baseMinor`, by the rounding and cap rules above. */
function discountAmount(
  value: PluginFunctionOutput<"checkout.discounts">["discounts"][number]["value"],
  maxAmountMinor: number | undefined,
  baseMinor: number,
  incrementMinor: number,
): number {
  if (baseMinor <= 0) return 0;
  let amount = value.type === "percentage"
    ? percentOfMinor(baseMinor, Math.min(10_000, Math.max(1, Math.round(value.percent * 100))), incrementMinor)
    : floorToIncrementMinor(value.amountMinor, incrementMinor);
  if (maxAmountMinor !== undefined) amount = Math.min(amount, floorToIncrementMinor(maxAmountMinor, incrementMinor));
  return Math.max(0, Math.min(amount, baseMinor));
}

/**
 * Applies app discounts after the platform's, by the stacking rules at the
 * top of this file. Pure: the same inputs give the same allocation.
 */
export function resolveAppDiscounts(input: {
  currencyCode: string;
  /** The market's price increment: app discounts round to it like the platform's. */
  priceIncrementMinor: number;
  lines: readonly AppDiscountLineInput[];
  /** The delivery charge before any discount. */
  shippingMinor: number;
  /** What the platform already took off delivery. */
  platformShippingDiscountMinor: number;
  /** The codes the buyer entered. */
  submittedCodes: readonly string[];
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.discounts">>;
  /**
   * The classes the platform's own discounts applied in (rule 10). Absent:
   * product when it took something off a line, shipping when it took
   * something off delivery.
   */
  platformClasses?: readonly FunctionDiscountClass[];
  /** The apps' claims (`discountCodeClaims`) whose store discount applied. */
  appliedClaims?: readonly DiscountCodeClaim[];
  apps?: Pick<CheckoutAppFunctions, "report">;
}): AppDiscountResolution {
  const submitted = new Set(input.submittedCodes.map(normalizeDiscountCode).filter(Boolean));
  // Rule 10: what is applied so far, as classes and what each combines with.
  const taken: Array<{ discountClass: FunctionDiscountClass; combinesWith: DiscountCombinations }> = [
    ...new Set(input.platformClasses ?? [
      ...(input.lines.some((line) => line.platformDiscountMinor > 0) ? ["product" as const] : []),
      ...(input.platformShippingDiscountMinor > 0 ? ["shipping" as const] : []),
    ]),
  ].map((discountClass) => ({ discountClass, combinesWith: COMBINES_WITH_EVERYTHING }));
  const remaining = new Map<string, number>();
  const eligible: string[] = [];
  // A kit's item lines are one target, the kit's line (apps never see its items).
  const kitItems = new Map<string, string[]>();
  for (const line of input.lines) {
    const left = Math.max(0, line.grossMinor - Math.min(line.grossMinor, Math.max(0, line.platformDiscountMinor)));
    remaining.set(line.lineId, line.giftCard ? 0 : left);
    if (line.kit) {
      if (!kitItems.has(line.kit)) eligible.push(line.kit);
      kitItems.set(line.kit, [...(kitItems.get(line.kit) ?? []), line.lineId]);
      continue;
    }
    if (!line.giftCard) eligible.push(line.lineId);
  }
  const insideKits = new Set([...kitItems.values()].flat());
  const left = (target: string) => kitItems.has(target)
    ? kitItems.get(target)!.reduce((sum, lineId) => sum + (remaining.get(lineId) ?? 0), 0)
    : remaining.get(target) ?? 0;
  let shippingLeft = Math.max(0, input.shippingMinor - Math.min(input.shippingMinor, Math.max(0, input.platformShippingDiscountMinor)));
  const applied: AppliedAppDiscount[] = [];
  const claimed = new Set<string>();

  for (const result of input.results) {
    for (const discount of result.output.discounts) {
      const code = discount.code?.trim() ? normalizeDiscountCode(discount.code) : null;
      if (code && !submitted.has(code)) continue;
      const discountClass = functionDiscountClass(discount.target.kind);
      const { combinesWith } = discount;
      if (!taken.every((other) => combinesWith[other.discountClass] && other.combinesWith[discountClass])) continue;
      const take = () => taken.push({ discountClass, combinesWith });
      const base = {
        pluginId: result.pluginId,
        appName: result.appName,
        title: discount.title,
        code,
        target: discount.target.kind,
      } as const;
      if (discount.target.kind === "shipping") {
        const amount = discountAmount(discount.value, discount.maxAmountMinor, shippingLeft, input.priceIncrementMinor);
        if (code) claimed.add(code);
        if (amount <= 0) continue;
        shippingLeft -= amount;
        applied.push({ ...base, amountMinor: 0, shippingAmountMinor: amount, lines: [] });
        take();
        continue;
      }
      let targets: string[];
      if (discount.target.kind === "lines") {
        // A line apps saw: a target, or a gift card's line; never an item inside a kit.
        const unknown = discount.target.lineIds.filter((lineId) => !eligible.includes(lineId) && !(remaining.has(lineId) && !insideKits.has(lineId)));
        if (unknown.length > 0) {
          input.apps?.report(result.pluginId, "checkout.discounts", `Discount "${discount.title}" names line ${unknown[0]}, which is not in the cart; it was skipped.`);
          continue;
        }
        targets = [...new Set(discount.target.lineIds)].filter((lineId) => eligible.includes(lineId));
      } else {
        targets = eligible;
      }
      const weights = targets
        .map((lineId) => ({ key: lineId, weightMinor: left(lineId) }))
        .filter((weight) => weight.weightMinor > 0);
      const baseMinor = weights.reduce((total, weight) => total + weight.weightMinor, 0);
      const amount = discountAmount(discount.value, discount.maxAmountMinor, baseMinor, input.priceIncrementMinor);
      if (code) claimed.add(code);
      if (amount <= 0) continue;
      const split = allocateMinorAmount(amount, weights, input.priceIncrementMinor);
      // A kit's share lands on its item lines by what each has left, with the same conserving split.
      const lines = weights.flatMap((weight) => {
        const share = Math.min(split.get(weight.key) ?? 0, weight.weightMinor);
        const items = kitItems.get(weight.key);
        if (!items) return [{ lineId: weight.key, amountMinor: share }];
        const parts = items.map((lineId) => ({ key: lineId, weightMinor: remaining.get(lineId) ?? 0 })).filter((part) => part.weightMinor > 0);
        const onItems = allocateMinorAmount(share, parts, 1);
        return parts.map((part) => ({ lineId: part.key, amountMinor: Math.min(onItems.get(part.key) ?? 0, part.weightMinor) }));
      }).filter((line) => line.amountMinor > 0);
      for (const line of lines) remaining.set(line.lineId, (remaining.get(line.lineId) ?? 0) - line.amountMinor);
      const total = lines.reduce((sum, line) => sum + line.amountMinor, 0);
      if (total <= 0) continue;
      applied.push({ ...base, amountMinor: total, shippingAmountMinor: 0, lines });
      take();
    }
  }
  // An app's write follows its discounts and claims: none applied, nothing is spent; a code's record follows that code's.
  const claims = input.appliedClaims ?? [];
  const appliedApps = new Set([...applied, ...claims].map(({ pluginId }) => pluginId));
  const appliedCodes = new Set([...applied, ...claims].flatMap(({ pluginId, code }) => (code ? [`${pluginId}\u0000${normalizeDiscountCode(code)}`] : [])));
  const goes = (commit: AppObjectCommit) => commit.ofCode ? appliedCodes.has(`${commit.pluginId}\u0000${commit.id}`) : appliedApps.has(commit.pluginId);
  return {
    applied,
    commits: input.results.flatMap((result) => result.commits ?? []).filter(goes),
    claimedCodes: [...claimed],
    merchandiseMinor: applied.reduce((total, discount) => total + discount.amountMinor, 0),
    shippingMinor: applied.reduce((total, discount) => total + discount.shippingAmountMinor, 0),
  };
}

/**
 * The typed codes the apps gave out for store discounts, one app a code (the
 * first in the point's order). The store's discounts are priced again with
 * them, so a claimed code has the discount's own rules, dates and limits; a
 * code the store itself has is never an app's (`quoteStorefrontDiscount`).
 */
export function discountCodeClaims(
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.discounts">>,
  submittedCodes: readonly string[],
): DiscountCodeClaim[] {
  const submitted = new Set(submittedCodes.map(normalizeDiscountCode).filter(Boolean));
  const claims = new Map<string, DiscountCodeClaim>();
  for (const result of results) {
    for (const claim of result.output.claims ?? []) {
      const code = normalizeDiscountCode(claim.code);
      if (submitted.has(code) && !claims.has(code)) claims.set(code, { pluginId: result.pluginId, code, discountId: claim.discountId });
    }
  }
  return [...claims.values()];
}

/** The claims whose store discount took something off. */
export function appliedDiscountClaims(
  claims: readonly DiscountCodeClaim[],
  quote: { applied: { discounts: ReadonlyArray<{ promotionId: string; promotionCode: string | null }> } | null },
): DiscountCodeClaim[] {
  return claims.filter((claim) => quote.applied?.discounts.some((discount) => discount.promotionId === claim.discountId && discount.promotionCode === claim.code));
}

/**
 * The classes the platform's discounts applied in (rule 10): each applied
 * promotion's class, product for quantity bundles, and shipping when any of
 * it came off delivery (free shipping bundled with an item discount).
 */
export function platformDiscountClasses(platform: {
  discount: { applied: { discounts: ReadonlyArray<{ discountClass: FunctionDiscountClass; totalDiscountMinor: number }> } | null };
  bundleLines: ReadonlyArray<unknown>;
  allocation: TaxDiscountAllocationInput | undefined;
}): FunctionDiscountClass[] {
  const classes = new Set<FunctionDiscountClass>();
  for (const discount of platform.discount.applied?.discounts ?? []) {
    if (discount.totalDiscountMinor > 0) classes.add(discount.discountClass);
  }
  if (platform.bundleLines.length > 0) classes.add("product");
  if ((platform.allocation?.shippingMinor ?? 0) > 0) classes.add("shipping");
  return [...classes];
}

/** The platform allocation plus the app discounts, for the tax quote. */
export function combineDiscountAllocations(
  platform: TaxDiscountAllocationInput | undefined,
  apps: readonly AppliedAppDiscount[],
): TaxDiscountAllocationInput | undefined {
  if (apps.length === 0) return platform;
  const lines = new Map<string, number>();
  for (const line of platform?.lines ?? []) lines.set(line.lineId, (lines.get(line.lineId) ?? 0) + line.amountMinor);
  for (const discount of apps) {
    for (const line of discount.lines) lines.set(line.lineId, (lines.get(line.lineId) ?? 0) + line.amountMinor);
  }
  return {
    lines: [...lines].map(([lineId, amountMinor]) => ({ lineId, amountMinor })),
    shippingMinor: (platform?.shippingMinor ?? 0) + apps.reduce((total, discount) => total + discount.shippingAmountMinor, 0),
  };
}

// ── checkout.charges ────────────────────────────────────────────────────────

/**
 * The apps' charges as the order keeps them, apps in the merchant's order:
 * each converted once when it is in the store's currency, rounded half up to
 * the market's increment (a positive one never to nothing), a charge of 0
 * left out. No discount reaches a charge; its tax is the tax quote's.
 */
export function resolveAppCharges(
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.charges">>,
  conversion: StoreAmountConversion,
): AppliedOrderCharge[] {
  const { incrementMinor } = conversion.money;
  return results.flatMap(({ pluginId, output }) => output.charges.flatMap((charge) => {
    // Not an item's price, so the rate alone, as a delivery fee: none of the market's price adjustment.
    const inCart = charge.currency === "store" ? storeAmountMinor(charge.amountMinor, conversion, "fee") : charge.amountMinor;
    const amountMinor = charge.amountMinor === 0 ? 0 : Math.max(incrementMinor, roundToIncrementMinor(inCart, incrementMinor));
    return amountMinor > 0 ? [{ appId: pluginId, key: charge.key, title: charge.title, amountMinor, taxable: charge.taxable }] : [];
  }));
}

// ── checkout.deposit ────────────────────────────────────────────────────────

/**
 * What the apps ask now of an order of `totalMinor`, in its currency: the
 * largest answer, which meets every app's, at most the whole total. Rounded
 * half up to the market's price increment (and, in a currency of three
 * decimals, to ten minor units: card networks and Stripe take no smaller
 * step), never to nothing. Null: no app asks, which is not the same as an app
 * that asks for all of it (`OrderDue.prepaid`).
 */
export function resolveAppDeposit(
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.deposit">>,
  totalMinor: number,
  conversion: StoreAmountConversion,
): number | null {
  const { incrementMinor: priced, decimalPlaces } = conversion.money;
  const incrementMinor = decimalPlaces === 3 && priced % 10 !== 0 ? priced * 10 : priced;
  const asked = results.flatMap(({ output: { deposit } }) => {
    if (!deposit) return [];
    if ("percent" in deposit) return [shareOfMinor(totalMinor, deposit.percent)];
    return [deposit.currency === "store" ? storeAmountMinor(deposit.amountMinor, conversion, "fee") : deposit.amountMinor];
  }).map((minor) => Math.max(incrementMinor, roundToIncrementMinor(minor, incrementMinor)));
  const largest = Math.max(0, ...asked);
  return largest > 0 ? Math.min(largest, totalMinor) : null;
}

/** A share of an amount in whole minor units, half up: the percent in hundredths, so no fraction is ever computed in floating point. */
function shareOfMinor(amountMinor: number, percent: number): number {
  return Number((BigInt(amountMinor) * BigInt(Math.round(percent * 100)) + 5_000n) / 10_000n);
}

// ── checkout.shipping_rates ─────────────────────────────────────────────────


/**
 * Hide, rename, price and reorder the platform's rates, apps in priority
 * order, each app's operations in order. Apps never add a rate (that is the
 * shipping provider port); an operation on a rate that is not offered is
 * skipped and logged. A hidden rate stays hidden. A price sets the rate's own
 * charge (rounded to the price increment); a rate the platform makes free stays free. Local
 * pickup stays pickup, so cash-on-delivery rules are unchanged.
 */
export function applyAppShippingRateOperations(
  rates: readonly CheckoutRateOption[],
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.shipping_rates">>,
  /** The market's price increment an app's price rounds to. */
  incrementMinor: number,
  apps?: Pick<CheckoutAppFunctions, "report">,
): { rates: CheckoutRateOption[]; changed: boolean } {
  let current = rates.map((rate) => ({ ...rate }));
  const known = new Set(rates.map((rate) => rate.rateId));
  const hidden = new Set<string>();
  let changed = false;
  for (const result of results) {
    for (const operation of result.output.operations) {
      const ids = operation.op === "reorder" ? operation.rateIds : [operation.rateId];
      const unknown = ids.find((id) => !known.has(id));
      if (unknown) {
        apps?.report(result.pluginId, "checkout.shipping_rates", `Operation ${operation.op} names rate ${unknown}, which is not offered here; it was skipped.`);
        continue;
      }
      if (operation.op === "hide") {
        if (!hidden.has(operation.rateId)) changed = true;
        hidden.add(operation.rateId);
        continue;
      }
      if (operation.op === "reorder") {
        const order = [...new Set(operation.rateIds)];
        const listed = order.map((id) => current.find((rate) => rate.rateId === id)!).filter(Boolean);
        const rest = current.filter((rate) => !order.includes(rate.rateId));
        const next = [...listed, ...rest];
        if (next.some((rate, position) => rate.rateId !== current[position]?.rateId)) changed = true;
        current = next;
        continue;
      }
      const rate = current.find((candidate) => candidate.rateId === operation.rateId)!;
      if (hidden.has(rate.rateId)) continue;
      if (operation.op === "rename") {
        if (rate.name !== operation.name) changed = true;
        rate.name = operation.name;
      } else {
        const price = roundToIncrementMinor(operation.amountMinor, incrementMinor);
        const shares = rate.shares ?? [{ profileId: DEFAULT_SHIPPING_PROFILE_ID, baseMinor: rate.baseAmountMinor, waived: rate.waived }];
        let next: Array<{ profileId: string; baseMinor: number; waived: boolean }>;
        if (operation.profileId !== undefined) {
          // One profile's share: its free-over waiver still applies after the app's price.
          if (!shares.some((share) => share.profileId === operation.profileId)) {
            apps?.report(result.pluginId, "checkout.shipping_rates", `Operation price names shipping profile ${operation.profileId}, which prices nothing on rate ${rate.rateId} here; it was skipped.`);
            continue;
          }
          next = shares.map((share) => share.profileId === operation.profileId ? { ...share, baseMinor: price } : share);
        } else {
          // The whole rate: free only when the store waived every share; a cart
          // whose lines all ship free (free-delivery profiles) has nothing to price.
          if (shares.length === 0) {
            apps?.report(result.pluginId, "checkout.shipping_rates", `Operation price names rate ${rate.rateId}, whose lines all ship free; it was skipped.`);
            continue;
          }
          next = [{ profileId: shares[0]!.profileId, baseMinor: price, waived: shares.every((share) => share.waived) }];
        }
        const summary = summarizeDeliveryShares(next.map((share) => ({ ...share, weightGrams: 0, subtotalMinor: 0 })));
        if (rate.amountMinor !== summary.chargeMinor || rate.baseAmountMinor !== summary.baseMinor) changed = true;
        rate.shares = next;
        rate.amountMinor = summary.chargeMinor;
        rate.baseAmountMinor = summary.baseMinor;
        rate.waived = summary.waived;
      }
    }
  }
  return { rates: current.filter((rate) => !hidden.has(rate.rateId)), changed };
}

// ── checkout.payment_methods ────────────────────────────────────────────────

export interface CheckoutPaymentMethodOption {
  methodId: string;
  name: string;
}

/** `details.reason` of the refusal when an app hid the chosen payment method. */
export const PAYMENT_METHOD_UNAVAILABLE_REASON = "payment_method_unavailable";

/**
 * Hide, rename and reorder the methods checkout already allows. Apps never
 * add a method or enable one that is not ready: readiness and the merchant's
 * payment policy decide the list, apps only narrow and present it.
 */
export function applyAppPaymentMethodOperations(
  methods: readonly CheckoutPaymentMethodOption[],
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.payment_methods">>,
  apps?: Pick<CheckoutAppFunctions, "report">,
  /**
   * Methods offered only if an app allows them: net terms whose merchant
   * lets apps decide (any app may allow it), and an app's own deferred
   * method (only that app may allow it). An `allow` of any other method is
   * skipped and logged. A hide always wins over an allow.
   */
  gated: ReadonlySet<string> = new Set(),
): { methods: CheckoutPaymentMethodOption[]; changed: boolean } {
  let current = methods.map((method) => ({ ...method }));
  const known = new Set(methods.map((method) => method.methodId));
  const hidden = new Set<string>();
  const allowed = new Set<string>();
  let changed = false;
  for (const result of results) {
    for (const operation of result.output.operations) {
      const ids = operation.op === "reorder" ? operation.methodIds : [operation.methodId];
      const unknown = ids.find((id) => !known.has(id));
      if (unknown) {
        apps?.report(result.pluginId, "checkout.payment_methods", `Operation ${operation.op} names payment method ${unknown}, which is not available here; it was skipped.`);
        continue;
      }
      if (operation.op === "allow") {
        if (!gated.has(operation.methodId)) {
          apps?.report(result.pluginId, "checkout.payment_methods", `Operation allow names payment method ${operation.methodId}, which the merchant does not let apps decide; it was skipped.`);
          continue;
        }
        // An app's own method (pay later on its terms) answers to that app alone.
        const owner = parseQualifiedProviderId(operation.methodId)?.pluginId;
        if (owner && owner !== result.pluginId) {
          apps?.report(result.pluginId, "checkout.payment_methods", `Operation allow names payment method ${operation.methodId}, which only its own app may allow; it was skipped.`);
          continue;
        }
        allowed.add(operation.methodId);
      } else if (operation.op === "hide") {
        if (!hidden.has(operation.methodId)) changed = true;
        hidden.add(operation.methodId);
      } else if (operation.op === "rename") {
        const method = current.find((candidate) => candidate.methodId === operation.methodId)!;
        if (hidden.has(method.methodId)) continue;
        if (method.name !== operation.name) changed = true;
        method.name = operation.name;
      } else {
        const order = [...new Set(operation.methodIds)];
        const listed = order.map((id) => current.find((method) => method.methodId === id)!).filter(Boolean);
        const next = [...listed, ...current.filter((method) => !order.includes(method.methodId))];
        if (next.some((method, position) => method.methodId !== current[position]?.methodId)) changed = true;
        current = next;
      }
    }
  }
  // A gated method no app allowed is not offered.
  for (const methodId of gated) if (known.has(methodId) && !allowed.has(methodId)) hidden.add(methodId);
  if (gated.size > 0) changed = true;
  return { methods: current.filter((method) => !hidden.has(method.methodId)), changed };
}
