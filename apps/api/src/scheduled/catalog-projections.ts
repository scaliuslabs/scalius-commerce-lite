// Nightly catalogue maintenance, run from the cron once a store day, from
// 02:00 store time on (20:00 UTC for Dhaka):
//
// 1. `product_sales_stats` from the last 30 days of real order lines (the
//    home page's "popular" list and the recommendation ranking's signal);
// 2. a drift check of the catalogue projections over a rotating window of
//    products (storeLimits().background.catalogDriftCheckPerNight): drifted
//    products are repaired in place, and any drift requests a full rebuild
//    lap (background/catalog.ts), since it means some write skipped them;
// 3. recommendation refreshes for products sold in the last day. Every other
//    public product is visited by the recommendation rotation.
import type { Database } from "@scalius/database/client";
import { getDb } from "@scalius/database/client";
import { claimSystemKv, deleteSystemKv, getSystemKv, putSystemKv, replaceSystemKv } from "@scalius/core/utils/system-kv";
import {
  recentlySoldPublicProducts,
  refreshProductRecommendations,
  refreshProductSalesStats,
} from "@scalius/core/modules/catalog";
import { storeLimits } from "@scalius/shared/capacity";
import { sha256Hex } from "@scalius/shared/hash";
import { commerceCalendarDateKey, commerceWallTimeToEpoch } from "@scalius/shared/commerce-time";
import { requestCatalogProjectionRebuild } from "../background/catalog";

/** The store-time hour from which a day's nightly pass is due. */
const NIGHTLY_CATALOG_STORE_HOUR = 2;
const HOUR_MS = 60 * 60 * 1_000;
/**
 * `system_kv` row: the store day whose nightly pass is done (`2026-12-25`), or
 * begun and not done, with how often (`2026-12-25:2`).
 */
export const NIGHTLY_PASS_KEY = "scheduled:nightly-pass";
/** Runs a day that begin the pass. One that fails every time is given up until tomorrow, so it never works all day unseen. */
export const NIGHTLY_PASS_TRIES = 3;

/** `system_kv` row: the Worker version whose post-deploy projection check ran. */
export const PROJECTIONS_REBUILT_FOR_VERSION_KEY = "catalog:projections:rebuilt-for-version";
/** `system_kv` row: the hash of the projection definition the stored projections were built with. */
const PROJECTION_DEFINITION_KEY = "catalog:projections:definition";

/** How many runs try a version's private pages compile that throws before it is settled for the version. */
export const PRIVATE_PAGES_COMPILE_TRIES = 3;
/** `system_kv` row: the product id the nightly drift check continues after ("" = from the start). */
export const PROJECTION_DRIFT_CURSOR_KEY = "catalog:projections:drift-cursor";

/**
 * The post-deploy settle, one maintenance step for everything a new API
 * version must do once: a settled version costs a run one read of
 * `PROJECTIONS_REBUILT_FOR_VERSION_KEY` and nothing else.
 *
 * 1. The first run requests one full projection rebuild when the projection's
 *    definition changed (`catalogProjectionDefinition`): migrations apply
 *    before the new Worker goes live, so a write the previous version
 *    committed in between wrote the old definition. An unchanged definition
 *    requests nothing, so a store that deploys often never keeps a
 *    whole-catalogue lap running. The version and the definition are each
 *    claimed in the database first (compare-and-set), so overlapping ticks
 *    request it once.
 * 2. The published theme's private pages compiled with this version's checker
 *    (`recompilePublishedPrivatePages`), independent of the rebuild. Each try
 *    is counted before it starts (`<version>:theme:<tries>`), so a run stopped
 *    inside the compile (the CPU limit ends a run before any catch) still
 *    counts: after `PRIVATE_PAGES_COMPILE_TRIES` the stage gives way, and the
 *    stages after it are never starved.
 * 3. Every installed app's buyer-page sheet checked by this version's checker
 *    (`recheckBuyerChromeAfterDeploy`, one parse a run: `<version>:chrome`).
 *    Once the theme stage is done the value says so first, so a sheets run
 *    that fails is tried again alone.
 *
 * A run does at most one piece of heavy work: a run that compiled the pages
 * (or whose compile threw) leaves the sheets to the next run.
 */
