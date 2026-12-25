// Toasts above fixed bottom bars. The Toaster sits `--toast-lift` above the
// bottom (`ui/sonner.tsx`). Every bar pinned to the bottom of the screen
// (phone selection and action bars, a phone dialog's buttons) registers here;
// the lift is the tallest one showing, so a toast never covers the controls
// the merchant reaches for next. A bar hidden at this width (`md:hidden` on a
// desktop) measures 0 and lifts nothing. Apart from `./toast`, so a dialog
// does not bring sonner with it.
import { useLayoutEffect, type RefObject } from "react";

const bottomBars = new Map<Element, number>();

function applyToastLift(): void {
  const lift = Math.max(0, ...bottomBars.values());
  const root = document.documentElement;
  if (lift > 0) root.style.setProperty("--toast-lift", `${lift}px`);
  else root.style.removeProperty("--toast-lift");
}

const barHeight = (bar: HTMLElement) => bar.offsetHeight;

/** Keeps toasts above this fixed bottom bar while it is mounted. `height` must be a stable function. */
export function useToastsAboveBar(ref: RefObject<HTMLElement | null>, height: (bar: HTMLElement) => number = barHeight): void {
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const measure = () => {
      bottomBars.set(bar, height(bar));
      applyToastLift();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      bottomBars.delete(bar);
      applyToastLift();
    };
  }, [ref, height]);
}

/** A dialog's footer is a bottom bar only where it spans the screen: on a phone. */
const phoneFooterHeight = (footer: HTMLElement) =>
  footer.offsetWidth >= window.innerWidth ? footer.offsetHeight : 0;

/**
 * For a dialog's or sheet's footer. On a phone the panel sits where toasts
 * show: those left from the step before go (they would cover its fields), but
 * for a failure or warning and one still offering an action (Undo); one raised
 * while it is open sits above its buttons.
 */
export function useToastsClearOfFooter(ref: RefObject<HTMLElement | null>): void {
  useToastsAboveBar(ref, phoneFooterHeight);
  useLayoutEffect(() => {
    if (!ref.current || phoneFooterHeight(ref.current) === 0) return;
    void import("sonner").then(({ toast }) => {
      for (const shown of toast.getToasts()) {
        const stays = !("dismiss" in shown) && (shown.type === "error" || shown.type === "warning" || shown.action);
        if (!stays) toast.dismiss(shown.id);
      }
    }, () => undefined);
  }, [ref]);
}
