import { AGENTS_CHANNEL_ID } from "@scalius/shared/sales-channels";
import type { Database } from "@scalius/database/client";
import type { AppProviders } from "../../integrations/provider-port";
import {
  agentStorefrontContexts,
  agentStorefrontContinuations,
  agentStorefrontOrderGrants,
  checkoutAttempts,
  customers,
  customerSessions,
  orders,
  productVariants,
} from "@scalius/database/schema";
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@scalius/core/errors";
import {
  assertNoCheckoutRuleErrors,
  createAppLinePricer,
  createCartTransformer,
  promotionCartLines,
  DELIVERY_ADDRESS_REQUIRED_REASON,
  DELIVERY_RATE_UNAVAILABLE_REASON,
  NO_CHECKOUT_APP_FUNCTIONS,
  presentCheckoutRateOptions,
  platformDiscountClasses,
  functionStoreCurrency,
  previewStorefrontAppDiscounts,
  priceStorefrontCheckout,
  resolveAppPaymentMethods,
  resolveBundlePromotionInterplay,
  paymentCountryOf,
  presentStorefrontCartValidation,
  presentStorefrontDeliveryPreflight,
  summarizeStorefrontCartFulfilment,
  validateStorefrontCartItems,
  validateStorefrontDeliveryPreflight,
  validateCheckoutAttributes,
  type CheckoutAppFunctions,
  type CalculatedRateOptions,
  type StorefrontCartItemIssue,
} from "@scalius/core/modules/checkout";
import { priceIncrementForCurrency } from "@scalius/core/modules/settings";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { assertDiscountCodesApplied, quoteStorefrontDiscount } from "@scalius/core/modules/promotions";
import { buildStorefrontTaxAllocationLineId } from "@scalius/core/modules/tax";
import { BUILT_IN_PAYMENT_PROVIDERS, getActivePaymentMethods, type PaymentProviders } from "../payments";
import { fromMinor } from "@scalius/shared/money";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { sweepExpiredRows } from "../../utils/sweep-expired-rows";
import { nanoid } from "nanoid";
import { sha256Hex } from "@scalius/shared/hash";
import { STOREFRONT_CONTEXT_UNAVAILABLE_CODE } from "@scalius/shared/storefront-context-checkout";
import {
  addAgentStorefrontCartLine,
  agentContextBillingLocation,
  normalizeAgentStorefrontDeliverySelection,
  normalizeAgentStorefrontDiscountCode,
  parseAgentStorefrontCartJson,
  parseStorefrontContextDiscountCodes,
  removeAgentStorefrontCartLine,
  serializeAgentStorefrontCart,
  setAgentStorefrontCartLineQuantity,
  type AgentStorefrontCartLine,
  type AgentStorefrontDeliverySelection,
} from "./state";
import { billingTaxLocation } from "../orders";

export const AGENT_STOREFRONT_CONTEXT_TTL_SECONDS = 24 * 60 * 60;

type ContextRow = typeof agentStorefrontContexts.$inferSelect;
type ContinuationRow = typeof agentStorefrontContinuations.$inferSelect;

/** A browser's context: the SHA-256 of the token the storefront keeps in the buyer's HttpOnly cookie. */
export interface BrowserStorefrontContextOwner {
  browserTokenHash: string;
}

/** Who owns a context: a buyer agent's grant (its id) or a browser. */
export type StorefrontContextOwner = string | BrowserStorefrontContextOwner;

/** How long a browser's context lives; the storefront starts a new one (and puts the cart back) after. */
export const BROWSER_STOREFRONT_CONTEXT_TTL_SECONDS = 7 * 24 * 60 * 60;

const BROWSER_CONTEXT_TOKEN_PATTERN = /^sbt_[A-Za-z0-9_-]{43}$/;

function storefrontContextOwnerIs(owner: StorefrontContextOwner) {
  return typeof owner === "string"
    ? eq(agentStorefrontContexts.grantId, owner)
    : eq(agentStorefrontContexts.browserTokenHash, owner.browserTokenHash);
}

export function ownsStorefrontContext(
  row: Pick<ContextRow, "grantId" | "browserTokenHash">,
  owner: StorefrontContextOwner,
): boolean {
  return typeof owner === "string"
    ? row.grantId === owner
    : row.browserTokenHash !== null && row.browserTokenHash === owner.browserTokenHash;
}

/** The owner a browser token names; null for anything not shaped as one. */
export async function browserStorefrontContextOwner(token: string | null | undefined): Promise<BrowserStorefrontContextOwner | null> {
  if (!token || !BROWSER_CONTEXT_TOKEN_PATTERN.test(token)) return null;
  return { browserTokenHash: await sha256Hex(token) };
}

function randomBrowserContextToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `sbt_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "")}`;
}

export class AgentStorefrontContextRevisionConflictError extends AppError {
  constructor(contextId: string, expectedRevision: number, currentRevision: number | null) {
    super(
      409,
      "agent_storefront_context_revision_conflict",
      "This storefront context changed. Reload it and retry with the current revision.",
      { contextId, expectedRevision, currentRevision },
    );
    this.name = "AgentStorefrontContextRevisionConflictError";
  }
}

/**
 * The context itself can take no more requests: missing, someone else's,
 * closed or expired. The one code that lets a browser start a new one with
 * its cart; every other refusal is about the request and reaches the buyer.
 */
export class StorefrontContextUnavailableError extends AppError {
  constructor(status: 403 | 404 | 409, message: string) {
    super(status, STOREFRONT_CONTEXT_UNAVAILABLE_CODE, message);
    this.name = "StorefrontContextUnavailableError";
  }
}

export interface AgentStorefrontContextView {
  id: string;
  status: ContextRow["status"];
  revision: number;
  cart: AgentStorefrontCartLine[];
  discountCode: string | null;
  /** The delivery selection; `countryCode` is BD unless another country was set. */
  delivery: Required<AgentStorefrontDeliverySelection> & { countryCode: string };
  customerAuthorized: boolean;
  /** Reading a buyer agent's empty cart: the order it became, if it did. */
  placedOrder?: PlacedContextOrder;
  expiresAt: string;
  lastUsedAt: string;
  createdAt: string;
  updatedAt: string;
}

