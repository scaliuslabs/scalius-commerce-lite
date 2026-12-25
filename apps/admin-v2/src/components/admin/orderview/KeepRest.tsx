import { useState } from "react";
import { postApiV1AdminOrdersByIdRefundKept } from "@scalius/api-client/sdk";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { orderReturnMessages } from "~/i18n/order-returns";
import { apiData } from "~/lib/api";
import { orderErrorMessage, useOrderCommand } from "~/lib/api-mutations/orders";
import { toast } from "~/lib/toast";

/** Staff keep money the order still owes, so nothing stays owed: the rest of a return (a restocking fee), or a refund that did not go through and is not tried again. */
export function KeepRest({ orderId, amount }: { orderId: string; amount: string }) {
  const t = useMessages(orderReturnMessages);
  const [keeping, setKeeping] = useState(false);
  const keep = useOrderCommand({
    order: () => orderId,
    mutationFn: () => apiData(postApiV1AdminOrdersByIdRefundKept({ path: { id: orderId }, body: {} })),
    onSuccess: () => {
      toast.success(t("returns.restKept"));
      setKeeping(false);
    },
    onError: (error) => toast.error(orderErrorMessage(error)),
  });
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setKeeping(true)}>
        {t("returns.keepRest")}
      </Button>
      <ConfirmDialog
        open={keeping}
        onOpenChange={setKeeping}
        title={t("returns.keepRestTitle", { amount })}
        description={t("returns.keepRestBody")}
        confirmLabel={t("returns.keepRest")}
        variant="default"
        cancelLabel={t("returns.keepRestCancel")}
        loadingLabel={t("returns.keepRestWorking")}
        isLoading={keep.isPending}
        onConfirm={() => keep.mutate()}
      />
    </>
  );
}
