// What an element has room for: its width, the ends of it that hide content, and how wide
// words are in the dashboard's language. A page with a short table needs only these, not the
// list kit's column logic.
import { useCallback, useLayoutEffect, useState, type RefObject } from "react";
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

/** What a sideways scroller keeps out of view: `before` its reading start, `after` its end. */
export interface HiddenEdges {
  before: boolean;
  after: boolean;
}

/**
 * Which ends of a scroller hide content now, in either reading direction, so
 * a fade or a shade is drawn only where there is more that way. `measure` is
 * the scroller's `onScroll`; its size and its first child's are watched, and
 * `contents` measures again when what it holds changes.
 */
export function useHiddenEdges(ref: RefObject<HTMLElement | null>, contents?: unknown): HiddenEdges & { measure: () => void } {
  const [edges, setEdges] = useState<HiddenEdges>({ before: false, after: false });

  const measure = useCallback(() => {
    const scroller = ref.current;
    if (!scroller) return;
    // scrollLeft is negative in right-to-left writing: its size is the distance travelled.
    const travelled = Math.abs(scroller.scrollLeft);
    const before = travelled > 1;
    const after = travelled + scroller.clientWidth < scroller.scrollWidth - 1;
    setEdges((current) => (current.before === before && current.after === after ? current : { before, after }));
  }, [ref]);

  useLayoutEffect(() => {
    measure();
    const scroller = ref.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    return () => observer.disconnect();
  }, [ref, measure, contents]);

  return { ...edges, measure };
}
