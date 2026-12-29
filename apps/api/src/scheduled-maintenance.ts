import { getDb } from "@scalius/database/client";
import { sellableChanges } from "@scalius/database/schema";
import { sql } from "drizzle-orm";
import { runCountingDatabaseCalls, runWithReadObserver, type DatabaseCalls } from "@scalius/database/read-observer";
import { createEventWriteObserver } from "./middleware/event-dispatch";
import { publishRealtime, tableChanges } from "./realtime/publish";
import { compactCacheDeps } from "@scalius/database/cache-dep-writes";
import { sweepReviewRequests } from "@scalius/core/modules/reviews";
import { sweepDigitalUploads } from "@scalius/core/modules/digital";
import { finishStalledMediaDeletes, reconcileExpiredMediaUploads } from "@scalius/core/modules/media";
import { cleanupStaleAbandonedCheckouts } from "@scalius/core/modules/checkout";
import {
  archiveStaleIncompleteOrders,
  ORDER_HISTORY_RETENTION_LIMIT,
  orderHistoryDailyAllowance,
  orderHistoryRowsDeleted,
  pruneOrderHistory,
} from "@scalius/core/modules/orders";
import { notificationOutboxDueProbes, pruneStaffAlerts, sendAdPurchasesHeldNotice, sendUnreadableSettingsNotice } from "@scalius/core/modules/notifications";
import { sealAnalyticsDays } from "@scalius/core/modules/analytics";
import { sweepAutoFulfilment, sweepExpiredShipmentClaims } from "@scalius/core/modules/fulfilment";
import { channelPhotoDueProbes, sweepOrphanConversationAttachments } from "@scalius/core/modules/conversations";
import { appFileDueProbe, sweepAppFiles } from "@scalius/core/modules/app-files";
import { buyerUploadDueProbes, sweepBuyerUploads } from "@scalius/core/modules/buyer-uploads";
import { flushPendingMetaPurchaseOutbox } from "@scalius/core/integrations/meta/purchase-outbox";
import { CAPI_LOG_PURGE_LIMIT, purgeExpiredCapiLogs } from "@scalius/core/integrations/meta/capi-settings";
import { planTrackingSweep } from "@scalius/core/integrations/tracking/deliveries";
import {
  customerErasureDueProbes,
} from "@scalius/core/modules/customers";
import { dueHoldReleases, dueIdleSessionProbes, dueSessionCancelProbes, reconcileDueRefundAttempts, reconcileExternalRefundWebhooks } from "@scalius/core/modules/payments";
import { clearExpiredRows } from "@scalius/core/utils/expired-rows";
import { fitsInRun, limitCost, storeLimits } from "@scalius/shared/capacity";
import { OBJECT_MERCHANT_NAMESPACE, OBJECT_TYPE_ID_PREFIX, parseObjectTypeHandle } from "@scalius/shared/plugins/objects";
import { getCredentialEncryptionKey } from "./utils/encryption-key";
import { appPaymentProvidersLoader } from "./plugins/providers/payment";
import { sendOrderNotificationsForStatus, sendOrderRefundNotification } from "./utils/order-notifications";
import { DRAIN_TICK_MS, dueSweepIndexes, firstSweepRunOfHour, sweepPeriodMinutes } from "./scheduled/slices";
import { type JobCost, type JobShare, shareOfRun } from "./scheduled/job-calls";
import { saveWaitingJobs, takeWaitingJobs, WAITING_JOBS, type WaitingJob } from "./scheduled/waiting-jobs";
import {
  claimNightlyPass,
  finishNightlyPass,
  requestPostDeployProjectionRebuild,
  runNightlyCatalogMaintenance,
} from "./scheduled/catalog-projections";
import { drainCatalogProjectionRebuild, drainFeedFiles, feedFilesDueProbes, projectionRebuildDueProbe, rotateRecommendations } from "./background/catalog";
import { readDueDrains, type DueProbedDrain } from "./scheduled/due-work";
import { dueBulkRunProbes } from "./bulk-runs/due";
import { duePaymentEventProbes } from "./utils/webhook-idempotency";
import { eventOutboxDueProbes, webhookDeliveryDueProbes } from "@scalius/core/modules/events";
import { readMaintenanceCursor } from "./scheduled/cursor";
import { maintainDerivedProjections } from "./scheduled/derived-projections";
import { storeTimeZoneOf } from "./utils/store-time-zone";

export const STALE_INCOMPLETE_ORDER_MAX_AGE_MINUTES = 60;
export const ABANDONED_CHECKOUT_SWEEP_LIMIT = 100;
export const ABANDONED_CHECKOUT_RETENTION_DAYS = 30;
export const EMPTY_ABANDONED_CHECKOUT_MAX_AGE_MINUTES = 60;
/** Due review requests turned into outbox rows per run (Wave B §2.3). */
export const REVIEW_REQUEST_SWEEP_LIMIT = 100;
export const META_PURCHASE_OUTBOX_SWEEP_LIMIT = 25;
const TRACKING_DELIVERY_SWEEP_LIMIT = 10;
const TRACKING_PURGE_SWEEP_LIMIT = 200;
export const REFUND_ATTEMPT_RECONCILIATION_LIMIT = 5;
export const EXPIRED_SHIPMENT_CLAIM_LIMIT = 10;
export const EXTERNAL_REFUND_RECONCILIATION_LIMIT = 5;
export const TAX_DOCUMENT_DRAIN_LIMIT = 10;
export { DRAIN_TICK_MS, dueSweepIndexes, firstSweepRunOfHour, sweepPeriodMinutes } from "./scheduled/slices";

type ScheduledMaintenanceMetadata = {
  cron?: string;
  scheduledTime?: number;
};

type ScheduledRunContext = {
  runId: string;
  startedAt: number;
  cron: string;
  scheduledTime: string;
  scheduledAt: number | undefined;
  /** Whether the tick did work worth a completion line (an idle tick logs nothing). */
  worked: boolean;
};

/**
 * The minute a tick was scheduled for (its start when the trigger gave none):
 * the clock of work that cuts by day, so a delayed or replayed tick, and the
 * budget harness on any day, does the same work.
 */
function tickDate(runContext: ScheduledRunContext): Date {
  return new Date(runContext.scheduledAt ?? runContext.startedAt);
}

/** The hour's first minute (a manual run, without a scheduled time, counts too). */
function isFirstTickOfHour(runContext: ScheduledRunContext): boolean {
  return runContext.scheduledAt === undefined || runContext.scheduledAt % 3_600_000 < 60_000;
}

