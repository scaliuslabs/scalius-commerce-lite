// Inventory import: each row sets the units on hand of one SKU at one
// location (the default location when the row names none). Every change is a
// ledger-v2 stocktake with reason "import", committed with the SKU's
// stockVersion compare-and-set and the location level in one batch, so
// for every SKU the location levels keep summing to its stock.
//
// A row whose count already matches writes nothing, so running the same file
// twice changes nothing the second time. Each row's operation key is derived
// from the run id, the SKU and the location, so a retried request replays its
// committed result instead of counting again. A dry run reports each row's
// current count; the write refuses a row whose count changed since (a sale
// or another adjustment), rather than silently overwrite it.

import type { Database } from "@scalius/database/client";
import { inventoryLocations, productVariants, products } from "@scalius/database/schema";
import { sql } from "drizzle-orm";
import { identityKey } from "@scalius/shared/identity-key";
import type { InventoryImportBatch } from "@scalius/shared/store-transfer/inventory";
import { AppError } from "@scalius/core/errors";
import { executeInventoryOperation, readLocationOnHand } from "../inventory";
import { DIGITAL_STOCK_IS_KEYS_MESSAGE, DIGITAL_STOCK_IS_KEYS_REASON, isDigitalKind } from "../products";
import { ImportBudget, isWorkerLimitError } from "./budget";
import { sha256Hex } from "@scalius/shared/hash";

export type InventoryImportStatus = "updated" | "unchanged" | "failed" | "would_update" | "would_skip";

export interface InventoryImportResult {
  ref: string;
  status: InventoryImportStatus;
  sku: string;
  variantId: string | null;
  location: { id: string; name: string } | null;
  /** On hand at the location before (a dry run: now). */
  previousOnHand: number | null;
  onHand: number | null;
  issues: Array<{ code: string; message: string; field?: string }>;
}

export interface InventoryImportResponse {
  results: InventoryImportResult[];
  processed: number;
  stoppedEarly: boolean;
}


/** A row issue's code: the rule's own reason when it names one (e.g. digital_stock_is_keys). */
function issueCodeOf(error: unknown): string {
  if (!(error instanceof AppError)) return "write_failed";
  const reason = (error.details as { reason?: unknown } | undefined)?.reason;
  return typeof reason === "string" && reason ? reason : error.code.toLowerCase();
}

const changedSincePreview = (sku: string, location: string, from: number, to: number) => ({
  code: "changed_since_preview",
  message: `${sku} at ${location} changed from ${from} to ${to} after the preview. Preview the file again.`,
});

