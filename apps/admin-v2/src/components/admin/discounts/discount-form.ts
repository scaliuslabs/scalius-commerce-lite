/**
 * The discount editor's form model: one draft shape for the four discount
 * types, conversion to and from the API rule, validation (message keys from
 * the discounts catalog) and the live summary. Pure, so it is unit tested.
 */
import { sameFormValue } from "~/lib/form-values";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { defaultPriceIncrementMinor, isWholeUnitIncrement } from "@scalius/shared/currency-policy";

import type { DiscountMessageKey } from "~/i18n/discounts";
import type { DiscountInput, DiscountRecord, DiscountUpdateInput } from "~/lib/api-query-options/discounts";
import { getStoreTimeZone } from "~/lib/store-time-zone";
import { storeInstant, storeWallTime } from "~/lib/store-wall-time";
import type { DiscountType } from "./discount-kinds";
import { PROMOTION_BUY_LIMIT_FIELDS, PROMOTION_LIMIT_FIELDS } from "@scalius/shared/promotion-limits";

export type DiscountClass = "product" | "order" | "shipping";
export type ScopeKind = "products" | "collections";

export interface Scope {
  kind: ScopeKind;
  ids: string[];
}

export interface DiscountDraft {
  type: DiscountType;
  method: "code" | "automatic";
  code: string;
  title: string;
  valueKind: "percentage" | "fixed";
  value: string;
  /** Fixed product amount: take it off once per order instead of each item. */
  oncePerOrder: boolean;
  appliesTo: Scope;
  /** Product and order discounts may also give free shipping. */
  freeShipping: boolean;
  /** Order subtotal after this discount that free shipping needs; empty = always. */
  freeShippingMinimum: string;
  /** Free shipping is skipped when the delivery rate is over this; empty = any rate. */
  freeShippingMaxRate: string;
  /** Shipping profiles whose part of the delivery charge free shipping leaves charged. */
  freeShippingExcludedProfiles: string[];
  minimum: "none" | "amount" | "quantity";
  minimumValue: string;
  buyKind: "quantity" | "amount";
  buyValue: string;
  buyScope: Scope;
  getQuantity: string;
  getScope: Scope;
  getValueKind: "percentage" | "free";
  getValue: string;
  limitUsesPerOrder: boolean;
  usesPerOrder: string;
  limitTotal: boolean;
  totalUses: string;
  oncePerCustomer: boolean;
  /** "segments": only signed-in customers in any of `customerSegmentIds`. */
  eligibility: "all" | "segments";
  customerSegmentIds: string[];
  combines: Record<DiscountClass, boolean>;
  startDate: string;
  startTime: string;
  hasEnd: boolean;
  endDate: string;
  endTime: string;
  /** Kept from the saved rule; the editor does not change it. */
  spendBudgetMinor: number | null;
}

/** Scope and eligibility IDs are membership sets; keep chip and payload ordering unchanged. */
export function sameDiscountDraft(left: DiscountDraft, right: DiscountDraft): boolean {
  const scope = (value: Scope): Scope => ({ ...value, ids: [...value.ids].sort() });
  const comparable = (value: DiscountDraft) => ({
    ...value, appliesTo: scope(value.appliesTo), buyScope: scope(value.buyScope),
    getScope: scope(value.getScope), customerSegmentIds: [...value.customerSegmentIds].sort(),
  });
  return sameFormValue(comparable(left), comparable(right));
}

export type DraftErrors = Partial<Record<keyof DiscountDraft, DiscountMessageKey>>;

const DISCOUNT_CLASS: Record<DiscountType, DiscountClass> = {
  products: "product",
  buy_get: "product",
  order: "order",
  shipping: "shipping",
};

const CODE_PATTERN = /^[A-Z0-9_-]{3,50}$/u;
/** Customer segments one discount can be limited to (the API's limit). */
export const MAX_CUSTOMER_SEGMENTS = 5;

/** Store wall time → epoch seconds; null when not a real date and time. */
export function storeTimeToEpoch(date: string, time: string): number | null {
  const instant = storeInstant(`${date}T${time || "00:00"}`);
  return instant && Math.floor(instant.getTime() / 1_000);
}

/** An ISO 8601 instant (the API's) as epoch seconds. */
function isoSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1_000);
}

/** Epoch seconds as the API's ISO 8601 instant; null stays null. */
function epochIso(epochSeconds: number | null): string | null {
  return epochSeconds === null ? null : new Date(epochSeconds * 1_000).toISOString();
}

export function epochToStoreTime(epochSeconds: number): { date: string; time: string } {
  const [date = "", time = ""] = storeWallTime(new Date(epochSeconds * 1_000)).split("T");
  return { date, time: time.slice(0, 5) };
}

