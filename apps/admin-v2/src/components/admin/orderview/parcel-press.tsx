import { Suspense, useState } from "react";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { parcelMessages } from "~/i18n/parcel";
import { useParcelBack } from "~/lib/api-mutations/parcels";
import { lazy } from "~/lib/lazy";

const ConfirmDialog = lazy(() => import("~/components/admin/shared/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog })));

/** The press, and the question before it for a parcel nobody said comes back. */
export function useParcelPress({ orderId, shipmentId, courier }: { orderId: string; shipmentId: string; courier: string }) {
  const t = useMessages(parcelMessages);
  const o = useMessages(orderDetailMessages);
  const mutation = useParcelBack();
  const [asking, setAsking] = useState<"back" | "again" | null>(null);
  const [lines, setLines] = useState<PressLines>();
  const opened = useOpenedOnce(asking !== null);
  const press = (way: "back" | "again", wrong?: PressLines) => mutation.mutate({
    orderId, shipmentId, ...(way === "again" ? { sendAgain: true } : wrong ? { lines: wrong } : {}),
  }, { onSettled: () => setAsking(null) });
  return {
    pending: mutation.isPending,
    press,
    ask: (way: "back" | "again", wrong?: PressLines) => { setLines(wrong); setAsking(way); },
    question: opened ? (
      <Suspense fallback={null}>
        <ConfirmDialog
          open={asking !== null}
          onOpenChange={(open) => { if (!open) setAsking(null); }}
          title={t("parcelBack.confirmTitle")}
          description={t(asking === "again" ? "parcelBack.againConfirmHelp" : "parcelBack.confirmHelp", { courier })}
          confirmLabel={asking === "again" ? t("parcelBack.again") : o("parcelBack")}
          isLoading={mutation.isPending}
          onConfirm={() => press(asking ?? "back", lines)}
        />
      </Suspense>
    ) : null,
  };
}
export type PressLines = Array<{ orderItemId: string; quantity: number; good: number }>;