/** Applies (or dry-runs) one batch of on-hand counts. */
export async function importInventory(
  db: Database,
  batch: InventoryImportBatch,
  context: { actorId?: string | null; budget?: ImportBudget } = {},
): Promise<InventoryImportResponse> {
  const budget = context.budget ?? new ImportBudget();
  const skus = [...new Set(batch.items.map((item) => identityKey(item.sku)))];
  const [locations, variants] = await Promise.all([
    db.select({
      id: inventoryLocations.id,
      name: inventoryLocations.name,
      code: inventoryLocations.code,
      isDefault: inventoryLocations.isDefault,
      status: inventoryLocations.status,
    }).from(inventoryLocations),
    db.select({
      id: productVariants.id,
      sku: productVariants.sku,
      trackInventory: productVariants.trackInventory,
      fulfillmentKind: productVariants.fulfillmentKind,
      variantDeletedAt: productVariants.deletedAt,
      productDeletedAt: products.deletedAt,
    }).from(productVariants)
      .innerJoin(products, sql`${products.id} = ${productVariants.productId}`)
      .where(sql`lower(trim(${productVariants.sku})) IN (SELECT value FROM json_each(${JSON.stringify(skus)}))`),
  ]);
  const variantBySku = new Map(variants.map((variant) => [identityKey(variant.sku), variant]));
  const defaultLocation = locations.find((location) => location.isDefault && location.status === "active");
  const locationFor = (name: string | null) => {
    if (!name) return defaultLocation ?? null;
    const key = identityKey(name);
    return locations.find((location) => identityKey(location.code) === key)
      ?? locations.find((location) => identityKey(location.name) === key)
      ?? null;
  };

  // Current counts, one read per location named in the batch.
  const wanted = new Map<string, Set<string>>();
  for (const item of batch.items) {
    const location = locationFor(item.location);
    const variant = variantBySku.get(identityKey(item.sku));
    if (!location || !variant) continue;
    const set = wanted.get(location.id) ?? new Set<string>();
    set.add(variant.id);
    wanted.set(location.id, set);
  }
  const onHandByLocation = new Map<string, Map<string, number>>();
  for (const [locationId, variantIds] of wanted) {
    onHandByLocation.set(locationId, await readLocationOnHand(db, locationId, [...variantIds]));
  }

  const results: InventoryImportResult[] = [];
  const counted = new Map<string, string>();
  let stoppedEarly = false;
  for (const item of batch.items) {
    if (budget.exhausted()) {
      stoppedEarly = true;
      break;
    }
    const result: InventoryImportResult = {
      ref: item.ref,
      status: "failed",
      sku: item.sku,
      variantId: null,
      location: null,
      previousOnHand: null,
      onHand: item.onHand,
      issues: [],
    };
    const variant = variantBySku.get(identityKey(item.sku));
    const location = locationFor(item.location);
    if (!variant || variant.variantDeletedAt !== null || variant.productDeletedAt !== null) {
      result.issues.push({ code: "sku_not_found", message: variant ? `SKU ${item.sku} belongs to a removed product or variant.` : `SKU ${item.sku} is not in the store.`, field: "sku" });
      results.push(result);
      continue;
    }
    result.variantId = variant.id;
    if (!location) {
      result.issues.push({ code: "location_not_found", message: `No location is named "${item.location}". Add it in Settings → Locations, or fix the file.`, field: "location" });
      results.push(result);
      continue;
    }
    result.location = { id: location.id, name: location.name };
    // The same SKU and location under two spellings (code and name) is still one count.
    const countKey = `${variant.id}\u0000${location.id}`;
    const earlier = counted.get(countKey);
    if (earlier !== undefined) {
      result.issues.push({ code: "duplicate_count", message: `${variant.sku} at ${location.name} is already counted (${earlier}).` });
      results.push(result);
      continue;
    }
    counted.set(countKey, item.ref);
    if (location.status !== "active") {
      result.issues.push({ code: "location_archived", message: `${location.name} is archived.`, field: "location" });
      results.push(result);
      continue;
    }
    const current = onHandByLocation.get(location.id)?.get(variant.id) ?? 0;
    result.previousOnHand = current;
    // A digital SKU's stock is its licence keys: a row may only confirm it.
    if (isDigitalKind(variant.fulfillmentKind) && item.onHand !== current) {
      result.issues.push({ code: DIGITAL_STOCK_IS_KEYS_REASON, message: `SKU ${variant.sku}: ${DIGITAL_STOCK_IS_KEYS_MESSAGE}`, field: "onHand" });
      results.push(result);
      continue;
    }
    if (!variant.trackInventory && item.onHand > 0) {
      result.issues.push({ code: "untracked_sku", message: `SKU ${variant.sku} doesn't track quantity. Turn on tracking in the product first.`, field: "sku" });
      results.push(result);
      continue;
    }
    if (item.expectedOnHand !== undefined && item.expectedOnHand !== null && item.expectedOnHand !== current) {
      result.issues.push(changedSincePreview(variant.sku, location.name, item.expectedOnHand, current));
      results.push(result);
      continue;
    }
    if (current === item.onHand) {
      result.status = batch.dryRun ? "would_skip" : "unchanged";
      results.push(result);
      continue;
    }
    if (batch.dryRun) {
      result.status = "would_update";
      results.push(result);
      continue;
    }
    try {
      const operationKey = `import:${batch.runId}:${(await sha256Hex(`${identityKey(variant.sku)}\u0000${location.id}`)).slice(0, 32)}`;
      const outcome = await executeInventoryOperation(db, {
        operationKey,
        operationType: "stocktake",
        variantId: variant.id,
        pool: "stock",
        mode: "stocktake",
        newStock: item.onHand,
        // Compared again in the write, which commits only on the stock it compared.
        expectedOnHand: item.expectedOnHand ?? undefined,
        reason: "import",
        locationId: location.id,
      }, context.actorId ?? undefined);
      result.status = "updated";
      result.previousOnHand = outcome.locationPreviousStock ?? current;
      result.onHand = outcome.locationNewStock ?? item.onHand;
    } catch (error) {
      if (isWorkerLimitError(error)) {
        stoppedEarly = true;
        break;
      }
      const code = issueCodeOf(error);
      result.issues.push(code === "stock_count_changed"
        ? changedSincePreview(variant.sku, location.name, item.expectedOnHand!, ((error as AppError).details as { onHand: number }).onHand)
        : { code, message: error instanceof Error ? error.message : "The count could not be saved." });
    }
    results.push(result);
  }
  return { results, processed: results.length, stoppedEarly };
}
