import { isCustomsCode } from "@scalius/shared/sku-customs";
import { skuCustomsMessages } from "~/i18n/sku-customs";
import {
  MAX_PRODUCT_OPTION_AXES,
  MAX_PRODUCT_OPTION_COMBINATIONS,
  MAX_SKU_STOCK,
  MAX_SKU_WEIGHT_GRAMS,
} from "@scalius/shared/product-options";
import { MAX_MAJOR_AMOUNT } from "@scalius/shared/money";
import { getBarcodeValidationError } from "@scalius/shared/barcode-identity";
import { skuCodeFromText, toHandle } from "@scalius/shared/handle";
import type {
  CreateProductInput,
  ProductOptionMatrixInput,
  UpdateProductInput,
} from "../../../../lib/api-query-options/products";
import type {
  ProductSkuImageChoice,
  ProductOptionDefinition,
  ProductOptionStandardMapping,
  ProductVariant,
} from "../../../../lib/api-query-options/products";
import { formatNumber, translate } from "../../../../i18n";
import { productVariantMessages, type ProductVariantMessageKey } from "../../../../i18n/product-variants";
import type { WeightUnit } from "@scalius/shared/store-defaults";
import { sameFormValue } from "~/lib/form-values";
import { formatWeight } from "./weight-format";
import type { ProductFulfilmentMode } from "../fulfilment-mode";
import { pairFromStored, storedFromPair } from "../compare-at";

/** Merchant-facing reason the draft can't be saved yet; limits read in the dashboard's digits. */
const issue = (key: ProductVariantMessageKey, vars?: Record<string, string | number>) =>
  translate(productVariantMessages, key, vars?.max === undefined ? vars : { ...vars, max: formatNumber(Number(vars.max)) });

/** A value's swatch as the editor holds it: what it saves (colour, file) and the file's image to show. */
export type DraftSwatch = { color: string | null; mediaId: string | null; imageUrl: string | null };

export type DraftOption = {
  id: string;
  name: string;
  standardMapping: ProductOptionStandardMapping;
  /** `swatch` undefined: a value typed in this editor without one (it saves none). */
  values: Array<{ id: string; value: string; swatch?: DraftSwatch | null }>;
};

/** The options as the matrix save takes them: each value's swatch as colour and file only. */
export function matrixSaveOptions(options: readonly DraftOption[]): ProductOptionMatrixInput["options"] {
  return options.map((option) => ({
    id: option.id,
    name: option.name,
    standardMapping: option.standardMapping,
    values: option.values.map((value) => ({
      id: value.id,
      value: value.value,
      ...(value.swatch === undefined ? {} : { swatch: value.swatch && (value.swatch.color || value.swatch.mediaId) ? { color: value.swatch.color, mediaId: value.swatch.mediaId } : null }),
    })),
  }));
}

/** Editor rows always carry a quantity; the save payload omits it for untouched rows. */
type MatrixVariantInput = ProductOptionMatrixInput["variants"][number];

/**
 * A variant row as the merchant edits it: Shopify's pair, `price` (what
 * customers pay) and `compareAt` (what it cost before, crossed out; null for
 * none). The API keeps the pair as the SKU's own base price and flat discount
 * (`compare-at.ts`), converted only where rows are read and sent
 * (`initialVariants`, `variantInput`). A product with options has no
 * product-level discount, so nothing else changes what a variant sells for.
 */
export type DraftVariant = Omit<MatrixVariantInput, "stock" | "discountType" | "discountPercentage" | "discountAmount"> & {
  stock: number;
  compareAt: number | null;
  /** A removed combination added again: the units on record it comes back with. */
  keptStock?: number;
};

/** The product read's units on record of removed combinations. */
export type KeptStock = { options: Array<{ name: string; value: string }>; quantity: number };

const keptStockKey = (pairs: ReadonlyArray<{ name: string; value: string }>) =>
  JSON.stringify(pairs.map(({ name, value }) => [normalized(name), normalized(value)]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));

/** The price a stored SKU sells at after its own discount, or null when it has none. */
export type SaleOf = (price: number, discount: { discountType?: string | null; discountPercentage?: number | null; discountAmount?: number | null }) => number | null;

/** Without the store's increment (tests): the discount taken exactly. */
const exactSale: SaleOf = (price, discount) => {
  const sale = discount.discountType === "flat"
    ? price - (discount.discountAmount ?? 0)
    : Math.round(price * (100 - (discount.discountPercentage ?? 0))) / 100;
  return sale < price ? sale : null;
};

