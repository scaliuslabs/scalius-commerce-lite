import { useLayoutEffect, useState, type RefObject } from "react";
import type { RowDensity } from "../../ui/table";

/**
 * A 40px row holds 28px of content (6px above and below): a line of text (24px
 * in Bangla), a badge, an icon button. Taller content, two lines, a picture or
 * a 32px button, takes the 52px row, or its row alone would grow.
 */
const TALL_CONTENT_PX = 29;

const storageKey = (layoutKey: string) => `scalius.rows.${layoutKey}`;

/** The last answer for this list, for its skeleton; 52px where there is none. */
function lastDensity(layoutKey: string | undefined): RowDensity {
  try {
    return layoutKey && localStorage.getItem(storageKey(layoutKey)) === "compact" ? "compact" : "default";
  } catch {
    return "default";
  }
}

function keepDensity(layoutKey: string, density: RowDensity): void {
  try {
    localStorage.setItem(storageKey(layoutKey), density);
  } catch {
    // Storage blocked: the next skeleton guesses.
  }
}

/** Whether any cell holds two lines or a picture, which need the 52px row. */
export function hasTallCell(body: Element): boolean {
  const range = document.createRange();
  for (const cell of body.querySelectorAll("td")) {
    range.selectNodeContents(cell);
    if ((range.getBoundingClientRect?.().height ?? 0) > TALL_CONTENT_PX) return true;
    for (const picture of cell.querySelectorAll("img, [data-slot=thumbnail]")) {
      if (picture.getBoundingClientRect().height >= 28) return true;
    }
  }
  return false;
}

/**
 * The row height of a table that names none (T3): compact (40px) unless a cell
 * has two lines or a picture. It is measured before the rows are painted, so
 * they never change on screen; the last answer is kept for the next skeleton.
 */
export function useRowDensity(
  results: RefObject<HTMLElement | null>,
  { density, layoutKey, ready, rows, columns, width }: {
    density: RowDensity | undefined;
    layoutKey: string | undefined;
    /** The list's own rows are on screen, not a skeleton. */
    ready: boolean;
    rows: unknown;
    /** The columns shown: hiding the picture changes the answer. */
    columns: string;
    width: number;
  },
): RowDensity {
  const [measured, setMeasured] = useState<RowDensity>(() => lastDensity(layoutKey));
  useLayoutEffect(() => {
    if (density || !ready) return;
    const body = results.current?.querySelector("tbody");
    if (!body) return;
    const next: RowDensity = hasTallCell(body) ? "default" : "compact";
    setMeasured(next);
    if (layoutKey) keepDensity(layoutKey, next);
  }, [columns, density, layoutKey, ready, results, rows, width]);
  return density ?? measured;
}
