import {
  memo,
  Suspense,
  useCallback,
  useState,
  useRef,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { MoreHorizontal } from "lucide-react";
import type { DataTableRowActionsMenuProps } from "./DataTableRowActionsMenu";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { lazy } from "~/lib/lazy";

export interface ExtraAction {
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  onClick: (opener?: HTMLElement) => void;
  destructive?: boolean;
}

interface DataTableRowActionsProps {
  showTrashed?: boolean;
  onView?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onRestore?: () => void;
  onPermanentDelete?: () => void;
  extraActions?: ExtraAction[];
  isLoading?: boolean;
  /** At the end of a line of words in a list, not in a table's own column. */
  inLine?: boolean;
  children?: ReactNode;
  menuLabel?: string;
}

const LazyDataTableRowActionsMenu = lazy(async () => {
  const module = await import("./DataTableRowActionsMenu");
  return {
    default: module.DataTableRowActionsMenu as ComponentType<
      DataTableRowActionsMenuProps
    >,
  };
});

function isMenuOpenKey(key: string) {
  return key === "Enter" || key === " " || key === "ArrowDown";
}

export const DataTableRowActions = memo(function DataTableRowActions({
  showTrashed = false,
  onView,
  onEdit,
  onDelete,
  onRestore,
  onPermanentDelete,
  extraActions,
  isLoading = false,
  inLine = false,
  children,
  menuLabel,
}: DataTableRowActionsProps) {
  const t = useMessages(resourceMessages);
  const [isMenuRequested, setIsMenuRequested] = useState(false);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const requestMenuOpen = useCallback(() => {
    setIsMenuRequested(true);
    setOpen(true);
  }, []);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      setIsMenuRequested(true);
    }
    setOpen(nextOpen);
  }, []);

  const handleTriggerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (!isMenuOpenKey(event.key)) {
        return;
      }

      event.preventDefault();
      requestMenuOpen();
    },
    [requestMenuOpen],
  );

  const trigger = (
    <Button
      variant="ghost"
      size={inLine ? "icon-line" : "icon-sm"}
      data-state={open ? "open" : undefined}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={menuLabel ?? t("actions")}
      disabled={isLoading}
      ref={triggerRef}
      onClick={isMenuRequested ? undefined : requestMenuOpen}
      onKeyDown={isMenuRequested ? undefined : handleTriggerKeyDown}
    >
      <MoreHorizontal className="h-4 w-4" />
    </Button>
  );

  return (
    <>
      {isMenuRequested ? (
        <Suspense fallback={trigger}>
          <LazyDataTableRowActionsMenu
            open={open}
            onOpenChange={handleOpenChange}
            trigger={trigger}
            showTrashed={showTrashed}
            onView={onView}
            onEdit={onEdit}
            onDelete={onDelete}
            onRestore={onRestore}
            onPermanentDelete={onPermanentDelete}
            extraActions={extraActions?.map((action) => ({
              ...action,
              onClick: () => action.onClick(triggerRef.current ?? undefined),
            }))}
          >
            {children}
          </LazyDataTableRowActionsMenu>
        </Suspense>
      ) : (
        trigger
      )}
    </>
  );
});