/** The merchant's pair for a stored SKU price and its own discount. */
function variantPair(
  stored: { price?: number | null; discountType?: string | null; discountPercentage?: number | null; discountAmount?: number | null },
  saleOf: SaleOf = exactSale,
): { price: number; compareAt: number | null } {
  const base = stored.price ?? 0;
  const pair = pairFromStored(base, Number.isFinite(base) ? saleOf(base, stored) : null);
  return { price: pair.price ?? base, compareAt: pair.compareAt };
}

/** A row as the API takes it: the pair stored as base price and flat discount, exact in minor units. */
export function variantInput<T extends Pick<DraftVariant, "price" | "compareAt">>(row: T, decimalPlaces: number):
  Omit<T, "compareAt"> & Pick<MatrixVariantInput, "price" | "discountType" | "discountPercentage" | "discountAmount"> {
  const { compareAt, ...rest } = row;
  const out = storedFromPair({ price: row.price, compareAt }, decimalPlaces);
  return out.discounted && !out.problem
    ? { ...rest, price: out.price ?? row.price, discountType: "flat", discountPercentage: null, discountAmount: out.discountAmount }
    : { ...rest, price: row.price, discountType: "percentage", discountPercentage: null, discountAmount: null };
}

/**
 * What new rows start from: the product's price and compare-at price. A
 * product getting its first option also hands over its one SKU: the first row
 * takes the barcode (the labels already printed keep scanning) and the code
 * typed on a new product, every row the weight and whether it is counted.
 */
export type VariantSeed = {
  price: number;
  compareAt: number | null;
  sku?: string;
  barcode?: string | null;
  barcodeType?: DraftVariant["barcodeType"];
  weight?: number | null;
  customs?: DraftVariant["customs"];
  /** Whether new rows count stock (a service starts untracked). */
  trackInventory?: boolean;
  /** What removed combinations still have on record: a row that brings one back shows it. */
  keptStock?: readonly KeptStock[];
  /** The rows as saved: one removed in this edit and added again is that row. */
  saved?: readonly DraftVariant[];
};

const seedOf = (seed: number | VariantSeed): VariantSeed => (typeof seed === "number" ? { price: seed, compareAt: null } : seed);

export { fulfilmentModeOf, type ProductFulfilmentMode } from "../fulfilment-mode";

/** The lowest and highest variant price while the product has options. */
export type VariantPriceRange = { min: number; max: number };

/** What a new product's composition adds to the create request. */
export type ProductCreateComposition = Pick<CreateProductInput, "optionMatrix" | "defaultSku">;

/** The variant draft a product Save sends with the product's details, in the same write. */
export type ProductUpdateComposition = Pick<UpdateProductInput, "optionMatrix" | "defaultSku">;

/** Inventory and scan facts of the hidden SKU that a product without options sells. */
export type SimpleSkuDraft = Pick<DraftVariant, "sku" | "trackInventory" | "stock" | "barcode" | "barcodeType" | "weight" | "customs">;

/** A field the editor marks when a draft can't be saved. */
export type DraftIssueField = "sku" | "price" | "stock" | "barcode" | "discount" | "photo" | "weight" | "customs" | "cost" | "warranty";

/**
 * Why a draft can't be saved, placed on the field that needs the change:
 * `variantId` names the row (absent for option-level and simple-SKU problems).
 */
export interface DraftIssue {
  message: string;
  variantId?: string;
  field?: DraftIssueField;
  /** An option still being filled in (no name or no value yet): shown only once Save is pressed. */
  incomplete?: boolean;
}

/** Fields shown only after a row is expanded ("More fields"). */
export const ADVANCED_FIELDS: ReadonlySet<DraftIssueField> = new Set(["sku", "discount", "barcode", "weight", "customs", "cost", "warranty"]);

/** Why a typed amount is none. The field reports a fraction like any text it refuses, so a store that prices in whole units says so in both cases. */
const notAnAmount = (wholePrices: boolean | undefined) => (wholePrices ? "issuePriceWhole" : "issueNotANumber") satisfies ProductVariantMessageKey;

function checkNumber(value: number | null, max: number, integer: boolean): ProductVariantMessageKey | null {
  if (value === null) return null;
  if (!Number.isFinite(value)) return "issueNotANumber";
  if (value < 0 || (integer && !Number.isInteger(value))) return integer ? "issueQuantityWhole" : "issuePriceNegative";
  return value > max ? "issueTooLarge" : null;
}

