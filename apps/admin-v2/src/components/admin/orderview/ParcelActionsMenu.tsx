// The menu of a parcel that is simply on its way, loaded when it is first opened (ParcelMenuButton):
// both ends of its press, each asked about first.
import { useEffect } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import type { LazyMenuSlot } from "~/components/ui/lazy-menu";
import { useMessages } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { useParcelPress, type OrderOfParcel } from "./parcel-press";

export function ParcelActionsMenu({ order, shipmentId, lines, again, courier, askedFor, trigger, defaultOpen }: {
  order: OrderOfParcel;
  shipmentId: string;
  lines: ReadonlyArray<{ id: string; quantity: number }>;
  /** Its items can go to this customer again. */
  again: boolean;
  /** null: your own rider, for whom staff speak. */
  courier: string | null;
  /** "It is here" was pressed on the status card: each press its own number. */
  askedFor?: number | undefined;
} & LazyMenuSlot) {
  const t = useMessages(parcelMessages);
  const { ask, question } = useParcelPress({ order, shipmentId, courier });
  const whole = lines.map((line) => ({ orderItemId: line.id, quantity: line.quantity, good: line.quantity }));
  useEffect(() => {
    if (askedFor !== undefined) ask("back", whole);
    // Only a new press should ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedFor]);
  return (
    <>
      <DropdownMenu defaultOpen={defaultOpen}>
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