/** Money inputs above this (major units) are typos, not discounts (৳10,00,000). */
export const MAX_AMOUNT_MAJOR = 1_000_000;
/** The API's cap for item quantities (buy, get, per order, minimum items). */
export const MAX_QUANTITY = 10_000;

/**
 * Why an amount can't be saved, or null when it can. A store that prices in
 * whole units (Settings → Store details; a BDT store's default) takes no
 * fraction; one that prices in paisa or cents takes its minor units.
 */
function amountError(
  value: string,
  currencyCode: string,
  priceIncrementMinor = defaultPriceIncrementMinor(currencyCode),
): DiscountMessageKey | null {
  const precision = getDecimalPlaces(currencyCode);
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(value.trim());
  if (!match) return "errorAmount";
  if ((match[2]?.length ?? 0) > precision) return precision === 0 ? "errorWholeAmount" : "errorDecimals";
  if (isWholeUnitIncrement(currencyCode, priceIncrementMinor) && /[1-9]/u.test(match[2] ?? "")) {
    return currencyCode.trim().toUpperCase() === "BDT" ? "errorWholeTaka" : "errorWholeAmount";
  }
  const major = Number(`${match[1]}.${match[2] ?? "0"}`);
  if (major <= 0) return "errorAmount";
  return major > MAX_AMOUNT_MAJOR ? "errorAmountMax" : null;
}

function majorToMinor(value: string, currencyCode: string): number | null {
  // The format only: `validateDraft` already held the amount to the store's increment.
  if (amountError(value, currencyCode, 1)) return null;
  const precision = getDecimalPlaces(currencyCode);
  const [whole, fraction = ""] = value.trim().split(".");
  return Number(whole) * 10 ** precision + Number(fraction.padEnd(precision, "0") || "0");
}

function minorToMajor(value: number, currencyCode: string): string {
  const precision = getDecimalPlaces(currencyCode);
  const fixed = (value / 10 ** precision).toFixed(precision);
  return precision === 0 ? fixed : fixed.replace(/\.?0+$/u, "");
}

function positiveInteger(value: string, max = Number.MAX_SAFE_INTEGER): number | null {
  const digits = value.trim();
  if (!/^\d+$/u.test(digits)) return null;
  const parsed = Number(digits);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : null;
}

function quantityError(value: string, max = MAX_QUANTITY): DiscountMessageKey | null {
  if (positiveInteger(value) === null) return "errorQuantity";
  return positiveInteger(value, max) === null ? "errorQuantityMax" : null;
}

function percentToBasisPoints(value: string): number | null {
  const digits = value.trim();
  if (!/^\d+(?:\.\d{1,2})?$/u.test(digits)) return null;
  const basisPoints = Math.round(Number(digits) * 100);
  return basisPoints >= 1 && basisPoints <= 10_000 ? basisPoints : null;
}

export function generateDiscountCode(random: () => number = Math.random): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 10 }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
}

export function emptyDraft(type: DiscountType, now = Date.now()): DiscountDraft {
  const start = epochToStoreTime(Math.floor(now / 1_000));
  return {
    type,
    method: "code",
    code: "",
    title: "",
    valueKind: "percentage",
    value: "",
    oncePerOrder: false,
    appliesTo: { kind: "collections", ids: [] },
    freeShipping: false,
    freeShippingMinimum: "",
    freeShippingMaxRate: "",
    freeShippingExcludedProfiles: [],
    minimum: "none",
    minimumValue: "",
    buyKind: "quantity",
    buyValue: "1",
    buyScope: { kind: "products", ids: [] },
    getQuantity: "1",
    getScope: { kind: "products", ids: [] },
    getValueKind: "free",
    getValue: "",
    limitUsesPerOrder: false,
    usesPerOrder: "",
    limitTotal: false,
    totalUses: "",
    oncePerCustomer: false,
    eligibility: "all",
    customerSegmentIds: [],
    combines: { product: false, order: false, shipping: false },
    startDate: start.date,
    startTime: start.time,
    hasEnd: false,
    endDate: "",
    endTime: "",
    spendBudgetMinor: null,
  };
}

type Config = Record<string, unknown>;
const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
const numberOf = (value: unknown): number | null => typeof value === "number" ? value : null;

function scopeOf(config: Config | undefined): Scope {
  const collectionIds = ids(config?.collectionIds);
  return collectionIds.length > 0
    ? { kind: "collections", ids: collectionIds }
    : { kind: "products", ids: ids(config?.productIds) };
}

export function discountTypeOf(record: Pick<DiscountRecord, "effects">): DiscountType {
  const effect = record.effects[0];
  if (!effect || effect.target === "order") return "order";
  if (effect.target === "shipping") return "shipping";
  return effect.config.buy ? "buy_get" : "products";
}