/** Problems with one SKU's own numbers and barcode, in the order its fields appear. */
function skuFieldIssue(sku: SimpleSkuDraft & Partial<DraftVariant>, requirePositivePrice: boolean, weightUnit: WeightUnit = "g", wholePrices = false): DraftIssue | null {
  if (sku.price !== undefined) {
    const priceProblem = Number.isFinite(sku.price) ? checkNumber(sku.price, MAX_MAJOR_AMOUNT, false) : notAnAmount(wholePrices);
    if (priceProblem) return { message: issue(priceProblem, { max: MAX_MAJOR_AMOUNT }), field: "price" };
    if (requirePositivePrice && sku.price <= 0) return { message: issue("issueVariantNeedsPrice"), field: "price" };
  }
  const stockProblem = checkNumber(sku.stock, MAX_SKU_STOCK, true);
  if (stockProblem) return { message: issue(stockProblem, { max: MAX_SKU_STOCK }), field: "stock" };
  if (sku.sku.trim().length < 3) return { message: issue("issueSkuShort"), field: "sku" };
  const weightProblem = checkNumber(sku.weight, MAX_SKU_WEIGHT_GRAMS, false);
  // The field shows the store's unit, so the limit is said in it ("1,000 kg").
  if (weightProblem) return { message: translate(productVariantMessages, weightProblem, { max: formatWeight(MAX_SKU_WEIGHT_GRAMS, weightUnit) }), field: "weight" };
  if (sku.customs?.code && !isCustomsCode(sku.customs.code)) return { message: translate(skuCustomsMessages, "codeInvalid"), field: "customs" };
  const barcodeProblem = sku.barcode ? getBarcodeValidationError(sku.barcode, sku.barcodeType) : null;
  if (barcodeProblem) return { message: issue("issueBarcodeInvalid"), field: "barcode" };
  return null;
}

export function getSimpleSkuIssue(draft: SimpleSkuDraft, committed: number, skuRequired: boolean, weightUnit?: WeightUnit): DraftIssue | null {
  const sku = draft.sku.trim();
  // A new product may leave the SKU empty: one is made from the title.
  const own = skuFieldIssue(skuRequired || sku ? draft : { ...draft, sku: "AUTO" }, false, weightUnit);
  if (own) return own;
  if (!draft.trackInventory) {
    return committed > 0 ? { message: issue("issueUntrackCommitted"), field: "stock" } : null;
  }
  if (draft.stock < committed) return { message: issue("issueBelowCommitted"), field: "stock" };
  return null;
}

export interface OptionMatrixEditorHandle {
  /**
   * Saves the variant draft (and typed costs) on its own; rejects (after marking the field)
   * when it can't. The product page instead sends `composition()` in its one write.
   */
  save: (expectedAggregateRevision?: number) => Promise<void>;
  /**
   * The changed draft for the product's own save to carry (one write, all or nothing),
   * or null when it is unchanged. Rejects (after marking the field) when it can't be saved.
   */
  composition: () => ProductUpdateComposition | null;
  /** After the product write that carried `composition()` (and the costs): settles the draft. */
  compositionSaved: (aggregateRevision: number) => Promise<void>;
  /** Shows the draft's problem at its field (row expanded, page turned) for a Save that was refused. */
  reveal: () => void;
  /** Marks a field the server rejected, by request path (`variants.2.sku`, `defaultSku.sku`, `sku`); returns its banner line. */
  showServerIssue: (path: string, message: string) => string | null;
}

export function draftId(prefix: string) {
  return `draft_${prefix}_${crypto.randomUUID()}`;
}

/** A name or value written the SKU way: Latin (Bangla read aloud), upper case, dashes. */
function slugPart(value: string) {
  return toHandle(value).toUpperCase().slice(0, 24).replace(/-$/, "");
}

/** The default SKU pattern: the product, then each option in braces ("PANJABI-{Size}-{Color}"). */
export function defaultSkuPattern(productName: string, options: readonly DraftOption[]): string {
  return [slugPart(productName) || "SKU", ...options.map((option) => `{${option.name.trim()}}`)].join("-");
}

/**
 * A variant's SKU from a pattern: `{Option name}` becomes that option's value
 * for the variant (written the SKU way); the rest is kept, upper-cased.
 */
export function skuFromPattern(pattern: string, options: readonly DraftOption[], variant: Pick<DraftVariant, "selectedOptionValueIds">): string {
  const valueOf = new Map(options.map((option, index) => {
    const valueId = variant.selectedOptionValueIds[index];
    return [normalized(option.name), option.values.find((value) => value.id === valueId)?.value ?? ""] as const;
  }));
  return pattern
    .replace(/\{([^{}]*)\}/g, (_, name: string) => slugPart(valueOf.get(normalized(name)) ?? ""))
    .toUpperCase()
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);
}

