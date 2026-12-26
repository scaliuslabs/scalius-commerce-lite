import { SAMPLE_CATALOG_CURRENCY } from "@scalius/shared/store-transfer/sample-limits";
import { usePermissions } from "~/contexts/PermissionContext";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";

/** The sample goes through the product import (its permissions). */
const NEEDED = [ADMIN_PERMISSIONS.PRODUCTS_CREATE, ADMIN_PERMISSIONS.PRODUCTS_EDIT, ADMIN_PERMISSIONS.MEDIA_UPLOAD, ADMIN_PERMISSIONS.CATEGORIES_CREATE];

/** Whether this person may add sample products to a store of this currency: they are priced in taka. */
export function useOffersSamples(): (currencyCode: string) => boolean {
  const { hasPermission } = usePermissions();
  return (currencyCode) => currencyCode === SAMPLE_CATALOG_CURRENCY && NEEDED.every((permission) => hasPermission(permission));
}
