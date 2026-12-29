/**
 * A line taken out keeps its place for a while, as "Removed, undo" at the line's own height: what stood under it does not
 * come up under the finger that just pressed "remove", and a second press removes nothing (the cart page and the drawer).
 */
import type { CartStore } from "@/store/cart";

/** How long the place stands before the gap closes. */
export const REMOVED_STANDS_MS = 6_000;

export interface RemovedLine {
  key: string;
  /** Where it stood among what the list shows (lines and places alike). */
  at: number;
  /** The line's height as it stood, in pixels. */
  height: number;
  name: string;
  before: CartStore;
  after: CartStore;
}

/** A drawn line's place in its list and its height. */
export function linePlace(list: ParentNode | null | undefined, key: string): Pick<RemovedLine, "at" | "height"> {
  const drawn = [...(list?.querySelectorAll<HTMLElement>("[data-line-key], [data-removed-key]") ?? [])]
    .filter((node) => node.dataset.part === "line" || node.dataset.removedKey !== undefined);
  const at = drawn.findIndex((node) => node.dataset.lineKey === key);
  return { at: Math.max(0, at), height: Math.round(drawn[at]?.getBoundingClientRect().height ?? 0) };
}

/** The lines with the places of the removed ones among them, in the order they stood. */
export function withRemovedLines<Line>(lines: readonly Line[], removed: readonly RemovedLine[]): Array<Line | RemovedLine> {
  const shown: Array<Line | RemovedLine> = [...lines];
  for (const place of [...removed].sort((a, b) => a.at - b.at)) shown.splice(place.at, 0, place);
  return shown;
}

/** The places left once one of them closed: those after it move up by one. */
export function closeRemovedLine(removed: readonly RemovedLine[], key: string): RemovedLine[] {
  const closed = removed.find((place) => place.key === key);
  return removed.filter((place) => place !== closed)
    .map((place) => (closed && place.at > closed.at ? { ...place, at: place.at - 1 } : place));
}
