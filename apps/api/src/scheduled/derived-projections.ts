// One drift check and repair for the projections triggers keep in step with
// their sources and the catalogue rebuild does not cover: the analytics
// facts and sealed days, recommendation order/product pairs, the inbox
// counters and the discount codes' uses. Run nightly by maintenance and on demand by the
// `dashboard.derived_projections.maintain` operation.
import { sql } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import {
  conversationInboxCountsDriftSql, conversationInboxCountsRebuild,
  promotionUsageDriftSql, promotionUsageRebuild,
  recommendationPairsDriftSql, recommendationPairsRepairStatements,
} from "@scalius/database/derived-projections";
import { sqlText } from "@scalius/database/analytics-rollup";
import { checkAnalyticsRollup, rebuildAnalyticsRollup, sealAnalyticsDays } from "@scalius/core/modules/analytics";

/** Orders a check samples (newest) or a rebuild call covers (id order). */
const ORDERS_PER_CALL = 500;

export interface DerivedProjectionReport {
  sealedDays: number;
  analytics: { drift: number; repaired: boolean };
  recommendations: { drift: number; repaired: boolean };
  inbox: { drift: number; repaired: boolean };
  discountUses: { drift: number; repaired: boolean };
  /** Rebuild only: the cursor to pass back until `done`. */
  nextAfterOrderId?: string | null;
  done?: boolean;
}

const statement = (db: Database, text: string) => db.run(sql.raw(text.replace(/;\s*$/, "")));
const drift = async (db: Database, text: string) => Number((await db.all<{ drift: number }>(sql.raw(text)))[0]?.drift ?? 0);

/**
 * Rewrites the recommendation pairs of `orderIds`. Only the background
 * recommendation refresh reads them, so no cache key advances.
 */
async function repairRecommendationPairs(db: Database, orderIds: string): Promise<void> {
  await safeBatch(db, recommendationPairsRepairStatements(orderIds).map((text) => statement(db, text)));
}

/**
 * Checks a sample (the newest orders, the last week's sealed days, every
 * inbox counter and discount code) and, with `repair`, rewrites what differs. With `rebuild`,
 * recomputes the next ORDERS_PER_CALL orders after `afterOrderId` instead of
 * the sample; call again with the returned cursor until `done`.
 */
export async function maintainDerivedProjections(
  db: Database,
  options: { repair?: boolean; rebuild?: boolean; afterOrderId?: string | null; now?: Date } = {},
): Promise<DerivedProjectionReport> {
  const repair = options.repair ?? true;
  // Every unsealed day, older ones a late write unsealed included (the minute
  // sweep seals only the days after the newest sealed one).
  const sealedDays = await sealAnalyticsDays(db, options.now ?? new Date(), { holes: true });
  let analytics: DerivedProjectionReport["analytics"];
  let orderIds = `SELECT id FROM orders ORDER BY created_at DESC, id DESC LIMIT ${ORDERS_PER_CALL}`;
  let cursor: Pick<DerivedProjectionReport, "nextAfterOrderId" | "done"> = {};
  if (options.rebuild) {
    const after = options.afterOrderId ?? null;
    const page = await rebuildAnalyticsRollup(db, { afterOrderId: after });
    analytics = { drift: 0, repaired: true };
    orderIds = `SELECT id FROM orders WHERE ${after === null ? "1 = 1" : `id > ${sqlText(after)}`} ORDER BY id LIMIT ${ORDERS_PER_CALL}`;
    cursor = { nextAfterOrderId: page.nextAfterOrderId, done: page.done };
  } else {
    analytics = await checkAnalyticsRollup(db, { repair, now: options.now });
  }
  const recommendationDrift = await drift(db, recommendationPairsDriftSql(orderIds));
  if ((repair || options.rebuild) && recommendationDrift > 0) await repairRecommendationPairs(db, orderIds);
  // Both counter tables in one statement.
  const [counters] = await db.all<{ inbox: number; uses: number }>(sql.raw(`SELECT (${conversationInboxCountsDriftSql}) AS inbox, (${promotionUsageDriftSql}) AS uses`));
  const repairCounter = async (found: number, rebuild: readonly string[]) => {
    const repaired = (repair || Boolean(options.rebuild)) && found > 0;
    if (repaired) await safeBatch(db, rebuild.map((text) => statement(db, text)));
    return { drift: found, repaired };
  };
  return {
    sealedDays,
    analytics,
    recommendations: { drift: recommendationDrift, repaired: (repair || Boolean(options.rebuild)) && recommendationDrift > 0 },
    inbox: await repairCounter(Number(counters?.inbox ?? 0), conversationInboxCountsRebuild),
    discountUses: await repairCounter(Number(counters?.uses ?? 0), promotionUsageRebuild),
    ...cursor,
  };
}
