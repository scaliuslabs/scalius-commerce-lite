import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";

import { cn } from "@scalius/shared/utils";

/**
 * Polaris equivalents: default = primary, outline = secondary, secondary =
 * filled neutral, ghost = tertiary, link = plain, destructive = critical.
 * States: hover is instant, pressed sinks (inset shadow), focus-visible shows
 * the blue ring, disabled fades, `aria-pressed` marks a selected toggle and
 * `loading` swaps the label for a spinner without changing the width or losing
 * the focus.
 */
// Put the shared outline outside filled buttons, with a contrasting gap.
const buttonVariants = cva(
  "relative inline-flex min-h-11 min-w-6 sm:pointer-fine:min-h-6 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium focus-visible:outline-offset-1! focus-visible:ring-1 focus-visible:ring-background disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none not-aria-busy:aria-disabled:opacity-50 aria-busy:opacity-100 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-button-primary hover:bg-primary-hover active:shadow-pressed-strong",
        destructive:
          "bg-destructive text-destructive-foreground shadow-button-critical hover:bg-destructive-hover active:shadow-pressed-strong",
        outline:
          "bg-card text-foreground shadow-button hover:bg-muted active:bg-accent active:shadow-pressed aria-pressed:bg-accent aria-pressed:shadow-pressed",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary-hover active:shadow-pressed aria-pressed:bg-secondary-hover aria-pressed:shadow-pressed",
        ghost: "text-foreground hover:bg-accent active:bg-secondary aria-pressed:bg-secondary",
        link: "text-link underline-offset-4 hover:underline active:opacity-75",
      },
      size: {
        default: "h-11 px-4 text-body sm:pointer-fine:h-9 sm:px-3",
        sm: "h-11 px-3 text-body sm:pointer-fine:h-8 sm:px-2.5",
        lg: "h-11 px-5 text-body-lg",
        // Words of a length nobody knows (a name in them): a second line rather than past the edge.
        words: "h-auto min-h-11 whitespace-normal px-4 py-2 text-center text-body sm:pointer-fine:min-h-9 sm:px-3 sm:pointer-fine:py-1.5",
        icon: "h-11 w-11 sm:pointer-fine:h-9 sm:pointer-fine:w-9",
        "icon-sm": "h-11 w-11 sm:pointer-fine:h-7 sm:pointer-fine:w-7",
        // At the end of a line of words: it lies over the lines around it, its icon on the text's edge.
        "icon-line": "-my-3 -me-3.5 h-11 w-11 sm:pointer-fine:-my-1 sm:pointer-fine:-me-1.5 sm:pointer-fine:h-7 sm:pointer-fine:w-7",
      },
    },
    // A link has no edge of its own: its words line up with what is above and below it, at either side of a card.
    // Its words wrap in a narrow card (`link-words`); a small one, an action in a card's heading, is short.
    compoundVariants: [
      { variant: "link", class: "px-0 sm:px-0" },
      { variant: "link", size: "default", class: "link-words" },
    ],
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

const ignorePress = (event: React.SyntheticEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * A button's props while its action runs: it ignores presses (a form's Enter
 * too) and keeps the focus. A natively disabled button loses it, so a dialog
 * the action opens would have nowhere to return to.
 */
function whileLoading<P extends React.ButtonHTMLAttributes<HTMLButtonElement>>(loading: boolean, props: P): P {
  if (!loading) return props;
  return { ...props, disabled: undefined, "aria-busy": true, "aria-disabled": true, onClick: ignorePress, onPointerDown: undefined, onKeyDown: undefined };
}

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /** Shows a spinner in place of the label; the button keeps its width and the focus, and ignores presses. */
  loading?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, loading = false, disabled, children, ...props }, ref) => {
    if (asChild) {
      return (
        <Slot
          className={cn(buttonVariants({ variant, size }), className)}
          ref={ref}
          data-slot="button"
          aria-disabled={disabled || undefined}
          {...({ ...props, disabled } as React.HTMLAttributes<HTMLElement>)}
        >
          {children}
        </Slot>
      );
    }
    return (
      <button
        className={cn(buttonVariants({ variant, size }), className)}
        ref={ref}
        {...whileLoading(loading, { ...props, disabled })}
      >
        {loading ? (
          <>
            <span className="invisible contents">{children}</span>
            <span className="absolute inset-0 flex items-center justify-center">
              <Loader2 className="animate-spin" aria-hidden="true" />
            </span>
          </>
        ) : (
          children
        )}
      </button>
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants, whileLoading };
