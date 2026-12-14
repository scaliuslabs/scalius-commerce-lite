// A recorded hand-over's actions menu, loaded after the page (LazyMenu in OrderFulfilmentCards).
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import type { LazyMenuSlot } from "~/components/ui/lazy-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { useMarkOrderDelivered } from "~/lib/api-mutations/orders";

export function FulfilledActionsMenu({ orderId, canDeliver, voidLabel, blockedReason, onVoid, trigger, defaultOpen }: {
  orderId: string;
  /** Your own rider handed every parcel over: mark the order delivered from the parcel itself. */
  canDeliver: boolean;
  /** The void item's label, or null when it is not offered. */
  voidLabel: string | null;
  /** Why voiding is not possible now (the item stays, disabled, with this reason). */
  blockedReason: string | null;
  onVoid: () => void;
} & LazyMenuSlot) {
  const t = useMessages(orderDetailMessages);
  const delivered = useMarkOrderDelivered();
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {canDeliver ? (
          <DropdownMenuItem onSelect={() => delivered.mutate({ orderId })}>{t("primary.markDelivered")}</DropdownMenuItem>
        ) : null}
        {voidLabel === null ? null : blockedReason ? (
          // A disabled item takes no pointer events: the tooltip hangs on its wrapper.
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="block" data-testid="void-blocked">
                <DropdownMenuItem disabled>
                  {voidLabel}
                  <span className="sr-only">{blockedReason}</span>
                </DropdownMenuItem>
              </span>
            </TooltipTrigger>
            <TooltipContent>{blockedReason}</TooltipContent>
          </Tooltip>
        ) : (
          <DropdownMenuItem onSelect={onVoid}>{voidLabel}</DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
