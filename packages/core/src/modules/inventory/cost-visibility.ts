// What a reader without "View product costs" (products.view_costs) gets:
// the same records with every unit cost, margin, inventory value and
// purchase-order amount left out. Shopify's model: staff who can see a
// product or a purchase order see its quantities, never what it cost.
//
// One place leaves them out, so staff, an assistant acting for them and a
// scanner are answered alike.
import { PERMISSIONS } from "../../auth/rbac/permissions";

/** The caller may see unit costs and everything computed from them. */
export function canViewCosts(permissions: ReadonlySet<string> | undefined | null): boolean {
  return permissions?.has(PERMISSIONS.PRODUCTS_VIEW_COSTS) ?? false;
}

/** A SKU (inventory row, product variant) without its cost per item. */
export function withoutSkuCost<T extends object>(sku: T): Omit<T, "cost" | "costMinor"> {
  const { cost: _cost, costMinor: _costMinor, ...rest } = sku as T & { cost?: unknown; costMinor?: unknown };
  return rest as Omit<T, "cost" | "costMinor">;
}

/**
 * A purchase order (or a list of them) as staff without the permission read it: every amount left out, at any
 * depth. An amount is a field named `...Minor`, so one added later is left out too.
 */
export function withoutCosts<T>(record: T): T {
  if (Array.isArray(record)) return record.map(withoutCosts) as T;
  if (record === null || typeof record !== "object" || record instanceof Date) return record;
  return Object.fromEntries(Object.entries(record).filter(([key]) => !key.endsWith("Minor")).map(([key, value]) => [key, withoutCosts(value)])) as T;
}

type Omitted<T, K extends PropertyKey> = Omit<T, Extract<keyof T, K>>;

/**
 * A location as a stock screen needs it (where units are), without its
 * address and phone: those need "View inventory operations" or "View store
 * settings".
 */
export function canViewLocationDetails(permissions: ReadonlySet<string> | undefined | null): boolean {
  return (permissions?.has(PERMISSIONS.INVENTORY_VIEW) ?? false) ||
    (permissions?.has(PERMISSIONS.SETTINGS_GENERAL_VIEW) ?? false);
}

const LOCATION_DETAILS = ["addressLine1", "addressLine2", "city", "postalCode", "phone"] as const;

export function locationWithoutDetails<T extends object>(location: T): Omitted<T, (typeof LOCATION_DETAILS)[number]> {
  const copy: Record<string, unknown> = { ...(location as Record<string, unknown>) };
  for (const key of LOCATION_DETAILS) delete copy[key];
  return copy as Omitted<T, (typeof LOCATION_DETAILS)[number]>;
}