export async function requestPostDeployProjectionRebuild(env: Env): Promise<boolean> {
  const version = env.CF_VERSION_METADATA?.id;
  if (!version) return false;
  const db = getDb(env);
  const current = await getSystemKv(db, PROJECTIONS_REBUILT_FOR_VERSION_KEY);
  if (current === version) return false;
  const chrome = `${version}:chrome`;
  if (current === chrome) {
    await recheckBuyerChromeStage(env, db, version);
    return false;
  }
  const pending = `${version}:theme:`;
  const begun = current?.startsWith(pending) ? Number(current.slice(pending.length)) || 0 : null;
  const tries = (begun ?? 0) + 1;
  let requested = false;
  if (begun === null) {
    // First tick of this version: claimed (compare-and-set) so overlapping ticks rebuild once, its compile counted.
    if (!(await claimSystemKv(db, PROJECTIONS_REBUILT_FOR_VERSION_KEY, `${pending}1`))) return false;
    const { catalogProjectionDefinition } = await import("@scalius/core/modules/products");
    const definition = await sha256Hex(catalogProjectionDefinition(db));
    if (await claimSystemKv(db, PROJECTION_DEFINITION_KEY, definition)) {
      await requestCatalogProjectionRebuild(db);
      requested = true;
    }
  } else if (tries > PRIVATE_PAGES_COMPILE_TRIES) {
    // No run finished the compile in its tries (it threw, raced, or was stopped): its pages keep the default
    // look until the merchant publishes, recorded as refused with why, which the theme page shows; this run,
    // with no heavy work done, checks the sheets.
    try {
      const { refuseUnfinishedPrivatePages } = await import("@scalius/core/modules/settings");
      const pages = await refuseUnfinishedPrivatePages(db);
      console.warn(`[scheduled] Private pages compile did not finish; settled for this version${pages.length > 0 ? ` (refused on ${pages.join(", ")})` : ""}`);
    } catch (error) {
      console.warn("[scheduled] Private pages compile did not finish; its refusal was not recorded", error instanceof Error ? error.name : "unknown");
    }
    await putSystemKv(db, PROJECTIONS_REBUILT_FOR_VERSION_KEY, chrome);
    await recheckBuyerChromeStage(env, db, version);
    return false;
  } else {
    await putSystemKv(db, PROJECTIONS_REBUILT_FOR_VERSION_KEY, `${pending}${tries}`);
  }
  // A transient failure is tried again next tick; a theme that cannot be read moves on with one log line for
  // this version. A page this checker refuses is recorded in the published document with why
  // (`compiled.refused`), which the theme page shows the merchant; the log line names only the pages and
  // reason codes.
  try {
    const { recompilePublishedPrivatePages } = await import("@scalius/core/modules/settings");
    const result = await recompilePublishedPrivatePages(db);
    if (result.outcome === "refused") console.warn(`[scheduled] Private pages for this version: refused on ${result.pages.join(", ")} (${result.reasons.join(", ")}); each draws the store's default look until the merchant saves`);
    else if (result.outcome !== "none" && result.outcome !== "current") console.log(`[scheduled] Private pages for this version: ${result.outcome}`);
    // A compile a publish raced wrote nothing: the next run compiles again (a counted try).
    if (result.outcome === "raced") return requested;
    await putSystemKv(db, PROJECTIONS_REBUILT_FOR_VERSION_KEY, chrome);
    // Nothing compiled: this run checks the sheets too.
    if (result.outcome !== "recompiled" && result.outcome !== "refused") await recheckBuyerChromeStage(env, db, version);
  } catch (error) {
    console.warn(`[scheduled] Private pages compile failed; ${tries < PRIVATE_PAGES_COMPILE_TRIES ? "retried" : "settled"} next run`, error instanceof Error ? error.name : "unknown");
  }
  return requested;
}

/** `system_kv` row the buyer-page sheet sweep this stage replaced left behind (beta.8 to rc.1): removed once a version settles. */
const RETIRED_BUYER_CHROME_SWEEP_KEY = "buyer-chrome-checked-for";

/**
 * The sheets stage: the version settles once no release is left to check. A run that leaves releases to check
 * writes nothing here; one that fails leaves the value too, and the next run tries again (each release counts
 * its own tries, `BUYER_CHROME_CHECK_TRIES`).
 */
