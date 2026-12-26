/**
 * Shipping profiles in the dashboard (rules/decisions/2026-10-24-shipping-profiles.md).
 *
 * A store always has the default profile (General); every product without a
 * profile is in it. A profile is free (its products ship free on every
 * delivery option; fixed at creation) or priced: behind each delivery
 * option it can have its own rates, each with an optional weight band,
 * order-value band and free-over amount. The default profile has none: its
 * price is each option's own fee and free-over amount, set in the zone.
 * Without its own rates behind an option, a profile's products are priced
 * with the default profile's. The pricing rule itself is
 * `priceDeliveryOption` (profile-pricing.ts).
 */
import { and, asc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import { buildBatchGuard, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import {
    DEFAULT_SHIPPING_PROFILE_ID,
    productVariants,
    products,
    shippingMethods,
    shippingProfileRates,
    shippingProfiles,
} from "@scalius/database/schema";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import type { StoreCurrency } from "../settings";
import { leftOutLimit, leftOutLimitMessage } from "../../utils/list-limits";
import { filterNull, inJsonArray } from "../../utils/in-json-array";
import { checkDeliveryAmount, throwIssues, type Issue } from "./zones";

type Statement = BatchItem<"sqlite">;

/** Profiles a store may have, and rates one profile may set across its options. */
export const MAX_SHIPPING_PROFILES = 20;
export const MAX_PROFILE_RATES = 200;
/** Heaviest band bound and default weight, in grams (1,000 kg). */
export const MAX_SHIPPING_WEIGHT_GRAMS = 1_000_000;

const RATE_CHUNK = 10;
const now = sql`(cast(strftime('%s','now') as int))`;
const PROFILE_REVISION_GUARD = "SHIPPING_PROFILE_REVISION_GUARD";

/** A profile as every caller reads it; amounts are minor units of the store currency. */
export interface ShippingProfileView {
    id: string;
    name: string;
    isDefault: boolean;
    freeShipping: boolean;
    defaultWeightGrams: number | null;
    revision: number;
    /**
     * Live products in the profile that ship (a physical SKU, never a gift
     * card); the default profile: every such product without one.
     */
    productCount: number;
    /** Of those, products with a physical SKU without a weight (they weigh the default weight, else 0 g). */
    unweighedProductCount: number;
    rates: Array<{
        /** The delivery option (a zone's rate, or local pickup) the rate prices for this profile. */
        shippingRateId: string;
        feeMinor: number;
        minWeightGrams: number | null;
        maxWeightGrams: number | null;
        minSubtotalMinor: number | null;
        maxSubtotalMinor: number | null;
        freeOverMinor: number | null;
    }>;
}

/** A live physical SKU of the product the outer statement reads (`extra`: more conditions). */
function shippedSkus(extra: ReturnType<typeof sql>) {
    return sql`SELECT 1 FROM ${productVariants} WHERE ${productVariants.productId} = ${products.id} AND ${productVariants.deletedAt} IS NULL AND ${productVariants.fulfillmentKind} = 'physical' ${extra}`;
}

/** What `presentProfiles` is made of, for one batch: a write ends its own with these and answers the profile as it now is. */
function profileReads(db: Database, only?: string) {
    // Inlined, so the selected and grouped expressions are the same text on every provider.
    const profileOf = sql<string>`coalesce(${products.shippingProfileId}, ${sql.raw(`'${DEFAULT_SHIPPING_PROFILE_ID}'`)})`;
    const inProfile = only === undefined ? undefined
        : only === DEFAULT_SHIPPING_PROFILE_ID ? isNull(products.shippingProfileId) : eq(products.shippingProfileId, only);
    return [
        db.select().from(shippingProfiles).where(only === undefined ? undefined : eq(shippingProfiles.id, only)).orderBy(sql`${shippingProfiles.id} <> ${DEFAULT_SHIPPING_PROFILE_ID}`, asc(shippingProfiles.createdAt), asc(shippingProfiles.id)),
        db.select(getTableColumns(shippingProfileRates)).from(shippingProfileRates)
            .innerJoin(shippingMethods, eq(shippingMethods.id, shippingProfileRates.methodId))
            .where(and(isNull(shippingMethods.deletedAt), only === undefined ? undefined : eq(shippingProfileRates.profileId, only)))
            .orderBy(asc(shippingProfileRates.sortOrder), asc(shippingProfileRates.id)),
        db.select({
            profileId: profileOf,
            count: sql<number>`count(*)`,
            unweighed: sql<number>`sum(CASE WHEN EXISTS (${shippedSkus(sql`AND ${productVariants.weight} IS NULL`)}) THEN 1 ELSE 0 END)`,
        })
            .from(products)
            .where(and(inProfile, isNull(products.deletedAt), eq(products.isGiftCard, false), sql`EXISTS (${shippedSkus(sql``)})`))
            .groupBy(profileOf),
    ] as const;
}
const runProfileReads = (db: Database, only?: string) => db.batch([...profileReads(db, only)]);
type ProfileRows = Awaited<ReturnType<typeof runProfileReads>>;

function presentProfiles([profiles, rates, counts]: ProfileRows): ShippingProfileView[] {
    return profiles.map((profile) => {
        const count = counts.find((row) => row.profileId === profile.id);
        return {
            id: profile.id,
            name: profile.name,
            isDefault: profile.id === DEFAULT_SHIPPING_PROFILE_ID,
            freeShipping: profile.freeDelivery,
            defaultWeightGrams: profile.defaultWeightGrams,
            revision: profile.revision,
            productCount: Number(count?.count ?? 0),
            unweighedProductCount: Number(count?.unweighed ?? 0),
            rates: rates.filter((rate) => rate.profileId === profile.id).map((rate) => ({
                shippingRateId: rate.methodId,
                feeMinor: rate.feeMinor,
                minWeightGrams: rate.minWeightGrams,
                maxWeightGrams: rate.maxWeightGrams,
                minSubtotalMinor: rate.minSubtotalMinor,
                maxSubtotalMinor: rate.maxSubtotalMinor,
                freeOverMinor: rate.freeOverMinor,
            })),
        };
    });
}

/** The profile a write batch that ended with `profileReads` left. */
const writtenProfile = (results: unknown): ShippingProfileView => presentProfiles((results as unknown[]).slice(-3) as unknown as ProfileRows)[0]!;

/** Every profile, the default first; or only the one asked for (none when it is gone). One read. */
export async function listShippingProfiles(db: Database, only?: string): Promise<ShippingProfileView[]> {
    return presentProfiles(await runProfileReads(db, only));
}

export async function getShippingProfile(db: Database, id: string): Promise<ShippingProfileView> {
    const [profile] = await listShippingProfiles(db, id);
    if (!profile) throw new NotFoundError("Shipping profile not found");
    return profile;
}

/** A profile's rate as a caller sends it; amounts are minor units of the store currency. */
export interface ShippingProfileRateInput {
    shippingRateId: string;
    feeMinor: number;
    minWeightGrams?: number | null;
    maxWeightGrams?: number | null;
    minSubtotalMinor?: number | null;
    maxSubtotalMinor?: number | null;
    freeOverMinor?: number | null;
}

export interface ShippingProfileInput {
    name: string;
    defaultWeightGrams?: number | null;
    rates?: ShippingProfileRateInput[];
}

function gramsOf(value: number | null | undefined, path: Issue["path"], issues: Issue[]): number | null {
    if (value === null || value === undefined) return null;
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_SHIPPING_WEIGHT_GRAMS) {
        issues.push({ path, message: "Enter whole grams from 0 to 1,000,000." });
        return null;
    }
    return value;
}

function parseName(name: string, issues: Issue[]): string {
    const trimmed = name.trim();
    if (!trimmed) issues.push({ path: ["name"], message: "Enter a profile name." });
    else if (trimmed.length > 80) issues.push({ path: ["name"], message: "Use 80 characters or fewer." });
    return trimmed;
}

function parseRates(rates: readonly ShippingProfileRateInput[], currency: StoreCurrency, issues: Issue[]) {
    if (rates.length > MAX_PROFILE_RATES) issues.push({ path: ["rates"], message: `Use ${MAX_PROFILE_RATES} rates or fewer.` });
    return rates.map((rate, index) => {
        const path = (field: string) => ["rates", index, field];
        const amount = (field: "minSubtotalMinor" | "maxSubtotalMinor" | "freeOverMinor") => rate[field] == null ? null : checkDeliveryAmount(rate[field], currency, path(field), issues);
        const parsed = {
            methodId: rate.shippingRateId.trim(),
            feeMinor: checkDeliveryAmount(rate.feeMinor, currency, path("feeMinor"), issues),
            minWeightGrams: gramsOf(rate.minWeightGrams, path("minWeightGrams"), issues),
            maxWeightGrams: gramsOf(rate.maxWeightGrams, path("maxWeightGrams"), issues),
            minSubtotalMinor: amount("minSubtotalMinor"),
            maxSubtotalMinor: amount("maxSubtotalMinor"),
            freeOverMinor: amount("freeOverMinor"),
        };
        if (parsed.minWeightGrams !== null && parsed.maxWeightGrams !== null && parsed.minWeightGrams > parsed.maxWeightGrams) {
            issues.push({ path: path("maxWeightGrams"), message: "Make the heaviest weight at least the lightest." });
        }
        if (parsed.minSubtotalMinor !== null && parsed.maxSubtotalMinor !== null && parsed.minSubtotalMinor > parsed.maxSubtotalMinor) {
            issues.push({ path: path("maxSubtotalMinor"), message: "Make the highest order value at least the lowest." });
        }
        return parsed;
    });
}

/** The delivery options these rates name that are live. */
const selectLiveMethods = (db: Database, rates: readonly ShippingProfileRateInput[]) => db.select({ id: shippingMethods.id }).from(shippingMethods)
    .where(and(inJsonArray(shippingMethods.id, [...new Set(rates.map((rate) => rate.shippingRateId.trim()))]), filterNull(shippingMethods.deletedAt)));

/** Every rate names a live delivery option. */
function assertLiveMethods(rates: readonly { methodId: string }[], live: ReadonlyArray<{ id: string }>): void {
    const index = rates.findIndex((rate) => !live.some((method) => method.id === rate.methodId));
    if (index < 0) return;
    const message = "That delivery option no longer exists. Reload and choose again.";
    throw new ValidationError(message, { issues: [{ path: ["rates", index, "shippingRateId"], message }] });
}

function rethrowNameConflict(error: unknown): never {
    if (isDatabaseError(error, "unique")) {
        const message = "Use a different name for each shipping profile.";
        throw new ValidationError(message, { issues: [{ path: ["name"], message }] });
    }
    throw error;
}

function rateInsertStatements(db: Database, profileId: string, rates: ReturnType<typeof parseRates>): Statement[] {
    const statements: Statement[] = [];
    for (let start = 0; start < rates.length; start += RATE_CHUNK) {
        statements.push(db.insert(shippingProfileRates).values(rates.slice(start, start + RATE_CHUNK).map((rate, offset) => ({
            id: `spr_${nanoid()}`,
            profileId,
            sortOrder: start + offset,
            ...rate,
        }))));
    }
    return statements;
}

/** Creates a profile; `freeShipping` is fixed for its life (a free profile takes no rates). */
export async function createShippingProfile(
    db: Database,
    input: ShippingProfileInput & { freeShipping?: boolean },
    currency: StoreCurrency,
): Promise<ShippingProfileView> {
    const issues: Issue[] = [];
    const name = parseName(input.name, issues);
    const defaultWeightGrams = gramsOf(input.defaultWeightGrams, ["defaultWeightGrams"], issues);
    const rates = parseRates(input.rates ?? [], currency, issues);
    if (input.freeShipping && rates.length > 0) issues.push({ path: ["rates"], message: "A free delivery profile has no rates: its products ship free." });
    throwIssues(issues);
    const [[total], live] = await db.batch([db.select({ count: sql<number>`count(*)` }).from(shippingProfiles), selectLiveMethods(db, input.rates ?? [])]);
    if (Number(total?.count) >= MAX_SHIPPING_PROFILES) throw new ValidationError(`A store can have ${MAX_SHIPPING_PROFILES} shipping profiles.`);
    assertLiveMethods(rates, live);
    const id = `shp_${nanoid()}`;
    try {
        return writtenProfile(await safeBatch(db, [
            db.insert(shippingProfiles).values({ id, name, freeDelivery: input.freeShipping === true, defaultWeightGrams }),
            ...rateInsertStatements(db, id, rates),
            ...profileReads(db, id),
        ] as never));
    } catch (error) {
        rethrowNameConflict(error);
    }
}

/** What holds a profile rate back: without one it serves a parcel or an order it did not. */
export const PROFILE_RATE_LIMITS = ["minWeightGrams", "maxWeightGrams", "minSubtotalMinor", "maxSubtotalMinor", "freeOverMinor"] as const satisfies readonly (keyof ShippingProfileRateInput)[];

/** Refuses a sent rate list that leaves out a bound a stored rate of the same delivery option has. */
function assertRateLimitsNamed(stored: ReadonlyArray<typeof shippingProfileRates.$inferSelect>, rates: readonly ShippingProfileRateInput[]): void {
    const left = leftOutLimit(stored.map((rate) => ({ ...rate, shippingRateId: rate.methodId })), rates.map((rate) => ({ ...rate })), (rate) => String(rate.shippingRateId), () => PROFILE_RATE_LIMITS);
    if (!left) return;
    const message = leftOutLimitMessage(left.field);
    throw new ValidationError(message, { issues: [{ path: ["rates", left.index, left.field], message }] });
}

/** A write based on a revision that is no longer current; `current` is 0 for a profile deleted since. */
const staleProfile = (expected: number, current: number) => new AppError(409, "shipping_profile_revision_conflict",
    "The shipping profile changed since its revision was read. Read it again, then retry.", { expectedRevision: expected, currentRevision: current });

/** The guard that applies a profile write only to the revision the caller read. */
const profileRevisionGuard = (db: Database, id: string, expectedRevision: number) =>
    buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM shipping_profiles WHERE id = ${id} AND revision = ${expectedRevision})`, PROFILE_REVISION_GUARD);

async function rethrowProfileRevisionGuard(db: Database, id: string, expectedRevision: number, error: unknown): Promise<void> {
    if (!isBatchGuardError(error, PROFILE_REVISION_GUARD)) return;
    const latest = await db.select({ revision: shippingProfiles.revision }).from(shippingProfiles).where(eq(shippingProfiles.id, id)).get();
    throw staleProfile(expectedRevision, latest?.revision ?? 0);
}

/** Changes a profile under the revision read: what is left out stays as stored, `rates` replaces the whole list. */
export async function updateShippingProfile(
    db: Database,
    id: string,
    input: Partial<ShippingProfileInput>,
    expectedRevision: number,
    currency: StoreCurrency,
): Promise<ShippingProfileView> {
    const [[current], storedRates, live] = await db.batch([
        db.select().from(shippingProfiles).where(eq(shippingProfiles.id, id)),
        db.select().from(shippingProfileRates).where(eq(shippingProfileRates.profileId, id)),
        selectLiveMethods(db, input.rates ?? []),
    ]);
    if (!current) throw new NotFoundError("Shipping profile not found");
    if (current.revision !== expectedRevision) throw staleProfile(expectedRevision, current.revision);
    const issues: Issue[] = [];
    const name = parseName(input.name ?? current.name, issues);
    const defaultWeightGrams = gramsOf(input.defaultWeightGrams, ["defaultWeightGrams"], issues);
    const rates = parseRates(input.rates ?? [], currency, issues);
    if (current.freeDelivery && rates.length > 0) issues.push({ path: ["rates"], message: "A free delivery profile has no rates: its products ship free." });
    if (id === DEFAULT_SHIPPING_PROFILE_ID && rates.length > 0) {
        issues.push({ path: ["rates"], message: "General's charge on each delivery option is the option's own charge. Set it in the shipping zone, or give the products that ship differently a profile." });
    }
    throwIssues(issues);
    assertLiveMethods(rates, live);
    if (input.rates) assertRateLimitsNamed(storedRates, input.rates);
    try {
        return writtenProfile(await safeBatch(db, [
            profileRevisionGuard(db, id, expectedRevision),
            db.update(shippingProfiles)
                .set({ name, ...(input.defaultWeightGrams === undefined ? {} : { defaultWeightGrams }), revision: expectedRevision + 1, updatedAt: now })
                .where(eq(shippingProfiles.id, id)),
            ...(input.rates !== undefined
                ? [db.delete(shippingProfileRates).where(eq(shippingProfileRates.profileId, id)), ...rateInsertStatements(db, id, rates)]
                : []),
            ...profileReads(db, id),
        ] as never));
    } catch (error) {
        await rethrowProfileRevisionGuard(db, id, expectedRevision, error);
        rethrowNameConflict(error);
    }
}

/**
 * Deletes a profile: its products move to the default profile, its rates go
 * with it. With `expectedRevision`, only the revision the caller read is
 * deleted (a profile edited since is refused).
 */
export async function deleteShippingProfile(db: Database, id: string, expectedRevision: number): Promise<void> {
    const existing = await db.select({ revision: shippingProfiles.revision }).from(shippingProfiles).where(eq(shippingProfiles.id, id)).get();
    if (!existing) throw new NotFoundError("Shipping profile not found");
    if (id === DEFAULT_SHIPPING_PROFILE_ID) throw new ConflictError("The default shipping profile can't be deleted.");
    if (existing.revision !== expectedRevision) throw staleProfile(expectedRevision, existing.revision);
    try {
        await safeBatch(db, [
            profileRevisionGuard(db, id, expectedRevision),
            // The default profile ships nothing free, so its products' mirror is 0.
            db.update(products).set({ shippingProfileId: null, freeDelivery: false, updatedAt: sql`unixepoch()` }).where(eq(products.shippingProfileId, id)),
            db.delete(shippingProfiles).where(eq(shippingProfiles.id, id)),
        ] as never);
    } catch (error) {
        await rethrowProfileRevisionGuard(db, id, expectedRevision, error);
        throw error;
    }
}
