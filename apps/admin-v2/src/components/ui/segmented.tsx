import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { cn } from "@scalius/shared/utils";
import { RadioGroupItem } from "./radio-group";

interface SegmentedProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<{ value: T; label: ReactNode; id?: string; disabled?: boolean }>;
  /** The group's name, when no visible label points at it. */
  "aria-label": string;
  disabled?: boolean;
}

/**
 * One choice of a few short ones: a radio group drawn as one control while the
 * choices fit on one line, else (a phone, long Bangla words) a line each with
 * its circle. A choice with its own help stays a `RadioGroup`.
 */
export function Segmented<T extends string>({ value, onValueChange, options, disabled, "aria-label": label }: SegmentedProps<T>) {
  const root = useRef<HTMLDivElement>(null);
  const stacked = useStacked(root);
  return (
    <RadioGroupPrimitive.Root
      ref={root}
      data-slot="segmented"
      value={value}
      onValueChange={(next) => onValueChange(next as T)}
      disabled={disabled}
      aria-label={label}
      // Radix takes the arrow keys' direction from the prop, not from the page.
      dir={typeof document !== "undefined" && document.documentElement.dir === "rtl" ? "rtl" : "ltr"}
      className={stacked ? "grid gap-0" : "flex w-fit max-w-full flex-wrap gap-1 rounded-lg bg-muted p-1"}
    >
      {options.map((option) => stacked ? (
        // The whole row chooses: 44px by touch, one line with a mouse.
        <label key={option.value} className="flex min-h-11 items-start gap-2 py-3 text-body sm:pointer-fine:min-h-0 sm:pointer-fine:py-1">
          <span className="flex h-lh items-center">
            <RadioGroupItem id={option.id} value={option.value} disabled={option.disabled} />
          </span>
          {option.label}
        </label>
      ) : (
        <RadioGroupPrimitive.Item
          key={option.value}
          data-segment=""
          value={option.value}
          id={option.id}
          disabled={option.disabled}
          // The chosen one is marked by its surface alone: a heavier word would change the line's width.
          className={cn(
            "min-h-11 min-w-11 rounded-md px-3 py-1 text-body text-muted-foreground outline-none sm:pointer-fine:min-h-8",
            "hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            "data-[state=checked]:bg-card data-[state=checked]:text-foreground data-[state=checked]:shadow-button",
          )}
        >
          {option.label}
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  );
}

/** True once the segments wrapped, until the room around them changes width. */
function useStacked(root: RefObject<HTMLDivElement | null>) {
  const [stackedAt, setStackedAt] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = root.current;
    const room = element?.parentElement;
    if (!element || !room) return;
    const measure = () => {
      if (stackedAt !== null) {
        if (room.clientWidth !== stackedAt) setStackedAt(null);
        return;
      }
      const segments = element.querySelectorAll<HTMLElement>("[data-segment]");
      if (segments.length > 1 && segments[segments.length - 1]!.offsetTop > segments[0]!.offsetTop) setStackedAt(room.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(room);
    return () => observer.disconnect();
  });
  return stackedAt !== null;
}
