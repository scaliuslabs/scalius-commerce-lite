// The menu of a parcel that is simply on its way, loaded when it is first opened (ParcelMenuButton):
// both ends of its press, each asked about first.
import type { ReactElement } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { useMessages } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { useParcelPress, type OrderOfParcel } from "./parcel-press";

export function ParcelActionsMenu({ order, shipmentId, lines, again, courier, trigger }: {
  order: OrderOfParcel;
  shipmentId: string;
  lines: ReadonlyArray<{ id: string; quantity: number }>;
  /** Its items can go to this customer again. */
  again: boolean;
  courier: string;
  /** The button that was pressed. */
  trigger: ReactElement;
}) {
  const t = useMessages(parcelMessages);
  const { ask, question } = useParcelPress({ order, shipmentId, courier });
  const whole = lines.map((line) => ({ orderItemId: line.id, quantity: line.quantity, good: line.quantity }));
  return (
    <>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => ask("back", whole)}>{t("parcelBack.menu")}</DropdownMenuItem>
          {again ? <DropdownMenuItem onSelect={() => ask("again", whole)}>{t("parcelBack.againMenu")}</DropdownMenuItem> : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {question}
    </>
  );
}
