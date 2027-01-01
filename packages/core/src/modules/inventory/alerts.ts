// src/lib/inventory/alerts.ts
// Low-stock alert creation and management.
// Called after stock deductions to check if any variant has dropped below threshold.

import { eq, and, asc, ne, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { inventoryRestock, productVariants, productLowStockAlerts, products } from "@scalius/database/schema";
import { safeBatch, type Database } from "@scalius/database/client";
import type { SelectedFields } from "drizzle-orm/sqlite-core";
import {
  buildNeedsRestockCondition,
  catalogBuyerStateRefreshStatementsForSkus,
  effectiveLowStockThresholdSql,
  inventorySettingsDocument,
  isLowStockThresholdEnabled,
  lowStockThresholdSchema,
  operationalSkuRowPredicate,
  storeDefaultLowStockThresholdSql,
  variantOptionLabelSql,
} from "../products";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import { LIST_COUNT_CAP } from "@scalius/shared/pagination";
import { filterEquals, filterNull, inJsonArray } from "../../utils/in-json-array";
import { numberedPagination } from "../../utils/keyset";
import { containsText } from "../../utils/text-match";
import { incomingUnitsSql } from "./inventory-insights";

/**
 * Result of a low-stock check, for observability.
 */
export interface LowStockAlertResult {
  /** Whether stock is currently below threshold */
  isLow: boolean;
  /** Whether a NEW alert was created (first time below threshold) */
  alertCreated: boolean;
  /** Whether a previously resolved alert was re-activated */
  alertReactivated: boolean;
  /** Whether an existing alert was resolved (stock replenished) */
  alertResolved: boolean;
  /** Current available stock (stock - reservedStock) */
  availableStock: number;
  /** The threshold that triggered/resolved the alert */
  threshold: number;
  /** The variant ID checked */
  variantId: string;
  /** The product ID (for notification routing) */
  productId: string;
}

/** A product a buyer can buy: active and not deleted (the alerts list and Home's to-do read the same). */
const buyableProduct = () => sql`EXISTS (
  SELECT 1 FROM ${products}
  WHERE ${and(eq(products.id, productVariants.productId), eq(products.isActive, true), isNull(products.deletedAt))}
)`;

async function resolveInactiveLowStockAlert(
  db: Database,
  variantId: string,
  currentQty?: number,
): Promise<void> {
  await db
    .update(productLowStockAlerts)
    .set({
      ...(currentQty === undefined ? {} : { currentQty }),
      alertStatus: "resolved",
      resolvedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      eq(productLowStockAlerts.variantId, variantId),
      ne(productLowStockAlerts.alertStatus, "resolved"),
    ));
}

/**
 * Check if a variant's available stock has dropped below its threshold.
 * Creates or updates a low-stock alert record accordingly.
 * Resolves existing alerts when stock is replenished above threshold.
 *
 * Returns a result indicating what happened, so callers (e.g. payment
 * processing) can trigger notifications when a new alert is created.
 *
 * Available stock = stock - reservedStock
 */
export async function checkAndAlertLowStock(
  db: Database,
  variantId: string
): Promise<LowStockAlertResult | null> {
  const variant = await db
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      lowStockThreshold: effectiveLowStockThresholdSql(),
      trackInventory: productVariants.trackInventory,
    })
    .from(productVariants)
    // Only a product a buyer can buy is alerted: a draft or deleted one resolves its alert.
    .where(and(
      eq(productVariants.id, variantId),
      operationalSkuRowPredicate(),
      buyableProduct(),
    ))
    .get();

  if (!variant) {
    await resolveInactiveLowStockAlert(db, variantId);
    return null;
  }

  const available = variant.stock - variant.reservedStock;
  // A sold-out SKU always needs review; the alert level that applies (its own,
  // else the store default) also flags low stock.
  const threshold = isLowStockThresholdEnabled(variant.lowStockThreshold)
    ? variant.lowStockThreshold
    : 0;
  if (!variant.trackInventory || (threshold === 0 && available > 0)) {
    await resolveInactiveLowStockAlert(db, variantId, available);
    return null;
  }

  const isLow = available <= threshold;

  const result: LowStockAlertResult = {
    isLow,
    alertCreated: false,
    alertReactivated: false,
    alertResolved: false,
    availableStock: available,
    threshold,
    variantId,
    productId: variant.productId,
  };

  // Find existing alert for this variant
  const existingAlert = await db
    .select({
      id: productLowStockAlerts.id,
      alertStatus: productLowStockAlerts.alertStatus,
    })
    .from(productLowStockAlerts)
    .where(eq(productLowStockAlerts.variantId, variantId))
    .get();

  if (isLow) {
    const now = new Date();

    if (!existingAlert) {
      // Create new alert
      await db.insert(productLowStockAlerts).values({
        id: crypto.randomUUID(),
        variantId,
        productId: variant.productId,
        currentQty: available,
        threshold,
        alertStatus: "active",
        alertSentAt: now,
        createdAt: now,
        updatedAt: now,
      });
      result.alertCreated = true;
    } else if (existingAlert.alertStatus === "resolved") {
      // Re-activate a previously resolved alert
      await db
        .update(productLowStockAlerts)
        .set({
          currentQty: available,
          threshold,
          alertStatus: "active",
          alertSentAt: now,
          acknowledgedAt: null,
          resolvedAt: null,
          updatedAt: sql`unixepoch()`,
        })
        .where(eq(productLowStockAlerts.variantId, variantId));
      result.alertReactivated = true;
    } else {
      // Already active or acknowledged: refresh the quantity and alert level.
      await db
        .update(productLowStockAlerts)
        .set({
          currentQty: available,
          threshold,
          updatedAt: sql`unixepoch()`,
        })
        .where(eq(productLowStockAlerts.variantId, variantId));
    }
  } else if (existingAlert && existingAlert.alertStatus !== "resolved") {
    // Stock is back above threshold — resolve the alert
    await db
      .update(productLowStockAlerts)
      .set({
        currentQty: available,
        alertStatus: "resolved",
        resolvedAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      })
      .where(eq(productLowStockAlerts.variantId, variantId));
    result.alertResolved = true;
  }

  return result;
}