/** Variants under one value of the grouping option, in option-value order. */
export type VariantGroup = { valueId: string; label: string; variants: DraftVariant[] };

export function groupVariants(options: readonly DraftOption[], variants: readonly DraftVariant[], axis: number): VariantGroup[] {
  const option = options[axis];
  if (!option) return [];
  return option.values
    .map((value) => ({
      valueId: value.id,
      label: value.value,
      variants: variants.filter((variant) => variant.selectedOptionValueIds[axis] === value.id),
    }))
    .filter((group) => group.variants.length > 0);
}

/** SKU for a new variant: TITLE-VALUE-VALUE, or SKU-n while that is too short. */
function generatedSku(
  productName: string,
  valueLabel: ReadonlyMap<string, string>,
  selectedOptionValueIds: readonly string[],
  index: number,
) {
  const sku = [slugPart(productName), ...selectedOptionValueIds.map((id) => slugPart(valueLabel.get(id) ?? ""))]
    .filter(Boolean)
    .join("-")
    .slice(0, 100);
  if (sku.length >= 3) return sku;
  // A name that spells as almost nothing (an emoji) gets its stable code; no name yet, a counter.
  return productName.trim() ? `${skuCodeFromText(productName, 24)}-${index + 1}` : `SKU-${index + 1}`;
}

function optionValueLabels(options: readonly DraftOption[]) {
  return new Map(options.flatMap((option) => option.values.map((value) => [value.id, value.value] as const)));
}

export function combinationKey(valueIds: readonly string[]) {
  return [...valueIds].sort().join("|");
}

function optionCombinations(options: DraftOption[]): string[][] {
  return options.reduce<string[][]>(
    (rows, option) => rows.flatMap((row) => option.values.map((value) => [...row, value.id])),
    [[]],
  );
}

/** The hidden SKU's draft as saved; a new product tracks quantity by default. */
export function initialSimpleSku(defaultSku: ProductVariant | undefined, mode: ProductFulfilmentMode = "physical"): SimpleSkuDraft {
  return {
    sku: defaultSku?.sku ?? "",
    // A new service is rarely counted: it starts untracked, not "0 in stock" (buyer QA m1).
    trackInventory: defaultSku ? defaultSku.trackInventory ?? false : mode !== "service",
    stock: defaultSku?.stock ?? 0,
    barcode: defaultSku?.barcode ?? null,
    barcodeType: (defaultSku?.barcodeType as SimpleSkuDraft["barcodeType"]) ?? null,
    weight: defaultSku?.weight ?? null,
    customs: defaultSku?.customs ?? null,
  };
}

/**
 * The variant draft in one comparable form, so an edit changed back is no
 * change: rows by id (the table order follows the options, which count) and
 * keys in a fixed order.
 */
export function draftSignature(
  simpleSku: SimpleSkuDraft,
  options: readonly DraftOption[],
  variants: readonly DraftVariant[],
): string {
  const rows = [...variants].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify({ simpleSku, options, variants: rows }, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((name) => [name, record[name]]));
  });
}

export function initialVariants(variants: ProductVariant[], saleOf: SaleOf = exactSale): DraftVariant[] {
  return variants
    .filter((variant) => !variant.deletedAt && !variant.isDefault)
    .map((variant) => ({
      ...variantPair(variant, saleOf),
      id: variant.id,
      selectedOptionValueIds: [...variant.selectedOptions]
        .sort((a, b) => a.position - b.position)
        .map((option) => option.optionValueId),
      imageId: variant.imageId,
      sku: variant.sku ?? "",
      stock: variant.stock,
      trackInventory: variant.trackInventory ?? true,
      weight: variant.weight,
      customs: variant.customs ?? null,
      barcode: variant.barcode ?? null,
      barcodeType: (variant.barcodeType as DraftVariant["barcodeType"]) ?? null,
      ...(variant.fulfillmentKind ? { fulfillmentKind: variant.fulfillmentKind } : {}),
      ...(variant.warrantyMode ? { warrantyMode: variant.warrantyMode, warrantyPolicyId: variant.warrantyPolicyId ?? null } : {}),
    }));
}

/**
 * Sends a saved row's quantity only when the merchant changed it, as a
 * compare-and-set on the stockVersion the editor loaded. Unchanged rows omit
 * stock so a sale since the editor opened is never written back over, and so
 * does a removed combination added again with the units it had.
 */
