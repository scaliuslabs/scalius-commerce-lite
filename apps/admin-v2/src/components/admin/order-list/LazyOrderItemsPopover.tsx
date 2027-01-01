import { Suspense, useState, type ComponentProps } from "react";
import { Button } from "../../ui/button";
import { useMessages } from "~/i18n";
import { itemCountLabel, orderListMessages } from "~/i18n/order-list";
import { lazy } from "~/lib/lazy";

const OrderItemsPopover = lazy(() =>
  import("./OrderItemsPopover").then((module) => ({
    default: module.OrderItemsPopover,
  })),
);

function ItemsTrigger({
  itemCount,
  isLoading = false,
  ...props
}: {
  itemCount: number;
  isLoading?: boolean;
} & Omit<ComponentProps<typeof Button>, "size" | "variant" | "children">) {
  const t = useMessages(orderListMessages);
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={isLoading}
      aria-busy={isLoading || undefined}
      // The popover's own: its ref is what the window stands beside.
      {...props}
    >
      {itemCountLabel(t, itemCount)}
    </Button>
  );
}

/** "3 items" button; loads the item list the first time it is opened. */
export function LazyOrderItemsPopover({ orderId, itemCount }: { orderId: string; itemCount: number }) {
  const [shouldLoad, setShouldLoad] = useState(false);
  if (!shouldLoad) {
    return <ItemsTrigger itemCount={itemCount} onClick={() => setShouldLoad(true)} />;
  }
  return (
    <Suspense fallback={<ItemsTrigger itemCount={itemCount} isLoading />}>
      <OrderItemsPopover orderId={orderId} trigger={<ItemsTrigger itemCount={itemCount} />} />
    </Suspense>
  );
}