/**
 * `checkAndAlertLowStock` for several SKUs at once, as one read (the SKUs and
 * their alert rows) and at most two writes over one bound JSON list each,
 * however many SKUs: none when no SKU is low and none has an open alert, the
 * common case after an order's stock moves. Same outcome per SKU; no result,
 * since no caller of a set notifies from it.
 */
export async function refreshLowStockAlerts(db: Database, variantIds: readonly string[]): Promise<void> {
  const ids = [...new Set(variantIds)];
  if (ids.length === 0) return;
  const [variants, alerts] = await safeBatch(db, [
    db.select({
      id: productVariants.id,
      productId: productVariants.productId,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      lowStockThreshold: effectiveLowStockThresholdSql(),
      trackInventory: productVariants.trackInventory,
    }).from(productVariants).where(and(
      inJsonArray(productVariants.id, ids),
      operationalSkuRowPredicate(),
      buyableProduct(),
    )),
    db.select({ variantId: productLowStockAlerts.variantId, alertStatus: productLowStockAlerts.alertStatus })
      .from(productLowStockAlerts)
      .where(inJsonArray(productLowStockAlerts.variantId, ids)),
  ] as const);
  const variantById = new Map(variants.map((variant) => [variant.id, variant]));
  const alertByVariant = new Map(alerts.map((alert) => [alert.variantId, alert.alertStatus]));
  // `q`: null for a SKU that is no longer sold or tracked by a buyer's page: its last quantity stays.
  const over: Array<{ v: string; q: number | null }> = [];
  const low: Array<{ i: string; v: string; p: string; q: number; t: number }> = [];
  for (const variantId of ids) {
    const variant = variantById.get(variantId);
    const status = alertByVariant.get(variantId);
    const open = status !== undefined && status !== "resolved";
    const available = variant ? variant.stock - variant.reservedStock : null;
    const threshold = variant && isLowStockThresholdEnabled(variant.lowStockThreshold) ? variant.lowStockThreshold : 0;
    if (!variant || available === null || !variant.trackInventory || available > threshold) {
      if (open) over.push({ v: variantId, q: available });
    } else {
      low.push({ i: crypto.randomUUID(), v: variantId, p: variant.productId, q: available, t: threshold });
    }
  }
  const field = (key: string, type: "TEXT" | "INTEGER") => sql.raw(`CAST(json_extract(alerted.value, '$.${key}') AS ${type})`);
  const reopened = sql`${productLowStockAlerts.alertStatus} = 'resolved'`;
  const writes: unknown[] = [];
  if (low.length > 0) {
    writes.push(db.insert(productLowStockAlerts).select(sql`
      SELECT ${field("i", "TEXT")}, ${field("v", "TEXT")}, ${field("p", "TEXT")}, ${field("q", "INTEGER")}, ${field("t", "INTEGER")},
        'active', unixepoch(), NULL, NULL, unixepoch(), unixepoch()
      FROM json_each(${JSON.stringify(low)}) AS alerted WHERE 1 = 1
    `).onConflictDoUpdate({
      target: productLowStockAlerts.variantId,
      set: {
        currentQty: sql`excluded.current_qty`,
        threshold: sql`excluded.threshold`,
        // One that was over opens again; one that is open or seen stays so.
        alertStatus: sql`CASE WHEN ${reopened} THEN 'active' ELSE ${productLowStockAlerts.alertStatus} END`,
        alertSentAt: sql`CASE WHEN ${reopened} THEN unixepoch() ELSE ${productLowStockAlerts.alertSentAt} END`,
        acknowledgedAt: sql`CASE WHEN ${reopened} THEN NULL ELSE ${productLowStockAlerts.acknowledgedAt} END`,
        resolvedAt: sql`CASE WHEN ${reopened} THEN NULL ELSE ${productLowStockAlerts.resolvedAt} END`,
        updatedAt: sql`unixepoch()`,
      },
    }));
  }
  if (over.length > 0) {
    const now = sql`(SELECT ${field("q", "INTEGER")} FROM json_each(${JSON.stringify(over)}) AS alerted WHERE ${field("v", "TEXT")} = ${sql.raw('"product_low_stock_alerts"."variant_id"')})`;
    writes.push(db.update(productLowStockAlerts).set({
      currentQty: sql`COALESCE(${now}, ${productLowStockAlerts.currentQty})`,
      alertStatus: "resolved",
      resolvedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    }).where(and(inJsonArray(productLowStockAlerts.variantId, over.map((row) => row.v)), ne(productLowStockAlerts.alertStatus, "resolved"))));
  }
  if (writes.length > 0) await safeBatch(db, writes as never);
}