type CartValidation = Awaited<ReturnType<typeof validateStorefrontCartItems>>;
type DeliveryPreflight = Awaited<ReturnType<typeof validateStorefrontDeliveryPreflight>>;

/** Cart state in integer minor units of the store currency. */
interface AgentStorefrontCartState {
  context: AgentStorefrontContextView;
  valid: boolean;
  issues: CartValidation["issues"];
  items: CartValidation["items"];
  subtotalMinor: number;
  hasFreeDeliveryProduct: boolean;
  /** The buyer's segments that priced the cart (never presented). */
  pricingSegmentIds?: CartValidation["pricingSegmentIds"];
  /** Internal line-pricing authority, stripped by the shared cart presenter. */
  marketContext?: CartValidation["marketContext"];
  delivery?: DeliveryPreflight;
  /** The cart's currency and its rate (MARKETS-DESIGN step 6). */
  money: CartValidation["money"];
  currencyCode: string;
  decimalPlaces: number;
}

/** The decimal cart projection agents read. */
export type AgentStorefrontCartProjection = ReturnType<typeof presentAgentStorefrontCart>;

/**
 * Agent carts are `{variantId, quantity}` and never carry buyer inputs, so a
 * product whose buyer inputs include a required field cannot be bought
 * through one (Wave A §3.2).
 */
export const AGENT_STOREFRONT_NEEDS_CUSTOMIZATION = "needs_customization" as const;

export type AgentStorefrontCartIssue = Omit<StorefrontCartItemIssue, "code" | "action"> & {
  code: StorefrontCartItemIssue["code"] | typeof AGENT_STOREFRONT_NEEDS_CUSTOMIZATION;
  action: StorefrontCartItemIssue["action"];
};

/** Cart issues as agents read them: a missing required buyer input becomes `needs_customization`. */
export function presentAgentStorefrontCartIssues(
  issues: readonly StorefrontCartItemIssue[],
): AgentStorefrontCartIssue[] {
  return issues.map((issue) => {
    if (issue.code !== "properties_required") return issue;
    const name = issue.productName ?? "This product";
    return {
      ...issue,
      code: AGENT_STOREFRONT_NEEDS_CUSTOMIZATION,
      action: "remove",
      message: `${name} asks for details the buyer enters on its product page, so an agent cart cannot hold it. Remove it, or send the buyer to the product page.`,
    };
  });
}

function isDeliveryAddressRequired(error: unknown): boolean {
  return error instanceof ValidationError
    && (error.details as { reason?: unknown } | undefined)?.reason === DELIVERY_ADDRESS_REQUIRED_REASON;
}

function toEpochSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1_000);
}

function expiresFromNow(now: Date, maximumExpiresAt?: Date): Date {
  const desired = new Date(now.getTime() + AGENT_STOREFRONT_CONTEXT_TTL_SECONDS * 1_000);
  if (!maximumExpiresAt || maximumExpiresAt.getTime() >= desired.getTime()) return desired;
  if (toEpochSeconds(maximumExpiresAt) <= toEpochSeconds(now)) {
    throw new ForbiddenError("The storefront agent grant expired.");
  }
  return maximumExpiresAt;
}

function iso(value: Date): string {
  return value.toISOString();
}

