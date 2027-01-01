import * as React from "react";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { Check, Minus } from "lucide-react";

import { cn } from "@scalius/shared/utils";

/**
 * A 16px box with a 24px hit area (44px on phones, C6). The hit area hangs
 * outside the box by negative margins, so the box takes 16px in the layout.
 * `firstLine`: beside words of several lines (a row with items-start), the box
 * is centred on the first. A margin of the caller's own would undo the hit
 * area's, and the box would hang below its words on a phone.
 */
const Checkbox = React.forwardRef<
  React.ComponentRef<typeof CheckboxPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root> & { firstLine?: boolean }
>(({ className, firstLine = false, ...props }, ref) => (
  <CheckboxPrimitive.Root
    ref={ref}
    className={cn(
      "peer group -m-3.5 inline-flex size-11 shrink-0 items-center justify-center rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:pointer-fine:-m-1 sm:pointer-fine:size-6",
      firstLine && "mt-[calc((1lh-2.75rem)/2)] sm:pointer-fine:mt-[calc((1lh-1.5rem)/2)]",
      className,
    )}
    {...props}
  >
    <span
      aria-hidden="true"
      // Checked and mixed share the filled look; unchecked overrides it (fewer state rules).
      className="flex size-4 items-center justify-center rounded border border-primary bg-primary text-primary-foreground group-hover:border-muted-foreground group-aria-invalid:border-destructive group-data-[state=unchecked]:border-input group-data-[state=unchecked]:bg-card"
    >
      <CheckboxPrimitive.Indicator className="flex items-center justify-center text-current">
        <Check className="size-3.5 group-data-[state=indeterminate]:hidden" strokeWidth={3} />
        <Minus className="hidden size-3.5 group-data-[state=indeterminate]:block" strokeWidth={3} />
      </CheckboxPrimitive.Indicator>
    </span>
  </CheckboxPrimitive.Root>
));
Checkbox.displayName = CheckboxPrimitive.Root.displayName;

export { Checkbox };
