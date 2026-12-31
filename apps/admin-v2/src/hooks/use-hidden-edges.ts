import { useCallback, useLayoutEffect, useState, type RefObject } from "react";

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