function createScheduledRunContext(metadata: ScheduledMaintenanceMetadata): ScheduledRunContext {
  const startedAt = Date.now();
  const scheduledDate = typeof metadata.scheduledTime === "number"
    ? new Date(metadata.scheduledTime)
    : null;
  const scheduledTime = scheduledDate && !Number.isNaN(scheduledDate.getTime())
    ? scheduledDate.toISOString()
    : "unknown";

  return {
    runId: `sched_${startedAt.toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
    startedAt,
    cron: metadata.cron ?? "unknown",
    scheduledTime,
    scheduledAt: typeof metadata.scheduledTime === "number" ? metadata.scheduledTime : undefined,
    worked: false,
  };
}

/**
 * Runs one operation of a tick. A failure is always logged; a success only
 * when `logSuccess` says the operation did work (a drain that had due rows),
 * so an idle tick logs nothing. Sweeps log their own summary when they found
 * something.
 */
async function timedScheduledOperation<T>(
  runContext: ScheduledRunContext,
  operation: string,
  fn: () => Promise<T>,
  options: { logSuccess?: boolean } = {},
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await fn();
    if (options.logSuccess) {
      runContext.worked = true;
      console.log(
        `[scheduled] event=scheduled_operation_completed, runId=${runContext.runId}, operation=${operation}, ` +
          `durationMs=${Date.now() - startedAt}`,
      );
    }
    return result;
  } catch (error) {
    console.error(
      `[scheduled] event=scheduled_operation_failed, runId=${runContext.runId}, operation=${operation}, ` +
        `durationMs=${Date.now() - startedAt}`,
      error,
    );
    throw error;
  }
}

async function recordReconciledRefundNotifications(
  db: ReturnType<typeof getDb>,
  notifications: Array<{
    orderId: string;
    notificationType: "refund_processing" | "refund_failed" | "order_refunded" | "order_partially_refunded";
    dedupeKey: string;
    amount: number;
    refundId?: string;
  }>,
): Promise<void> {
  for (const notification of notifications) {
    const result = await sendOrderRefundNotification({
      db,
      // The notification drain sends it on the next tick.
      send: undefined,
      orderId: notification.orderId,
      notificationType: notification.notificationType,
      dedupeKey: notification.dedupeKey,
      source: "refund-reconciliation",
      data: {
        amount: notification.amount,
        ...(notification.refundId ? { refundId: notification.refundId } : {}),
      },
    });

    if (result.skippedReason === "record_failed" || result.skippedReason === "order_missing") {
      console.log(
        `[scheduled] Reconciled refund notification for order ${notification.orderId} ` +
          `not recorded: ${result.skippedReason}`,
      );
    }
  }
}

export async function runScheduledMaintenance(
  env: Env,
  executionCtx: ExecutionContext,
  metadata: ScheduledMaintenanceMetadata = {},
): Promise<void> {
  const runContext = createScheduledRunContext(metadata);
  const run = () => `runId=${runContext.runId}, cron=${runContext.cron}, scheduledTime=${runContext.scheduledTime}, ` +
    `durationMs=${Date.now() - runContext.startedAt}`;

  try {
    await runScheduledMaintenanceInner(env, executionCtx, runContext);
    // An idle tick (nothing due, nothing found) logs nothing: it runs 1,440
    // times a day. The hour's first tick says it ran anyway (a liveness signal).
    if (runContext.worked) console.log(`[scheduled] event=scheduled_run_completed, ${run()}`);
    else if (isFirstTickOfHour(runContext)) console.log(`[scheduled] event=scheduled_heartbeat, ${run()}`);
  } catch (error) {
    console.error(`[scheduled] event=scheduled_run_failed, ${run()}`, error);
    throw error;
  }
}

export interface SweepContext {
  db: ReturnType<typeof getDb>;
  env: Env;
  executionCtx: ExecutionContext;
  runContext: ScheduledRunContext;
  /** The tick whose turn this is (ms): an earlier one for a job that waited. Undefined on a manual run. */
  turnAt: number | undefined;
  /** How much of its work the job may do now. */
  share: JobShare;
  timed: <T>(operation: string, fn: () => Promise<T>, options?: { logSuccess?: boolean }) => Promise<T>;
}

export interface MaintenanceSweep {
  name: string;
  /** What it costs (scheduled/job-calls.ts). */
  cost: JobCost;
  run(context: SweepContext): Promise<void>;
}

/**
 * The sweep rotation (scheduled/slices.ts): Standard capacity runs every job every 15
 * minutes; small capacity runs one job a minute beside the drains, so each job and the
 * drains together fit 50 D1 queries (apps/api/src/maintenance-budget.test.ts).
 * Each job is isolated: one that keeps failing (logged by `timed`) must not
 * starve the jobs after it. The run still fails with the first error once
 * everything has run.
 */
export const MAINTENANCE_SWEEPS: readonly MaintenanceSweep[] = [
  {
    // Each order is a bounded repair (inventory, gift cards), a few per run at small capacity.
    name: "stale_incomplete_order_cleanup",
    cost: { own: 3, limits: ["maintenance.staleOrdersPerRun"] },
    async run({ db, timed, share }) {
      const staleIncompleteCutoff = Math.floor(Date.now() / 1000) - STALE_INCOMPLETE_ORDER_MAX_AGE_MINUTES * 60;
      const cursor = await readMaintenanceCursor(db, "stale-orders");
      const staleIncompleteOrders = await timed("stale_incomplete_order_cleanup", () =>
        archiveStaleIncompleteOrders(db, staleIncompleteCutoff, {
          limit: share.of("maintenance.staleOrdersPerRun"),
          afterOrderId: cursor?.value.orders,
          afterGiftCardOrderId: cursor?.value.giftCards,
        }),
      );
      await cursor.save({ orders: staleIncompleteOrders.lastOrderId, giftCards: staleIncompleteOrders.lastGiftCardOrderId });
      if (
        staleIncompleteOrders.found > 0 ||
        staleIncompleteOrders.failed > 0 ||
        staleIncompleteOrders.hasMore
      ) {
        console.log(
          `[scheduled] Stale incomplete order cleanup: found=${staleIncompleteOrders.found}, ` +
            `archived=${staleIncompleteOrders.archived}, failed=${staleIncompleteOrders.failed}, ` +
            `limit=${staleIncompleteOrders.limit}, hasMore=${staleIncompleteOrders.hasMore}`,
        );
      }
    },
  },
  {
    name: "abandoned_checkout_cleanup",
    cost: { own: 8 },
    async run({ db, timed, share, turnAt }) {
      const abandonedCheckoutCleanup = await timed("abandoned_checkout_cleanup", () =>
        cleanupStaleAbandonedCheckouts(db, Math.floor(Date.now() / 1000), {
          retentionDays: ABANDONED_CHECKOUT_RETENTION_DAYS,
          emptyMaxAgeMinutes: EMPTY_ABANDONED_CHECKOUT_MAX_AGE_MINUTES,
          limit: share.scaled(ABANDONED_CHECKOUT_SWEEP_LIMIT),
          // It weighs every kept cart, so once an hour.
          ...(firstSweepRunOfHour(turnAt, MAINTENANCE_SWEEPS.length) ? { keepBytes: storeLimits().maintenance.unorderedCartBytes } : {}),
        }),
      );
      if (
        abandonedCheckoutCleanup.scannedExpired > 0 ||
        abandonedCheckoutCleanup.deletedExpired > 0 ||
        abandonedCheckoutCleanup.scannedEmpty > 0 ||
        abandonedCheckoutCleanup.deletedEmpty > 0 ||
        abandonedCheckoutCleanup.hasMore
      ) {
        console.log(
          `[scheduled] Abandoned checkout cleanup: scannedExpired=${abandonedCheckoutCleanup.scannedExpired}, ` +
            `deletedExpired=${abandonedCheckoutCleanup.deletedExpired}, ` +
            `scannedEmpty=${abandonedCheckoutCleanup.scannedEmpty}, ` +
            `deletedEmpty=${abandonedCheckoutCleanup.deletedEmpty}, ` +
            `limit=${abandonedCheckoutCleanup.limit}, hasMore=${abandonedCheckoutCleanup.hasMore}`,
        );
      }
    },
  },
  {
    // Due review requests become outbox rows; the next notification flush sends them.
    name: "review_request_sweep",
    cost: { own: 8 },
    async run({ db, timed, share }) {
      const reviewRequests = await timed("review_request_sweep", () =>
        sweepReviewRequests(db, { limit: share.scaled(REVIEW_REQUEST_SWEEP_LIMIT) }),
      );
      if (reviewRequests.queued > 0 || reviewRequests.skipped > 0) {
        console.log(
          `[scheduled] Review request sweep: queued=${reviewRequests.queued}, skipped=${reviewRequests.skipped}`,
        );
      }
    },
  },
  {
    // Automatic fulfilment backstop: settled orders whose digital or gift-card
    // lines were not handed over. The mail it queues (keys, gift cards, the
    // staff key-exhausted alert) goes out with the next notification flush.
    name: "auto_fulfil_sweep",
    cost: { own: 3, limits: ["background.autoFulfilPerRun"] },
    async run({ db, env, timed, share }) {
      // A cursor walks the awaiting orders, so a poison order is retried on
      // wrap without keeping a later healthy order behind it.
      const cursor = await readMaintenanceCursor(db, "auto-fulfil");
      const autoFulfil = await timed("auto_fulfil_sweep", () => sweepAutoFulfilment(db, undefined, {
        credentialEncryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
      }, { limit: share.of("background.autoFulfilPerRun"), afterOrderId: cursor.value.orders }));
      await cursor.save({ orders: autoFulfil.lastOrderId });
      if (autoFulfil.scanned > 0 || autoFulfil.failed > 0) {
        console.log(
          `[scheduled] Auto-fulfil sweep: scanned=${autoFulfil.scanned}, ` +
            `fulfilled=${autoFulfil.fulfilled}, failed=${autoFulfil.failed}`,
        );
      }
    },
  },
  {
    // Conversation images uploaded but never attached within an hour.
    name: "conversation_attachment_sweep",
    cost: { own: 5, limits: ["maintenance.orphanAttachmentsPerRun"] },
    async run({ db, env, timed, share }) {
      const cursor = await readMaintenanceCursor(db, "orphan-attachments");
      const orphanAttachments = await timed("conversation_attachment_sweep", () =>
        sweepOrphanConversationAttachments(db, env.BUCKET, { limit: share.of("maintenance.orphanAttachmentsPerRun"), afterId: cursor.value.rows }),
      );
      await cursor.save({ rows: orphanAttachments.lastId });
      if (orphanAttachments.scanned > 0) {
        console.log(
          `[scheduled] Conversation attachment sweep: scanned=${orphanAttachments.scanned}, deleted=${orphanAttachments.deleted}`,
        );
      }
    },
  },
  {
    // Uploads abandoned for 24 hours: digital files (Wave B §3.1), then Files
    // library uploads past their expiry and permanent deletes that stopped
    // halfway. One job, so the rotation keeps its length.
    name: "upload_sweep",
    cost: { own: 6, limits: ["maintenance.digitalUploadsPerState", "maintenance.mediaRowsPerRun"] },
    async run({ db, env, timed, share }) {
      const cursor = await readMaintenanceCursor(db, "digital-uploads");
      const limit = share.of("maintenance.digitalUploadsPerState");
      const digitalUploads = await timed("digital_upload_sweep", () =>
        sweepDigitalUploads(db, env.BUCKET, {
          limit,
          afterUploadingId: cursor.value.uploading,
          afterReplacedId: cursor.value.replaced,
        }),
      );
      await cursor.save({ uploading: digitalUploads.lastUploadingId, replaced: digitalUploads.lastReplacedId });
      const mediaRows = share.of("maintenance.mediaRowsPerRun");
      const mediaUploads = await timed("media_upload_expiry", () => reconcileExpiredMediaUploads(db, env.BUCKET, mediaRows));
      const mediaDeletes = await timed("media_delete_finish", () => finishStalledMediaDeletes(db, env.BUCKET, mediaRows));
      if (digitalUploads.aborted > 0 || mediaUploads.scanned > 0 || mediaDeletes.scanned > 0) {
        console.log(
          `[scheduled] Upload sweep: digitalAborted=${digitalUploads.aborted}, ` +
            `mediaExpired=${mediaUploads.expired}, mediaCompleted=${mediaUploads.completed}, mediaRetry=${mediaUploads.retrySessionIds.length}, ` +
            `mediaDeletesFinished=${mediaDeletes.finished}/${mediaDeletes.scanned}`,
        );
      }
    },
  },
  {
    // Server tracking (audit spec S4): Meta Purchase CAPI rows, then GA4 and
    // TikTok deliveries due a retry, then the tracking snapshots past their
    // 8 days and finished deliveries past 90. One job, so the rotation keeps
    // its length; the GA4/TikTok share stays small at small capacity (2 rows a run).
    name: "tracking_outbox_flush",
    cost: { own: 4, scaled: { database: 100, outside: 35 } },
    async run({ db, env, timed, runContext, share, turnAt }) {
      const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
      // One D1 call when idle: Meta's due rows, GA4/TikTok's and both purges.
      const trackingSweep = planTrackingSweep(db, {
        storefrontUrl: env.STOREFRONT_URL,
        encryptionKey,
        limit: share.scaled(TRACKING_DELIVERY_SWEEP_LIMIT),
        purgeLimit: share.scaled(TRACKING_PURGE_SWEEP_LIMIT),
        // Snapshots live 8 days: purging on the hour's first run is enough.
        purge: firstSweepRunOfHour(turnAt, MAINTENANCE_SWEEPS.length),
      });
      const metaPurchaseOutbox = await timed("meta_purchase_outbox_flush", () =>
        flushPendingMetaPurchaseOutbox({
          db,
          storefrontUrl: env.STOREFRONT_URL,
          encryptionKey,
          limit: share.scaled(META_PURCHASE_OUTBOX_SWEEP_LIMIT),
          batchWith: trackingSweep.statements,
        }),
      );
      if (
        metaPurchaseOutbox.scanned > 0 ||
        metaPurchaseOutbox.failed > 0 ||
        metaPurchaseOutbox.skipped > 0 ||
        metaPurchaseOutbox.busy > 0
      ) {
        console.log(
          `[scheduled] Meta Purchase outbox flush: scanned=${metaPurchaseOutbox.scanned}, ` +
            `sent=${metaPurchaseOutbox.sent}, failed=${metaPurchaseOutbox.failed}, ` +
            `skipped=${metaPurchaseOutbox.skipped}, held=${metaPurchaseOutbox.held}, busy=${metaPurchaseOutbox.busy}`,
        );
      }
      const tracking = await timed("tracking_delivery_flush", () =>
        trackingSweep.finish(metaPurchaseOutbox.batchedResults),
      );
      if (tracking.scanned > 0 || tracking.signalsPurged > 0 || tracking.deliveriesPurged > 0) {
        console.log(
          `[scheduled] Tracking deliveries: scanned=${tracking.scanned}, sent=${tracking.sent}, ` +
            `failed=${tracking.failed}, skipped=${tracking.skipped}, deferred=${tracking.deferred}, ` +
            `signalsPurged=${tracking.signalsPurged}, deliveriesPurged=${tracking.deliveriesPurged}`,
        );
      }
      for (const destination of tracking.waitingForSettings) {
        await sendAdPurchasesHeldNotice(db, env, destination).catch((error: unknown) => {
          console.error("[scheduled] Staff notice of held ad purchases failed:", error instanceof Error ? error.name : "error");
        });
      }
    },
  },
  {
    // Order locks a dead invocation left behind: refund attempts, then courier
    // booking claims whose lease ran out (one job, so the rotation keeps its
    // length). A booked attempt is finished, a dead one becomes a courier
    // confirmation on the order, an empty one is released.
    name: "refund_attempt_reconciliation",
    cost: { own: 5, limits: ["maintenance.bookedClaimsPerRun"], scaled: { database: 25, outside: 10 } },
    async run({ db, env, executionCtx, timed, share }) {
      // Money first. A refund this pass finalized (which can cancel its order
      // and release its stock) or failed costs what finishing a booking does,
      // so it takes one of the run's bookings: at small capacity (one a run) such a run
      // leaves the dead booking first in line for the next. A refund the
      // provider still reports processing is a cheap re-check and takes none,
      // so a long-pending refund never starves the bookings. A refund pass
      // that throws stopped before its work (its due read), and the claims
      // still run in full.
      const refundLimit = share.scaled(REFUND_ATTEMPT_RECONCILIATION_LIMIT);
      let refundsWorked = 0;
      let refundFailure: unknown = null;
      try {
        const refundReconciliation = await timed("refund_attempt_reconciliation", () =>
          reconcileDueRefundAttempts(db, {
            encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
            limit: refundLimit,
            providers: appPaymentProvidersLoader(env, db, executionCtx),
          }),
        );
        refundsWorked = refundReconciliation.finalized + refundReconciliation.failed;
        if (refundReconciliation.refundNotifications.length > 0) {
          await timed("refund_reconciliation_notification_record", () =>
            recordReconciledRefundNotifications(db, refundReconciliation.refundNotifications),
          );
        }
        if (
          refundReconciliation.scanned > 0 ||
          refundReconciliation.failed > 0 ||
          refundReconciliation.deferred > 0 ||
          refundReconciliation.errors.length > 0 ||
          refundReconciliation.hasMore
        ) {
          console.log(
            `[scheduled] Refund reconciliation: scanned=${refundReconciliation.scanned}, ` +
              `claimed=${refundReconciliation.claimed}, finalized=${refundReconciliation.finalized}, ` +
              `failed=${refundReconciliation.failed}, deferred=${refundReconciliation.deferred}, ` +
              `errors=${refundReconciliation.errors.length}, limit=${refundReconciliation.limit}, ` +
              `hasMore=${refundReconciliation.hasMore}`,
          );
        }
      } catch (error) {
        refundFailure = error;
      }
      // A cursor walks the expired claims, so one that keeps failing never holds the others back.
      const claimCursor = await readMaintenanceCursor(db, "shipment-claims");
      const claims = await timed("expired_shipment_claim_sweep", () =>
        sweepExpiredShipmentClaims(db, {
          limit: share.scaled(EXPIRED_SHIPMENT_CLAIM_LIMIT),
          afterOrderId: claimCursor.value.orders,
          // Finishing a booking ships its order: Small capacity affords one a run, less the refunds worked on.
          maxFinalized: Math.max(0, share.of("maintenance.bookedClaimsPerRun") - refundsWorked),
        }),
      );
      await claimCursor.save({ orders: claims.lastOrderId });
      for (const booked of claims.finalized) {
        if (!booked.orderStatusChanged) continue;
        // The notification drain sends it on the next tick.
        await sendOrderNotificationsForStatus({
          db,
          send: undefined,
          orderIds: [booked.orderId],
          newStatus: booked.orderStatus,
          parcelByOrderId: { [booked.orderId]: booked },
          source: "expired-shipment-claim-sweep",
        });
      }
      if (claims.scanned > 0) {
        console.log(
          `[scheduled] Expired shipment claims: scanned=${claims.scanned}, released=${claims.released}, ` +
            `finalized=${claims.finalized.length}, held=${claims.held}, failed=${claims.failed}, waiting=${claims.waiting}`,
        );
      }
      // The refund pass's failure (already logged by its operation) fails the job.
      if (refundFailure) throw refundFailure;
    },
  },
  {
    name: "external_refund_reconciliation",
    cost: { own: 4, scaled: { database: 100, outside: 15 } },
    async run({ db, env, executionCtx, timed, share }) {
      const externalRefunds = await timed("external_refund_reconciliation", () =>
        reconcileExternalRefundWebhooks(db, {
          encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
          limit: share.scaled(EXTERNAL_REFUND_RECONCILIATION_LIMIT),
          providers: appPaymentProvidersLoader(env, db, executionCtx),
        }),
      );
      if (externalRefunds.refundNotifications.length > 0) {
        await timed("external_refund_notification_record", () =>
          recordReconciledRefundNotifications(db, externalRefunds.refundNotifications),
        );
      }
      if (
        externalRefunds.scanned > 0 ||
        externalRefunds.imported > 0 ||
        externalRefunds.deferred > 0 ||
        externalRefunds.errors.length > 0 ||
        externalRefunds.hasMore
      ) {
        console.log(
          `[scheduled] External refund reconciliation: scanned=${externalRefunds.scanned}, ` +
            `imported=${externalRefunds.imported}, finalized=${externalRefunds.finalized}, ` +
            `skipped=${externalRefunds.skipped}, deferred=${externalRefunds.deferred}, ` +
            `errors=${externalRefunds.errors.length}, limit=${externalRefunds.limit}, ` +
            `hasMore=${externalRefunds.hasMore}`,
        );
      }
      // App tax-provider documents still owed (commit, void, refund): the
      // provider-side half of orders and refunds, with backoff. One indexed
      // read when none is due.
      const { drainTaxDocumentCommands } = await import("@scalius/core/modules/tax");
      const { backgroundAppProviders } = await import("./plugins/providers/app-providers");
      const apps = backgroundAppProviders(env, db, executionCtx, getCredentialEncryptionKey(env as unknown as Record<string, unknown>));
      const taxDocuments = await timed("tax_document_drain", () =>
        drainTaxDocumentCommands(db, apps, { limit: share.scaled(TAX_DOCUMENT_DRAIN_LIMIT) }),
      );
      if (taxDocuments.scanned > 0) {
        console.log(
          `[scheduled] Tax documents: scanned=${taxDocuments.scanned}, done=${taxDocuments.done}, failed=${taxDocuments.failed}, ` +
            `skipped=${taxDocuments.skipped}, dead=${taxDocuments.dead}, deferred=${taxDocuments.deferred}, busy=${taxDocuments.busy}`,
        );
      }
    },
  },
  {
    // Codes, attempt windows, sessions and short records past their end (core utils/expired-rows.ts): one trip, idle or not.
    name: "expired_rows",
    cost: { own: 1 },
    async run({ db, timed, share }) {
      const done = await timed("expired_rows", () => clearExpiredRows(db, Math.floor(Date.now() / 1000), share.scaled));
      if (Object.keys(done).length > 0) console.log(`[scheduled] Expired rows: ${JSON.stringify(done)}`);
    },
  },
  {
    // Finished UTC days become analytics buckets; until then reports read their facts.
    name: "analytics_seal",
    cost: { own: 6 },
    async run({ db, timed, runContext }) {
      const sealed = await timed("analytics_seal", () => sealAnalyticsDays(db, tickDate(runContext)));
      if (sealed > 0) console.log(`[scheduled] Analytics seal: days=${sealed}`);
    },
  },
  {
    // Bell history no reader or Undo can reach, and alerts no inbox row shows.
    name: "staff_alert_retention",
    cost: { own: 3 },
    async run({ db, timed }) {
      const pruned = await timed("staff_alert_retention", () => pruneStaffAlerts(db, Math.floor(Date.now() / 1000)));
      if (pruned.inbox > 0 || pruned.alerts > 0) {
        console.log(`[scheduled] Staff alert retention: inbox=${pruned.inbox}, alerts=${pruned.alerts}`);
      }
    },
  },
  {
    // Retention of settled events and deliveries, after the dispatch sweep.
    name: "event_outbox_retention",
    cost: { own: 18 },
    async run({ db, env, timed, runContext, share }) {
      const nowSeconds = Math.floor(tickDate(runContext).getTime() / 1000);
      // Independent purges: a failure of one is logged (by `timed`) and
      // rethrown after the others ran, so it never skips them.
      const parts: Array<() => Promise<void>> = [
        async () => {
          const { runScheduledEventRetention } = await import("./events/dispatch");
          const pruned = await timed("event_outbox_retention", () => runScheduledEventRetention(db));
          if (pruned.events > 0 || pruned.deliveries > 0 || pruned.pluginDeliveries > 0) {
            console.log(
              `[scheduled] Event outbox retention: prunedEvents=${pruned.events}, prunedDeliveries=${pruned.deliveries}, ` +
                `prunedPluginDeliveries=${pruned.pluginDeliveries}`,
            );
          }
        },
        async () => {
          // Meta CAPI logs past the store's retention: a bounded share a run (a
          // browser event never deletes).
          const capiLogs = await timed("meta_capi_log_retention", () => purgeExpiredCapiLogs(db, {
            nowSeconds,
            limit: share.scaled(CAPI_LOG_PURGE_LIMIT),
          }));
          if (capiLogs > 0) console.log(`[scheduled] Meta CAPI log retention: deleted=${capiLogs}`);
        },
        async () => {
          const { APP_JOB_RETENTION_LIMIT, pruneFinishedAppJobs } = await import("./bulk-runs/retention");
          const jobs = await timed("app_job_retention", () => pruneFinishedAppJobs(db, { nowSeconds, limit: share.scaled(APP_JOB_RETENTION_LIMIT) }));
          if (jobs > 0) console.log(`[scheduled] App job retention: deleted=${jobs}`);
        },
        async () => {
          // Per-order history past every window that reads it (checkout replays,
          // receipts, notification dedupe, courier updates, review requests): one round trip
          // of five statements, whichever tables have their turn.
          // small capacity caps the rows it deletes a day (storeLimits), so a store with a
          // long history catches up without spending its daily writes.
          const cursor = await readMaintenanceCursor(db, "order-history");
          const allowance = orderHistoryDailyAllowance({
            nowSeconds,
            rowsPerDay: storeLimits().maintenance.retentionRowsPerDay,
            limit: share.scaled(ORDER_HISTORY_RETENTION_LIMIT),
            saved: cursor.value,
          });
          const today = String(allowance.day);
          const { checkoutAttempts = null, notificationReceipts = null, courierUpdates = null, walkedOn = null, sizes = null } = cursor.value;
          // On D1 the first run of a day asks the database's size, which Home reads its pace from, in place of deleting.
          if (cursor.value.day !== today) {
            const { databaseSizesToday } = await import("./scheduled/database-size");
            const todays = await timed("database_size_read", () => databaseSizesToday(db, env, cursor.value, nowSeconds * 1000));
            if (todays !== null) {
              await cursor.save({ checkoutAttempts, notificationReceipts, courierUpdates, day: today, spent: "0", walkedOn, lastPass: null, sizes: todays });
              return;
            }
          }
          if (allowance.limit === 0) return;
          // The message and courier walks run until they reach the end of the day's rows, taking turns with the other tables.
          const walks = walkedOn !== today && cursor.value.lastPass !== "walks";
          const history = await timed("order_history_retention", () => pruneOrderHistory(db, {
            nowSeconds,
            limit: allowance.limit,
            cursors: cursor.value,
            walks,
          }));
          const deleted = orderHistoryRowsDeleted(history);
          await cursor.save({
            ...history.cursors,
            day: today,
            spent: String(allowance.spent + deleted),
            walkedOn: walks && !history.more ? today : walkedOn,
            lastPass: walks && history.more ? "walks" : null,
            sizes,
          });
          if (deleted > 0) {
            console.log(
              `[scheduled] Order history retention: checkoutAttempts=${history.checkoutAttempts}, receipts=${history.receipts}, ` +
                `notifications=${history.notifications}, notificationReceipts=${history.notificationReceipts}, ` +
                `courierUpdates=${history.courierUpdates}, reviewRequests=${history.reviewRequests}`,
            );
          }
        },
      ];
      let failure: unknown;
      for (const part of parts) {
        try {
          await part();
        } catch (error) {
          failure ??= error;
        }
      }
      if (failure !== undefined) throw failure;
    },
  },
  {
    // Plugins (packages/plugin-sdk/docs/apps.md): bundled installations in step with
    // the deployed code (a new deployment syncs on its first tick, see
    // bundled_plugin_sync_after_deploy), then due cron slots (each claimed once).
    name: "plugin_maintenance",
    cost: { own: 10, limits: ["background.pluginCronPerRun"] },
    async run({ db, env, executionCtx, runContext, timed, share, turnAt }) {
      const { runScheduledPluginMaintenance } = await import("./plugins/scheduled");
      const plugins = await timed("plugin_maintenance", () =>
        runScheduledPluginMaintenance(db, env, executionCtx, runContext.scheduledAt, {
          maxRuns: share.of("background.pluginCronPerRun"),
          fxDue: firstSweepRunOfHour(turnAt, MAINTENANCE_SWEEPS.length),
        }));
      const { bundled, cron, fx } = plugins;
      if (fx && fx.markets > 0) {
        console.log(`[scheduled] Market FX refresh: markets=${fx.markets}, changed=${fx.changed}, failed=${fx.failed}`);
      }
      if (bundled.installed.length > 0 || bundled.updated.length > 0 || bundled.failed.length > 0 || cron.due > 0 || cron.expired > 0) {
        console.log(
          `[scheduled] Plugins: installed=${bundled.installed.length}, updated=${bundled.updated.length}, ` +
            `syncFailed=${bundled.failed.length}, cronDue=${cron.due}, cronRan=${cron.ran}, cronFailed=${cron.failed}, ` +
            `cronSkipped=${cron.skipped}, cronDeferred=${cron.deferred}, cronExpired=${cron.expired}, ` +
            `prunedCronRuns=${plugins.prunedCronRuns}`,
        );
      }
    },
  },
  {
    // Every public product's recommendations in turn (background/catalog.ts).
    name: "recommendation_rotation",
    cost: { own: 8 },
    async run({ db, timed }) {
      const refreshed = await timed("recommendation_rotation", () => rotateRecommendations(db));
      if (refreshed > 0) console.log(`[scheduled] Recommendation rotation: refreshed=${refreshed}`);
    },
  },
  {
    // The first runs of a new API version heal writes the previous version
    // committed after the migration, compile the theme's private pages and
    // check the installed apps' buyer-page sheets with this version's
    // checkers; a settled version costs one read (scheduled/catalog-projections.ts).
    name: "post_deploy_projection_rebuild",
    cost: { own: 14 },
    async run({ env, timed }) {
      const requested = await timed("post_deploy_projection_rebuild", () => requestPostDeployProjectionRebuild(env));
      if (requested) console.log("[scheduled] Requested the post-deploy catalogue projection rebuild");
    },
  },
  {
    // Agent access: expired OAuth grants and tokens, sealed artifacts and
    // browser handoffs, pairings and OAuth approvals nobody finished, and requests and pairings
    // that ended without a connection. Cleanup, never on a buyer's path; each
    // part retries on the next turn.
    name: "agent_access_housekeeping",
    cost: { own: 15 },
    async run({ db, env, timed }) {
      const access = await import("@scalius/core/modules/agent-access");
      // The three pairing and authorization steps ask "anything due?" in one
      // statement (null: the probe could not be read, so every step runs).
      let built: ReturnType<typeof access.agentAuthorizationHousekeepingProbes> | undefined;
      const probes = () => (built ??= access.agentAuthorizationHousekeepingProbes(db));
      const probed: DueProbedDrain[] = [
        { name: "agent_access_pairing_expiry", due: () => probes().pairingExpiry },
        { name: "agent_access_authorization_expiry", due: () => probes().authorizationExpiry },
        { name: "agent_access_authorization_purge", due: () => probes().purge },
      ];
      const due = await readDueDrains(db, probed);
      const idle = (operation: string) => due !== null && !due.has(operation) && probed.some((step) => step.name === operation);
      const parts = ([
        ["agent_access_oauth_purge", async () => (await import("./agent-access/oauth")).purgeExpiredOAuthData(env)],
        ["agent_access_artifact_purge", async () => (await import("./agent-access/artifact-delivery")).purgeExpiredAgentArtifacts(env)],
        ["agent_access_handoff_expiry", async () => (await import("./agent-access/browser-handoffs")).expireAgentBrowserHandoffs(db)],
        // Before the purge: an expired pairing gives up its connection, then holds none.
        ["agent_access_pairing_expiry", () => access.expireAgentDevicePairings(db)],
        ["agent_access_authorization_expiry", () => access.expireAgentAuthorizationRequests(db)],
        ["agent_access_authorization_purge", () => access.purgeEndedAgentAuthorizations(db)],
      ] as Array<[string, () => Promise<unknown>]>).filter(([operation]) => !idle(operation));
      // `timed` logs a part's failure; the next part still runs and the
      // failed one retries on the job's next turn.
      for (const [operation, part] of parts) await timed(operation, part).catch(() => undefined);
    },
  },
];

/**
 * Every tick (every minute): the background drains. Each takes its
 * bounded share of due rows (notifications, events and their deliveries,
 * payment-event retries, a requested projection rebuild) and leaves the rest
 * for the next tick. The first attempt of each happened right after the
 * write that created it; these are the retries and the backstop. One
 * statement first asks every drain's probes whether it has due work
 * (scheduled/due-work.ts); a drain without any is skipped, module and all.
 * A drain marked `last` runs after the sweep rotation, the tick's last work,
 * and only every `everyMinutes()` minutes: work that can wait and must never
 * hold up the rest.
 */
export interface BackgroundDrain extends DueProbedDrain {
  /** What it costs (scheduled/job-calls.ts). */
  cost: JobCost;
  run(context: SweepContext): Promise<unknown>;
  /**
   * Goes on with a backlog in what the run has left once every job had its turn: when `run` answered that `more` is
   * due, and while `room` says that the run still pays for one of `limit`.
   */
  rest?: { limit: string; run(context: SweepContext, room: () => boolean): Promise<unknown> };
  last?: { everyMinutes(): number };
}

export const BACKGROUND_DRAINS: ReadonlyArray<BackgroundDrain> = [
  // The apps of a new deploy first (free on every other tick): until then their payment methods are missing from
  // checkout. Then payments: what buyers paid never waits behind messages.
  {
    // A new deployment's bundled apps, in step on its first tick (plugins/scheduled.ts).
    // No probe: after that tick a per-colo hint answers without a query.
    name: "bundled_plugin_sync_after_deploy",
    cost: { own: 5, limits: ["background.bundledAppSyncsPerTick"] },
    async run({ db, env, share }) {
      const { syncBundledPluginsOncePerDeploy } = await import("./plugins/scheduled");
      const result = await syncBundledPluginsOncePerDeploy(db, env, share.of("background.bundledAppSyncsPerTick"));
      if (result && (result.installed.length > 0 || result.updated.length > 0 || result.failed.length > 0)) {
        console.log(`[scheduled] Bundled apps after deploy: installed=${result.installed.length}, updated=${result.updated.length}, failed=${result.failed.length}`);
      }
      return result;
    },
  },
  {
    name: "payment_event_drain",
    cost: { own: 9, limits: ["background.paymentEventsPerDrain"] },
    due: (db) => [...duePaymentEventProbes(db), ...dueSessionCancelProbes(db), ...dueIdleSessionProbes(db), dueHoldReleases(db, 1)],
    async run({ db, env, executionCtx, share }) {
      const { drainPaymentEvents } = await import("./background/payment-events");
      return drainPaymentEvents(db, env, executionCtx, share.of("background.paymentEventsPerDrain"));
    },
  },
  {
    name: "notification_drain",
    // Up to 12 of its own are for messages that waited for a blocked channel (none on a store without any).
    cost: { own: 16, limits: ["background.notificationsPerDrain"] },
    due: (db) => notificationOutboxDueProbes(db),
    async run({ db, env, executionCtx, share }) {
      const { drainNotificationOutbox, releaseWaitingNotifications } = await import("./background/notifications");
      const limit = share.of("background.notificationsPerDrain");
      await releaseWaitingNotifications(db, env, limit);
      return drainNotificationOutbox(db, env, executionCtx, limit);
    },
    rest: {
      limit: "background.notificationsPerDrain",
      async run({ db, env, executionCtx }, room) {
        const { drainNotificationOutbox } = await import("./background/notifications");
        const { notificationsPerDrain, notificationsPerTick } = storeLimits().background;
        return drainNotificationOutbox(db, env, executionCtx, notificationsPerTick - notificationsPerDrain, room);
      },
    },
  },
  {
    // SKUs whose sellable units moved (0298) become events; the drain after this one sends them. The probe walks the key, and binds nothing: D1 takes 100 values in the one statement all probes share.
    name: "sellable_changes_drain",
    cost: { own: 2 },
    due: () => [sql`SELECT 1 FROM ${sellableChanges} WHERE ${sellableChanges.variantId} > '' LIMIT 1`],
    run: async ({ db }) => (await import("@scalius/core/modules/products")).tellSellableChanges(db, storeLimits().background.eventsPerDrain),
  },
  {
    name: "event_drain",
    cost: { own: 8, limits: ["background.deliveriesPerDrain", "background.isolatedEventsPerDrain"] },
    // Due events, webhook deliveries and app event deliveries.
    due: async (db) => [
      ...eventOutboxDueProbes(),
      ...webhookDeliveryDueProbes(db),
      ...(await import("@scalius/core/modules/plugins")).pluginEventDeliveryDueProbes(db),
    ],
    async run({ db, env, executionCtx, share }) {
      const { runScheduledEventMaintenance } = await import("./events/dispatch");
      return runScheduledEventMaintenance(db, env, executionCtx, {
        deliveries: share.of("background.deliveriesPerDrain"),
        isolated: share.of("background.isolatedEventsPerDrain"),
      });
    },
  },
  {
    // An owner told that an AI connection's change waits for their approval (agent-access/approval-notices.ts).
    name: "agent_approval_notice",
    cost: { own: 20 },
    due: async (db) => (await import("./agent-access/approval-notices")).agentApprovalNoticeDueProbes(db),
    run: async ({ db, env, executionCtx }) => (await import("./agent-access/approval-notices")).sendDueAgentApprovalNotices(db, env, executionCtx),
  },
  {
    // Customer erasure's image deletes and saved-method detaches, retried with backoff (background/customer-erasure.ts).
    name: "customer_erasure_drain",
    cost: { own: 20 },
    due: (db) => customerErasureDueProbes(db),
    async run({ db, env, executionCtx }) {
      const { drainCustomerErasure } = await import("./background/customer-erasure");
      return drainCustomerErasure(db, env, { ctx: executionCtx });
    },
  },
  {
    // Buyer uploads no order took within 72 hours, and ordered ones past
    // retention whose order is settled: run only when the probe finds one,
    // so a store without uploads pays nothing for them.
    name: "buyer_upload_sweep",
    cost: { own: 5, limits: ["uploads.sweepPerRun"] },
    due: (db) => buyerUploadDueProbes(db),
    async run({ db, env, share }) {
      const uploads = await sweepBuyerUploads(db, env.BUCKET, { limit: share.of("uploads.sweepPerRun") });
      if (uploads.orphans > 0 || uploads.retained > 0) {
        console.log(`[scheduled] Buyer upload sweep: orphans=${uploads.orphans}, retained=${uploads.retained}`);
      }
      return uploads;
    },
  },
  {
    // Files of apps that ended: run only when the probe finds one.
    name: "app_file_sweep",
    cost: { own: 3, limits: ["uploads.sweepPerRun"] },
    due: (db) => [appFileDueProbe(db)],
    async run({ db, env, share }) {
      const removed = await sweepAppFiles(db, env.BUCKET, { limit: share.of("uploads.sweepPerRun") });
      if (removed > 0) console.log(`[scheduled] App files removed: ${removed}`);
      return removed;
    },
  },
  {
    name: "projection_rebuild_drain",
    cost: { own: 5, limits: ["background.catalogRebuildChunksPerDrain"] },
    due: (db) => [projectionRebuildDueProbe(db)],
    run: ({ db, share }) => drainCatalogProjectionRebuild(db, share.of("background.catalogRebuildChunksPerDrain")),
  },
  {
    // Catalogue feed files: a start inside any file that holds more products
    // than a file lists (background/catalog.ts drainFeedFiles).
    name: "feed_file_drain",
    cost: { own: 3, limits: ["background.feedFileChecksPerDrain"] },
    due: () => feedFilesDueProbes(),
    async run({ db, share }) {
      const result = await drainFeedFiles(db, share.of("background.feedFileChecksPerDrain"));
      if (result.added > 0 || !result.settled) {
        console.log(`[scheduled] Feed files: checked=${result.checked}, added=${result.added}, settled=${result.settled}`);
      }
      return result;
    },
  },
  {
    // Bulk runs larger than one request (routes/admin/resources-bulk.ts) and
    // app background jobs (plugins/jobs.ts): both are due bulk_runs rows, so
    // one probe serves them.
    name: "bulk_run_drain",
    cost: { own: 8, limits: ["background.bulkRunCallsPerDrain"] },
    due: (db) => dueBulkRunProbes(db),
    async run({ db, env, executionCtx, share }) {
      const { drainBulkRuns } = await import("./bulk-runs/engine");
      return drainBulkRuns(db, share.of("background.bulkRunCallsPerDrain"), { env, ctx: executionCtx });
    },
  },
  {
    // PostgreSQL's dependency change log keeps each key's newest row (no query on D1 or Turso).
    name: "cache_dep_compaction",
    cost: { own: 3 },
    run: ({ db }) => compactCacheDeps(db),
  },
  {
    // Indexes and totals an app's update (or a merchant's change of a type) added, built over the records there
    // were (core modules/objects/build.ts), within the day's ceiling on index writes.
    name: "object_build",
    cost: { own: 9, limits: ["background.objectBuildPagesPerDrain"] },
    last: { everyMinutes: () => 1 },
    due: async (db) => (await import("@scalius/core/modules/objects")).objectBuildDueProbes(db),
    async run({ db, runContext, share }) {
      const [{ buildObjectTypes }, { indexWritesDay, readIndexWriteBudget }] = await Promise.all([import("@scalius/core/modules/objects"), import("@scalius/core/search")]);
      const budget = await readIndexWriteBudget(db, runContext.scheduledAt ?? runContext.startedAt, storeLimits().background.indexWritesPerDay);
      const at = runContext.scheduledAt ?? runContext.startedAt;
      const result = await buildObjectTypes(db, { pages: share.of("background.objectBuildPagesPerDrain"), writes: budget.remaining, day: indexWritesDay(at) });
      await budget.charge(result.rowsWritten);
      // The app's page shows its log: a build that lasts says there how far it is, each day.
      const told = [
        ...result.progress.map(({ typeId, percent }) => ({ typeId, level: "info" as const, says: percent === 100 ? "is indexed for the app's update: what it added answers now." : `is being indexed for the app's update: ${percent}% is done. Until then what the update added answers object_index_building; everything else works.` })),
        ...result.blocked.map(({ typeId, message }) => ({ typeId, level: "error" as const, says: `is not indexed yet. ${message}` })),
      ];
      const lines = new Map<string, Array<{ level: "info" | "error"; source: string; message: string }>>();
      for (const { typeId, level, says } of told) {
        const type = parseObjectTypeHandle(typeId.slice(OBJECT_TYPE_ID_PREFIX.length));
        if (type && type.namespace !== OBJECT_MERCHANT_NAMESPACE) lines.set(type.namespace, [...lines.get(type.namespace) ?? [], { level, source: "host", message: `${type.type} ${says}` }]);
      }
      for (const [pluginId, entries] of lines) await (await import("@scalius/core/modules/plugins")).writePluginLogs(db, pluginId, entries);
      console.log(`[scheduled] App records indexed: records=${result.records}, more=${result.more}`);
      return result;
    },
  },
  {
    // Parcels their courier has said nothing of for a while (background/courier-checks.ts): a store with none
    // reads one index entry. After everything else: an ask waits for somebody else's server.
    name: "courier_silent_parcel_drain",
    cost: { own: 6, limits: ["background.courierChecksPerDrain"] },
    last: { everyMinutes: () => 1 },
    due: async (db) => [(await import("@scalius/core/modules/delivery")).silentParcelDueProbe(db, Date.now() / 1000, storeLimits().background.courierSilentHours)],
    async run({ db, env, executionCtx, share }) {
      const [{ askSilentParcels }, { createAppProviderRuntime }, { loadCourierProviders }] = await Promise.all([
        import("./background/courier-checks"), import("./plugins/providers/runtime"), import("./plugins/providers/courier"),
      ]);
      const runtime = createAppProviderRuntime({ env, db, ctx: executionCtx });
      const couriers = () => loadCourierProviders(runtime);
      const result = await askSilentParcels({ env, db, couriers, limit: share.of("background.courierChecksPerDrain") });
      if (result.asked > 0) console.log(`[scheduled] Silent parcels: asked=${result.asked}, moved=${result.moved}`);
      return result;
    },
  },
  {
    // Buyers' photos a chat channel did not give at the first try. After everything else: it waits for somebody else's server.
    name: "channel_photo_drain",
    cost: { own: 2, limits: ["background.channelPhotosPerDrain"] },
    last: { everyMinutes: () => 1 },
    due: () => channelPhotoDueProbes(),
    async run({ db, env, executionCtx, share }) {
      const { drainChannelPhotos } = await import("./background/channel-photos");
      const result = await drainChannelPhotos(env, db, executionCtx, share.of("background.channelPhotosPerDrain"));
      if (result.scanned > 0) console.log(`[scheduled] Chat photos: tried=${result.scanned}, kept=${result.kept}`);
      return result;
    },
  },
  {
    // Search text of rows written before 0219 or by SQL outside the write path: a bounded
    // slice (rows and characters read), after everything else, every few minutes at small capacity.
    name: "search_text_backfill",
    cost: { own: 6 },
    last: { everyMinutes: () => storeLimits().background.searchTextBackfill.everyMinutes },
    due: async (db) => (await import("@scalius/core/search")).searchTextBackfillDueProbes(db),
    async run({ db, runContext }) {
      const { backfillSearchText, readIndexWriteBudget, SEARCH_TEXT_FILLED_ROW_WRITES } = await import("@scalius/core/search");
      // Within the day's ceiling on index writes, shared with the FTS5 fill.
      const budget = await readIndexWriteBudget(db, runContext.scheduledAt ?? runContext.startedAt, storeLimits().background.indexWritesPerDay);
      const limits = storeLimits().background.searchTextBackfill;
      const rows = Math.min(limits.rows, Math.floor(budget.remaining / SEARCH_TEXT_FILLED_ROW_WRITES));
      if (rows <= 0) return { filled: 0, unchanged: 0, failed: 0, more: true };
      const result = await backfillSearchText(db, { ...limits, rows });
      await budget.charge(result.rowsWritten ?? result.filled * SEARCH_TEXT_FILLED_ROW_WRITES + result.unchanged + result.failed);
      console.log(`[scheduled] Search text: filled=${result.filled}, unchanged=${result.unchanged}, failed=${result.failed}, more=${result.more}`);
      return result;
    },
  },
  {
    // D1's FTS5 rows 0219 left to the scheduled fill (stores with more rows than the migration
    // indexes itself): a bounded slice, newest rows first, recreated tables first, until every
    // table is current; the log line is the progress (the dashboard's search shows it too).
    name: "fts5_reindex",
    cost: { own: 10 },
    last: { everyMinutes: () => storeLimits().background.fts5Reindex.everyMinutes },
    due: async (db) => (await import("@scalius/core/search")).fts5ReindexDueProbes(db),
    async run({ db, runContext }) {
      const { readIndexWriteBudget, reindexFts5Slice } = await import("@scalius/core/search");
      // Within the day's ceiling on index writes, shared with the search-text backfill; rows whose
      // form does not change cost a read and pass even when none is left.
      const budget = await readIndexWriteBudget(db, runContext.scheduledAt ?? runContext.startedAt, storeLimits().background.indexWritesPerDay);
      const limits = storeLimits().background.fts5Reindex;
      const result = await reindexFts5Slice(db, { reads: limits.reads, writes: Math.min(limits.writes, budget.remaining) });
      await budget.charge(result.written);
      console.log(`[scheduled] FTS5 fill: read=${result.read}, finished=${result.finished}, ${Object.entries(result.progress).map(([table, at]) => `${table}=${at}`).join(", ")}`);
      return result;
    },
  },
];

