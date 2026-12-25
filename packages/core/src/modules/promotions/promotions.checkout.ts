import { allocateCappedMinor, allocateProportionalMinor } from "@scalius/shared/money-allocation";
import { normalizeDiscountCode } from "@scalius/shared/discount-code";
import type { Database } from "@scalius/database/client";
import {
    collections,
    productVariants,
    products,
    promotionCodes,
    promotionConditions,
    promotionCustomerSegments,
    promotionEffects,
    promotions,
} from "@scalius/database/schema";
import { ValidationError } from "@scalius/core/errors";
import { formatMoney, getDecimalPlaces } from "@scalius/shared/currency";
import { discountedPriceMinor, fromMinor } from "@scalius/shared/money";
import { and, asc, eq, inArray, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";

import { collectionMembershipForConfig } from "../collections";
import { publicProductBaseConditions, publicProductHasCustomerOptions } from "../products";
import type { TaxDiscountAllocationInput } from "../tax";
import {
    discountClassOf,
    discountsCombine,
    evaluatePromotionCandidates,
    hasScope,
    lineInScope,
    promotionCandidateSchema,
    type PromotionCandidate,
    type PromotionRejectionReason,
    type PromotionScope,
    MAX_ACTIVE_AUTOMATIC_PROMOTIONS,
} from "./promotions.evaluator";
import { matchCustomerSegments } from "../customers";
import { customerRedemptionsQuery, promotionCandidateRecord, promotionUsageOf, promotionUsageQuery } from "./promotions.service";
import type { AppliedPromotion, PromotionCheckoutSnapshot, StorefrontDiscountCart } from "./checkout-snapshot";
import { deps } from "../../cache-deps";
import type { DiscountCodeClaim } from "@scalius/shared/checkout-app-facts";
import { isForeignPresentment, type PresentmentMoney } from "@scalius/shared/presentment";
import { storeAmountMinor } from "@scalius/shared/market-pricing";
import { isBatchGuardError, isDatabaseError } from "@scalius/database/client";

/**
 * A cached read that shows automatic promotions is valid only until the next
 * scheduled start or end of one (no row changes at that instant, so no key
 * advances). Only while a dependency scope records, and as one more
 * statement of the candidates' batch, never a read of its own.
 */
function nextAutomaticPromotionTransitionStatement(db: Database, nowEpochSeconds: number) {
    return db.select({
        nextStart: sql<number | null>`MIN(CASE WHEN ${promotions.startsAt} > ${nowEpochSeconds} THEN CAST(${promotions.startsAt} AS INTEGER) END)`,
        nextEnd: sql<number | null>`MIN(CASE WHEN ${promotions.endsAt} > ${nowEpochSeconds} THEN CAST(${promotions.endsAt} AS INTEGER) END)`,
    }).from(promotions).where(and(
        eq(promotions.method, "automatic"),
        eq(promotions.status, "active"),
        isNull(promotions.deletedAt),
    ));
}

function declareNextAutomaticPromotionTransition(
    rows: ReadonlyArray<{ nextStart: number | null; nextEnd: number | null }> | undefined,
): void {
    const row = rows?.[0];
    const next = [row?.nextStart, row?.nextEnd]
        .map((value) => (value === null || value === undefined ? null : Number(value)))
        .filter((value): value is number => value !== null && Number.isFinite(value));
    if (next.length > 0) deps.validUntil(Math.min(...next) * 1_000);
}

/** A cart line with the active collections holding its product. */
type ScopedLine = StorefrontDiscountCart["lines"][number] & { collectionIds: string[] };

/** A product that completes a Buy X get Y offer, addable in one tap when it has one SKU. */
export interface DiscountOfferProduct {
    id: string;
    slug: string;
    name: string;
    /** The only SKU of a simple product; null when the buyer must pick options. */
    variantId: string | null;
    /** That SKU's catalog price (major units), when `variantId` is set. */
    price: number | null;
}

/** A Buy X get Y the buyer can complete by adding items. */
export interface StorefrontDiscountOffer {
    promotionId: string;
    title: string;
    code: string | null;
    /** "get": add these items to get them discounted; "buy": add these to qualify. */
    kind: "get" | "buy";
    /** Percentage off the items to get; 10000 means free. */
    basisPoints: number;
    /** Units to add (items to get, or items still to buy). */
    quantity: number;
    /** Amount still to spend when the rule is an amount (buy offers only). */
    shortfallMinor: number | null;
    products: DiscountOfferProduct[];
}

export type DiscountCodeRejectionReason =
    | "not_found"
    /** The signed-in customer, or the order's own at placing, used it as often as it allows. */
    | "already_used"
    | "minimum_subtotal"
    | "minimum_quantity"
    | "get_items"
    | "buy_items"
    | "not_combinable"
    | "lower_savings"
    /** A delivery discount waiting for the buyer's address (kept, not refused). */
    | "needs_delivery"
    /** Another delivery discount already applies; only one per order. */
    | "delivery_discount_applied"
    | "unavailable";

/** A typed code that does not apply right now, and what the buyer can do about it. */
export interface RejectedDiscountCode {
    code: string;
    reason: DiscountCodeRejectionReason;
    /** Buyer-facing English sentence; storefronts may localize from the fields below. */
    message: string;
    shortfallMinor?: number;
    shortfallQuantity?: number;
    /** The applied discount this code cannot be combined with. */
    conflictsWith?: string;
    offer?: StorefrontDiscountOffer;
    /** The code applies, but the order's quantity-bundle saving is bigger, so the bundle is used. */
    bundleSavesMore?: true;
}

/**
 * One line per applied discount, split the way the buyer sees it: the part
 * off the items is a discount line, the part off delivery shows on the
 * delivery line ("Free" with the fee struck through).
 */
export interface AppliedDiscountLine {
    promotionId: string;
    title: string;
    code: string | null;
    /** Off the items. */
    amountMinor: number;
    /** Off delivery. */
    shippingAmountMinor: number;
    /** A code only: the automatic discount it replaced because it saves more and they can't be combined. */
    replaces?: string;
    /**
     * A guest's code only: how often one customer may use it. Placing the
     * order decides; a quote that did would tell anyone which phone numbers
     * have ordered.
     */
    perCustomerLimit?: number;
}

export interface StorefrontDiscountQuote {
    applied: AppliedPromotion | null;
    snapshot: PromotionCheckoutSnapshot | null;
    /** Exact per-line/shipping allocation for the tax quote. */
    taxAllocation: TaxDiscountAllocationInput | undefined;
    discounts: AppliedDiscountLine[];
    /** Automatic Buy X get Y discounts earned but not claimed: the items to get are not in the cart. */
    offers: StorefrontDiscountOffer[];
    /** Typed codes that do not apply; they add nothing to the totals above. */
    rejectedCodes: RejectedDiscountCode[];
}

export interface StorefrontDiscountInput {
    /** Codes the buyer typed. Active automatic discounts always compete. */
    codes?: readonly string[] | null;
    /** Typed codes apps gave out for a store discount: priced as that discount's own. */
    claims?: readonly DiscountCodeClaim[];
    cart: StorefrontDiscountCart;
    /** False before the buyer has a delivery option: delivery discounts wait instead of failing. */
    shippingKnown?: boolean;
    /**
     * The customer per-customer limits are judged for: the signed-in account,
     * or the order's own customer at placing. Absent for a guest's quote,
     * which judges none and says the limit instead (`perCustomerLimit`).
     */
    customerId?: string | null;
    /**
     * The signed-in customer account, for promotions limited to customer
     * segments; absent or null for a guest, who is never in a segment (a
     * typed phone must not unlock one). The quote and the order commit's
     * re-check must pass the same account.
     */
    segmentCustomerId?: string | null;
    evaluatedAtEpochSeconds?: number;
}

/** Codes a buyer may submit together (at most one applies per discount class). */
export const MAX_SUBMITTED_DISCOUNT_CODES = 5;
const MAX_OFFER_PRODUCTS = 3;

/**
 * One sentence for a use and for an unpaid order that still holds the code: a guest's phone number is
 * only typed, so nobody learns whether its owner has an order waiting.
 */
const ALREADY_USED_MESSAGE = "This code is already on an order with this phone number. If that order's payment didn't go through, pay for that order or try again in a few hours.";
/** `details.reason` of an order refused because its customer used a code as often as it allows. */
const DISCOUNT_ALREADY_USED_REASON = "discount_already_used";
const SEGMENT_SIGN_IN_MESSAGE = "This code is for selected customers. Sign in with an eligible account.";
const SEGMENT_NOT_ELIGIBLE_MESSAGE = "This code is for selected customers, and your account isn't one of them.";

function genericRejectionMessage(reason: PromotionRejectionReason | "inactive"): string {
    switch (reason) {
        case "customer_not_eligible": return SEGMENT_SIGN_IN_MESSAGE;
        case "not_started": return "This discount is not available yet.";
        case "expired": return "This discount has expired.";
        case "condition_currency_mismatch":
        case "effect_currency_mismatch":
        case "budget_currency_mismatch":
            return "This discount is not available in the checkout currency.";
        case "redemption_limit_reached": return "This discount has reached its usage limit.";
        case "discount_budget_exhausted":
        case "discount_budget_insufficient":
            return "This discount's campaign budget is no longer available.";
        case "no_savings": return "This discount does not apply to the items in your cart.";
        default: return "This discount is not active or available.";
    }
}

function scopedCollectionIds(
    candidates: ReadonlyArray<{ conditions: ReadonlyArray<{ config: unknown }>; effects: ReadonlyArray<{ config: unknown }> }>,
): string[] {
    const ids = new Set<string>();
    for (const candidate of candidates) {
        for (const rule of [...candidate.conditions, ...candidate.effects]) {
            const config = rule.config as (PromotionScope & { buy?: PromotionScope }) | null;
            for (const scope of [config, config?.buy]) {
                if (Array.isArray(scope?.collectionIds)) scope.collectionIds.forEach((id) => ids.add(String(id)));
            }
        }
    }
    return [...ids];
}

function idList(column: AnyColumn, ids: readonly string[]): SQL {
    return sql`${column} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`;
}

/**
 * The outer `promotions` row is limited to no customer segment. Public offer
 * reads and guests never see a limited automatic promotion: whether it
 * applies depends on who is signed in. (The link table advances the
 * `promo:` keys these reads declare.)
 */
const untargetedPromotionSql = sql`NOT EXISTS (SELECT 1 FROM promotion_customer_segments AS segment_limit WHERE segment_limit.promotion_id = "promotions"."id")`;

/**
 * The automatic promotions on now, first by priority. Writes keep at most
 * `MAX_ACTIVE_AUTOMATIC_PROMOTIONS` automatic promotions on (active and not
 * ended: `PROMOTION_AUTOMATIC_CAP`), so this read loads every one and its
 * bound never cuts; the evaluator decides which reach the cart (a rule's
 * scope is JSON, which SQL would parse row by row: docs/SCALE.md, finding 11).
 *
 * Each branch seeks `promotions_automatic_live_idx` by its end (none, or
 * after now), so the read visits the promotions that are on, never the ended
 * ones or the code discounts, however long the store's history. The open-ended
 * branch walks the index by priority and stops at the bound.
 */
function liveAutomaticIdsSql(now: number, guest: boolean): SQL {
    const branch = (end: SQL) => sql`SELECT ${promotions.id} AS id, ${promotions.priority} AS priority FROM ${promotions}
        WHERE ${promotions.method} = 'automatic' AND ${promotions.status} = 'active'
          AND ${promotions.deletedAt} IS NULL AND ${end}
          AND (${promotions.startsAt} IS NULL OR ${promotions.startsAt} <= ${now})
          ${guest ? sql`AND ${untargetedPromotionSql}` : sql``}
        ORDER BY ${promotions.priority}, ${promotions.id} LIMIT ${MAX_ACTIVE_AUTOMATIC_PROMOTIONS}`;
    return sql`SELECT live_ids.id FROM (SELECT live.id FROM (
            SELECT open_ended.id, open_ended.priority FROM (${branch(sql`${promotions.endsAt} IS NULL`)}) AS open_ended
            UNION ALL
            SELECT ending.id, ending.priority FROM (${branch(sql`${promotions.endsAt} > ${now}`)}) AS ending
        ) AS live ORDER BY live.priority, live.id LIMIT ${MAX_ACTIVE_AUTOMATIC_PROMOTIONS}) AS live_ids`;
}

/** The candidate promotion ids: the submitted codes' promotions (their own and those apps claim them for) and the automatic ones on now. */
export function promotionCandidateIdsSql(codes: readonly string[], now: number, guest: boolean, claims: readonly DiscountCodeClaim[] = []): SQL {
    const live = liveAutomaticIdsSql(now, guest);
    return codes.length > 0
        ? sql`(${promotionCodeIdsSql(codes, claims)} UNION ${live})`
        : sql`(${live})`;
}

/** The promotions of the submitted codes (at most `MAX_SUBMITTED_DISCOUNT_CODES`). */
function promotionCodeIdsSql(codes: readonly string[], claims: readonly DiscountCodeClaim[]): SQL {
    const own = sql`SELECT ${promotionCodes.promotionId} FROM ${promotionCodes} WHERE ${inArray(promotionCodes.normalizedCode, [...codes])}`;
    return claims.length > 0
        ? sql`${own} UNION SELECT ${promotions.id} FROM ${promotions} WHERE ${inArray(promotions.id, claims.map(({ discountId }) => discountId))}`
        : own;
}

/**
 * Loads the codes' promotions (any status, so the buyer hears why they fail)
 * plus the currently scheduled active automatic promotions, with code usage
 * and customer-segment limits, in one read batch. Automatic promotions
 * limited to segments compete only for a signed-in customer; then, when a
 * loaded active promotion is limited, the customer's membership of those
 * segments is read once per distinct segment (`matchCustomerSegments`).
 * Every automatic promotion that is on is a candidate (`liveAutomaticIdsSql`);
 * the read is bounded by the cap on them, not by the cart.
 */
async function loadCandidates(
    db: Database,
    codes: readonly string[],
    input: StorefrontDiscountInput,
    now: number,
    options: { declareTransition?: boolean } = {},
) {
    const declareTransition = Boolean(options.declareTransition) && deps.active();
    const claims = input.claims ?? [];
    const candidateIds = promotionCandidateIdsSql(codes, now, !input.segmentCustomerId, claims);
    const customerIds = input.customerId ? sql`(${input.customerId})` : null;
    // Usage limits code discounts only; a cart without codes reads none.
    const usageStatements = codes.length > 0 ? [promotionUsageQuery(db, sql`(${promotionCodeIdsSql(codes, claims)})`)] : [];
    const customerStatements = codes.length > 0 && customerIds
        ? [customerRedemptionsQuery(db, sql`(${promotionCodeIdsSql(codes, claims)})`, customerIds)]
        : [];
    const [parents, codeRows, conditionRows, effectRows, segmentRows, ...optionalRows] = await db.batch([
        db.select().from(promotions).where(sql`${promotions.id} IN ${candidateIds}`),
        db.select().from(promotionCodes)
            .where(sql`${promotionCodes.promotionId} IN ${candidateIds}`)
            .orderBy(asc(promotionCodes.normalizedCode)),
        db.select().from(promotionConditions)
            .where(sql`${promotionConditions.promotionId} IN ${candidateIds}`)
            .orderBy(asc(promotionConditions.position), asc(promotionConditions.id)),
        db.select().from(promotionEffects)
            .where(and(sql`${promotionEffects.promotionId} IN ${candidateIds}`, isNull(promotionEffects.deletedAt)))
            .orderBy(asc(promotionEffects.position), asc(promotionEffects.id)),
        db.select({ promotionId: promotionCustomerSegments.promotionId, segmentId: promotionCustomerSegments.segmentId })
            .from(promotionCustomerSegments)
            .where(sql`${promotionCustomerSegments.promotionId} IN ${candidateIds}`),
        ...usageStatements,
        ...customerStatements,
        ...(declareTransition ? [nextAutomaticPromotionTransitionStatement(db, now)] : []),
    ]);
    const usageRows = (usageStatements.length > 0 ? optionalRows[0] : []) as Awaited<ReturnType<typeof promotionUsageQuery>>;
    const customerRows = (customerStatements.length > 0 ? optionalRows[1] : []) as Awaited<ReturnType<typeof customerRedemptionsQuery>>;
    if (declareTransition) {
        declareNextAutomaticPromotionTransition(optionalRows.at(-1) as Array<{ nextStart: number | null; nextEnd: number | null }> | undefined);
    }
    // A code the store has is its own: no app's claim moves it to another discount or turns it on.
    const storeCodes = new Set(codeRows.map((row) => row.normalizedCode));
    // Only an active promotion can apply; the others fail on their status first.
    const activeIds = new Set(parents.filter((parent) => parent.status === "active").map(({ id }) => id));
    const members = await matchCustomerSegments(
        db,
        input.segmentCustomerId,
        segmentRows.filter((row) => activeIds.has(row.promotionId)).map(({ segmentId }) => segmentId),
        now,
    );
    return parents.map((parent) => {
        const segments = segmentRows.filter((row) => row.promotionId === parent.id);
        return {
            ...promotionCandidateRecord(
                parent,
                [
                    ...codeRows.filter((row) => row.promotionId === parent.id),
                    ...claims.filter((claim) => parent.method === "code" && claim.discountId === parent.id && !storeCodes.has(claim.code))
                        .map(({ code }) => ({ normalizedCode: code, isActive: true })),
                ],
                conditionRows.filter((row) => row.promotionId === parent.id),
                effectRows.filter((row) => row.promotionId === parent.id),
                segments,
            ),
            ...promotionUsageOf(parent, usageRows),
            customerRedemptionCount: Number(customerRows.find((row) => row.promotionId === parent.id)?.uses ?? 0),
            customerInSegment: segments.some(({ segmentId }) => members.has(segmentId)),
        };
    });
}

/**
 * Each line with the collections that contain its product, limited to those the
 * candidates target. Only active collections grant eligibility; manual
 * collections list products, dynamic ones list categories.
 */
async function withLineCollections<T extends { productId: string }>(
    db: Database,
    lines: readonly T[],
    collectionIds: readonly string[],
): Promise<Array<T & { collectionIds: string[] }>> {
    const byProduct = new Map<string, string[]>();
    const joined = () => lines.map((line) => ({ ...line, collectionIds: byProduct.get(line.productId) ?? [] }));
    if (collectionIds.length === 0 || lines.length === 0) return joined();
    const productIds = [...new Set(lines.map((line) => line.productId))];
    const [collectionRows, productRows] = await db.batch([
        db.select({ id: collections.id, config: collections.config }).from(collections).where(and(
            idList(collections.id, collectionIds),
            eq(collections.isActive, true),
            isNull(collections.deletedAt),
        )),
        db.select({ id: products.id, categoryId: products.categoryId })
            .from(products)
            .where(idList(products.id, productIds)),
    ]);
    const categoryByProduct = new Map(productRows.map((row) => [row.id, row.categoryId]));
    for (const collection of collectionRows) {
        const membership = collectionMembershipForConfig(collection.config);
        for (const productId of productIds) {
            const categoryId = categoryByProduct.get(productId);
            const member = membership.productIds.includes(productId)
                || (categoryId != null && membership.categoryIds.includes(categoryId));
            if (member) byProduct.set(productId, [...(byProduct.get(productId) ?? []), collection.id]);
        }
    }
    return joined();
}

type DiscountCartLine = StorefrontDiscountInput["cart"]["lines"][number];

/**
 * The cart as promotions judge it: the lines priced as one item (a kit's
 * component lines) become that item, at their summed price over its quantity
 * (exact: a kit's shares sum to its price per kit). A group whose sum does
 * not divide is left as its lines.
 */
export function groupPricedAsLines(lines: readonly DiscountCartLine[]): {
    lines: DiscountCartLine[];
    groups: Map<string, DiscountCartLine[]>;
} {
    const groups = new Map<string, DiscountCartLine[]>();
    for (const line of lines) {
        if (!line.pricedAs) continue;
        groups.set(line.pricedAs.id, [...(groups.get(line.pricedAs.id) ?? []), line]);
    }
    const out: DiscountCartLine[] = [];
    const emitted = new Set<string>();
    for (const line of lines) {
        const as = line.pricedAs;
        if (as && emitted.has(as.id)) continue;
        const group = as ? groups.get(as.id) : undefined;
        if (!as || !group) {
            out.push(line);
            continue;
        }
        const total = group.reduce((sum, member) => sum + member.unitPriceMinor * member.quantity, 0);
        if (as.quantity < 1 || total % as.quantity !== 0) {
            groups.delete(as.id);
            out.push(...group);
            emitted.add(as.id);
            continue;
        }
        emitted.add(as.id);
        out.push({ id: as.id, productId: as.productId, variantId: as.variantId, unitPriceMinor: total / as.quantity, quantity: as.quantity });
    }
    return { lines: out, groups };
}

/**
 * An evaluation's allocations on its lines: one on a priced-as item is split
 * over the item's lines in proportion to their prices (the conserving
 * allocator, whole increments when every amount aligns), so each line holds
 * an ordinary per-line discount row and the totals are unchanged.
 */
export function splitPricedAsAllocations(
    applied: AppliedPromotion,
    groups: ReadonlyMap<string, readonly DiscountCartLine[]>,
    incrementMinor: number,
): AppliedPromotion {
    const allocations = applied.allocations.flatMap((allocation) => {
        const members = allocation.lineId ? groups.get(allocation.lineId) : undefined;
        if (!members) return [allocation];
        const totals = members.map((member) => member.unitPriceMinor * member.quantity);
        const amounts = allocateCappedMinor(allocation.discountAmountMinor, totals, incrementMinor);
        const bases = allocateProportionalMinor(allocation.baseAmountMinor, totals.map(BigInt));
        return members.flatMap((member, index) => amounts[index]! > 0
            ? [{ ...allocation, lineId: member.id, quantity: member.quantity, baseAmountMinor: bases[index]!, discountAmountMinor: amounts[index]! }]
            : []);
    });
    return { ...applied, allocations };
}

export function buildPromotionTaxAllocation(applied: AppliedPromotion): TaxDiscountAllocationInput {
    const lineAmounts = new Map<string, number>();
    let shippingMinor = 0;
    for (const allocation of applied.allocations) {
        if (allocation.target === "shipping") {
            shippingMinor += allocation.discountAmountMinor;
            continue;
        }
        if (!allocation.lineId) {
            throw new ValidationError("Discount line allocation is missing its checkout line.");
        }
        lineAmounts.set(
            allocation.lineId,
            (lineAmounts.get(allocation.lineId) ?? 0) + allocation.discountAmountMinor,
        );
    }
    return {
        lines: [...lineAmounts.entries()].map(([lineId, amountMinor]) => ({ lineId, amountMinor })),
        shippingMinor,
    };
}

type Candidate = PromotionCandidate;
type Effect = PromotionCandidate["effects"][number];

/** Candidates with valid rules, typed; the evaluator reports invalid ones itself. */
function typedCandidates(candidates: Awaited<ReturnType<typeof loadCandidates>>): Candidate[] {
    return candidates.flatMap((candidate) => {
        const parsed = promotionCandidateSchema.safeParse(candidate);
        return parsed.success ? [parsed.data] : [];
    });
}
type OfferDraft = Omit<StorefrontDiscountOffer, "products"> & { productIds: string[] };

function normalizeCodes(codes: readonly string[] | null | undefined): string[] {
    const normalized = [...new Set((codes ?? []).map(normalizeDiscountCode).filter(Boolean))];
    if (normalized.length > MAX_SUBMITTED_DISCOUNT_CODES) {
        throw new ValidationError(`Use up to ${MAX_SUBMITTED_DISCOUNT_CODES} discount codes.`);
    }
    return normalized;
}

/** What the lines in a rule's scope count: their units and their value. */
function scopedTotals(lines: readonly ScopedLine[], scope: PromotionScope): { quantity: number; valueMinor: number } {
    const scoped = lines.filter((line) => lineInScope(line, scope));
    return {
        quantity: scoped.reduce((total, line) => total + line.quantity, 0),
        valueMinor: scoped.reduce((total, line) => total + line.unitPriceMinor * line.quantity, 0),
    };
}

function buyGetEffect(candidate: Candidate): Extract<Effect, { kind: "percentage_off" }> | null {
    const effect = candidate.effects[0];
    return effect?.kind === "percentage_off" && effect.config.buy ? effect : null;
}

/** What the buyer adds to complete a Buy X get Y: the items to get, or the rest of the items to buy. */
function buyGetOffer(
    candidate: Candidate,
    code: string | null,
    kind: "get" | "buy",
    lines: readonly ScopedLine[],
): OfferDraft | null {
    const effect = buyGetEffect(candidate);
    if (!effect) return null;
    const { buy } = effect.config;
    const scope = kind === "get" ? effect.config : buy!;
    const bought = scopedTotals(lines, buy!);
    return {
        promotionId: candidate.id,
        title: candidate.name,
        code,
        kind,
        basisPoints: effect.config.basisPoints,
        quantity: kind === "get"
            ? effect.config.getQuantity ?? 1
            : Math.max(1, (buy!.quantity ?? 0) - bought.quantity),
        shortfallMinor: kind === "buy" && buy!.amountMinor !== undefined ? Math.max(0, buy!.amountMinor - bought.valueMinor) : null,
        productIds: (scope.productIds ?? []).slice(0, MAX_OFFER_PRODUCTS),
    };
}

/** Names and, for simple products, the single SKU of every offered product, in one read batch. */
async function loadOfferProducts(
    db: Database,
    productIds: readonly string[],
    currencyCode: string,
    priceIncrementMinor: number,
    /** A foreign cart: base prices are the shop currency's, so none is shown (MARKETS-DESIGN step 6). */
    money?: PresentmentMoney,
): Promise<Map<string, DiscountOfferProduct>> {
    const result = new Map<string, DiscountOfferProduct>();
    if (productIds.length === 0) return result;
    deps.products(productIds);
    const [productRows, skuRows] = await db.batch([
        db.select({
            id: products.id,
            slug: products.slug,
            name: products.name,
            optioned: publicProductHasCustomerOptions(),
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
        }).from(products).where(and(idList(products.id, productIds), ...publicProductBaseConditions({ named: true }))),
        db.select({
            id: productVariants.id,
            productId: productVariants.productId,
            priceMinor: productVariants.priceMinor,
            discountType: productVariants.discountType,
            discountBps: productVariants.discountBps,
            discountAmountMinor: productVariants.discountAmountMinor,
        }).from(productVariants).where(and(
            idList(productVariants.productId, productIds),
            isNull(productVariants.deletedAt),
            sql`${productVariants.id} <> 'default'`,
        )),
    ]);
    const decimalPlaces = getDecimalPlaces(currencyCode);
    for (const product of productRows) {
        const skus = skuRows.filter((sku) => sku.productId === product.id);
        const sku = !product.optioned && skus.length === 1 ? skus[0]! : null;
        const ownDiscount = sku && ((sku.discountType === "percentage" && sku.discountBps > 0)
            || (sku.discountType === "flat" && sku.discountAmountMinor > 0));
        const discount = ownDiscount ? sku : product;
        result.set(product.id, {
            id: product.id,
            slug: product.slug,
            name: product.name,
            variantId: sku?.id ?? null,
            price: sku && !(money && isForeignPresentment(money))
                ? fromMinor(discountedPriceMinor(
                    sku.priceMinor,
                    discount.discountType,
                    discount.discountBps,
                    discount.discountAmountMinor,
                    priceIncrementMinor,
                ), decimalPlaces)
                : null,
        });
    }
    return result;
}

function describeOffer(offer: StorefrontDiscountOffer): string {
    const item = offer.products.map(({ name }) => name).join(" or ") || "a qualifying item";
    if (offer.kind === "buy") {
        return offer.shortfallMinor !== null
            ? `Spend more on ${item} to get this discount.`
            : `Add ${offer.quantity} more ${item} to get this discount.`;
    }
    const benefit = offer.basisPoints >= 10_000 ? "free" : `${offer.basisPoints / 100}% off`;
    return `Add ${item} to your cart to get it ${benefit}.`;
}

/**
 * Promotion candidates in a foreign cart's currency (MARKETS-DESIGN step 6,
 * Shopify's rule): every amount in the shop currency (a fixed amount off, a
 * minimum subtotal, a buy amount, a delivery rate limit) converts at the cart's locked rate and
 * rounds to its increment, and then reads as the cart's currency. A spend
 * budget stays in its own currency: the redemption ledger sums one currency,
 * so a budgeted discount applies only in it ("not available in the checkout
 * currency"). Amounts in any other currency stay and fail closed.
 */
export function candidatesInCurrency<T extends { conditions: ReadonlyArray<{ config: unknown }>; effects: ReadonlyArray<{ config: unknown }> }>(
    candidates: readonly T[],
    money: PresentmentMoney | undefined,
): T[] {
    if (!money || !isForeignPresentment(money)) return [...candidates];
    const convert = (config: unknown): unknown => {
        if (!config || typeof config !== "object") return config;
        const record = config as Record<string, unknown>;
        let next: Record<string, unknown> = record;
        if (record.currencyCode === money.shopCurrencyCode && typeof record.amountMinor === "number" && Number.isSafeInteger(record.amountMinor)) {
            next = { ...next, amountMinor: storeAmountMinor(record.amountMinor, { money, fx: null }, "fee"), currencyCode: money.currencyCode };
        }
        // A free shipping discount's rate limit: a delivery charge, so a store amount without a code of its own.
        if (typeof record.maxRateMinor === "number") next = { ...next, maxRateMinor: storeAmountMinor(record.maxRateMinor, { money, fx: null }, "fee") };
        if (record.buy && typeof record.buy === "object") next = { ...next, buy: convert(record.buy) };
        return next;
    };
    return candidates.map((candidate) => ({
        ...candidate,
        conditions: candidate.conditions.map((condition) => ({ ...condition, config: convert(condition.config) })),
        effects: candidate.effects.map((effect) => ({ ...effect, config: convert(effect.config) })),
    }));
}

/**
 * The one buyer discount path (storefront cart and tax quote, checkout, agent
 * checkout, and the commit re-check): evaluates the typed codes, if any,
 * against every active automatic discount and applies the best combinable
 * set (at most one discount per class). Codes that do not apply are returned
 * with the buyer-facing reason and add nothing; commit paths call
 * `assertDiscountCodesApplied` so an order never silently drops a code.
 */
export async function quoteStorefrontDiscount(
    db: Database,
    submittedInput: StorefrontDiscountInput,
): Promise<StorefrontDiscountQuote> {
    // Gift-card lines are outside every promotion (Wave B §4.2): no target,
    // no threshold, no share of an order discount. Dropping them here keeps
    // the snapshot (and its commit re-check) to the lines promotions priced.
    const priced: StorefrontDiscountInput = submittedInput.cart.lines.some((line) => line.giftCard === true)
        ? {
            ...submittedInput,
            cart: { ...submittedInput.cart, lines: submittedInput.cart.lines.filter((line) => line.giftCard !== true) },
        }
        : submittedInput;
    // A line priced as part of an item (a kit) is judged as that item.
    const pricedAs = groupPricedAsLines(priced.cart.lines);
    const input: StorefrontDiscountInput = pricedAs.groups.size === 0 ? priced : { ...priced, cart: { ...priced.cart, lines: pricedAs.lines } };
    const codes = normalizeCodes(input.codes);
    const now = input.evaluatedAtEpochSeconds ?? Math.floor(Date.now() / 1_000);
    const { currencyCode } = input.cart;
    const loaded = candidatesInCurrency(await loadCandidates(db, codes, input, now), input.cart.money);
    const candidates = typedCandidates(loaded);
    const knownCodes = new Set(loaded.flatMap((candidate) => candidate.codes.map(({ code }) => code)));
    const candidateByCode = new Map<string, Candidate>();
    for (const candidate of candidates) {
        for (const { code } of candidate.codes) if (codes.includes(code)) candidateByCode.set(code, candidate);
    }

    const rejected: Array<Omit<RejectedDiscountCode, "message" | "offer"> & { message?: string; offer?: OfferDraft }> = [];
    const submitted: string[] = [];
    for (const code of codes) {
        const candidate = candidateByCode.get(code);
        if (!candidate && knownCodes.has(code)) rejected.push({ code, reason: "unavailable" });
        else if (!candidate) rejected.push({ code, reason: "not_found", message: "This discount code is not valid." });
        else if (candidate.method !== "code") rejected.push({ code, reason: "unavailable" });
        else submitted.push(code);
    }

    const lines = await withLineCollections(db, input.cart.lines, scopedCollectionIds(loaded));
    const evaluation = evaluatePromotionCandidates({
        cart: {
            ...input.cart,
            lines,
            submittedCodes: submitted,
            evaluatedAtEpochSeconds: now,
        },
        candidates: loaded,
    });
    const applied = evaluation.applied && pricedAs.groups.size > 0
        ? splitPricedAsAllocations(evaluation.applied, pricedAs.groups, input.cart.priceIncrementMinor)
        : evaluation.applied;
    const appliedIds = new Set(applied?.discounts.map(({ promotionId }) => promotionId));
    const merchandiseMinor = input.cart.lines.reduce((total, line) => total + line.unitPriceMinor * line.quantity, 0);
    const nonShippingSavings = (applied?.discounts ?? [])
        .filter(({ discountClass }) => discountClass !== "shipping")
        .reduce((total, { totalDiscountMinor }) => total + totalDiscountMinor, 0);
    const accepted: string[] = [];
    for (const code of submitted) {
        const candidate = candidateByCode.get(code)!;
        if (appliedIds.has(candidate.id)) {
            accepted.push(code);
            continue;
        }
        const reason = evaluation.rejected.find(({ promotionId }) => promotionId === candidate.id)?.reason ?? "inactive";
        const discountClass = discountClassOf(candidate.effects[0]!.target);
        const appliedDelivery = discountClass === "shipping"
            ? applied?.discounts.find((other) => other.discountClass === "shipping")
            : undefined;
        if (reason === "customer_not_eligible") {
            // Nothing in the cart can make it apply: only who is signed in.
            rejected.push({
                code,
                reason: "unavailable",
                message: input.segmentCustomerId ? SEGMENT_NOT_ELIGIBLE_MESSAGE : SEGMENT_SIGN_IN_MESSAGE,
            });
        } else if (reason === "customer_redemption_limit_reached") {
            rejected.push({ code, reason: "already_used", message: ALREADY_USED_MESSAGE });
        } else if (appliedDelivery && appliedDelivery.totalDiscountMinor >= input.cart.shippingAmountMinor && input.cart.shippingAmountMinor > 0) {
            // Delivery is already free: no minimum this code still needs can make it better.
            rejected.push({
                code,
                reason: "delivery_discount_applied",
                conflictsWith: appliedDelivery.promotionCode ?? appliedDelivery.promotionName,
            });
        } else if (
            discountClass === "shipping"
            && input.shippingKnown === false
            && (reason === "no_savings" || reason === "lower_savings")
        ) {
            // One delivery discount per order: a second one waiting for the address says so now.
            const waiting = rejected.find((other) => other.reason === "needs_delivery");
            rejected.push(waiting
                ? { code, reason: "delivery_discount_applied", conflictsWith: waiting.code }
                : { code, reason: "needs_delivery" });
        } else if (reason === "minimum_subtotal_not_met") {
            const shortfalls = candidate.conditions.flatMap((condition) => {
                // The minimum of a bundled free shipping never refuses the code itself.
                if (condition.kind !== "minimum_merchandise_subtotal" || condition.config.shippingOnly) return [];
                const base = discountClass === "shipping" && !hasScope(condition.config)
                    ? merchandiseMinor - nonShippingSavings
                    : scopedTotals(lines, condition.config).valueMinor;
                return condition.config.amountMinor > base ? [condition.config.amountMinor - base] : [];
            });
            rejected.push({ code, reason: "minimum_subtotal", shortfallMinor: Math.max(1, ...shortfalls) });
        } else if (reason === "minimum_quantity_not_met") {
            const shortfalls = candidate.conditions.flatMap((condition) => {
                if (condition.kind !== "minimum_item_quantity") return [];
                const have = scopedTotals(lines, condition.config).quantity;
                return condition.config.quantity > have ? [condition.config.quantity - have] : [];
            });
            rejected.push({ code, reason: "minimum_quantity", shortfallQuantity: Math.max(1, ...shortfalls) });
        } else if (reason === "get_items_missing" || reason === "buy_requirement_not_met") {
            const kind = reason === "get_items_missing" ? "get" : "buy";
            const offer = buyGetOffer(candidate, code, kind, lines) ?? undefined;
            rejected.push({ code, reason: kind === "get" ? "get_items" : "buy_items", offer });
        } else if (reason === "lower_savings") {
            const conflict = applied?.discounts.find((other) => !discountsCombine(
                { discountClass, combinesWith: candidate.combinesWith },
                {
                    discountClass: other.discountClass,
                    combinesWith: candidates.find(({ id }) => id === other.promotionId)?.combinesWith
                        ?? { product: false, order: false, shipping: false },
                },
            ) && other.discountClass !== discountClass);
            // The same kind of discount already applies and saves at least as much: name it.
            const better = conflict ? undefined : applied?.discounts.find((other) => other.discountClass === discountClass);
            rejected.push(conflict
                ? { code, reason: "not_combinable", conflictsWith: conflict.promotionCode ?? conflict.promotionName }
                : better
                    ? { code, reason: "lower_savings", conflictsWith: better.promotionCode ?? better.promotionName }
                    : { code, reason: "lower_savings" });
        } else {
            rejected.push({ code, reason: "unavailable", message: genericRejectionMessage(reason) });
        }
    }

    const offerDrafts = evaluation.rejected
        .filter(({ reason }) => reason === "get_items_missing")
        .flatMap(({ promotionId }) => {
            const candidate = candidates.find(({ id }) => id === promotionId);
            return candidate?.method === "automatic"
                ? [buyGetOffer(candidate, null, "get", lines)].filter((offer): offer is OfferDraft => offer !== null)
                : [];
        })
        .slice(0, 3);
    const offerProducts = await loadOfferProducts(db, [...new Set([
        ...offerDrafts.flatMap(({ productIds }) => productIds),
        ...rejected.flatMap(({ offer }) => offer?.productIds ?? []),
    ])], currencyCode, input.cart.priceIncrementMinor, input.cart.money);
    const finishOffer = ({ productIds, ...offer }: OfferDraft): StorefrontDiscountOffer => ({
        ...offer,
        products: productIds.flatMap((id) => {
            const product = offerProducts.get(id);
            return product ? [product] : [];
        }),
    });
    const money = (minor: number) => formatMoney(fromMinor(minor, getDecimalPlaces(currencyCode)), { code: currencyCode });
    const rejectedCodes = rejected.map(({ offer, message, ...rejection }): RejectedDiscountCode => {
        const finished = offer ? finishOffer(offer) : undefined;
        const text = message ?? (() => {
            switch (rejection.reason) {
                case "minimum_subtotal": return `Add ${money(rejection.shortfallMinor!)} more to use ${rejection.code}.`;
                case "minimum_quantity": return `Add ${rejection.shortfallQuantity} more ${rejection.shortfallQuantity === 1 ? "item" : "items"} to use ${rejection.code}.`;
                case "get_items":
                case "buy_items": return finished ? describeOffer(finished) : "Add the qualifying items to your cart to get this discount.";
                case "not_combinable": return `${rejection.code} can't be combined with ${rejection.conflictsWith}.`;
                case "lower_savings": return rejection.conflictsWith
                    ? `${rejection.conflictsWith} gives an equal or bigger discount, so ${rejection.conflictsWith} is applied.`
                    : "Your cart already gets an equal or better discount.";
                case "needs_delivery": return `Choose your delivery address to use ${rejection.code}.`;
                case "delivery_discount_applied": return `Only one delivery discount can be used. ${rejection.conflictsWith} already applies to delivery.`;
                default: return genericRejectionMessage("inactive");
            }
        })();
        return { ...rejection, message: text, ...(finished ? { offer: finished } : {}) };
    }).sort((left, right) => codes.indexOf(left.code) - codes.indexOf(right.code));

    const appliedClasses = new Set(applied?.discounts.map(({ discountClass }) => discountClass));
    /**
     * The automatic discount a code took the place of: it would have applied,
     * but it can't be combined with the code and the code saves more. An
     * automatic discount that lost to another applied discount of its own
     * kind was not replaced by the code.
     */
    const replacedBy = (discount: AppliedPromotion["discounts"][number]): string | undefined => {
        if (!discount.promotionCode) return undefined;
        const code = candidates.find(({ id }) => id === discount.promotionId);
        if (!code) return undefined;
        const automatic = evaluation.rejected.flatMap(({ promotionId, reason, evaluatedSavingsMinor }) => {
            if (reason !== "lower_savings" || !evaluatedSavingsMinor) return [];
            const candidate = candidates.find(({ id }) => id === promotionId);
            if (!candidate || candidate.method !== "automatic") return [];
            const automaticClass = discountClassOf(candidate.effects[0]!.target);
            const tookItsPlace = automaticClass === discount.discountClass
                || (!appliedClasses.has(automaticClass) && !discountsCombine(
                    { discountClass: automaticClass, combinesWith: candidate.combinesWith },
                    { discountClass: discount.discountClass, combinesWith: code.combinesWith },
                ));
            return tookItsPlace ? [candidate.name] : [];
        });
        return automatic[0];
    };

    const quote = {
        discounts: (applied?.discounts ?? []).map((discount) => {
            const shippingAmountMinor = applied!.allocations
                .filter(({ promotionId, target }) => promotionId === discount.promotionId && target === "shipping")
                .reduce((total, { discountAmountMinor }) => total + discountAmountMinor, 0);
            const replaces = replacedBy(discount);
            const perCustomerLimit = input.customerId || !discount.promotionCode
                ? null
                : candidates.find(({ id }) => id === discount.promotionId)?.maxRedemptionsPerCustomer;
            return {
                promotionId: discount.promotionId,
                title: discount.promotionName,
                code: discount.promotionCode,
                amountMinor: discount.totalDiscountMinor - shippingAmountMinor,
                shippingAmountMinor,
                ...(replaces ? { replaces } : {}),
                ...(perCustomerLimit ? { perCustomerLimit } : {}),
            };
        }),
        offers: offerDrafts.map(finishOffer),
        rejectedCodes,
    };
    if (!applied) return { ...quote, applied: null, snapshot: null, taxAllocation: undefined };
    return {
        ...quote,
        applied,
        snapshot: {
            // The whole cart as checkout prices it: the commit's re-check groups its lines again.
            cart: { ...priced.cart, submittedCodes: accepted, ...(input.claims?.length ? { claims: [...input.claims] } : {}) },
            applied,
        },
        taxAllocation: buildPromotionTaxAllocation(applied),
    };
}

/** An automatic Buy X get Y shown on the product page of an item the buyer can buy for it. */
export interface ProductBuyGetOffer {
    promotionId: string;
    title: string;
    /**
     * "buy": this product counts toward the offer and `products` are what the
     * buyer gets; "get": this product is what the buyer gets and `products`
     * are what to buy.
     */
    role: "buy" | "get";
    /** Units of this product (or its scope) to buy per application; null when the rule is an amount. */
    buyQuantity: number | null;
    buyAmountMinor: number | null;
    getQuantity: number;
    /** 10000 means the items to get are free. */
    basisPoints: number;
    /** The page can hide the offer after this time without waiting for a cache refresh. */
    endsAtEpochSeconds: number | null;
    /** The other side of the offer (up to three named products). */
    products: DiscountOfferProduct[];
}

/**
 * Active automatic Buy X get Y discounts this product counts toward or is
 * given by. A publicly cached read with no buyer: promotions limited to
 * customer segments are never listed.
 */
export async function listProductBuyGetOffers(
    db: Database,
    productId: string,
    /** The store currency at its price increment (offer prices are what checkout charges). */
    currency: { code: string; priceIncrementMinor: number },
    evaluatedAtEpochSeconds = Math.floor(Date.now() / 1_000),
): Promise<ProductBuyGetOffer[]> {
    // Cached product pages: any automatic promotion's rows, limits and
    // schedule decide the offers shown.
    deps.anyPromotion();
    const loaded = await loadCandidates(
        db,
        [],
        { cart: { currencyCode: currency.code, priceIncrementMinor: currency.priceIncrementMinor, lines: [], shippingAmountMinor: 0 } },
        evaluatedAtEpochSeconds,
        { declareTransition: true },
    );
    const candidates = typedCandidates(loaded)
        .filter((candidate) => candidate.method === "automatic" && buyGetEffect(candidate));
    if (candidates.length === 0) return [];
    // Collection-scoped offers resolve the product's collections.
    deps.anyCollection();
    const [line] = await withLineCollections(db, [{ productId }], scopedCollectionIds(candidates));
    const drafts = candidates.flatMap((candidate) => {
        const effect = buyGetEffect(candidate)!;
        const buy = effect.config.buy!;
        const buys = lineInScope(line!, buy);
        // The product given away names the products to buy, when the offer lists them.
        const gets = !buys && lineInScope(line!, effect.config) && (buy.productIds?.length ?? 0) > 0;
        if (!buys && !gets) return [];
        return [{
            promotionId: candidate.id,
            title: candidate.name,
            role: buys ? "buy" as const : "get" as const,
            buyQuantity: buy.quantity ?? null,
            buyAmountMinor: buy.amountMinor ?? null,
            getQuantity: effect.config.getQuantity ?? 1,
            basisPoints: effect.config.basisPoints,
            endsAtEpochSeconds: candidate.endsAtEpochSeconds,
            productIds: (buys ? effect.config.productIds ?? [] : buy.productIds ?? []).slice(0, MAX_OFFER_PRODUCTS),
        }];
    }).slice(0, 3);
    const offerProducts = await loadOfferProducts(
        db,
        [...new Set(drafts.flatMap(({ productIds }) => productIds))],
        currency.code,
        currency.priceIncrementMinor,
    );
    return drafts.map(({ productIds, ...offer }) => ({
        ...offer,
        products: productIds.flatMap((id) => {
            const product = offerProducts.get(id);
            return product ? [product] : [];
        }),
    }));
}

/** Commit paths: every submitted code must apply, or the buyer hears why it does not. */
export function assertDiscountCodesApplied(quote: StorefrontDiscountQuote): void {
    const [first] = quote.rejectedCodes;
    if (!first) return;
    throw new ValidationError(first.message, {
        ...(first.reason === "already_used" ? { reason: DISCOUNT_ALREADY_USED_REASON } : {}),
        code: first.code,
    });
}

function canonicalApplied(applied: AppliedPromotion): string {
    return JSON.stringify({
        totalDiscountMinor: applied.totalDiscountMinor,
        discounts: [...applied.discounts].sort((left, right) => left.promotionId.localeCompare(right.promotionId)),
        allocations: [...applied.allocations]
            .sort((left, right) => (
                left.promotionId.localeCompare(right.promotionId)
                || left.effectId.localeCompare(right.effectId)
                || left.target.localeCompare(right.target)
                || (left.lineId ?? "").localeCompare(right.lineId ?? "")
            )),
    });
}

/** Who commits the order, for the commit-time re-check of its discount. */
export interface PromotionCheckoutBuyer {
    /** The order's customer record (per-customer limits). */
    customerId: string;
    /**
     * The signed-in account the checkout was prepared for, or null for a
     * guest: never a customer record matched by the guest's phone or e-mail,
     * so the re-check sees the same segments the quote saw.
     */
    segmentCustomerId: string | null;
}

/**
 * Re-evaluates a prepared discount at order-commit time for the committing
 * customer. The redemption triggers (code limits, lifecycle) and the
 * allocation revision guard remain the concurrent authority; this check turns
 * a stale price into a useful retry instead of a silently different total.
 */
export async function verifyPromotionCheckoutSnapshot(
    db: Database,
    snapshot: PromotionCheckoutSnapshot,
    buyer: PromotionCheckoutBuyer,
    evaluatedAtEpochSeconds?: number,
): Promise<AppliedPromotion> {
    const { submittedCodes, claims, ...cart } = snapshot.cart;
    const quote = await quoteStorefrontDiscount(db, {
        codes: submittedCodes,
        claims,
        cart,
        customerId: buyer.customerId,
        segmentCustomerId: buyer.segmentCustomerId,
        evaluatedAtEpochSeconds,
    });
    assertDiscountCodesApplied(quote);
    if (!quote.applied || canonicalApplied(quote.applied) !== canonicalApplied(snapshot.applied)) {
        throw new ValidationError("This discount changed while you were checking out. Please review the updated total and try again.");
    }
    return quote.applied;
}

export function getPromotionRedemptionConstraintError(error: unknown): ValidationError | null {
    if (isBatchGuardError(error, "PROMOTION_REDEMPTION_TOTAL_LIMIT")) {
        return new ValidationError("This discount has reached its usage limit.");
    }
    if (isBatchGuardError(error, "PROMOTION_REDEMPTION_CUSTOMER_LIMIT")) {
        return new ValidationError(ALREADY_USED_MESSAGE, { reason: DISCOUNT_ALREADY_USED_REASON });
    }
    if (isBatchGuardError(error, "PROMOTION_REDEMPTION_SPEND_LIMIT")) {
        return new ValidationError("This discount's campaign budget is no longer available.");
    }
    if (
        isBatchGuardError(error, "PROMOTION_REDEMPTION_NOT_ELIGIBLE")
        || isBatchGuardError(error, "PROMOTION_REDEMPTION_ALLOCATION_MISMATCH")
        || isBatchGuardError(error, "ORDER_DISCOUNT_ALLOCATION_REFERENCE_MISMATCH")
    ) {
        return new ValidationError("This discount changed or expired during checkout. Please review your cart and try again.");
    }
    if (isDatabaseError(error, "unique", [
        "promotion_redemptions_order_promotion_unique",
        "promotion_redemptions.order_id, promotion_redemptions.promotion_id",
    ])) {
        return new ValidationError("This order has already claimed this discount.");
    }
    return null;
}