export function matrixSaveVariants(
  variants: DraftVariant[],
  savedVariants: ProductVariant[],
  mode: ProductFulfilmentMode = "mixed",
  decimalPlaces = 2,
): ProductOptionMatrixInput["variants"] {
  const savedById = new Map(savedVariants.map((variant) => [variant.id, variant]));
  return withFulfilmentMode(variants, mode).map(({ stock, keptStock, ...row }) => {
    const variant = variantInput(row, decimalPlaces);
    const saved = savedById.get(variant.id);
    if (!saved) return stock === keptStock ? variant : { ...variant, stock };
    return saved.stock === stock ? variant : { ...variant, stock, expectedStockVersion: saved.stockVersion };
  });
}

/**
 * Rows as the save sends them: with one kind for the product, every row
 * carries it (new rows included), so a variant save after the product save
 * can never put an old kind back; set per variant, each row keeps its own.
 */
export function withFulfilmentMode<T extends Pick<DraftVariant, "fulfillmentKind">>(rows: T[], mode: ProductFulfilmentMode): T[] {
  if (mode === "mixed") return rows;
  return rows.map((row) => (row.fulfillmentKind === mode ? row : { ...row, fulfillmentKind: mode }));
}

export function initialOptions(options: ProductOptionDefinition[]): DraftOption[] {
  return options.map((option) => ({
    id: option.id,
    name: option.name,
    standardMapping: option.standardMapping,
    values: option.values.map(({ id, value, swatch }) => ({
      id,
      value,
      swatch: swatch ? { color: swatch.color, mediaId: swatch.mediaId ?? null, imageUrl: swatch.imageUrl } : null,
    })),
  }));
}

/** The row with a valid price that shares the most option values with a new one, the last of them in the table. */
function closestPriced(rows: readonly DraftVariant[], selectedOptionValueIds: readonly string[]): DraftVariant | undefined {
  let closest: { row: DraftVariant; shared: number } | undefined;
  for (const row of rows) {
    if (!Number.isFinite(row.price)) continue;
    const shared = row.selectedOptionValueIds.filter((id) => selectedOptionValueIds.includes(id)).length;
    if (!closest || shared >= closest.shared) closest = { row, shared };
  }
  return closest?.row;
}

export function materializeVariants(
  options: DraftOption[],
  previous: DraftVariant[],
  productName: string,
  productPrice: number | VariantSeed,
  simpleStock: number,
): DraftVariant[] {
  const seed = seedOf(productPrice);
  const previousByKey = new Map(previous.map((variant) => [combinationKey(variant.selectedOptionValueIds), variant]));
  const valueLabel = optionValueLabels(options);
  const projectedUseCount = new Map<string, number>();
  const savedByKey = new Map((seed.saved ?? []).map((variant) => [combinationKey(variant.selectedOptionValueIds), variant]));
  const keptByKey = new Map((seed.keptStock ?? []).map((kept) => [keptStockKey(kept.options), kept.quantity]));
  const optionPairOf = new Map(options.flatMap((option) => option.values.map((value) => [value.id, { name: option.name, value: value.value }] as const)));
  return optionCombinations(options).map((selectedOptionValueIds, index) => {
    const key = combinationKey(selectedOptionValueIds);
    const exact = previousByKey.get(key) ?? savedByKey.get(key);
    if (exact) return { ...exact, selectedOptionValueIds };
    const expandingFrom = previous.filter((variant) =>
      variant.selectedOptionValueIds.every((valueId) => selectedOptionValueIds.includes(valueId)),
    );
    const mergingFrom = previous.filter((variant) =>
      selectedOptionValueIds.every((valueId) => variant.selectedOptionValueIds.includes(valueId)),
    );
    const sourceRows = expandingFrom.length === 1 ? expandingFrom : mergingFrom;
    const inherited = sourceRows[0];
    const firstProjection = inherited
      ? (projectedUseCount.get(inherited.id) ?? 0) === 0
      : index === 0;
    if (inherited) projectedUseCount.set(inherited.id, (projectedUseCount.get(inherited.id) ?? 0) + 1);
    const shared = <K extends keyof DraftVariant>(field: K): DraftVariant[K] | undefined => {
      if (!sourceRows.length) return undefined;
      const value = sourceRows[0]![field];
      return sourceRows.every((row) => row[field] === value) ? value : undefined;
    };
    // The pair moves together: a shared price with its shared compare-at price, else its closest
    // sibling's (a new size on a sale product is on sale too), else the product's.
    const sharedPrice = shared("price");
    const sibling = closestPriced(previous, selectedOptionValueIds) ?? seed;
    const pair = sharedPrice !== undefined
      ? { price: sharedPrice, compareAt: shared("compareAt") ?? null }
      : { price: sibling.price, compareAt: sibling.compareAt };
    // The product's own SKU becomes the first row: its code and barcode go with it.
    const isSimpleSku = !sourceRows.length && index === 0;
    const keepsSimpleBarcode = isSimpleSku && Boolean(seed.barcode);
    const keptStock = sourceRows.length || keptByKey.size === 0 ? undefined : keptByKey.get(keptStockKey(selectedOptionValueIds.map((id) => optionPairOf.get(id)!)));
    return {
      id: draftId(`sku_${index}`),
      selectedOptionValueIds,
      imageId: shared("imageId") ?? null,
      sku: (isSimpleSku && seed.sku) || generatedSku(productName, valueLabel, selectedOptionValueIds, index),
      ...pair,
      stock: expandingFrom.length === 1
        ? (firstProjection ? inherited?.stock ?? 0 : 0)
        : mergingFrom.length > 0
          ? mergingFrom.reduce((total, row) => total + row.stock, 0)
          : keptStock ?? (firstProjection ? simpleStock : 0),
      ...(keptStock === undefined ? {} : { keptStock }),
      trackInventory: shared("trackInventory") ?? seed.trackInventory ?? true,
      weight: shared("weight") ?? seed.weight ?? null,
      customs: sourceRows.length > 0 && sourceRows.every((row) => sameFormValue(row.customs, sourceRows[0]!.customs))
        ? sourceRows[0]!.customs
        : seed.customs ?? null,
      barcode: keepsSimpleBarcode ? seed.barcode! : null,
      barcodeType: keepsSimpleBarcode ? seed.barcodeType ?? null : null,
      ...(shared("fulfillmentKind") ? { fulfillmentKind: shared("fulfillmentKind") } : {}),
      // The warranty moves as a pair, like the price. A copied archived own
      // policy is saved as none (the server decides: the row sells without one).
      ...(shared("warrantyMode") && shared("warrantyPolicyId") !== undefined
        ? { warrantyMode: shared("warrantyMode"), warrantyPolicyId: shared("warrantyPolicyId") }
        : {}),
    };
  });
}

