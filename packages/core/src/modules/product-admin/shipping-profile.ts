// A product's shipping profile on a write (rules/decisions/2026-10-24-shipping-profiles.md).
// The profile is the authority; `products.free_delivery` is its mirror, so
// every write sets both (a database trigger refuses a row that disagrees).
// `freeDelivery` is the deprecated alias older callers (imports, agents)
// still send: true puts the product in the store's free-delivery profile,
// false takes it out of a free profile.
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import {
    DEFAULT_SHIPPING_PROFILE_ID,
    FREE_DELIVERY_SHIPPING_PROFILE_ID,
    products,
    shippingProfiles,
} from "@scalius/database/schema";
import { AppError, ValidationError } from "@scalius/core/errors";
import { inJsonArray } from "../../utils/in-json-array";
import { executeProductAggregateMutationBatch } from "./aggregate-revision";

export interface ProductShippingProfileWrite {
    /** Null: the default profile. */
    shippingProfileId: string | null;
    freeDelivery: boolean;
    /** The store has no free profile yet: the write creates `shp_free_delivery` first. */
    createFreeProfile: boolean;
}

/**
 * The profile columns a product write sets, or undefined to leave them as
 * they are. `current` is the stored product (absent for a new one).
 */
export async function resolveProductShippingProfile(
    db: Database,
    input: { shippingProfileId?: string | null; freeDelivery?: boolean },
    current?: { shippingProfileId: string | null; freeDelivery: boolean },
): Promise<ProductShippingProfileWrite | undefined> {
    const keep = { shippingProfileId: current?.shippingProfileId ?? null, freeDelivery: current?.freeDelivery ?? false, createFreeProfile: false };
    if (input.shippingProfileId !== undefined) {
        const id = input.shippingProfileId?.trim() || null;
        if (id === null || id === DEFAULT_SHIPPING_PROFILE_ID) return { shippingProfileId: null, freeDelivery: false, createFreeProfile: false };
        const profile = await db.select({ id: shippingProfiles.id, freeDelivery: shippingProfiles.freeDelivery })
            .from(shippingProfiles).where(eq(shippingProfiles.id, id)).get();
        if (!profile) {
            const message = "Choose a shipping profile from the list.";
            throw new ValidationError(message, { issues: [{ path: ["shippingProfileId"], message }] });
        }
        return { shippingProfileId: profile.id, freeDelivery: profile.freeDelivery, createFreeProfile: false };
    }
    if (input.freeDelivery === undefined) return current ? undefined : keep;
    if (input.freeDelivery === (current?.freeDelivery ?? false)) return current ? undefined : keep;
    if (!input.freeDelivery) return { shippingProfileId: null, freeDelivery: false, createFreeProfile: false };
    const free = await db.select({ id: shippingProfiles.id }).from(shippingProfiles)
        .where(eq(shippingProfiles.freeDelivery, true))
        .orderBy(desc(sql`${shippingProfiles.id} = ${FREE_DELIVERY_SHIPPING_PROFILE_ID}`), asc(shippingProfiles.createdAt), asc(shippingProfiles.id))
        .limit(1)
        .get();
    return { shippingProfileId: free?.id ?? FREE_DELIVERY_SHIPPING_PROFILE_ID, freeDelivery: true, createFreeProfile: !free };
}

/** Creates the free-delivery profile when the store has none (the alias's first use). */
export function createFreeShippingProfileStatement(db: Database) {
    return db.insert(shippingProfiles)
        .values({ id: FREE_DELIVERY_SHIPPING_PROFILE_ID, name: "Free delivery", freeDelivery: true })
        .onConflictDoNothing();
}

// ── The app API: a product's shipping profile as a resource ──────────────

/** Products one `setProductShippingProfiles` call moves: one aggregate batch each, within small capacity's 50 D1 calls. */
export const MAX_PRODUCT_SHIPPING_PROFILE_TARGETS = 25;

const PROFILE_GONE_GUARD = "PRODUCT_SHIPPING_PROFILE_GONE";

/** The shipping profile a live product's items ship under. */
export interface ProductShippingProfileRecord {
    productId: string;
    /** The default profile's id when the product has no other. */
    shippingProfileId: string;
    /** The product's aggregate revision. */
    revision: number;
    updatedAt: Date;
}

/** Live products by id, in the order asked (an unknown or trashed one is left out). */
export async function readProductShippingProfiles(db: Database, productIds: readonly string[]): Promise<ProductShippingProfileRecord[]> {
    if (productIds.length === 0) return [];
    const rows = await db.select({
        productId: products.id,
        shippingProfileId: products.shippingProfileId,
        revision: products.aggregateRevision,
        updatedAt: products.updatedAt,
    }).from(products).where(and(inJsonArray(products.id, [...new Set(productIds)]), sql`+${products.deletedAt} IS NULL`));
    const byId = new Map(rows.map((row) => [row.productId, row]));
    return productIds.flatMap((id) => {
        const row = byId.get(id);
        return row ? [{ ...row, shippingProfileId: row.shippingProfileId ?? DEFAULT_SHIPPING_PROFILE_ID }] : [];
    });
}

