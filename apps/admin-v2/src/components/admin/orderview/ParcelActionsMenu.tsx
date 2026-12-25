// A parcel's actions menu, loaded after the page (LazyMenu in ParcelBack).
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import type { LazyMenuSlot } from "~/components/ui/lazy-menu";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";

export function ParcelActionsMenu({ onBack, onAgain, trigger, defaultOpen }: {
  onBack: () => void;
  /** Null when its items can't go to this customer again. */
  onAgain: (() => void) | null;
} & LazyMenuSlot) {
  const t = useMessages(orderDetailMessages);
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onBack}>{t("parcelBack.menu")}</DropdownMenuItem>
        {onAgain ? <DropdownMenuItem onSelect={onAgain}>{t("parcelBack.againMenu")}</DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
