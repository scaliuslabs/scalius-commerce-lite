import type { Database } from "@scalius/database/client";
import {
    promotionCodes,
    promotionEffects,
    promotions,
} from "@scalius/database/schema";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { and, eq, isNull, sql } from "drizzle-orm";

import { executePromotionRuleMutationBatch } from "./promotions.revision";
import { getPromotionAggregate, getPromotionUsageStats } from "./promotions.service";

async function loadWithUsage(db: Database, promotionId: string) {
    const aggregate = await getPromotionAggregate(db, promotionId);
    return aggregate ? { ...aggregate, ...await getPromotionUsageStats(db, promotionId, null) } : null;
}

/**
 * Every read and refusal of turning a discount on, writing nothing (its
 * revision is checked by the write). An agent's activation is prepared before
 * the merchant is asked to approve it, and `activatePromotion` runs it first.
 */
export async function prepareActivatePromotion(
    db: Database,
    promotionId: string,
    evaluatedAtEpochSeconds = Math.floor(Date.now() / 1_000),
): Promise<void> {
    const parent = await db.select({
        id: promotions.id,
        method: promotions.method,
        status: promotions.status,
    }).from(promotions).where(eq(promotions.id, promotionId)).get();
    if (!parent) throw new NotFoundError("Promotion not found");
    if (parent.status === "archived") throw new ConflictError("Archived discounts can't be turned on.");
    if (parent.status === "active") throw new ConflictError("This discount is already active.");
    const [activeCode, activeEffect] = await db.batch([
        db.select({ id: promotionCodes.id }).from(promotionCodes).where(and(
            eq(promotionCodes.promotionId, promotionId),
            eq(promotionCodes.isActive, true),
        )).limit(1),
        db.select({ id: promotionEffects.id }).from(promotionEffects).where(and(
            eq(promotionEffects.promotionId, promotionId),
            isNull(promotionEffects.deletedAt),
        )).limit(1),
    ]);
    if (parent.method === "code" && !activeCode[0]) {
        throw new ValidationError("Add a discount code before activating.");
    }
    if (!activeEffect[0]) {
        throw new ValidationError("Add a discount value before activating.");
    }

    const promotion = await loadWithUsage(db, promotionId);
    if (!promotion) throw new NotFoundError("Promotion not found");
    if (promotion.endsAtEpochSeconds !== null && promotion.endsAtEpochSeconds <= evaluatedAtEpochSeconds) {
        throw new ValidationError("Its end date has passed. Set a later end date to turn it on.");
    }
    if (
        promotion.maxRedemptions !== null
        && promotion.redemptionCount >= promotion.maxRedemptions
    ) {
        throw new ValidationError("It has reached its usage limit. Raise the limit to turn it on.");
    }
    if (
        promotion.maxDiscountSpendMinor !== null
        && promotion.discountSpendMinor >= promotion.maxDiscountSpendMinor
    ) {
        throw new ValidationError("It has used up its spending limit. Raise the limit to turn it on.");
    }
}

export async function activatePromotion(
    db: Database,
    promotionId: string,
    expectedRevision: number,
    evaluatedAtEpochSeconds = Math.floor(Date.now() / 1_000),
): Promise<{ id: string; revision: number; status: "active" }> {
    await prepareActivatePromotion(db, promotionId, evaluatedAtEpochSeconds);
    const result = await executePromotionRuleMutationBatch(db, promotionId, expectedRevision, [
        db.update(promotions).set({
            status: "active",
            updatedAt: sql`unixepoch()`,
        }).where(eq(promotions.id, promotionId)),
    ]);
    return { id: promotionId, revision: result.revision, status: "active" };
}

export async function pausePromotion(
    db: Database,
    promotionId: string,
    expectedRevision: number,
): Promise<{ id: string; revision: number; status: "paused" }> {
    const promotion = await getPromotionAggregate(db, promotionId);
    if (!promotion) throw new NotFoundError("Promotion not found");
    if (promotion.status !== "active") {
        throw new ConflictError("Only an active promotion can be paused.");
    }
    const result = await executePromotionRuleMutationBatch(db, promotionId, expectedRevision, [
        db.update(promotions).set({
            status: "paused",
            updatedAt: sql`unixepoch()`,
        }).where(eq(promotions.id, promotionId)),
    ]);
    return { id: promotionId, revision: result.revision, status: "paused" };
}
