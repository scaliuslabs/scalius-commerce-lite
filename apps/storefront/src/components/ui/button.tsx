import * as React from "react";
import { Slot } from "@radix-ui/react-slot";

import { cn } from "@scalius/shared/utils";

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "main" | "line";
  asChild?: boolean;
}

/** The React button: the same look as Button.astro (styles/theme-foundation.css, "What is pressed"). */
const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "main", asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        data-theme-component="button"
        data-variant={variant}
        className={cn(variant === "main" ? "button-main" : "button-line", className)}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button };