/**
 * New (unsaved) variants keep following the product title in their SKU until
 * the merchant edits it. Saved variants never change here.
 *
 * Prices never follow: the product price seeds a variant only when the row is
 * created (`materializeVariants`). Once variants exist they carry the prices and
 * the product price is derived from the cheapest one, so following it would feed
 * one row's keystrokes into its siblings (typing 1234 in A set B and C to 1).
 * Changing several rows is an explicit bulk or group edit.
 */
export function followProductDefaults(
  options: DraftOption[],
  variants: DraftVariant[],
  previousName: string,
  nextName: string,
): DraftVariant[] {
  // Saved variants never follow the title: typing it must not touch them (the
  // same array back means React skips the variant table altogether).
  if (previousName === nextName || !variants.some((variant) => variant.id.startsWith("draft_"))) return variants;
  const valueLabel = optionValueLabels(options);
  const indexByKey = new Map(optionCombinations(options).map((ids, index) => [combinationKey(ids), index]));
  return variants.map((variant) => {
    if (!variant.id.startsWith("draft_")) return variant;
    const index = indexByKey.get(combinationKey(variant.selectedOptionValueIds)) ?? 0;
    if (variant.sku !== generatedSku(previousName, valueLabel, variant.selectedOptionValueIds, index)) return variant;
    return { ...variant, sku: generatedSku(nextName, valueLabel, variant.selectedOptionValueIds, index) };
  });
}

/** A saved value removed in this edit and typed again is that value: its variants come back as they were. */
export function withSavedValues(option: DraftOption, saved: DraftOption | undefined): DraftOption {
  if (!saved) return option;
  const used = new Set(option.values.map((value) => value.id));
  return { ...option, values: option.values.map((value) => {
    const same = value.id.startsWith("draft_") ? saved.values.find((entry) => !used.has(entry.id) && normalized(entry.value) === normalized(value.value)) : undefined;
    return same ? { ...same, value: value.value } : value;
  }) };
}

export function missingOptionCombinations(
  options: DraftOption[],
  variants: DraftVariant[],
): string[][] {
  if (options.length === 0 || options.some((option) => option.values.length === 0)) return [];
  const active = new Set(variants.map((variant) => combinationKey(variant.selectedOptionValueIds)));
  return optionCombinations(options).filter((valueIds) => !active.has(combinationKey(valueIds)));
}

