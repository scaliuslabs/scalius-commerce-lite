import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import type { PermissionName } from "@scalius/core/auth/rbac/types";

type HasPermission = (permission: PermissionName | string) => boolean;

export interface OrderActionPermissions {
  canCreateOrders: boolean;
  canEditOrders: boolean;
  canDeleteOrders: boolean;
  canRestoreOrders: boolean;
  canChangeOrderStatus: boolean;
  canManageOrderShipments: boolean;
  canRetryOrderNotifications: boolean;
  canResolveOrderSupportRequests: boolean;
  canRefundOrders: boolean;
  /** Record money received: an invoice payment, or cash collected on delivery. */
  canRecordPayments: boolean;
  /** Allow more downloads on, or take away, a buyer's digital access. */
  canManageDigitalAccess: boolean;
  /** Download orders as a file: every buyer's details at once. */
  canExportOrders: boolean;
  /** Courier delivery history (fraud check) for the buyer's phone. */
  canViewFraudCheck: boolean;
  canBulkDeleteOrders: boolean;
  canBulkShipOrders: boolean;
}

export function getOrderActionPermissions(
  hasPermission: HasPermission,
): OrderActionPermissions {
  const canDeleteOrders = hasPermission(PERMISSIONS.ORDERS_DELETE);
  const canManageOrderShipments = hasPermission(PERMISSIONS.ORDERS_MANAGE_SHIPMENTS);

  return {
    canCreateOrders: hasPermission(PERMISSIONS.ORDERS_CREATE),
    canEditOrders: hasPermission(PERMISSIONS.ORDERS_EDIT),
    canDeleteOrders,
    canRestoreOrders: hasPermission(PERMISSIONS.ORDERS_RESTORE),
    canChangeOrderStatus: hasPermission(PERMISSIONS.ORDERS_CHANGE_STATUS),
    canManageOrderShipments,
    canRetryOrderNotifications: hasPermission(PERMISSIONS.ORDERS_EDIT),
    canResolveOrderSupportRequests: hasPermission(PERMISSIONS.ORDERS_EDIT),
    canRefundOrders: hasPermission(PERMISSIONS.ORDERS_REFUND),
    canRecordPayments: hasPermission(PERMISSIONS.ORDERS_RECORD_PAYMENT),
    canManageDigitalAccess: hasPermission(PERMISSIONS.ORDERS_MANAGE_DIGITAL_ACCESS),
    canExportOrders: hasPermission(PERMISSIONS.ORDERS_EXPORT),
    canViewFraudCheck: hasPermission(PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW),
    canBulkDeleteOrders: canDeleteOrders,
    canBulkShipOrders: canManageOrderShipments,
  };
}

/**
 * The print pages stand outside the dashboard's frame. Whoever may read an
 * order may print it; numbering an invoice, and the reminder that the store's
 * name is missing from it, are for those who can do something about it.
 */
export function invoicePageRights({ permissions, isSuperAdmin }: { permissions: readonly string[]; isSuperAdmin: boolean }) {
  const may = (permission: string) => isSuperAdmin || permissions.includes(permission);
  return { canIssueInvoices: may(PERMISSIONS.ORDERS_ISSUE_INVOICE), canEditStore: may(PERMISSIONS.SETTINGS_GENERAL_EDIT) };
}
