// The menu of a parcel that is simply on its way, loaded when it is first opened (ParcelMenuButton):
// both ends of its press, each asked about first.
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import type { LazyMenuSlot } from "~/components/ui/lazy-menu";
import { useMessages } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { useParcelPress } from "./parcel-press";

export function ParcelActionsMenu({ orderId, shipmentId, again, courier, trigger, defaultOpen }: {
  orderId: string;
  shipmentId: string;
  /** Its items can go to this customer again. */
  again: boolean;
  courier: string;
} & LazyMenuSlot) {
  const t = useMessages(parcelMessages);
  const { ask, question } = useParcelPress({ orderId, shipmentId, courier });
  return (
    <>
      <DropdownMenu defaultOpen={defaultOpen}>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => ask("back")}>{t("parcelBack.menu")}</DropdownMenuItem>
          {again ? <DropdownMenuItem onSelect={() => ask("again")}>{t("parcelBack.againMenu")}</DropdownMenuItem> : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {question}
    </>
  );
}