export function materializeVariantsExcluding(
  options: DraftOption[],
  previous: DraftVariant[],
  productName: string,
  productPrice: number | VariantSeed,
  simpleStock: number,
  excludedCombinationKeys: ReadonlySet<string>,
): DraftVariant[] {
  const excludedValueSets = [...excludedCombinationKeys]
    .map((key) => new Set(key.split("|").filter(Boolean)));
  return materializeVariants(options, previous, productName, productPrice, simpleStock)
    .filter((variant) => !excludedValueSets.some((excluded) =>
      [...excluded].every((valueId) => variant.selectedOptionValueIds.includes(valueId)),
    ));
}

export function materializeCombination(
  options: DraftOption[],
  previous: DraftVariant[],
  selectedOptionValueIds: readonly string[],
  productName: string,
  productPrice: number | VariantSeed,
): DraftVariant {
  const wanted = combinationKey(selectedOptionValueIds);
  const existing = previous.find((variant) => combinationKey(variant.selectedOptionValueIds) === wanted);
  if (existing) return existing;
  const generated = materializeVariants(options, previous, productName, productPrice, 0)
    .find((variant) => combinationKey(variant.selectedOptionValueIds) === wanted);
  if (!generated) throw new Error("The combination no longer belongs to the current option set.");
  return generated;
}

export function normalized(value: string) {
  return value.trim().toLowerCase();
}

const OPTION_TYPES_BY_NAME: Record<string, ProductOptionStandardMapping> = {
  size: "size", "সাইজ": "size",
  color: "color", colour: "color", "রং": "color", "রঙ": "color",
  material: "material", "ম্যাটেরিয়াল": "material", "উপাদান": "material",
  pattern: "pattern", "প্যাটার্ন": "pattern", "নকশা": "pattern",
};

export function guessOptionType(name: string): ProductOptionStandardMapping {
  return OPTION_TYPES_BY_NAME[normalized(name)] ?? "none";
}

/**
 * Renaming an option to Size, Color, Material or Pattern picks that type,
 * unless the merchant chose another type or another option already uses it.
 */
export function withGuessedOptionType(
  previous: DraftOption,
  next: DraftOption,
  options: readonly DraftOption[],
): DraftOption {
  if (next.name === previous.name) return next;
  const merchantChose = previous.standardMapping !== "none"
    && previous.standardMapping !== guessOptionType(previous.name);
  if (merchantChose) return next;
  const guess = guessOptionType(next.name);
  const taken = options.some((option) => option.id !== next.id && option.standardMapping === guess);
  return { ...next, standardMapping: guess !== "none" && !taken ? guess : "none" };
}

export function optionTopologySignature(options: readonly DraftOption[]): string {
  return JSON.stringify(options.map((option) => [option.id, option.values.map((value) => value.id)]));
}

export interface MatrixIssueContext {
  committedByVariantId?: ReadonlyMap<string, number>;
  /**
   * Stock that must move to the new variants: a product's simple stock when options
   * are first added ("all" rows), or the stock of variants an option change
   * replaces (only the new, unsaved rows), as the server requires.
   */
  requiredStockAllocation?: number;
  allocationScope?: "all" | "new";
  blockedCommittedStock?: number;
  allowSavedImageRemovalConfirmation?: boolean;
  /** Active products need every variant priced above 0. */
  requirePositivePrice?: boolean;
  /** The store's weight unit, which a weight limit is stated in (grams by default). */
  weightUnit?: WeightUnit;
  /** The store prices in whole units (whole taka), so a price with decimals is refused. */
  wholePrices?: boolean;
}

/** Units the rows give out when stock must be split across them: every tracked row, or only new rows (one that comes back has its own). */
export function allocatedStock(variants: readonly { id: string; trackInventory: boolean; stock: number; keptStock?: number }[], scope: "all" | "new"): number {
  return variants
    .filter((variant) => scope === "all" || (variant.id.startsWith("draft_") && variant.keptStock === undefined))
    .reduce((total, variant) => total + (variant.trackInventory ? variant.stock : 0), 0);
}

