import { Suspense, useState } from "react";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useMarkOrderDelivered } from "~/lib/api-mutations/orders";
import { lazy } from "~/lib/lazy";
import type { Order } from "./types";

const MarkDeliveredDialog = lazy(() => import("./MarkDeliveredDialog").then((module) => ({ default: module.MarkDeliveredDialog })));

/**
 * Mark delivered, wherever the page offers it. It can't be undone and tells
 * the customer, so it asks once, with the message on by default.
 */
export function useMarkDelivered(order: Pick<Order, "id" | "orderNumber" | "customerEmail">) {
  const mutation = useMarkOrderDelivered();
  const [open, setOpen] = useState(false);
  const loaded = useOpenedOnce(open);
  return {
    ask: () => setOpen(true),
    isPending: mutation.isPending,
    dialog: loaded ? (
      <Suspense fallback={null}>
        <MarkDeliveredDialog
          open={open}
          onOpenChange={setOpen}
          order={order}
          onConfirm={(notifyCustomer) => mutation.mutate({ orderId: order.id, ...(notifyCustomer ? {} : { notifyCustomer: false }) })}
        />
      </Suspense>
    ) : null,
  };
}