function projectContext(
  row: ContextRow,
  customerAuthorized = false,
): AgentStorefrontContextView {
  return {
    id: row.id,
    status: row.status,
    revision: row.revision,
    cart: parseAgentStorefrontCartJson(row.cartJson),
    discountCode: parseStorefrontContextDiscountCodes(row.discountCodesJson)[0] ?? null,
    delivery: {
      // Null in the row is Bangladesh, as before markets.
      countryCode: row.countryCode ?? DELIVERY_HIERARCHY_COUNTRY,
      cityId: row.cityId,
      zoneId: row.zoneId,
      areaId: row.areaId,
      adminArea: row.adminArea,
      postalCode: row.postalCode,
      shippingMethodId: row.shippingMethodId,
    },
    customerAuthorized,
    expiresAt: iso(row.expiresAt),
    lastUsedAt: iso(row.lastUsedAt ?? row.updatedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

async function projectLiveContext(
  db: Database,
  row: ContextRow,
): Promise<AgentStorefrontContextView> {
  const customerAuthorized = row.customerSessionTokenHash
    ? await getLiveContextCustomerId(db, row) !== null
    : false;
  return projectContext(row, customerAuthorized);
}

function assertExpectedRevision(value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new ValidationError("A positive current context revision is required.");
  }
}

export async function loadOwnedContext(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
): Promise<ContextRow> {
  const row = await db.select().from(agentStorefrontContexts)
    .where(eq(agentStorefrontContexts.id, contextId))
    .get();
  if (!row) throw new StorefrontContextUnavailableError(404, "Storefront context not found.");
  if (!ownsStorefrontContext(row, grantId)) throw new StorefrontContextUnavailableError(403, "This connection does not own the storefront context.");
  return row;
}

export async function loadActiveOwnedContext(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  now: Date,
): Promise<ContextRow> {
  const row = await loadOwnedContext(db, grantId, contextId);
  if (row.status !== "active" || row.closedAt !== null) {
    throw new StorefrontContextUnavailableError(409, "This storefront context is closed.");
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    await db.update(agentStorefrontContexts)
      // An ended context keeps no buyer contact.
      .set({ status: "expired", closedAt: now, customerPhone: null, updatedAt: now })
      .where(and(
        eq(agentStorefrontContexts.id, row.id),
        storefrontContextOwnerIs(grantId),
        eq(agentStorefrontContexts.status, "active"),
      ))
      .run();
    throw new StorefrontContextUnavailableError(409, "This storefront context expired. Start a new context.");
  }
  return row;
}

async function throwMutationConflict(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  expectedRevision: number,
  now: Date,
): Promise<never> {
  const current = await loadOwnedContext(db, grantId, contextId);
  if (current.revision !== expectedRevision) {
    throw new AgentStorefrontContextRevisionConflictError(
      contextId,
      expectedRevision,
      current.revision,
    );
  }
  if (current.status !== "active" || current.closedAt !== null) {
    throw new StorefrontContextUnavailableError(409, "This storefront context is closed.");
  }
  if (current.expiresAt.getTime() <= now.getTime()) {
    throw new StorefrontContextUnavailableError(409, "This storefront context expired. Start a new context.");
  }
  throw new ConflictError("The storefront context could not be updated. Reload it and try again.");
}

async function mutateContext(
  db: Database,
  input: {
    grantId: StorefrontContextOwner;
    contextId: string;
    expectedRevision: number;
    now?: Date;
    current?: ContextRow;
    buildUpdate: (current: ContextRow) => Partial<typeof agentStorefrontContexts.$inferInsert>;
  },
): Promise<ContextRow> {
  assertExpectedRevision(input.expectedRevision);
  const now = input.now ?? new Date();
  const current = input.current
    ?? await loadActiveOwnedContext(db, input.grantId, input.contextId, now);
  if (current.revision !== input.expectedRevision) {
    throw new AgentStorefrontContextRevisionConflictError(
      current.id,
      input.expectedRevision,
      current.revision,
    );
  }
  const updated = await db.update(agentStorefrontContexts)
    .set({
      ...input.buildUpdate(current),
      revision: sql`${agentStorefrontContexts.revision} + 1`,
      lastUsedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(agentStorefrontContexts.id, input.contextId),
      storefrontContextOwnerIs(input.grantId),
      eq(agentStorefrontContexts.status, "active"),
      isNull(agentStorefrontContexts.closedAt),
      eq(agentStorefrontContexts.revision, input.expectedRevision),
      gt(agentStorefrontContexts.expiresAt, now),
    ))
    .returning()
    .get();
  if (!updated) {
    return throwMutationConflict(
      db,
      input.grantId,
      input.contextId,
      input.expectedRevision,
      now,
    );
  }
  return updated;
}

export async function createAgentStorefrontContext(
  db: Database,
  grantId: string,
  options: { now?: Date; maximumExpiresAt?: Date } = {},
): Promise<AgentStorefrontContextView> {
  const now = options.now ?? new Date();
  const [row] = await db.insert(agentStorefrontContexts).values({
    id: `asc_${nanoid(20)}`,
    grantId,
    status: "active",
    revision: 1,
    cartJson: "[]",
    expiresAt: expiresFromNow(now, options.maximumExpiresAt),
    lastUsedAt: now,
    createdAt: now,
    updatedAt: now,
  }).returning();
  if (!row) throw new ConflictError("The storefront context could not be created.");
  return projectLiveContext(db, row);
}

export async function getAgentStorefrontContext(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  options: { now?: Date; touch?: boolean } = {},
): Promise<AgentStorefrontContextView> {
  const now = options.now ?? new Date();
  let row = await loadActiveOwnedContext(db, grantId, contextId, now);
  if (options.touch !== false) {
    const touched = await db.update(agentStorefrontContexts)
      .set({ lastUsedAt: now })
      .where(and(
        eq(agentStorefrontContexts.id, contextId),
        storefrontContextOwnerIs(grantId),
        eq(agentStorefrontContexts.status, "active"),
        gt(agentStorefrontContexts.expiresAt, now),
      ))
      .returning()
      .get();
    if (touched) row = touched;
  }
  const [view, placed] = await Promise.all([projectLiveContext(db, row), placedOrderOfEmptied(db, row)]);
  return { ...view, ...placed };
}

export async function closeAgentStorefrontContext(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  expectedRevision: number,
  options: { now?: Date } = {},
): Promise<AgentStorefrontContextView> {
  const now = options.now ?? new Date();
  const row = await mutateContext(db, {
    grantId,
    contextId,
    expectedRevision,
    now,
    // A closed context keeps no buyer contact.
    buildUpdate: () => ({ status: "closed", closedAt: now, customerPhone: null }),
  });
  return projectLiveContext(db, row);
}

/**
 * A browser's new context, owned by the token returned once (the storefront
 * keeps it in an HttpOnly cookie; only its hash is stored).
 */
export async function createBrowserStorefrontContext(
  db: Database,
  options: { now?: Date } = {},
): Promise<{ context: AgentStorefrontContextView; token: string }> {
  // From Date.now(): the clock the commit's expiry guard and the other buyer rows read.
  const now = options.now ?? new Date(Date.now());
  const token = randomBrowserContextToken();
  const [row] = await db.insert(agentStorefrontContexts).values({
    id: `asc_${nanoid(20)}`,
    browserTokenHash: await sha256Hex(token),
    status: "active",
    revision: 1,
    cartJson: "[]",
    expiresAt: new Date(now.getTime() + BROWSER_STOREFRONT_CONTEXT_TTL_SECONDS * 1_000),
    lastUsedAt: now,
    createdAt: now,
    updatedAt: now,
  }).returning();
  if (!row) throw new ConflictError("The storefront context could not be created.");
  return { context: projectContext(row), token };
}

/**
 * Expired storefront contexts, in bounded batches by the scheduled
 * maintenance. A browser's is deleted. A buyer agent's lives until its grant
 * is purged, so it is ended here: expired, with the buyer's phone cleared (an
 * ended context keeps no buyer contact), and it leaves the active range so
 * the next tick does not read it again. Each selection is one range of the
 * (status, expires_at) index.
 */
export async function sweepExpiredStorefrontContexts(
  db: Database,
  now = new Date(),
  options: { limit?: number } = {},
): Promise<{ scanned: number; deleted: number; ended: number; limit: number; hasMore: boolean }> {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
  const browsers = await sweepExpiredRows(db, agentStorefrontContexts, agentStorefrontContexts.id, [
    and(eq(agentStorefrontContexts.status, "active"), lte(agentStorefrontContexts.expiresAt, now), isNull(agentStorefrontContexts.grantId))!,
    and(inArray(agentStorefrontContexts.status, ["closed", "expired", "revoked"]), isNull(agentStorefrontContexts.grantId))!,
  ], limit);
  const staleAgent = and(
    eq(agentStorefrontContexts.status, "active"),
    lte(agentStorefrontContexts.expiresAt, now),
    isNotNull(agentStorefrontContexts.grantId),
  )!;
  const found = await db.select({ id: agentStorefrontContexts.id }).from(agentStorefrontContexts)
    .where(staleAgent)
    .limit(limit + 1);
  const ids = found.slice(0, limit).map((row) => row.id);
  // The predicate is re-checked on the update: a context renewed since the selection stays.
  const ended = ids.length === 0 ? [] : await db.update(agentStorefrontContexts)
    .set({ status: "expired", closedAt: now, customerPhone: null, updatedAt: now })
    .where(and(staleAgent, inJsonArray(agentStorefrontContexts.id, ids)))
    .returning({ id: agentStorefrontContexts.id });
  return {
    scanned: browsers.scanned + ids.length,
    deleted: browsers.deleted,
    ended: ended.length,
    limit,
    hasMore: browsers.hasMore || found.length > limit,
  };
}

/** What a browser puts in its context: the whole cart and checkout state, as the storefront holds it. */
export interface BrowserStorefrontContextState {
  lines: AgentStorefrontCartLine[];
  discountCodes: string[];
  presence: string | null;
  delivery: {
    countryCode: string | null;
    cityId: string | null;
    zoneId: string | null;
    areaId: string | null;
    adminArea: string | null;
    postalCode: string | null;
    shippingMethodId: string | null;
  };
}

function syncText(value: string | null | undefined, max: number): string | null {
  const text = value?.trim();
  return text ? text.slice(0, max) : null;
}

/**
 * Puts the browser's cart and checkout state in its context as one revision.
 * The state replaces the stored one; nothing is written when nothing changed
 * (the revision stays, so a quote taken before still submits). Validation is
 * the checkout's own: validate and quote read this state and say what is wrong.
 */
export async function syncBrowserStorefrontContext(
  db: Database,
  owner: BrowserStorefrontContextOwner,
  contextId: string,
  state: BrowserStorefrontContextState,
  options: { now?: Date } = {},
): Promise<AgentStorefrontContextView> {
  const now = options.now ?? new Date();
  const current = await loadActiveOwnedContext(db, owner, contextId, now);
  const country = syncText(state.delivery.countryCode, 2)?.toUpperCase() ?? null;
  const next = {
    cartJson: serializeAgentStorefrontCart(state.lines),
    discountCodesJson: JSON.stringify(state.discountCodes.map((code) => code.trim()).filter(Boolean)),
    presence: state.presence,
    countryCode: country === DELIVERY_HIERARCHY_COUNTRY ? null : country,
    cityId: syncText(state.delivery.cityId, 180),
    zoneId: syncText(state.delivery.zoneId, 180),
    areaId: syncText(state.delivery.areaId, 180),
    adminArea: syncText(state.delivery.adminArea, 120),
    postalCode: syncText(state.delivery.postalCode, 20),
    shippingMethodId: syncText(state.delivery.shippingMethodId, 180),
  } satisfies Partial<ContextRow>;
  const unchanged = (Object.keys(next) as Array<keyof typeof next>).every((key) => current[key] === next[key]);
  if (unchanged) return projectContext(current);
  const row = await mutateContext(db, {
    grantId: owner,
    contextId,
    expectedRevision: current.revision,
    now,
    current,
    buildUpdate: () => next,
  });
  return projectContext(row);
}

/** One buyer line of a context's cart, as checkout reads it (the product resolved for an agent's line). */
export interface StorefrontContextCheckoutLine {
  cartKey: string | null;
  productId: string;
  variantId: string;
  quantity: number;
  price?: number;
  productName: string | null;
  variantLabel: string | null;
  properties?: AgentStorefrontCartLine["properties"];
  purchaseOptions?: string[];
}

/** A live context's checkout state: its cart, codes, presence and delivery selection. */
export interface StorefrontContextCheckoutState {
  row: ContextRow;
  owner: "agent" | "browser";
  items: StorefrontContextCheckoutLine[];
  discountCodes: string[];
  presence: string | null;
  shippingCountryCode: string | null;
  city: string | null;
  zone: string | null;
  area: string | null;
  shippingAdminArea: string | null;
  shippingPostalCode: string | null;
  shippingMethodId: string | null;
}

export async function readStorefrontContextCheckoutState(
  db: Database,
  owner: StorefrontContextOwner,
  contextId: string,
  options: { now?: Date } = {},
): Promise<StorefrontContextCheckoutState> {
  const row = await loadActiveOwnedContext(db, owner, contextId, options.now ?? new Date());
  return storefrontContextCheckoutState(db, row);
}

/** The checkout state of a context row already read and checked. */
export async function storefrontContextCheckoutState(db: Database, row: ContextRow): Promise<StorefrontContextCheckoutState> {
  const lines = parseAgentStorefrontCartJson(row.cartJson);
  const unresolved = lines.filter((line) => !line.productId);
  const resolved = unresolved.length > 0 ? await resolveProductIdsForCart(db, unresolved) : [];
  const productByVariant = new Map(resolved.map((line) => [line.variantId, line.productId]));
  return {
    row,
    owner: row.browserTokenHash ? "browser" : "agent",
    items: lines.map((line) => ({
      cartKey: line.cartKey ?? null,
      productId: line.productId ?? productByVariant.get(line.variantId) ?? `unavailable:${line.variantId}`,
      variantId: line.variantId,
      quantity: line.quantity,
      ...(line.price !== undefined ? { price: line.price } : {}),
      productName: line.productName ?? null,
      variantLabel: line.variantLabel ?? null,
      ...(line.properties?.length ? { properties: line.properties } : {}),
      ...(line.purchaseOptions?.length ? { purchaseOptions: line.purchaseOptions } : {}),
    })),
    discountCodes: parseStorefrontContextDiscountCodes(row.discountCodesJson),
    presence: row.presence,
    shippingCountryCode: row.countryCode,
    city: row.cityId,
    zone: row.zoneId,
    area: row.areaId,
    shippingAdminArea: row.adminArea,
    shippingPostalCode: row.postalCode,
    shippingMethodId: row.shippingMethodId,
  };
}

/** The order a context's cart became, as its own buyer agent may know it (the facts its receipt gives). */
interface PlacedContextOrder {
  orderId: string;
  orderNumber: number | null;
  status: string;
  paymentStatus: string;
  totalAmountMinor: number;
  currencyCode: string;
}

/**
 * The cart a buyer agent names was ordered already: by a call whose answer it
 * never got, or by the same call before. It carries the order, so nobody
 * fills the cart again for it.
 */
export class StorefrontCartAlreadyOrderedError extends AppError {
  constructor(order: PlacedContextOrder) {
    super(
      409,
      "cart_already_ordered",
      `Nothing was ordered now: this cart was ordered already (${order.orderId}).`,
      { currentOrder: order },
    );
    this.name = "StorefrontCartAlreadyOrderedError";
  }
}

/**
 * The newest order a context itself placed, while its grant lasts (what opens
 * its receipt too), so no other buyer's order is ever named, and the revision
 * the context moved to with it. A browser's context has no order grant: its own
 * checkout page keeps the order.
 */
async function placedOrderOf(db: Database, contextId: string): Promise<{ order: PlacedContextOrder; revision: number | null } | null> {
  const placed = await db.select({
    orderId: orders.id,
    orderNumber: orders.orderNumber,
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    totalAmountMinor: orders.totalAmountMinor,
    currencyCode: orders.currencyCode,
    answer: checkoutAttempts.responsePayload,
  }).from(agentStorefrontOrderGrants)
    .innerJoin(orders, eq(orders.id, agentStorefrontOrderGrants.orderId))
    .leftJoin(checkoutAttempts, eq(checkoutAttempts.orderId, orders.id))
    .where(and(
      eq(agentStorefrontOrderGrants.contextId, contextId),
      eq(agentStorefrontOrderGrants.authorityKind, "created"),
      gt(agentStorefrontOrderGrants.expiresAt, new Date()),
      isNull(orders.deletedAt),
    ))
    .orderBy(desc(agentStorefrontOrderGrants.createdAt), desc(orders.orderNumber))
    .limit(1)
    .get();
  if (!placed) return null;
  const { answer, ...order } = placed;
  return { order, revision: contextRevisionOf(answer) };
}

/** What a read of a buyer agent's empty cart adds: the order it became, so nobody fills it again. */
async function placedOrderOfEmptied(db: Database, row: ContextRow): Promise<{ placedOrder?: PlacedContextOrder }> {
  if (row.browserTokenHash || parseAgentStorefrontCartJson(row.cartJson).length > 0) return {};
  const placed = await placedOrderOf(db, row.id);
  return placed ? { placedOrder: placed.order } : {};
}

/**
 * Refuses a checkout of a cart that is ordered already: it is empty since the
 * order, or the caller names a revision from before it (`placedOrderOf`).
 */
export async function assertContextCartNotOrdered(
  db: Database,
  state: StorefrontContextCheckoutState,
  expectedRevision: number | undefined,
): Promise<void> {
  const empty = state.items.length === 0;
  if (state.owner !== "agent" || (!empty && (expectedRevision === undefined || expectedRevision >= state.row.revision))) return;
  const placed = await placedOrderOf(db, state.row.id);
  if (!placed) return;
  // The order's commit moved the context to this revision: an earlier one names the cart that was ordered.
  if (!empty && !(expectedRevision! < (placed.revision ?? 0))) return;
  throw new StorefrontCartAlreadyOrderedError(placed.order);
}

function contextRevisionOf(answer: string | null): number | null {
  try {
    const revision = (JSON.parse(answer ?? "null") as { contextRevision?: unknown } | null)?.contextRevision;
    return typeof revision === "number" ? revision : null;
  } catch {
    return null;
  }
}

type CartMutation =
  | { kind: "add"; variantId: string; quantity: number }
  | { kind: "set"; variantId: string; quantity: number }
  | { kind: "remove"; variantId: string }
  | { kind: "clear" };

export async function mutateAgentStorefrontCart(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  expectedRevision: number,
  mutation: CartMutation,
  options: { now?: Date } = {},
): Promise<AgentStorefrontCartProjection> {
  assertExpectedRevision(expectedRevision);
  const now = options.now ?? new Date();
  const current = await loadActiveOwnedContext(db, grantId, contextId, now);
  if (current.revision !== expectedRevision) {
    throw new AgentStorefrontContextRevisionConflictError(contextId, expectedRevision, current.revision);
  }
  const currentLines = parseAgentStorefrontCartJson(current.cartJson);
  const nextLines = mutation.kind === "add"
    ? addAgentStorefrontCartLine(currentLines, mutation)
    : mutation.kind === "set"
      ? setAgentStorefrontCartLineQuantity(currentLines, mutation.variantId, mutation.quantity)
      : mutation.kind === "remove"
        ? removeAgentStorefrontCartLine(currentLines, mutation.variantId)
        : [];
  if (mutation.kind === "add" || mutation.kind === "set") {
    const proposedIdentity = await resolveProductIdsForCart(db, nextLines);
    const currency = await readStoreCurrency(db);
    const proposedValidation = await validateStorefrontCartItems(db, proposedIdentity, {
      currencyCode: currency.code,
      priceIncrementMinor: currency.priceIncrementMinor,
      market: agentCartMarket(db, current),
      salesChannelId: AGENTS_CHANNEL_ID,
    });
    if (!proposedValidation.valid) {
      throw new ValidationError("The proposed storefront cart is not currently valid.", {
        itemIssues: presentAgentStorefrontCartIssues(proposedValidation.issues),
      });
    }
  }
  const row = await mutateContext(db, {
    grantId,
    contextId,
    expectedRevision,
    now,
    current,
    buildUpdate: () => ({
      cartJson: serializeAgentStorefrontCart(nextLines),
      // A cart edit always invalidates previously accepted discount state,
      // and the phone given with the code goes with it.
      discountCodesJson: "[]",
      customerPhone: null,
    }),
  });
  return rehydrateAgentStorefrontCart(db, row);
}

export async function setAgentStorefrontDiscount(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  expectedRevision: number,
  code: string | null,
  options: { now?: Date; apps?: CheckoutAppFunctions } = {},
): Promise<AgentStorefrontCartProjection> {
  assertExpectedRevision(expectedRevision);
  const now = options.now ?? new Date();
  const normalizedCode = code === null ? null : normalizeAgentStorefrontDiscountCode(code);
  const current = await loadActiveOwnedContext(db, grantId, contextId, now);
  if (current.revision !== expectedRevision) {
    throw new AgentStorefrontContextRevisionConflictError(contextId, expectedRevision, current.revision);
  }
  if (normalizedCode) {
    await assertAgentStorefrontDiscountValid(
      db,
      current,
      normalizedCode,
      undefined,
      options.apps,
    );
  }
  const row = await mutateContext(db, {
    grantId,
    contextId,
    expectedRevision,
    now,
    current,
    buildUpdate: () => ({
      discountCodesJson: JSON.stringify(normalizedCode ? [normalizedCode] : []),
      customerPhone: null,
    }),
  });
  return rehydrateAgentStorefrontCart(db, row);
}

export async function setAgentStorefrontDelivery(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  expectedRevision: number,
  delivery: AgentStorefrontDeliverySelection,
  options: { now?: Date } = {},
): Promise<AgentStorefrontCartProjection> {
  assertExpectedRevision(expectedRevision);
  const now = options.now ?? new Date();
  const normalized = normalizeAgentStorefrontDeliverySelection(delivery);
  const current = await loadActiveOwnedContext(db, grantId, contextId, now);
  if (current.revision !== expectedRevision) {
    throw new AgentStorefrontContextRevisionConflictError(contextId, expectedRevision, current.revision);
  }
  const cart = await loadAgentStorefrontCart(db, current);
  if (!cart.valid) {
    throw new ValidationError("Some items in the storefront cart need attention.", {
      itemIssues: presentAgentStorefrontCartIssues(cart.issues),
    });
  }
  // A pickup rate is checked without an address; a delivery rate must be a
  // rate of the destination's shipping zone (in Bangladesh it still needs
  // its city and thana; the preflight refuses it otherwise).
  if (normalized.shippingMethodId || (normalized.cityId && normalized.zoneId)) {
    await validateStorefrontDeliveryPreflight(db, {
      shippingCountryCode: normalized.countryCode,
      city: normalized.cityId,
      zone: normalized.zoneId,
      area: normalized.areaId,
      shippingAdminArea: normalized.adminArea,
      shippingPostalCode: normalized.postalCode,
      shippingMethodId: normalized.shippingMethodId,
    }, cart);
  }
  const row = await mutateContext(db, {
    grantId,
    contextId,
    expectedRevision,
    now,
    current,
    buildUpdate: () => ({
      countryCode: normalized.countryCode,
      cityId: normalized.cityId,
      zoneId: normalized.zoneId,
      areaId: normalized.areaId,
      adminArea: normalized.adminArea,
      postalCode: normalized.postalCode,
      shippingMethodId: normalized.shippingMethodId,
    }),
  });
  return rehydrateAgentStorefrontCart(db, row);
}

async function resolveProductIdsForCart(
  db: Database,
  lines: readonly AgentStorefrontCartLine[],
): Promise<Array<{ variantId: string; productId: string; quantity: number }>> {
  if (lines.length === 0) return [];
  const idsJson = JSON.stringify(lines.map((line) => line.variantId));
  const rows = await db.select({
    variantId: productVariants.id,
    productId: productVariants.productId,
  }).from(productVariants)
    .where(sql`${productVariants.id} IN (
      SELECT CAST(value AS TEXT) FROM json_each(${idsJson})
    )`);
  const productsByVariant = new Map(rows.map((row) => [row.variantId, row.productId]));
  return lines.map((line) => ({
    variantId: line.variantId,
    productId: productsByVariant.get(line.variantId) ?? `unavailable:${line.variantId}`,
    quantity: line.quantity,
  }));
}

/**
 * The market an agent cart prices in: the order's market, as agent checkout
 * prices it (MARKETS-DESIGN D5): the context's country ships a physical cart
 * and bills one with nothing physical. The signed-in buyer (segment price
 * lists) is read only when a segment list applies.
 */
function agentCartMarket(db: Database, row: ContextRow) {
  let customer: Promise<string | null> | null = null;
  return {
    placing: true,
    shippingCountryCode: row.countryCode,
    shippingMethodId: row.shippingMethodId,
    billingCountryCode: row.countryCode,
    customerId: {
      then<TResult1 = string | null, TResult2 = never>(
        onFulfilled?: ((value: string | null) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): PromiseLike<TResult1 | TResult2> {
        customer ??= getLiveContextCustomerId(db, row);
        return customer.then(onFulfilled, onRejected);
      },
    },
  };
}

async function loadAgentStorefrontCart(
  db: Database,
  row: ContextRow,
  /** The apps' checkout functions: their line prices price the cart as submit will. */
  apps?: CheckoutAppFunctions,
  rateOptions?: { shippingRateToken?: string | null; cod?: boolean; calculatedRates?: CalculatedRateOptions; attributes?: Record<string, string> },
): Promise<AgentStorefrontCartState> {
  const cart = parseAgentStorefrontCartJson(row.cartJson);
  const identityLines = await resolveProductIdsForCart(db, cart);
  const currency = await readStoreCurrency(db);
  const market = agentCartMarket(db, row);
  const appContext = {
    attributes: rateOptions?.attributes,
    channel: "agent" as const,
    customerId: market.customerId,
    destination: row.countryCode ? { country: row.countryCode, city: null, zone: null } : null,
    discountCodes: parseStorefrontContextDiscountCodes(row.discountCodesJson),
  };
  const validation = await validateStorefrontCartItems(db, identityLines, {
    currencyCode: currency.code,
    priceIncrementMinor: currency.priceIncrementMinor,
    market,
    // A buyer agent sells what the AI agents channel publishes (MARKETS-DESIGN D6).
    salesChannelId: AGENTS_CHANNEL_ID,
    linePricer: createAppLinePricer(db, apps, appContext),
    // The quote sees the lines submit orders (`cart.transform`).
    transformer: createCartTransformer(db, apps, appContext),
  });

  // Same rule as storefront checkout: a physical line needs one method (a
  // pickup rate needs no address); a cart with nothing physical needs none.
  let delivery: DeliveryPreflight | undefined;
  const requiresDeliveryMethod = summarizeStorefrontCartFulfilment(validation, null).requiresDeliveryMethod;
  if (
    validation.valid
    && validation.items.length > 0
    && (!requiresDeliveryMethod || row.shippingMethodId)
  ) {
    try {
      delivery = await validateStorefrontDeliveryPreflight(db, {
        shippingCountryCode: row.countryCode,
        city: row.cityId,
        zone: row.zoneId,
        area: row.areaId,
        shippingAdminArea: row.adminArea,
        shippingPostalCode: row.postalCode,
        shippingMethodId: row.shippingMethodId,
        shippingRateToken: rateOptions?.shippingRateToken,
        cod: rateOptions?.cod,
      }, validation, rateOptions?.calculatedRates);
    } catch (error) {
      // A delivery rate saved while the cart had nothing physical: the cart
      // now needs its address; checkout asks for it.
      const unquotedRate = !rateOptions && error instanceof ValidationError
        && (error.details as { reason?: unknown } | undefined)?.reason === DELIVERY_RATE_UNAVAILABLE_REASON;
      if (!isDeliveryAddressRequired(error) && !unquotedRate) throw error;
    }
  }

  return {
    context: await projectLiveContext(db, row),
    valid: validation.valid,
    issues: validation.issues,
    items: validation.items,
    subtotalMinor: validation.subtotalMinor,
    hasFreeDeliveryProduct: validation.hasFreeDeliveryProduct,
    // The buyer's segments that priced the cart: what apps see as `customer.segmentIds`.
    ...(validation.pricingSegmentIds ? { pricingSegmentIds: validation.pricingSegmentIds } : {}),
    ...(delivery ? { delivery } : {}),
    // The cart's currency: its market's (MARKETS-DESIGN step 6).
    marketContext: validation.marketContext,
    money: validation.money,
    currencyCode: validation.money.currencyCode,
    decimalPlaces: validation.money.decimalPlaces,
  };
}

function presentAgentStorefrontCart(state: AgentStorefrontCartState) {
  const { context, delivery, currencyCode: _currencyCode, decimalPlaces, ...cart } = state;
  return {
    context,
    ...presentStorefrontCartValidation(cart, decimalPlaces, delivery?.fulfilment),
    issues: presentAgentStorefrontCartIssues(cart.issues),
    ...(delivery ? { delivery: presentStorefrontDeliveryPreflight(delivery, decimalPlaces) } : {}),
  };
}

async function rehydrateAgentStorefrontCart(
  db: Database,
  row: ContextRow,
): Promise<AgentStorefrontCartProjection> {
  return presentAgentStorefrontCart(await loadAgentStorefrontCart(db, row));
}

async function getLiveContextCustomerId(db: Database, row: ContextRow): Promise<string | null> {
  if (!row.customerSessionTokenHash) return null;
  const now = new Date();
  const session = await db.select({ customerId: customerSessions.customerId })
    .from(customerSessions)
    .where(and(
      eq(customerSessions.tokenHash, row.customerSessionTokenHash),
      isNull(customerSessions.revokedAt),
      gt(customerSessions.expiresAt, toEpochSeconds(now)),
    ))
    .get();
  return session?.customerId ?? null;
}

/**
 * The one storefront discount path; throws the buyer-facing reason when the
 * code fails. A code only an app answers to (checkout functions, channel
 * "agent") is not "not found": the apps' discount preview claims it, as the
 * storefront's cart check does. The checkout quote prices it.
 */
async function quoteAgentStorefrontDiscount(
  db: Database,
  row: ContextRow,
  projection: AgentStorefrontCartState,
  code: string | null,
  apps: CheckoutAppFunctions = NO_CHECKOUT_APP_FUNCTIONS,
) {
  // The lines as checkout's promotions read them (a kit's lines as the kit).
  const lines = promotionCartLines(projection.items);
  const shippingMinor = projection.delivery?.shippingMinor ?? 0;
  // Only a context bound to a live customer session counts as signed in.
  const signedInCustomerId = await getLiveContextCustomerId(db, row);
  const quote = await quoteStorefrontDiscount(db, {
    codes: code ? [code] : [],
    customerId: signedInCustomerId,
    segmentCustomerId: signedInCustomerId,
    // The cart's currency (its market's); a promotion's shop amounts convert at its rate.
    cart: {
      currencyCode: projection.money.currencyCode,
      priceIncrementMinor: projection.money.incrementMinor,
      lines,
      shippingAmountMinor: shippingMinor,
      ...(projection.money.currencyCode !== projection.money.shopCurrencyCode ? { money: projection.money } : {}),
    },
  });
  const unknownCode = quote.rejectedCodes.some((rejection) => rejection.reason === "not_found");
  if (!code || !unknownCode || !apps.points.has("checkout.discounts")) {
    assertDiscountCodesApplied(quote);
    return quote;
  }
  const interplay = resolveBundlePromotionInterplay(
    projection.items.map((item, position) => ({
      lineId: lines[position]!.id,
      unitPriceMinor: item.unitPriceMinor,
      quantity: item.quantity,
      bundleDiscountMinor: item.bundleDiscountMinor ?? 0,
    })),
    quote,
  );
  const preview = await previewStorefrontAppDiscounts(db, {
    apps,
    marketContext: projection.marketContext,
    currency: {
      code: projection.money.currencyCode,
      decimalPlaces: projection.money.decimalPlaces,
      priceIncrementMinor: projection.money.incrementMinor,
    },
    storeCurrency: functionStoreCurrency(projection.money),
    lines: lines.map((line, position) => ({
      lineId: line.id,
      productId: line.productId,
      variantId: line.variantId,
      unitPriceMinor: line.unitPriceMinor,
      quantity: line.quantity,
      ...(line.giftCard ? { giftCard: true } : {}),
      // A store kit's item lines are one line to apps.
      bundle: projection.items[position]?.bundle ?? null,
    })),
    platformAllocation: interplay.allocation,
    platformClasses: platformDiscountClasses(interplay),
    shippingMinor,
    discountCodes: [code],
    channel: "agent",
  });
  const claimed = new Set(preview?.claimedCodes ?? []);
  const checked = {
    ...quote,
    rejectedCodes: quote.rejectedCodes.filter((rejection) =>
      !(rejection.reason === "not_found" && claimed.has(rejection.code.trim().toUpperCase()))),
  };
  assertDiscountCodesApplied(checked);
  return checked;
}

async function assertAgentStorefrontDiscountValid(
  db: Database,
  row: ContextRow,
  normalizedCode: string,
  currentCart?: AgentStorefrontCartState,
  apps?: CheckoutAppFunctions,
): Promise<void> {
  const projection = currentCart ?? await loadAgentStorefrontCart(db, row);
  if (!projection.valid || projection.items.length === 0) {
    throw new ValidationError("Add valid available items before applying a discount.", {
      itemIssues: presentAgentStorefrontCartIssues(projection.issues),
    });
  }
  await quoteAgentStorefrontDiscount(db, row, projection, normalizedCode, apps);
}

export async function getAgentStorefrontCart(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  options: { now?: Date } = {},
): Promise<AgentStorefrontCartProjection> {
  const row = await loadActiveOwnedContext(db, grantId, contextId, options.now ?? new Date());
  const [cart, placed] = await Promise.all([rehydrateAgentStorefrontCart(db, row), placedOrderOfEmptied(db, row)]);
  return { ...cart, context: { ...cart.context, ...placed } };
}

/** The currency a context's cart is priced in (its market's): the currency the order it places will carry. */
export async function getAgentStorefrontCartCurrency(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  options: { now?: Date } = {},
): Promise<string> {
  const row = await loadActiveOwnedContext(db, grantId, contextId, options.now ?? new Date());
  return (await loadAgentStorefrontCart(db, row)).currencyCode;
}

/**
 * What a checkout approval shows of a shopping session: its lines (product,
 * option, quantity) and the cart subtotal in the cart's currency, read when
 * the page is shown. Null when the session is gone or no longer active.
 */
export async function readAgentStorefrontCartForApproval(
  db: Database,
  contextId: string,
  options: { now?: Date } = {},
): Promise<{ lines: Array<{ productName: string; variantLabel: string | null; quantity: number }>; subtotalMinor: number; currencyCode: string } | null> {
  const row = await db.select().from(agentStorefrontContexts).where(eq(agentStorefrontContexts.id, contextId)).get();
  if (!row || row.status !== "active" || row.expiresAt.getTime() <= (options.now ?? new Date()).getTime()) return null;
  const cart = await loadAgentStorefrontCart(db, row);
  return {
    lines: cart.items.map((item) => ({ productName: item.productName, variantLabel: item.variantLabel, quantity: item.quantity })),
    subtotalMinor: cart.subtotalMinor,
    currencyCode: cart.currencyCode,
  };
}

const SECRET_KEY_PATTERN = /(?:otp|token|proof|secret|client.?secret|session.?key|redirect.?url|receipt|cs_tok|chk_|cst_)/iu;
const SECRET_VALUE_PATTERN = /(?:\bcs_tok\b|\bchk_[A-Za-z0-9_-]+|\bcst_[A-Za-z0-9_-]+|client.?secret|receipt.?proof|session.?key|one.?time.?code)/iu;

export function parseSafeAgentStorefrontContinuationResult(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key)) continue;
    if (
      typeof entry === "string"
      || typeof entry === "number"
      || typeof entry === "boolean"
      || entry === null
    ) {
      if (typeof entry === "string" && SECRET_VALUE_PATTERN.test(entry)) continue;
      result[key] = entry;
    }
  }
  return result;
}