export function draftFromDiscount(record: DiscountRecord, currencyCode: string): DiscountDraft {
  const type = discountTypeOf(record);
  const draft = emptyDraft(type);
  const effect = record.effects[0]!;
  const config = effect.config as Config;
  const money = (minor: unknown) => minorToMajor(numberOf(minor) ?? 0, currencyCode);
  const minimum = record.conditions.find(({ config }) => config.shippingOnly !== true);
  const shippingMinimum = record.conditions.find(({ config }) => config.shippingOnly === true);
  const start = record.startsAt === null ? null : epochToStoreTime(isoSeconds(record.startsAt));
  const end = record.endsAt === null ? null : epochToStoreTime(isoSeconds(record.endsAt));
  const buy = config.buy as Config | undefined;
  return {
    ...draft,
    method: record.method,
    code: record.codes[0]?.code ?? "",
    title: record.method === "automatic" ? record.name : "",
    valueKind: effect.kind === "fixed_amount_off" ? "fixed" : "percentage",
    value: effect.kind === "fixed_amount_off"
      ? money(config.amountMinor)
      : effect.kind === "percentage_off" ? String((numberOf(config.basisPoints) ?? 0) / 100) : "",
    oncePerOrder: effect.kind === "fixed_amount_off" && config.eachItem !== true,
    appliesTo: type === "products" ? scopeOf(config) : draft.appliesTo,
    freeShipping: type !== "shipping" && record.effects[1]?.target === "shipping",
    freeShippingMinimum: shippingMinimum ? money(shippingMinimum.config.amountMinor) : "",
    freeShippingMaxRate: numberOf(record.effects.find((item) => item.target === "shipping")?.config.maxRateMinor)
      ? money(record.effects.find((item) => item.target === "shipping")!.config.maxRateMinor)
      : "",
    freeShippingExcludedProfiles: (() => {
      const excluded = record.effects.find((item) => item.target === "shipping")?.config.excludedProfileIds;
      return Array.isArray(excluded) ? excluded.filter((id): id is string => typeof id === "string") : [];
    })(),
    minimum: minimum?.kind === "minimum_merchandise_subtotal" ? "amount" : minimum ? "quantity" : "none",
    minimumValue: minimum?.kind === "minimum_merchandise_subtotal"
      ? money(minimum.config.amountMinor)
      : minimum ? String(numberOf(minimum.config.quantity) ?? "") : "",
    buyKind: buy?.amountMinor ? "amount" : "quantity",
    buyValue: buy?.amountMinor ? money(buy.amountMinor) : String(numberOf(buy?.quantity) ?? 1),
    buyScope: scopeOf(buy),
    getQuantity: String(numberOf(config.getQuantity) ?? 1),
    getScope: type === "buy_get" ? scopeOf(config) : draft.getScope,
    getValueKind: numberOf(config.basisPoints) === 10_000 ? "free" : "percentage",
    getValue: type === "buy_get" && numberOf(config.basisPoints) !== 10_000
      ? String((numberOf(config.basisPoints) ?? 0) / 100)
      : "",
    limitUsesPerOrder: numberOf(config.maxUsesPerOrder) !== null,
    usesPerOrder: String(numberOf(config.maxUsesPerOrder) ?? ""),
    limitTotal: record.maxRedemptions !== null,
    totalUses: String(record.maxRedemptions ?? ""),
    oncePerCustomer: record.maxRedemptionsPerCustomer !== null,
    eligibility: record.customerSegmentIds === "all" ? "all" : "segments",
    customerSegmentIds: record.customerSegmentIds === "all" ? [] : [...record.customerSegmentIds],
    combines: { ...record.combinesWith },
    startDate: start?.date ?? "",
    startTime: start?.time ?? "",
    hasEnd: end !== null,
    endDate: end?.date ?? "",
    endTime: end?.time ?? "",
    spendBudgetMinor: record.maxDiscountSpendMinor,
  };
}

/** The draft leaves the start empty: the discount has no start date (`startsAt: null`). */
export function hasNoStart(draft: Pick<DiscountDraft, "startDate" | "startTime">): boolean {
  return draft.startDate.trim() === "" && draft.startTime.trim() === "";
}