/**
 * Mark a SKU that needs review as seen. The alert row is refreshed from live
 * stock first, so a SKU that went low without one (a new store default, a
 * product-page edit) can be marked too. Returns false when it no longer needs
 * review.
 */
export async function acknowledgeLowStockAlert(
  db: Database,
  variantId: string
): Promise<boolean> {
  await checkAndAlertLowStock(db, variantId);
  const acknowledged = await db
    .update(productLowStockAlerts)
    .set({
      alertStatus: "acknowledged",
      acknowledgedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    })
    .where(
      and(
        eq(productLowStockAlerts.variantId, variantId),
        eq(productLowStockAlerts.alertStatus, "active")
      )
    )
    .returning({ id: productLowStockAlerts.id });
  return acknowledged.length === 1;
}

export type AlertListStatus = "active" | "acknowledged" | "resolved" | "all";

/**
 * The dashboard's restock alerts: the SKUs to restock (`inventory_restock`,
 * kept with each stock write) and, for the views of past alerts, those with an
 * alert row. It never reads the SKUs in good stock, however many there are,
 * and its totals stop at the lists' count cap: Home asks for them on every visit.
 */
export async function listRestockAlerts(db: Database, options: {
  search: string;
  status: AlertListStatus;
  page: number;
  limit: number;
}) {
  const { status, page, limit } = options;
  // Made anew for each use: `union` adds to the very query it is called on.
  const toRestock = () => db.select({ id: inventoryRestock.variantId }).from(inventoryRestock);
  const everAlerted = () => db.select({ id: productLowStockAlerts.variantId }).from(productLowStockAlerts);
  const needs = isNotNull(inventoryRestock.variantId);
  // Marked as seen by the merchant; a stored alert row remembers only that, stock decides the rest.
  const acknowledged = sql`CASE WHEN ${productLowStockAlerts.alertStatus} = 'acknowledged' THEN 1 ELSE 0 END = 1`;
  const conditions: Record<AlertListStatus, SQL[]> = {
    active: [inArray(productVariants.id, toRestock()), sql`NOT (${acknowledged})`],
    acknowledged: [inArray(productVariants.id, toRestock()), acknowledged],
    resolved: [inArray(productVariants.id, everAlerted()), isNull(inventoryRestock.variantId)],
    all: [inArray(productVariants.id, toRestock().union(everAlerted()))],
  };
  const search = options.search.trim();
  const where = and(
    ...conditions[status],
    filterNull(productVariants.deletedAt),
    filterEquals(productVariants.trackInventory, true),
    operationalSkuRowPredicate(),
    // Only what a buyer can buy needs restocking: a draft's stock is no to-do (Home's count and its list agree).
    filterNull(products.deletedAt),
    filterEquals(products.isActive, true),
    search ? or(containsText(productVariants.sku, search), containsText(products.name, search)) : undefined,
  );
  const available = sql<number>`(${productVariants.stock} - ${productVariants.reservedStock})`;
  const order = [asc(available), asc(products.name), asc(productVariants.id)];
  const matching = (fields: SelectedFields) => db
    .select(fields)
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .leftJoin(productLowStockAlerts, eq(productLowStockAlerts.variantId, productVariants.id))
    .leftJoin(inventoryRestock, eq(inventoryRestock.variantId, productVariants.id));
  const counted = matching({ productId: productVariants.productId }).where(where).limit(LIST_COUNT_CAP + 1).as("counted_alerts");
  const [rows, [totals]] = await db.batch([
    db.select({
      id: sql<string>`COALESCE(${productLowStockAlerts.id}, ${productVariants.id})`,
      variantId: productVariants.id,
      productId: productVariants.productId,
      currentQty: available,
      threshold: sql<number>`COALESCE(${effectiveLowStockThresholdSql()}, 0)`,
      alertStatus: sql<string>`CASE WHEN ${needs} THEN CASE WHEN ${acknowledged} THEN 'acknowledged' ELSE 'active' END ELSE 'resolved' END`,
      alertSentAt: sql<number | null>`${productLowStockAlerts.alertSentAt}`,
      acknowledgedAt: sql<number | null>`${productLowStockAlerts.acknowledgedAt}`,
      resolvedAt: sql<number | null>`${productLowStockAlerts.resolvedAt}`,
      createdAt: sql<number>`COALESCE(${productLowStockAlerts.createdAt}, ${productVariants.updatedAt})`,
      updatedAt: sql<number>`COALESCE(${productLowStockAlerts.updatedAt}, ${productVariants.updatedAt})`,
      productName: products.name,
      variantSku: productVariants.sku,
      variantLabel: variantOptionLabelSql(productVariants.id),
      // What is on its way already, so nobody orders it twice.
      incoming: incomingUnitsSql(sql.raw('"product_variants"."id"')),
    })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .leftJoin(productLowStockAlerts, eq(productLowStockAlerts.variantId, productVariants.id))
      .leftJoin(inventoryRestock, eq(inventoryRestock.variantId, productVariants.id))
      // The page's ids first, on the narrow row: the option label and the incoming units run for the page only.
      .where(inArray(productVariants.id, matching({ id: productVariants.id }).where(where).orderBy(...order).limit(limit + 1).offset((page - 1) * limit)))
      .orderBy(...order),
    db.select({
      // SKUs (each alert row) and the products they belong to: a merchant restocks products.
      skus: sql<number>`count(*)`,
      products: sql<number>`count(DISTINCT ${counted.productId})`,
      defaultLowStockThreshold: storeDefaultLowStockThresholdSql(),
    }).from(counted),
  ]);
  const skus = Number(totals?.skus ?? 0);
  const alerts = rows.slice(0, limit).map((row) => ({ ...row, incoming: Number(row.incoming) }));
  return {
    alerts,
    /** Every alert's SKU and product, not only this page's; `atLeast` when there are more than are counted. */
    totals: { products: Number(totals?.products ?? 0), skus: Math.min(skus, LIST_COUNT_CAP), atLeast: skus > LIST_COUNT_CAP },
    defaultLowStockThreshold: totals?.defaultLowStockThreshold ?? null,
    pagination: numberedPagination({ counted: skus }, { number: page, limit, rows: alerts.length, more: rows.length > limit }),
  };
}

