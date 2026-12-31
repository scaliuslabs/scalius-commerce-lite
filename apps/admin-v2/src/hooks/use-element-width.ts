// Widths a table or a list fits itself to. Its own file, so a page with a short table
// does not carry the list kit's column logic.
import { useLayoutEffect, useState, type RefObject } from "react";
import { getLocale } from "~/i18n";

/** A width that differs by dashboard language (Bangla sets the type a size up). */
export type LocaleWidth = number | { readonly en: number; readonly bn: number };

/** `width` in the dashboard's language now: build columns again when it changes. */
export const localeWidth = (width: LocaleWidth): number => (typeof width === "number" ? width : width[getLocale()]);

/** The width of an element, measured before the first paint and kept current with a ResizeObserver (0 until measured). */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry?.contentRect.width ?? element.clientWidth)));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