export function getOptionMatrixIssue(
  options: DraftOption[],
  variants: DraftVariant[],
  images: ProductSkuImageChoice[],
  combinationsPending: boolean,
  context: MatrixIssueContext = {},
): DraftIssue | null {
  const at = (key: ProductVariantMessageKey, vars?: Record<string, string | number>, variantId?: string, field?: DraftIssueField): DraftIssue =>
    ({ message: issue(key, vars), ...(variantId ? { variantId } : {}), ...(field ? { field } : {}) });
  if (options.length === 0) {
    return variants.length > 0 || combinationsPending ? at("issueKeepOneOption") : null;
  }
  if (options.length > MAX_PRODUCT_OPTION_AXES) return at("issueTooManyOptions", { max: MAX_PRODUCT_OPTION_AXES });
  if (options.some((option) => !option.name.trim())) return { ...at("issueNameOptions"), incomplete: true };
  if (options.some((option) => option.values.length === 0)) return { ...at("addOptionValues"), incomplete: true };
  if (new Set(options.map((option) => normalized(option.name))).size !== options.length) return at("issueOptionNamesUnique");
  const mapped = options.map((option) => option.standardMapping).filter((mapping) => mapping !== "none");
  if (new Set(mapped).size !== mapped.length) return at("issueOptionTypeUnique");
  const combinationCount = options.reduce((total, option) => total * option.values.length, 1);
  if (combinationCount > MAX_PRODUCT_OPTION_COMBINATIONS) return at("issueTooManyVariants", { max: MAX_PRODUCT_OPTION_COMBINATIONS });
  if (combinationsPending) return at("issueUpdatePending");
  if (variants.length === 0) return at("keepOneVariant");
  const validValueIdsByOption = options.map((option) => new Set(option.values.map((value) => value.id)));
  const combinationKeys = new Set<string>();
  const usedValueIds = new Set<string>();
  for (const variant of variants) {
    if (
      variant.selectedOptionValueIds.length !== options.length
      || validValueIdsByOption.some((ids, index) => !ids.has(variant.selectedOptionValueIds[index]!))
    ) return at("issueVariantValues");
    const key = combinationKey(variant.selectedOptionValueIds);
    if (combinationKeys.has(key)) return at("issueDuplicateVariant", undefined, variant.id);
    combinationKeys.add(key);
    variant.selectedOptionValueIds.forEach((id) => usedValueIds.add(id));
  }
  if (options.some((option) => option.values.some((value) => !usedValueIds.has(value.id)))) {
    return at("issueUnusedValue");
  }
  const committedByVariantId = context.committedByVariantId ?? new Map<string, number>();
  const imageIds = new Set(images.map((image) => image.id));
  const seenSkus = new Set<string>();
  const seenBarcodes = new Set<string>();
  for (const variant of variants) {
    const own = skuFieldIssue(variant, Boolean(context.requirePositivePrice), context.weightUnit, context.wholePrices);
    if (own) return { ...own, variantId: variant.id };
    const skuKey = normalized(variant.sku);
    if (seenSkus.has(skuKey)) return at("issueSkuUnique", undefined, variant.id, "sku");
    seenSkus.add(skuKey);
    const barcodeKey = normalized(variant.barcode ?? "");
    if (barcodeKey && seenBarcodes.has(barcodeKey)) return at("issueBarcodeUnique", undefined, variant.id, "barcode");
    if (barcodeKey) seenBarcodes.add(barcodeKey);
    if (variant.stock < (committedByVariantId.get(variant.id) ?? 0)) return at("issueBelowCommitted", undefined, variant.id, "stock");
    if ((variant.barcode === null) !== (variant.barcodeType === null)) return at("issueBarcodePair", undefined, variant.id, "barcode");
    if (variant.imageId && !imageIds.has(variant.imageId) && !context.allowSavedImageRemovalConfirmation) {
      return at("issuePhotoRemoved", undefined, variant.id, "photo");
    }
    // A compare-at price is the higher, crossed-out price (Shopify's rule).
    if (variant.compareAt !== null && !Number.isFinite(variant.compareAt)) return at(notAnAmount(context.wholePrices), undefined, variant.id, "discount");
    if (variant.compareAt !== null && variant.compareAt <= variant.price) {
      return at("compareAtNotHigher", undefined, variant.id, "discount");
    }
  }
  if ((context.blockedCommittedStock ?? 0) > 0) return at("issueOptionsCommitted");
  const required = context.requiredStockAllocation ?? 0;
  if (required > 0) {
    const newOnly = context.allocationScope === "new";
    const allocated = allocatedStock(variants, context.allocationScope ?? "all");
    if (allocated !== required) {
      // Said at a quantity field (the last row that takes stock), so the field itself shows the rule while typing.
      const last = variants.filter((variant) => variant.trackInventory && (!newOnly || variant.id.startsWith("draft_"))).at(-1);
      return at(newOnly ? "issueReplaceStock" : "issueAllocateStock", { required, allocated }, last?.id, last ? "stock" : undefined);
    }
  }
  return null;
}
