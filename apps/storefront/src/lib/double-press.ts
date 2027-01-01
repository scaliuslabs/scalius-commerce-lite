/**
 * Many press twice by habit. The second half of the press that opened something falls where the first one did, on
 * whatever has come there: it closes nothing, chooses nothing and takes the keyboard from no field. A press anywhere else
 * is the buyer's next one and counts at once.
 */
/** This long after something has opened over the page (ms). */
const SOON = 500;
/** A finger's width around the press (px). */
const SAME_PLACE = 30;

/** Where the last press began; null once something was typed. Every page hears it from the start (scripts/storefront-actions.ts), also for a sheet whose code comes with the press. */
let pressed: { x: number; y: number } | null = null;
let typed = 0;
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (event) => { pressed = { x: event.clientX, y: event.clientY }; }, true);
  for (const kind of ["keydown", "input"]) window.addEventListener(kind, () => { pressed = null; typed = performance.now(); }, true);
}

/** When something opened, and where the press was that opened it (null: no press, or an unknown one). */
export interface Opening { at: number; place: { x: number; y: number } | null }
export const openedNow = (): Opening => ({ at: performance.now(), place: pressed });

/** Whether this press is the second half of the one that opened it: nothing was typed in between. Of an unknown place only what would close it again counts as that (`closes`). */
export function isSecondPress({ at, place }: Opening, event: MouseEvent, closes: boolean): boolean {
  if (event.timeStamp - at >= SOON || typed > at) return false;
  return place ? Math.hypot(event.clientX - place.x, event.clientY - place.y) <= SAME_PLACE : closes;
}

/** For its `mousedown`: the keyboard stays in the field that has just got it, unless the press falls on a field itself. */
export function keepKeyboard(opened: Opening, event: MouseEvent, closes: boolean): void {
  if (isSecondPress(opened, event, closes) && !(event.target as Element).closest("input, select, textarea")) event.preventDefault();
}
