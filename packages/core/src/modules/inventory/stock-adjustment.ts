// packages/core/src/modules/inventory/stock-adjustment.ts
// Dedicated stock adjustment operations for barcode scanner and stocktake workflows.

import { productVariants, products } from "@scalius/database/schema";
import { eq, sql, and, isNull } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import {
  getBarcodeIdentityKey,
  normalizeBarcodeValue,
} from "@scalius/shared/barcode-identity";
import {
  loadProductMediaProjections,
  operationalSkuRowPredicate,
  productVariantBarcodeIdentityEquals,
  resolveSkuImageRepresentation,
  variantOptionLabelSql,
} from "../products";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { fromMinor } from "@scalius/shared/money";
import { executeInventoryOperation, type InventoryReadAfter } from "./inventory-operations";

export interface StockAdjustResult {
  variantId: string;
  previousStock: number;
  newStock: number;
  delta: number;
  locationId?: string;
  locationPreviousStock?: number;
  locationNewStock?: number;
}

export type StockSetResult = StockAdjustResult;

/**
 * Adjust stock by a relative delta (positive = add, negative = remove).
 * Records an inventory movement and checks low-stock alerts.
 */
export async function adjustStock(
  db: Database,
  variantId: string,
  adjustment: number,
  operationKey: string,
  reason?: string,
  adminUserId?: string,
  locationId?: string,
  options: { expectedStockVersion?: number } = {},
): Promise<StockAdjustResult> {
  return executeInventoryOperation(db, {
    operationKey,
    ...(options.expectedStockVersion !== undefined ? { expectedStockVersion: options.expectedStockVersion } : {}),
    operationType: "scanner_adjustment",
    variantId,
    pool: "stock",
    mode: "relative",
    delta: adjustment,
    reason: reason?.trim() || "Scanner adjustment",
    ...(locationId ? { locationId } : {}),
  }, adminUserId);
}

/**
 * Set the counted stock at a location (the default when omitted): the
 * delta from that location's on-hand is recorded as one movement. With
 * `expectedOnHand` a location whose on-hand moved since the count is refused.
 */
export async function setStock(
  db: Database,
  variantId: string,
  newStockValue: number,
  operationKey: string,
  reason?: string,
  adminUserId?: string,
  locationId?: string,
  options: { expectedStockVersion?: number; expectedOnHand?: number; readAfter?: InventoryReadAfter } = {},
): Promise<StockSetResult> {
  return executeInventoryOperation(db, {
    operationKey,
    ...(options.expectedStockVersion !== undefined ? { expectedStockVersion: options.expectedStockVersion } : {}),
    ...(options.expectedOnHand !== undefined ? { expectedOnHand: options.expectedOnHand } : {}),
    operationType: "stocktake",
    variantId,
    pool: "stock",
    mode: "stocktake",
    newStock: newStockValue,
    reason: reason?.trim() || "Stocktake",
    ...(locationId ? { locationId } : {}),
  }, adminUserId, options.readAfter ? { readAfter: options.readAfter } : {});
}

/**
 * Enhanced barcode/SKU lookup that also fetches the product's primary image.
 * Searches by barcode first, falls back to SKU match.
 */
export async function lookupByBarcodeOrSku(
  db: Database,
  code: string,
) {
  const normalizedCode = normalizeBarcodeValue(code);
  if (!normalizedCode) return null;

  const barcodeIdentity = getBarcodeIdentityKey(normalizedCode)!;
  const lookupFields = {
    variantId: productVariants.id,
    variantImageId: productVariants.imageId,
    variantSku: productVariants.sku,
    variantLabel: variantOptionLabelSql(productVariants.id),
    variantPriceMinor: productVariants.priceMinor,
    variantStock: productVariants.stock,
    variantReservedStock: productVariants.reservedStock,
    variantBarcode: productVariants.barcode,
    variantBarcodeType: productVariants.barcodeType,
    variantLowStockThreshold: productVariants.lowStockThreshold,
    productId: products.id,
    productName: products.name,
    productSlug: products.slug,
    productPriceMinor: products.priceMinor,
    productIsActive: products.isActive,
    storeCurrencyCode: storeCurrencyCodeSql(),
  };

  let variant = await db
    .select(lookupFields)
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        productVariantBarcodeIdentityEquals(barcodeIdentity),
        isNull(productVariants.deletedAt),
        isNull(products.deletedAt),
        operationalSkuRowPredicate(),
      ),
    )
    .get();

  // Barcode and SKU identities share the same trimmed, case-insensitive
  // database contract, so scanners behave consistently for either code.
  if (!variant) {
    variant = await db
      .select(lookupFields)
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          sql`lower(trim(${productVariants.sku})) = ${barcodeIdentity}`,
          isNull(productVariants.deletedAt),
          isNull(products.deletedAt),
          operationalSkuRowPredicate(),
        ),
      )
      .get();
  }

  if (!variant) return null;

  const mediaMap = await loadProductMediaProjections(db, [variant.productId]);
  const decimalPlaces = storeDecimalPlacesFromCode(variant.storeCurrencyCode);
  const image = resolveSkuImageRepresentation(
    mediaMap.get(variant.productId) ?? [],
    variant.variantImageId,
  );

  return {
    variant: {
      id: variant.variantId,
      sku: variant.variantSku,
      optionLabel: variant.variantLabel,
      price: fromMinor(variant.variantPriceMinor, decimalPlaces),
      stock: variant.variantStock,
      reservedStock: variant.variantReservedStock,
      available: variant.variantStock - variant.variantReservedStock,
      barcode: variant.variantBarcode,
      barcodeType: variant.variantBarcodeType,
      lowStockThreshold: variant.variantLowStockThreshold,
    },
    product: {
      id: variant.productId,
      name: variant.productName,
      slug: variant.productSlug,
      price: fromMinor(variant.productPriceMinor, decimalPlaces),
      isActive: variant.productIsActive,
      imageUrl: image?.url ?? null,
      imageMediaId: image?.mediaId ?? null,
    },
  };
}
