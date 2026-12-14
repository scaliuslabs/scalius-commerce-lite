import { cloneElement, Suspense, useState, type ComponentType, type LazyExoticComponent, type ReactElement } from "react";

/** What a menu loaded by `LazyMenu` receives besides its own props. */
export interface LazyMenuSlot {
  /** The button that opens the menu: render it in `DropdownMenuTrigger asChild`. */
  trigger: ReactElement;
  /** Pass to `DropdownMenu`: the button was pressed before the menu's code arrived. */
  defaultOpen: boolean;
}

/**
 * A menu whose code (Radix menu, roving focus, its items) loads after the page,
 * so a screen's first download carries none of it. Its button renders at once:
 * while the menu loads, the same button stands in, with the trigger's closed
 * state, and a press on it opens the menu as soon as it arrives. `menu` is a
 * `lazy()` component that renders `DropdownMenu defaultOpen` around `trigger`.
 */
export function LazyMenu<P extends object>({ menu: Menu, trigger, props }: {
  menu: LazyExoticComponent<ComponentType<P & LazyMenuSlot>>;
  trigger: ReactElement<{ onClick?: () => void }>;
  props: P;
}) {
  const [wanted, setWanted] = useState(false);
  const standIn = cloneElement(trigger, {
    "aria-haspopup": "menu",
    "aria-expanded": false,
    "data-state": "closed",
    onClick: () => setWanted(true),
  } as { onClick: () => void });
  return (
    <Suspense fallback={standIn}>
      <Menu {...props} trigger={trigger} defaultOpen={wanted} />
    </Suspense>
  );
}