export function validateDraft(
  draft: DiscountDraft,
  currencyCode: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
  /** The store's price increment (`useCurrency`); defaults to the currency's. */
  priceIncrementMinor = defaultPriceIncrementMinor(currencyCode),
): DraftErrors {
  const errors: DraftErrors = {};
  const set = (field: keyof DiscountDraft, error: DiscountMessageKey | null) => {
    if (error) errors[field] = error;
  };
  if (draft.method === "code") {
    if (!draft.code.trim()) errors.code = "errorCodeRequired";
    else if (!CODE_PATTERN.test(draft.code.trim().toUpperCase())) errors.code = "errorCodeFormat";
  } else if (!draft.title.trim()) {
    errors.title = "errorTitleRequired";
  } else if (draft.title.trim().length > 160) {
    errors.title = "errorTitleLength";
  }
  if (draft.type === "products" || draft.type === "order") {
    set("value", draft.valueKind === "percentage"
      ? percentToBasisPoints(draft.value) === null ? "errorPercent" : null
      : amountError(draft.value, currencyCode, priceIncrementMinor));
  }
  if (draft.type === "products" && draft.appliesTo.ids.length === 0) errors.appliesTo = "errorPickItems";
  if (bundlesShipping(draft) && draft.freeShippingMinimum.trim()) {
    set("freeShippingMinimum", amountError(draft.freeShippingMinimum, currencyCode, priceIncrementMinor));
  }
  if ((draft.type === "shipping" || bundlesShipping(draft)) && draft.freeShippingMaxRate.trim()) {
    set("freeShippingMaxRate", amountError(draft.freeShippingMaxRate, currencyCode, priceIncrementMinor));
  }
  if (draft.type === "buy_get") {
    set("buyValue", draft.buyKind === "quantity" ? quantityError(draft.buyValue) : amountError(draft.buyValue, currencyCode, priceIncrementMinor));
    if (draft.buyScope.ids.length === 0) errors.buyScope = "errorPickItems";
    set("getQuantity", quantityError(draft.getQuantity));
    if (draft.getScope.ids.length === 0) errors.getScope = "errorPickItems";
    if (draft.getValueKind === "percentage" && percentToBasisPoints(draft.getValue) === null) errors.getValue = "errorPercent";
    if (draft.limitUsesPerOrder) set("usesPerOrder", quantityError(draft.usesPerOrder));
  } else if (draft.minimum !== "none") {
    set("minimumValue", draft.minimum === "amount"
      ? amountError(draft.minimumValue, currencyCode, priceIncrementMinor)
      : quantityError(draft.minimumValue));
  }
  if (draft.method === "code" && draft.limitTotal) {
    set("totalUses", quantityError(draft.totalUses, Number.MAX_SAFE_INTEGER));
  }
  if (draft.eligibility === "segments") {
    if (draft.customerSegmentIds.length === 0) errors.customerSegmentIds = "errorPickSegments";
    else if (draft.customerSegmentIds.length > MAX_CUSTOMER_SEGMENTS) errors.customerSegmentIds = "errorSegmentsMax";
  }
  // No start date (`startsAt: null`) means it applies as soon as it's active; only a date that
  // can't be read is wrong.
  const noStart = hasNoStart(draft);
  const start = noStart ? null : storeTimeToEpoch(draft.startDate, draft.startTime);
  if (!noStart && start === null) errors.startDate = "errorDate";
  if (draft.hasEnd) {
    const end = storeTimeToEpoch(draft.endDate, draft.endTime);
    if (end === null) errors.endDate = "errorDate";
    // An ended discount can't be switched on; say so before saving.
    else if (end <= nowSeconds) errors.endDate = "errorEndPassed";
    else if (start !== null && end <= start) errors.endDate = "errorEndBeforeStart";
  }
  return errors;
}

/** The free-shipping effect's config: the rate above which delivery stays paid, and the profiles it leaves charged. */
function shippingConfig(draft: DiscountDraft, currency: string): { maxRateMinor?: number; excludedProfileIds?: string[] } {
  const maxRate = draft.freeShippingMaxRate.trim() ? majorToMinor(draft.freeShippingMaxRate, currency) : null;
  return {
    ...(maxRate ? { maxRateMinor: maxRate } : {}),
    ...(draft.freeShippingExcludedProfiles.length > 0 ? { excludedProfileIds: [...draft.freeShippingExcludedProfiles].sort() } : {}),
  };
}

function bundlesShipping(draft: DiscountDraft): boolean {
  return draft.freeShipping && (draft.type === "products" || draft.type === "order");
}

function scopeConfig(scope: Scope) {
  return scope.kind === "products" ? { productIds: scope.ids } : { collectionIds: scope.ids };
}