/**
 * Save the store-wide alert level used by SKUs without their own (`null`
 * turns it off), and with it which of those need restocking. No SKU is
 * rewritten. The level shapes buyer availability bands; its route requests a
 * catalog projection rebuild.
 */
export async function setDefaultLowStockThreshold(
  db: Database,
  level: number | null,
): Promise<{ defaultLowStockThreshold: number | null }> {
  const parsed = lowStockThresholdSchema.safeParse(level);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Enter a whole number.", {
      field: "defaultLowStockThreshold",
    });
  }
  const live = and(
    isNull(productVariants.deletedAt),
    eq(productVariants.trackInventory, true),
    isNull(productVariants.lowStockThreshold),
    buildNeedsRestockCondition(),
  );
  const { value } = await inventorySettingsDocument.write(db, { defaultLowStockThreshold: parsed.data }, undefined, {
    after: [
      db.delete(inventoryRestock).where(sql`EXISTS (SELECT 1 FROM ${productVariants}
        WHERE ${productVariants.id} = ${inventoryRestock.variantId} AND NOT ${buildNeedsRestockCondition()})`),
      db.insert(inventoryRestock).select(db.select({ variantId: productVariants.id }).from(productVariants).where(live)).onConflictDoNothing(),
    ],
  });
  return { defaultLowStockThreshold: value.defaultLowStockThreshold };
}

