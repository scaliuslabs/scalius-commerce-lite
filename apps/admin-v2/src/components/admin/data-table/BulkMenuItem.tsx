import type { ComponentType } from "react";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";

/** An action in a bulk menu. One that can't run on this selection stays, greyed, and says why in a line. */
export function BulkMenuItem({ icon: Icon, label, hint, disabled = false, destructive, onSelect }: {
  icon?: ComponentType<{ className?: string }>;
  label: string;
  /** Why it can't run now: it disables the action. */
  hint?: string;
  disabled?: boolean;
  destructive?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem disabled={disabled || Boolean(hint)} variant={destructive ? "destructive" : undefined} onSelect={onSelect}>
      {Icon ? <span className="flex h-lh items-center"><Icon className="h-4 w-4" /></span> : null}
      {hint ? (
        <span className="flex max-w-64 flex-col">
          <span>{label}</span>
          <span className="text-muted-foreground">{hint}</span>
        </span>
      ) : label}
    </DropdownMenuItem>
  );
}