/** API rule for a valid draft (call `validateDraft` first). */
export function draftToInput(draft: DiscountDraft, currencyCode: string): DiscountInput {
  const currency = currencyCode.toUpperCase();
  const code = draft.code.trim().toUpperCase();
  const value = () => draft.valueKind === "percentage"
    ? { kind: "percentage_off" as const, config: { basisPoints: percentToBasisPoints(draft.value)! } }
    : { kind: "fixed_amount_off" as const, config: { amountMinor: majorToMinor(draft.value, currency)!, currency } };
  let effect: DiscountInput["effects"][number];
  if (draft.type === "shipping") {
    effect = { kind: "free", target: "shipping", allocation: "once", config: shippingConfig(draft, currency) };
  } else if (draft.type === "order") {
    const { kind, config } = value();
    effect = kind === "percentage_off"
      ? { kind, target: "order", allocation: "once", config }
      : { kind, target: "order", allocation: "once", config };
  } else if (draft.type === "products") {
    const { kind, config } = value();
    effect = kind === "percentage_off"
      ? { kind, target: "line", allocation: "across", config: { ...config, ...scopeConfig(draft.appliesTo) } }
      : {
        kind,
        target: "line",
        allocation: "across",
        config: { ...config, ...scopeConfig(draft.appliesTo), ...(draft.oncePerOrder ? {} : { eachItem: true }) },
      };
  } else {
    effect = {
      kind: "percentage_off",
      target: "line",
      allocation: "across",
      config: {
        basisPoints: draft.getValueKind === "free" ? 10_000 : percentToBasisPoints(draft.getValue)!,
        ...scopeConfig(draft.getScope),
        getQuantity: positiveInteger(draft.getQuantity)!,
        buy: {
          ...(draft.buyKind === "quantity"
            ? { quantity: positiveInteger(draft.buyValue)! }
            : { amountMinor: majorToMinor(draft.buyValue, currency)!, currency }),
          ...scopeConfig(draft.buyScope),
        },
        ...(draft.limitUsesPerOrder ? { maxUsesPerOrder: positiveInteger(draft.usesPerOrder)! } : {}),
      },
    };
  }
  // Shopify: a product discount's minimum counts only the chosen items.
  const minimumScope = draft.type === "products" ? scopeConfig(draft.appliesTo) : {};
  const conditions: DiscountInput["conditions"] = draft.type === "buy_get" || draft.minimum === "none"
    ? []
    : draft.minimum === "amount"
      ? [{ kind: "minimum_merchandise_subtotal", config: { amountMinor: majorToMinor(draft.minimumValue, currency)!, currency, ...minimumScope } }]
      : [{ kind: "minimum_item_quantity", config: { quantity: positiveInteger(draft.minimumValue)!, ...minimumScope } }];
  const effects: DiscountInput["effects"] = [effect];
  if (bundlesShipping(draft)) {
    effects.push({ kind: "free", target: "shipping", allocation: "once", config: shippingConfig(draft, currency) });
    if (draft.freeShippingMinimum.trim()) {
      conditions.push({
        kind: "minimum_merchandise_subtotal",
        config: { amountMinor: majorToMinor(draft.freeShippingMinimum, currency)!, currency, shippingOnly: true, ...minimumScope },
      });
    }
  }
  const isCode = draft.method === "code";
  return {
    name: isCode ? code : draft.title.trim(),
    title: null,
    method: draft.method,
    combinesWith: {
      ...draft.combines,
      [DISCOUNT_CLASS[draft.type]]: false,
      ...(bundlesShipping(draft) ? { shipping: false } : {}),
    },
    startsAt: epochIso(storeTimeToEpoch(draft.startDate, draft.startTime)),
    endsAt: draft.hasEnd ? epochIso(storeTimeToEpoch(draft.endDate, draft.endTime)) : null,
    timeZone: getStoreTimeZone(),
    maxRedemptions: isCode && draft.limitTotal ? positiveInteger(draft.totalUses) : null,
    maxRedemptionsPerCustomer: isCode && draft.oncePerCustomer ? 1 : null,
    maxDiscountSpendMinor: isCode ? draft.spendBudgetMinor : null,
    budgetCurrency: isCode && draft.spendBudgetMinor !== null ? currency : null,
    codes: isCode ? [{ code, isActive: true }] : [],
    conditions,
    effects,
    customerSegmentIds: draft.eligibility === "segments" ? draft.customerSegmentIds : "all",
  };
}

/** A condition or effect with every limit it could have: null for each the form does not set, so a switched-off one is taken off. */
function withEveryLimit<Part extends { kind: keyof typeof PROMOTION_LIMIT_FIELDS; config: object }>(part: Part): Part {
  const none = (fields: readonly string[]) => Object.fromEntries(fields.map((field) => [field, null]));
  const config = { ...none(PROMOTION_LIMIT_FIELDS[part.kind]), ...part.config };
  const { buy } = part.config as { buy?: object | null };
  return { ...part, config: { ...config, ...(buy ? { buy: { ...none(PROMOTION_BUY_LIMIT_FIELDS), ...buy } } : {}) } };
}

const isConfig = (value: unknown): value is Config => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `next` over what is stored: a field the merchant left as the form showed it
 * (`shown`) keeps its stored value, one the form cannot show included.
 */