/** The drains a tick at `scheduledAt` runs (every one on a manual run): each `last` one only on its minutes. */
function scheduledDrains(scheduledAt: number | undefined): BackgroundDrain[] {
  const minute = scheduledAt === undefined ? undefined : Math.floor(scheduledAt / DRAIN_TICK_MS);
  return BACKGROUND_DRAINS.filter((drain) => !drain.last || minute === undefined || minute % drain.last.everyMinutes() === 0);
}

async function runScheduledMaintenanceInner(
  env: Env,
  executionCtx: ExecutionContext,
  runContext: ScheduledRunContext,
): Promise<void> {
  const db = getDb(env);
  const timed = <T>(operation: string, fn: () => Promise<T>, options?: { logSuccess?: boolean }) =>
    timedScheduledOperation(runContext, operation, fn, options);
  const failures: unknown[] = [];
  const calls: DatabaseCalls = { made: 0 };
  const writes = createEventWriteObserver();
  const counted = <T>(work: () => Promise<T>) => runCountingDatabaseCalls(calls, () => runWithReadObserver(writes, work));
  const publishChanges = () => publishRealtime(env, tableChanges(writes.realtimeTopics));
  const publishAndEnd = async () => {
    await publishChanges();
    if (failures.length > 0) throw failures[0];
  };
  const at = runContext.scheduledAt ?? null;
  const timeZone = storeTimeZoneOf(env);
  const sweepsAt = (minute: number | undefined) => dueSweepIndexes(minute, MAINTENANCE_SWEEPS.length).map((index) => MAINTENANCE_SWEEPS[index]!);

  // Once a store day the nightly pass has the invocation to itself; everything
  // else continues next minute, this minute's sweeps first.
  const night = await counted(() => timed("nightly_pass_claim", () => claimNightlyPass(db, runContext.scheduledAt, timeZone)))
    .catch((error: unknown) => void failures.push(error)) ?? null;
  if (night) {
    runContext.worked = true;
    await counted(async () => {
      const waiting = await takeWaitingJobs(db);
      const missed = sweepsAt(runContext.scheduledAt).filter(({ name }) => !waiting.some(({ job }) => job === name));
      if (waiting.length + missed.length > 0) await saveWaitingJobs(db, [...waiting, ...missed.map(({ name }) => ({ job: name, at }))]);
      await runNightlyPass({ db, env, runContext, timed });
      await finishNightlyPass(db, night);
    }).catch((error: unknown) => failures.push(error));
    await publishAndEnd();
    return;
  }

  const drains = scheduledDrains(runContext.scheduledAt);
  const due = await counted(() => timed("due_work_probe", () => readDueDrains(db, [...drains, WAITING_JOBS])));
  const waited = !due || due.has(WAITING_JOBS.name) ? await counted(() => takeWaitingJobs(db)) : [];

  // The jobs the last tick did not reach (after the nightly pass, the sweeps of its minute), the drains with due work, the rotation's next sweeps (every one on a
  // standard capacity's sweep tick or a manual run), then the drains that can wait.
  const turns = new Map<string, { job: MaintenanceSweep | BackgroundDrain; turnAt: number | null }>();
  const take = (job: MaintenanceSweep | BackgroundDrain, turnAt: number | null) => {
    if (!turns.has(job.name)) turns.set(job.name, { job, turnAt });
  };
  for (const { job, at: missed } of waited) {
    const known = [...BACKGROUND_DRAINS, ...MAINTENANCE_SWEEPS].find(({ name }) => name === job);
    if (known) take(known, missed);
  }
  for (const job of [...drains.filter((drain) => !drain.last), ...sweepsAt(runContext.scheduledAt), ...drains.filter((drain) => drain.last)]) take(job, at);

  const left: WaitingJob[] = [];
  const backlogs: Array<{ drain: BackgroundDrain; context: SweepContext }> = [];
  const probed = calls.made;
  for (const { job, turnAt } of turns.values()) {
    const drain = "due" in job ? job : null;
    // The probe answers for the drains of this minute; one that waited past its own runs to see.
    if (drain && due && drains.includes(drain) && !due.has(drain.name)) continue;
    const spent = { database: calls.made, outside: calls.outside ?? 0 };
    // One call is kept for the list of jobs that wait.
    const share = shareOfRun(job.cost, { ...spent, database: spent.database + 1 }, spent.database + spent.outside === probed);
    if (!share) {
      left.push({ job: job.name, at: turnAt });
      continue;
    }
    const context: SweepContext = { db, env, executionCtx, runContext, turnAt: turnAt ?? undefined, share, timed };
    try {
      // A probed drain runs because it had due rows: its completion is work done.
      // An unprobed one runs every tick and logs only what it found.
      const done = await counted(() => (BACKGROUND_DRAINS.includes(job as BackgroundDrain)
        ? timed(job.name, () => job.run(context), { logSuccess: Boolean(drain) })
        : job.run(context)));
      if ("rest" in job && job.rest && (done as { more?: boolean } | undefined)?.more) backlogs.push({ drain: job, context });
    } catch (error) {
      failures.push(error);
    }
    // An app's own web requests cannot be stated beforehand; they count once made.
    const made = calls.made - spent.database;
    if (made > share.calls.database) console.warn(`[scheduled] ${job.name} made more calls to the database than its share: ${made} of ${share.calls.database}`);
  }

  for (const { drain, context } of backlogs) {
    const { limit, run } = drain.rest!;
    const { each } = limitCost(limit);
    // Besides one item, the list of what is due and the list of jobs that wait.
    const room = () => fitsInRun({ database: calls.made + each.database + 2, outside: (calls.outside ?? 0) + each.outside });
    if (room()) await counted(() => timed(`${drain.name}_backlog`, () => run(context, room))).catch((error: unknown) => failures.push(error));
  }

  if (left.length > 0) {
    console.warn(`[scheduled] the run is full after ${calls.made} database calls: ${left.map(({ job }) => job).join(", ")} go first on the next tick`);
    await counted(() => saveWaitingJobs(db, left)).catch((error: unknown) => failures.push(error));
  }
  await publishAndEnd();
}