/** One target of `setProductShippingProfiles`. */
export interface ProductShippingProfileTarget {
    productId: string;
    /** The profile to ship under; the default profile's id puts it back in the default profile. */
    shippingProfileId: string;
    /** The product's revision the caller read; absent: whatever it is now (a target-state set). */
    expectedRevision?: number;
}

export type ProductShippingProfileResult =
    | { outcome: "updated" | "unchanged"; productShippingProfile: ProductShippingProfileRecord; error: null }
    | { outcome: "failed"; productShippingProfile: null; error: { code: string; message: string } };

type Settled =
    | { productId: string; outcome: "updated" | "unchanged" }
    | { error: { code: string; message: string } };

/**
 * Puts each target's product in its shipping profile, in request order, one
 * product aggregate write per change (the profile and its free-delivery
 * mirror move together, as the editor's base section moves them). A refused
 * target (an unknown profile or product, a stale `expectedRevision`, a
 * profile deleted meanwhile) never stops the others; a product already in
 * its profile writes nothing (`unchanged`), so a repeat changes nothing.
 * D1 calls: one batched read, one batch per change, one read at the end.
 */
export async function setProductShippingProfiles(db: Database, targets: readonly ProductShippingProfileTarget[]): Promise<ProductShippingProfileResult[]> {
    if (targets.length > MAX_PRODUCT_SHIPPING_PROFILE_TARGETS) {
        throw new ValidationError(`Send at most ${MAX_PRODUCT_SHIPPING_PROFILE_TARGETS} products per call.`, { field: "items" });
    }
    const profileIds = [...new Set(targets.map((target) => target.shippingProfileId))];
    const productIds = [...new Set(targets.map((target) => target.productId))];
    const [profileRows, productRows] = await db.batch([
        db.select({ id: shippingProfiles.id, freeDelivery: shippingProfiles.freeDelivery }).from(shippingProfiles)
            .where(inJsonArray(shippingProfiles.id, profileIds)),
        db.select({ id: products.id, shippingProfileId: products.shippingProfileId, revision: products.aggregateRevision })
            .from(products).where(and(inJsonArray(products.id, productIds), sql`+${products.deletedAt} IS NULL`)),
    ]);
    const profileById = new Map(profileRows.map((row) => [row.id, row]));
    // `readRevision`: the revision before this call, which every target's expectedRevision names.
    const productById = new Map(productRows.map((row) => [row.id, {
        ...row,
        shippingProfileId: row.shippingProfileId ?? DEFAULT_SHIPPING_PROFILE_ID,
        readRevision: row.revision,
    }]));

    const settled: Settled[] = [];
    for (const target of targets) {
        const fail = (code: string, message: string) => settled.push({ error: { code, message } });
        const profile = profileById.get(target.shippingProfileId);
        if (!profile) {
            fail("validation_error", "Choose a shipping profile from the list.");
            continue;
        }
        const product = productById.get(target.productId);
        if (!product) {
            fail("not_found", "Product not found.");
            continue;
        }
        if (target.expectedRevision !== undefined && target.expectedRevision !== product.readRevision) {
            fail("product_revision_conflict", "The product changed since its revision was read. Read it again, then retry.");
            continue;
        }
        if (product.shippingProfileId === profile.id) {
            settled.push({ productId: product.id, outcome: "unchanged" });
            continue;
        }
        const isDefault = profile.id === DEFAULT_SHIPPING_PROFILE_ID;
        try {
            const written = await executeProductAggregateMutationBatch(db, product.id, product.revision, [
                // A profile deleted since the read would leave the product pointing nowhere.
                ...(isDefault ? [] : [buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${shippingProfiles} WHERE ${shippingProfiles.id} = ${profile.id})`, PROFILE_GONE_GUARD)]),
                db.update(products)
                    .set({ shippingProfileId: isDefault ? null : profile.id, freeDelivery: isDefault ? false : profile.freeDelivery })
                    .where(eq(products.id, product.id)),
            ]);
            // A later target of the same product builds on this write (its expectedRevision still names readRevision).
            product.revision = written.aggregateRevision;
            product.shippingProfileId = profile.id;
            settled.push({ productId: product.id, outcome: "updated" });
        } catch (error) {
            if (isBatchGuardError(error, PROFILE_GONE_GUARD)) {
                fail("validation_error", "Choose a shipping profile from the list.");
                continue;
            }
            if (!(error instanceof AppError) || error.status >= 500) throw error;
            fail(error.code, error.message);
        }
    }

    const records = new Map((await readProductShippingProfiles(db, settled.flatMap((each) => ("productId" in each ? [each.productId] : []))))
        .map((record) => [record.productId, record]));
    return settled.map((each): ProductShippingProfileResult => {
        if ("error" in each) return { outcome: "failed", productShippingProfile: null, error: each.error };
        const record = records.get(each.productId);
        if (!record) return { outcome: "failed", productShippingProfile: null, error: { code: "not_found", message: "The product was trashed while it was moved." } };
        return { outcome: each.outcome, productShippingProfile: record, error: null };
    });
}
