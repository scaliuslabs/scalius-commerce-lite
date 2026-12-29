import { Suspense, useCallback, useState, type KeyboardEvent } from "react";
import { ChevronDown, LoaderCircle } from "lucide-react";
import { Badge, badgeVariants } from "~/components/ui/badge";
import { statusBadgeVariant } from "~/components/admin/orderview/status-badges";
import type { OrderAdminActions } from "@scalius/shared/order-admin-actions";
import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { orderMessages, orderStatusLabel } from "~/i18n/orders";
import { orderListMessages } from "~/i18n/order-list";
import { lazy } from "~/lib/lazy";

const LazyOrderStatusSelectorMenu = lazy(() =>
  import("./OrderStatusSelectorMenu").then((module) => ({
    default: module.OrderStatusSelectorMenu,
  })),
);

interface OrderStatusSelectorProps {
  status: string;
  /** The next statuses the server listed for the order, each with why it can't be chosen. */
  moves: OrderAdminActions["moves"];
  isLoading: boolean;
  /** Why the status can't change right now; the badge is read-only when set. */
  lockedReason?: string;
  onStatusUpdate: (newStatus: string) => void;
  /** Where the order goes next beyond a status (fulfil, collect cash): the menu links to the order. */
  openOrder?: { orderId: string; label: string };
}

/**
 * The order status as the same badge on every row. When it can change, the
 * badge itself opens the menu of allowed next statuses (a chevron says so),
 * so a changeable row is exactly as tall and wide as a read-only one.
 */
export function OrderStatusSelector({
  status,
  moves,
  isLoading,
  lockedReason,
  onStatusUpdate,
  openOrder,
}: OrderStatusSelectorProps) {
  const t = useMessages(orderMessages);
  const tl = useMessages(orderListMessages);
  const [isMenuRequested, setIsMenuRequested] = useState(false);
  const [open, setOpen] = useState(false);
  const label = orderStatusLabel(t, status);
  const variant = statusBadgeVariant(status, "order");

  const requestMenuOpen = useCallback(() => {
    if (isLoading) return;
    setIsMenuRequested(true);
    setOpen(true);
  }, [isLoading]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return;
      event.preventDefault();
      requestMenuOpen();
    },
    [requestMenuOpen],
  );

  // A final status (e.g. Cancelled) or a locked order reads as the plain badge.
  if (lockedReason || moves.length === 0) {
    return <Badge variant={variant} title={lockedReason} data-part="value">{label}</Badge>;
  }

  const trigger = (
    <button
      type="button"
      data-part="value"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`${tl("changeStatus")}: ${label}`}
      disabled={isLoading}
      onClick={isMenuRequested ? undefined : requestMenuOpen}
      onKeyDown={isMenuRequested ? undefined : handleKeyDown}
      // The badge keeps its size on every row and screen; the press area around it is 44px on touch (C6).
      className="group/status -my-3 flex min-h-11 min-w-6 cursor-pointer items-center outline-none disabled:cursor-default sm:pointer-fine:-my-0.5 sm:pointer-fine:min-h-6"
    >
      <span className={cn(badgeVariants({ variant }), "group-hover/status:opacity-80 group-focus-visible/status:ring-2 group-focus-visible/status:ring-ring")}>
        {label}
        {isLoading ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <ChevronDown aria-hidden="true" />}
      </span>
    </button>
  );

  if (!isMenuRequested) return trigger;
  return (
    <Suspense fallback={trigger}>
      <LazyOrderStatusSelectorMenu
        status={status}
        moves={moves}
        open={open}
        onOpenChange={setOpen}
        onStatusUpdate={onStatusUpdate}
        openOrder={openOrder}
        trigger={trigger}
      />
    </Suspense>
  );
}