/** Sales stats, a catalogue projection drift check, sold products' recommendations, app storage sizes, a sampled drift check of the order projections and a word to staff of saved settings nobody can read. */
async function runNightlyPass({ db, env, runContext, timed }: Pick<SweepContext, "db" | "env" | "runContext" | "timed">): Promise<void> {
  const nightly = await timed("nightly_catalog_maintenance", () =>
    runNightlyCatalogMaintenance(db, runContext.scheduledAt!),
  );
  console.log(
    `[scheduled] Nightly catalogue: salesStatsProducts=${nightly.salesStatsProducts}, ` +
      `soldRecommendations=${nightly.soldRecommendations}, projectionsChecked=${nightly.projectionsChecked}, ` +
      `projectionsRepaired=${nightly.projectionsRepaired}`,
  );
  const { measurePluginStorage } = await import("./plugins/scheduled");
  await timed("plugin_storage_measure", () => measurePluginStorage(db));
  // A sampled drift check of the derived projections, repaired in place.
  const projections = await timed("derived_projection_check", () => maintainDerivedProjections(db, { now: tickDate(runContext) }));
  if (projections.analytics.drift || projections.recommendations.drift || projections.inbox.drift || projections.discountUses.drift) {
    console.log(
      `[scheduled] Derived projections repaired: analytics=${projections.analytics.drift}, ` +
        `recommendations=${projections.recommendations.drift}, inbox=${projections.inbox.drift}, discountUses=${projections.discountUses.drift}`,
    );
  }
  const unreadable = await timed("unreadable_settings_notice", () => sendUnreadableSettingsNotice(db, env));
  if (unreadable.length > 0) console.warn(`[scheduled] Saved settings that do not parse: ${unreadable.join("; ")}`);
}