export async function getAgentStorefrontContinuationStatus(
  db: Database,
  grantId: StorefrontContextOwner,
  contextId: string,
  continuationId: string,
  options: { now?: Date } = {},
): Promise<{
  id: string;
  kind: ContinuationRow["kind"];
  status: ContinuationRow["status"];
  expiresAt: string;
  result: Record<string, unknown> | null;
  message: string;
}> {
  const now = options.now ?? new Date();
  await loadActiveOwnedContext(db, grantId, contextId, now);
  let row = await db.select().from(agentStorefrontContinuations)
    .where(and(
      eq(agentStorefrontContinuations.id, continuationId),
      eq(agentStorefrontContinuations.contextId, contextId),
    ))
    .get();
  if (!row) throw new NotFoundError("Storefront continuation not found.");
  if (row.status === "pending" && row.expiresAt.getTime() <= now.getTime()) {
    const expired = await db.update(agentStorefrontContinuations)
      .set({ status: "expired", bootstrapCodeHash: null, completedAt: now, updatedAt: now })
      .where(and(
        eq(agentStorefrontContinuations.id, row.id),
        eq(agentStorefrontContinuations.contextId, contextId),
        eq(agentStorefrontContinuations.status, "pending"),
      ))
      .returning()
      .get();
    if (expired) row = expired;
  }
  const message = row.status === "pending"
    ? "Complete this step in the secure storefront tab."
    : row.status === "complete"
      ? "The secure storefront step is complete."
      : row.status === "expired"
        ? "This secure storefront step expired. Start it again."
        : "The secure storefront step failed. Start it again.";
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    result: parseSafeAgentStorefrontContinuationResult(row.safeResultJson),
    message,
  };
}