async function recheckBuyerChromeStage(env: Env, db: Database, version: string): Promise<void> {
  try {
    const { recheckBuyerChromeAfterDeploy } = await import("../plugins/buyer-chrome-check");
    const result = await recheckBuyerChromeAfterDeploy(env, db);
    if (result.checked > 0) console.log(`[scheduled] Buyer-page sheets checked: ${result.checked}, refused=${result.refused}, remaining=${result.remaining}`);
    if (result.remaining > 0) return;
    await deleteSystemKv(db, RETIRED_BUYER_CHROME_SWEEP_KEY);
    await putSystemKv(db, PROJECTIONS_REBUILT_FOR_VERSION_KEY, version);
  } catch (error) {
    console.warn("[scheduled] Buyer-page sheet check failed; retried next run", error instanceof Error ? error.name : "unknown");
  }
}

/**
 * The nightly drift check: the next window of products after the stored
 * cursor (wrapping at the end), each compared with its sources and repaired
 * when it differs. Any drift requests a full rebuild lap. Returns the
 * products checked and repaired.
 */
async function checkCatalogProjectionsNightly(db: Database): Promise<{ checked: number; repaired: number }> {
  const { checkCatalogProjectionDrift } = await import("@scalius/core/modules/products");
  const after = (await getSystemKv(db, PROJECTION_DRIFT_CURSOR_KEY)) || null;
  const result = await checkCatalogProjectionDrift(db, { afterProductId: after, limit: storeLimits().background.catalogDriftCheckPerNight });
  await putSystemKv(db, PROJECTION_DRIFT_CURSOR_KEY, result.done ? "" : result.nextAfterProductId ?? "");
  if (result.repaired.length > 0) await requestCatalogProjectionRebuild(db);
  return { checked: result.checked, repaired: result.repaired.length };
}

/**
 * The store day whose pass is due at `at`: today's from 02:00 in the store's
 * zone on (or just after the gap, on a night the clocks skip it), else yesterday's.
 */
export function nightlyPassDay(at: number, timeZone: string): string {
  const today = commerceCalendarDateKey(timeZone, at);
  const start = commerceWallTimeToEpoch(timeZone, today, NIGHTLY_CATALOG_STORE_HOUR, 0);
  return start === null || at >= start * 1000 ? today : new Date(Date.parse(today) - 24 * HOUR_MS).toISOString().slice(0, 10);
}

/**
 * The day whose nightly pass this tick runs, or null. Asked on the hour's
 * first tick, by one read: a missed tick, a restored store and a pass that
 * died are caught up within the hour. The try is counted before it starts, by
 * whichever tick moves the row first, so two at once run it once and a run
 * the host ends still counts.
 */
export async function claimNightlyPass(db: Database, scheduledAt: number | undefined, timeZone: string): Promise<string | null> {
  if (scheduledAt === undefined || !Number.isFinite(scheduledAt) || scheduledAt % HOUR_MS >= 60_000) return null;
  const day = nightlyPassDay(scheduledAt, timeZone);
  const kept = await getSystemKv(db, NIGHTLY_PASS_KEY);
  const [last = "", tries] = kept?.split(":") ?? [];
  // A later day is kept when the store's time zone moved back.
  if (last > day || (last === day && (!tries || Number(tries) >= NIGHTLY_PASS_TRIES))) return null;
  const begun = last === day ? Number(tries) : 0;
  if (!(await replaceSystemKv(db, NIGHTLY_PASS_KEY, kept, `${day}:${begun + 1}`))) return null;
  if (begun > 0) console.warn(`[scheduled] The nightly pass of ${day} did not finish; try ${begun + 1} of ${NIGHTLY_PASS_TRIES}`);
  return day;
}

/** The whole pass is done. */
export const finishNightlyPass = (db: Database, day: string): Promise<void> => putSystemKv(db, NIGHTLY_PASS_KEY, day);

export async function runNightlyCatalogMaintenance(
  db: Database,
  scheduledTime: number,
): Promise<{ salesStatsProducts: number; soldRecommendations: number; projectionsChecked: number; projectionsRepaired: number }> {
  const salesStats = await refreshProductSalesStats(db);
  const drift = await checkCatalogProjectionsNightly(db);
  const sold = await recentlySoldPublicProducts(db, {
    soldSince: Math.floor(scheduledTime / 1000) - 86_400,
    limit: storeLimits().background.nightlySoldRecommendationLimit,
  });
  await refreshProductRecommendations(db, sold);
  return {
    salesStatsProducts: salesStats.products,
    soldRecommendations: sold.length,
    projectionsChecked: drift.checked,
    projectionsRepaired: drift.repaired,
  };
}
