import { useId, type CSSProperties, type ReactNode } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { Check } from "lucide-react";
import { cn } from "@scalius/shared/utils";

/**
 * Visual radio options: a schematic of each choice with its name under it.
 * Arrow keys move between options (Radix radio group, roving focus).
 */
export function VisualChoice<Value extends string>({
  label,
  showLabel = false,
  value,
  options,
  onChange,
  className = "grid-cols-3",
}: {
  label: string;
  /** Show the label above the options (when a card holds more than one choice). */
  showLabel?: boolean;
  /** Null when no option matches (a fine-tuned Style). */
  value: Value | null;
  /** `badge` sits beside the name (a template's default, say). */
  options: ReadonlyArray<{ value: Value; label: string; help?: string; badge?: ReactNode; sketch: ReactNode }>;
  onChange: (value: Value) => void;
  /** Grid columns. */
  className?: string;
}) {
  const labelId = useId();
  return (
    <div className="space-y-1.5">
      <p id={labelId} className={showLabel ? "text-body font-medium" : "sr-only"}>{label}</p>
      <RadioGroupPrimitive.Root
        aria-labelledby={labelId}
        value={value ?? ""}
        onValueChange={(next) => onChange(next as Value)}
        className={cn("grid gap-3", className)}
      >
        {options.map((option) => (
          <RadioGroupPrimitive.Item
            key={option.value}
            value={option.value}
            className="group flex flex-col rounded-xl border bg-card p-1.5 text-start hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card data-[state=checked]:border-primary data-[state=checked]:outline-1 data-[state=checked]:outline-primary"
          >
            {option.sketch}
            <span className="flex items-start justify-between gap-1 px-1 pt-1.5 text-body font-medium">
              {option.badge ? (
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {option.label}
                  {option.badge}
                </span>
              ) : option.label}
              <span className="hidden h-lh items-center group-data-[state=checked]:flex">
                <Check className="size-4 shrink-0" aria-hidden="true" />
              </span>
            </span>
            {option.help ? (
              <span className="block px-1 pb-0.5 text-body text-muted-foreground">{option.help}</span>
            ) : null}
          </RadioGroupPrimitive.Item>
        ))}
      </RadioGroupPrimitive.Root>
    </div>
  );
}

/*
 * Schematics. Parts paint with the --sk-* custom properties, so the same
 * drawing shows dashboard tokens in the pickers and a Style's own colours in
 * its preview. Everything is a decorative <span>: sketches sit inside radio
 * buttons, whose label names the choice.
 */

export interface SketchPalette {
  paper: string;
  ink: string;
  line: string;
  soft: string;
  edge: string;
  accent: string;
}

const TOKEN_PALETTE: SketchPalette = {
  paper: "var(--card)",
  ink: "var(--muted-foreground)",
  line: "var(--input)",
  soft: "var(--secondary)",
  edge: "var(--border)",
  accent: "var(--primary)",
};

export function Sketch({
  palette = TOKEN_PALETTE,
  className,
  children,
}: {
  palette?: SketchPalette;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      aria-hidden="true"
      // Colours reach CSS only as custom properties (DESIGN.md).
      style={{
        "--sk-paper": palette.paper,
        "--sk-ink": palette.ink,
        "--sk-line": palette.line,
        "--sk-soft": palette.soft,
        "--sk-edge": palette.edge,
        "--sk-accent": palette.accent,
      } as CSSProperties}
      className={cn(
        "flex h-20 flex-col gap-1 overflow-clip rounded-lg border border-(--sk-edge) bg-(--sk-paper) p-1.5",
        className,
      )}
    >
      {children}
    </span>
  );
}