/**
 * Set a tracked SKU's alert level (`null` uses the store default, 0 turns it
 * off) and re-check its alert at once. This is not a stock mutation: no
 * movement row, no stockVersion.
 */
export async function setLowStockThreshold(
  db: Database,
  variantId: string,
  lowStockThreshold: number | null,
): Promise<{ variantId: string; lowStockThreshold: number | null }> {
  const parsed = lowStockThresholdSchema.safeParse(lowStockThreshold);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Enter a whole number.", {
      field: "lowStockThreshold",
    });
  }
  const [updated] = await safeBatch(db, [
    db
      .update(productVariants)
      .set({ lowStockThreshold: parsed.data, updatedAt: sql`unixepoch()` })
      .where(and(
        eq(productVariants.id, variantId),
        eq(productVariants.trackInventory, true),
        isNull(productVariants.deletedAt),
        sql`EXISTS (
          SELECT 1 FROM products
          WHERE products.id = ${productVariants.productId} AND products.deleted_at IS NULL
        )`,
        operationalSkuRowPredicate(),
      ))
      .returning({ id: productVariants.id }),
    // The level shapes the card SKU's availability band.
    ...catalogBuyerStateRefreshStatementsForSkus(db, [variantId]),
  ] as never) as [Array<{ id: string }>];
  if (updated.length !== 1) throw new NotFoundError("Variant not found");
  await checkAndAlertLowStock(db, variantId);
  return { variantId, lowStockThreshold: parsed.data };
}
