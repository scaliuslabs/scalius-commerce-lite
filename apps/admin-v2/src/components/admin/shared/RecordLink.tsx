import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { usePermissions } from "~/contexts/PermissionContext";
import { canAccessAdminPath } from "~/lib/admin-access";

/** The records a page names beside its own. */
const RECORD_PATHS = {
  product: (id: string) => ({ to: "/admin/products/$productId/edit", params: { productId: id } } as const),
  customer: (id: string) => ({ to: "/admin/customers/$customerId/edit", params: { customerId: id } } as const),
  discount: (id: string) => ({ to: "/admin/discounts/$discountId", params: { discountId: id } } as const),
  app: (id: string) => ({ to: "/admin/apps/$pluginId", params: { pluginId: id } } as const),
};

/** Whether this person may open such a record. */
export function useCanOpenRecord(record: keyof typeof RECORD_PATHS): boolean {
  const access = usePermissions();
  return canAccessAdminPath(RECORD_PATHS[record]("id").to.replace(/\$\w+/u, "id"), access);
}

/**
 * Another record's name on a page about something else (an order's product and
 * its customer): a link for whoever may open that record, and the same words
 * as plain text for whoever would only read "You don't have access" there.
 */
export function RecordLink({ record, id, className, plainClassName, children }: {
  record: keyof typeof RECORD_PATHS;
  id: string;
  /** The link's own look. */
  className: string;
  /** The words' look where they are no link. */
  plainClassName?: string;
  children: ReactNode;
}) {
  const target = RECORD_PATHS[record](id);
  if (!useCanOpenRecord(record)) return <span className={plainClassName}>{children}</span>;
  return <Link {...target} className={className}>{children}</Link>;
}
