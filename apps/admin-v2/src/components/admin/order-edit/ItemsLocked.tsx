import { Link, useNavigate } from "@tanstack/react-router";
import { ORDER_PREFILL_STORAGE_KEY, type OrderPrefill } from "~/components/admin/order-form/order-prefill";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useMessages } from "~/i18n";
import { editLockMessageKey, orderEditLockMessages } from "~/i18n/order-edit-locks";
import { orderEditMessages } from "~/i18n/order-edit";
import { useRestoreOrder } from "~/lib/api-mutations/orders";
import type { OrderDetailDto } from "~/lib/api-query-options/orders";

/** Locks only another order gets around, and those that end by themselves. */
const NEW_ORDER = new Set(["shipped", "invoice", "tax", "closed"]);
const PASSES = new Set(["paying", "busy", "refunding"]);

/** The customer and address a new order starts with. */
function prefillOf(order: OrderDetailDto): OrderPrefill {
  return {
    customerName: order.customerName, customerPhone: order.customerPhone ?? "", customerEmail: order.customerEmail,
    shippingAddress: order.shippingAddress ?? "", shippingCountryCode: order.shippingCountryCode ?? undefined, shippingAddressLine2: order.shippingAddressLine2 ?? undefined,
    shippingDependentLocality: order.shippingDependentLocality ?? undefined, shippingLocality: order.shippingLocality ?? undefined,
    shippingAdminArea: order.shippingAdminArea ?? undefined, shippingPostalCode: order.shippingPostalCode ?? undefined,
    city: order.city ?? "", zone: order.zone ?? "", area: order.area ?? null, cityName: order.cityName ?? undefined, zoneName: order.zoneName ?? undefined, areaName: order.areaName ?? undefined,
    shippingMethodId: null, shippingCharge: null, items: [],
  };
}

/** Why no item of the order can change, and what to do instead. */
export function ItemsLocked({ order, reason, onRetry, retrying }: { order: OrderDetailDto; reason: string | null; onRetry: () => void; retrying: boolean }) {
  const t = useMessages(orderEditMessages);
  const locks = useMessages(orderEditLockMessages);
  const { canCreateOrders, canRestoreOrders } = useOrderActionPermissions();
  const navigate = useNavigate();
  const restore = useRestoreOrder();
  const newOrder = canCreateOrders && reason !== null && NEW_ORDER.has(reason);
  const back = <Link to="/admin/orders/$orderId" params={{ orderId: order.id }}>{t("backToOrder")}</Link>;
  const way = reason === "archived" && canRestoreOrders
    ? <Button type="button" loading={restore.isPending} onClick={() => restore.mutate({ id: order.id, expectedVersion: order.version })}>{t("unarchive")}</Button>
    : newOrder ? (
      <Button
        type="button"
        onClick={() => {
          try {
            sessionStorage.setItem(ORDER_PREFILL_STORAGE_KEY, JSON.stringify(prefillOf(order)));
          } catch {
            // Without session storage the new order just starts empty.
          }
          void navigate({ to: "/admin/orders/new" });
        }}
      >
        {t("newOrder")}
      </Button>
    ) : reason !== null && PASSES.has(reason) ? <Button type="button" loading={retrying} onClick={onRetry}>{t("tryAgain")}</Button> : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("lockedTitle")}</CardTitle>
        <CardDescription>{locks(editLockMessageKey(reason))}</CardDescription>
        {newOrder ? <CardDescription>{t("newOrderHelp")}</CardDescription> : null}
        {order.editReadiness.details.allowed ? <CardDescription>{t("contactElsewhere")}</CardDescription> : null}
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        {way ? <Button variant="outline" asChild>{back}</Button> : <Button asChild>{back}</Button>}
        {way}
      </CardContent>
    </Card>
  );
}