function mergeStored(next: Config, shown: Config, stored: Config): Config {
  const merged: Config = {};
  for (const key of new Set([...Object.keys(stored), ...Object.keys(next)])) {
    const value = sameFormValue(next[key], shown[key]) ? stored[key]
      : isConfig(next[key]) && isConfig(shown[key]) && isConfig(stored[key]) ? mergeStored(next[key], shown[key], stored[key])
        : next[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** A stored condition or effect as an edit takes it: without the id the API answers with and refuses to be sent. */
const withoutId = <Part extends { id: string }>({ id: _id, ...part }: Part) => part;

const isShippingMinimum = (condition: { config: object }) => (condition.config as Config).shippingOnly === true;

/** The conditions of an edit: the two minimums the form shows as it leaves them, and every other stored one as it is. */
function mergeConditions(next: DiscountInput["conditions"] = [], shown: DiscountInput["conditions"] = [], stored: DiscountRecord["conditions"]) {
  const left = [...next];
  const parts = stored.map(withoutId);
  const kept = parts.flatMap((condition, index) => {
    const same = (item: { config: object }) => isShippingMinimum(item) === isShippingMinimum(condition);
    const form = shown.find(same);
    // The form shows the first of each (`draftFromDiscount`).
    if (!form || parts.findIndex(same) !== index) return [condition];
    const at = left.findIndex(same);
    return at < 0 ? [] : [mergeStored(left.splice(at, 1)[0]!, form, condition)];
  });
  return [...kept, ...left] as NonNullable<DiscountInput["conditions"]>;
}

/**
 * What an edit sends: the fields the merchant changed, since the form shows
 * less than a discount can hold (one minimum of several, the first code of
 * thousands) and the API keeps what an edit leaves out. A list it does send
 * replaces the stored one, so that one holds what the form cannot show and
 * each condition and effect says every limit.
 */
export function editInput(draft: DiscountDraft, saved: DiscountDraft, stored: DiscountRecord, currencyCode: string): Omit<DiscountUpdateInput, "expectedRevision"> {
  const input = draftToInput(draft, currencyCode);
  const shown = draftToInput(saved, currencyCode);
  const changed = Object.fromEntries(Object.entries(input).filter(([key, value]) => !sameFormValue(value, shown[key as keyof DiscountInput]))) as Partial<DiscountInput>;
  return {
    ...changed,
    ...(changed.conditions ? { conditions: mergeConditions(input.conditions, shown.conditions, stored.conditions).map(withEveryLimit) } : {}),
    ...(changed.effects ? {
      effects: input.effects.map((effect, index) => withEveryLimit(
        (shown.effects[index] && stored.effects[index] ? mergeStored(effect, shown.effects[index], withoutId(stored.effects[index])) : effect) as typeof effect,
      )),
    } : {}),
  };
}

/** Classes this draft may combine with (its own class never; nor shipping when it bundles free shipping). */
export function combinableClasses(draft: DiscountDraft): DiscountClass[] {
  return (["product", "order", "shipping"] as const).filter((item) =>
    item !== DISCOUNT_CLASS[draft.type] && !(item === "shipping" && bundlesShipping(draft)));
}

/**
 * How this draft behaves next to the store's other live discounts. Combining
 * is symmetric: either discount allowing the other's class is enough.
 */
export function combinationPreview(
  draft: DiscountDraft,
  discounts: DiscountRecord[],
  selfId: string | undefined,
): Array<{ name: string; stacks: boolean }> {
  const own = DISCOUNT_CLASS[draft.type];
  return discounts
    .filter((other) => other.id !== selfId && ["active", "scheduled"].includes(discountStatus(other)))
    .map((other) => {
      const otherClass = DISCOUNT_CLASS[discountTypeOf(other)];
      const stacks = otherClass !== own
        && (combinableClasses(draft).includes(otherClass) && draft.combines[otherClass] || other.combinesWith[own]);
      return { name: other.codes[0]?.code ?? other.name, stacks };
    })
    .sort((left, right) => Number(right.stacks) - Number(left.stacks) || left.name.localeCompare(right.name));
}

export type DiscountStatus = "active" | "scheduled" | "expired" | "draft" | "inactive";

export function discountStatus(
  record: Pick<DiscountRecord, "status" | "startsAt" | "endsAt">,
  nowSeconds = Math.floor(Date.now() / 1_000),
): DiscountStatus {
  if (record.status !== "active" && record.status !== "draft") return "inactive";
  // Past its end date a draft can never go live either: both are expired.
  if (record.endsAt !== null && isoSeconds(record.endsAt) <= nowSeconds) return "expired";
  if (record.status === "draft") return "draft";
  if (record.startsAt !== null && isoSeconds(record.startsAt) > nowSeconds) return "scheduled";
  return "active";
}

/** A code whose total-use limit is used up: still on, but no buyer can apply it. */
export function limitReached(record: Pick<DiscountRecord, "maxRedemptions" | "redemptionCount">): boolean {
  return record.maxRedemptions !== null && record.redemptionCount >= record.maxRedemptions;
}

/**
 * A fixed amount off each item that is more than every selected product's
 * price makes them free (the storefront clamps it). `prices` are the selected
 * products' prices in major units, or null while they load.
 */
export function exceedsEveryPrice(draft: DiscountDraft, prices: number[] | null, currencyCode: string): boolean {
  if (draft.type !== "products" || draft.valueKind !== "fixed" || draft.oncePerOrder) return false;
  if (draft.appliesTo.kind !== "products" || !prices || prices.length === 0) return false;
  const amount = majorToMinor(draft.value, currencyCode);
  const precision = getDecimalPlaces(currencyCode);
  return amount !== null && prices.every((price) => amount > Math.round(price * 10 ** precision));
}

/** Message key + vars for one summary line, rendered by the caller's `t`. */
export type SummaryLine = { key: DiscountMessageKey; vars?: Record<string, string | number> };

export interface SummaryFormat {
  /** A valid major-unit amount, e.g. "1500" → "৳1,500.00". */
  money: (major: string) => string;
  /** A valid number → the dashboard language's digits. */
  number: (value: string) => string;
  date: (epochSeconds: number) => string;
  /** The picked items by name ("Panjabi, Attar and 1 more") or by count ("3 products"). */
  scope: (scope: Scope) => string;
  /** The picked customer segments by name ("VIP, Dhaka buyers"). */
  segments?: (ids: string[]) => string;
  /** Shipping profiles by name ("Bulky items"). */
  profiles?: (ids: string[]) => string;
}

const one = (value: string) => value.trim() === "1";

/** The value in a few words for the list: "10% off · 2 products", "Buy 2 get 1". */
export function describeValue(draft: DiscountDraft, currencyCode: string, format: SummaryFormat): SummaryLine {
  const value = draft.valueKind === "percentage"
    ? `${format.number(draft.value)}%`
    : format.money(draft.value);
  if (draft.type === "shipping") return { key: "type_shipping" };
  if (draft.type === "order") return { key: "listValueOrder", vars: { value } };
  if (draft.type === "products" && draft.appliesTo.ids.length === 0) return { key: "summaryOff", vars: { value } };
  if (draft.type === "products") return { key: "listValueProducts", vars: { value, scope: format.scope(draft.appliesTo) } };
  const get = format.number(draft.getQuantity);
  // A partial gift names its discount, so "Buy 1 get 1" always means free.
  const percent = draft.getValueKind === "percentage" ? `${format.number(draft.getValue)}%` : null;
  if (draft.buyKind === "quantity") {
    const vars = { buy: format.number(draft.buyValue), get };
    return percent ? { key: "listValueBuyGetPercent", vars: { ...vars, percent } } : { key: "listValueBuyGet", vars };
  }
  const vars = { value: format.money(draft.buyValue), get };
  return percent ? { key: "listValueSpendGetPercent", vars: { ...vars, percent } } : { key: "listValueSpendGet", vars };
}

/** The Summary card: one line per fact, only once that fact is complete and valid. */
/**
 * The Summary card's lines. `stacksWithOthers` is how many other active or
 * scheduled discounts combine with this one (from `combinationPreview`, the
 * same rule checkout applies: a tick on either discount is enough), so the
 * combination line never contradicts the list under it.
 */
export function summarizeDraft(
  draft: DiscountDraft,
  currencyCode: string,
  format: SummaryFormat,
  stacksWithOthers = 0,
  /** The store's price increment: an amount off it reads as not yet entered. */
  priceIncrementMinor = defaultPriceIncrementMinor(currencyCode),
): SummaryLine[] {
  const lines: SummaryLine[] = [];
  const clean = (value: string) => value.trim();
  const amount = (value: string) => (amountError(value, currencyCode, priceIncrementMinor) ? null : format.money(clean(value)));
  const percent = (value: string) => (percentToBasisPoints(value) === null ? null : `${format.number(clean(value))}%`);
  const count = (value: string, max?: number) => (quantityError(value, max) ? null : format.number(clean(value)));
  const value = draft.valueKind === "percentage" ? percent(draft.value) : amount(draft.value);
  if (draft.type === "products") {
    if (value) lines.push({ key: draft.valueKind === "fixed" && !draft.oncePerOrder ? "summaryOffEachItem" : "summaryOff", vars: { value } });
    if (draft.appliesTo.ids.length > 0) lines.push({ key: "summaryAppliesTo", vars: { names: format.scope(draft.appliesTo) } });
  } else if (draft.type === "order" && value) {
    lines.push({ key: "summaryOffOrder", vars: { value } });
  }
  if (bundlesShipping(draft)) {
    const over = amount(draft.freeShippingMinimum);
    if (!draft.freeShippingMinimum.trim()) lines.push({ key: "summaryPlusFreeShipping" });
    else if (over) lines.push({ key: "summaryPlusFreeShippingOver", vars: { value: over } });
  }
  if ((draft.type === "shipping" || bundlesShipping(draft)) && draft.freeShippingMaxRate.trim()) {
    const cap = amount(draft.freeShippingMaxRate);
    if (cap) lines.push({ key: "summaryShippingRateCap", vars: { value: cap } });
  }
  // Excluded profiles keep their delivery charged: the summary never says the whole order ships free (QA D10).
  const excluded = (draft.type === "shipping" || bundlesShipping(draft)) && draft.freeShippingExcludedProfiles.length > 0
    ? format.profiles?.(draft.freeShippingExcludedProfiles) ?? format.number(String(draft.freeShippingExcludedProfiles.length))
    : null;
  if (draft.type === "shipping") {
    lines.push(excluded ? { key: "summaryFreeShippingExcept", vars: { names: excluded } } : { key: "summaryFreeShipping" });
  } else if (excluded) {
    lines.push({ key: "summaryShippingExcluded", vars: { names: excluded } });
  }
  if (draft.type === "buy_get") {
    if (draft.buyScope.ids.length > 0) {
      const names = format.scope(draft.buyScope);
      const buyAmount = amount(draft.buyValue);
      const buyCount = count(draft.buyValue);
      if (draft.buyKind === "amount" && buyAmount) lines.push({ key: "summaryBuyAmount", vars: { value: buyAmount, names } });
      if (draft.buyKind === "quantity" && buyCount) {
        lines.push({ key: one(draft.buyValue) ? "summaryBuyOne" : "summaryBuyQuantity", vars: { count: buyCount, names } });
      }
    }
    const getCount = count(draft.getQuantity);
    const getPercent = percent(draft.getValue);
    if (draft.getScope.ids.length > 0 && getCount && (draft.getValueKind === "free" || getPercent)) {
      const names = format.scope(draft.getScope);
      const single = one(draft.getQuantity);
      lines.push(draft.getValueKind === "free"
        ? { key: single ? "summaryGetFreeOne" : "summaryGetFree", vars: { count: getCount, names } }
        : { key: single ? "summaryGetPercentOne" : "summaryGetPercent", vars: { count: getCount, names, value: getPercent! } });
      lines.push({ key: "summaryCustomerAdds", vars: { names } });
    }
    const uses = count(draft.usesPerOrder);
    if (draft.limitUsesPerOrder && uses) {
      lines.push({ key: one(draft.usesPerOrder) ? "summaryUsesPerOrderOne" : "summaryUsesPerOrder", vars: { count: uses } });
    }
  }
  if (draft.type !== "buy_get") {
    const minimumAmount = amount(draft.minimumValue);
    const minimumCount = count(draft.minimumValue);
    if (draft.minimum === "none") lines.push({ key: "summaryNoMinimum" });
    else if (draft.minimum === "amount" && minimumAmount) lines.push({ key: "summaryMinimumAmount", vars: { value: minimumAmount } });
    else if (draft.minimum === "quantity" && minimumCount) {
      lines.push({ key: one(draft.minimumValue) ? "summaryMinimumQuantityOne" : "summaryMinimumQuantity", vars: { count: minimumCount } });
    }
  }
  if (draft.eligibility === "segments" && draft.customerSegmentIds.length > 0) {
    lines.push({
      key: "summarySegments",
      vars: { names: format.segments?.(draft.customerSegmentIds) ?? format.number(String(draft.customerSegmentIds.length)) },
    });
  }
  if (draft.method === "code") {
    const total = count(draft.totalUses, Number.MAX_SAFE_INTEGER);
    if (draft.limitTotal && total) lines.push({ key: one(draft.totalUses) ? "summaryTotalUsesOne" : "summaryTotalUses", vars: { count: total } });
    if (draft.oncePerCustomer) lines.push({ key: "summaryOncePerCustomer" });
    if (!draft.limitTotal && !draft.oncePerCustomer) lines.push({ key: "summaryNoLimits" });
  }
  const others = combinableClasses(draft).filter((item) => draft.combines[item]);
  lines.push(others.length > 0
    ? { key: others.length === 2 ? "summaryCombinesBoth" : `summaryCombines_${others[0]!}` }
    : { key: stacksWithOthers > 0 ? "summaryCombinesWhereAllowed" : "summaryNoCombine" });
  const start = storeTimeToEpoch(draft.startDate, draft.startTime);
  const end = draft.hasEnd ? storeTimeToEpoch(draft.endDate, draft.endTime) : null;
  if (start !== null) {
    lines.push(end !== null && end > start
      ? { key: "summaryActiveBetween", vars: { start: format.date(start), end: format.date(end) } }
      : { key: "summaryActiveFrom", vars: { start: format.date(start) } });
  } else if (end !== null) {
    lines.push({ key: "summaryActiveUntil", vars: { end: format.date(end) } });
  }
  return lines;
}
