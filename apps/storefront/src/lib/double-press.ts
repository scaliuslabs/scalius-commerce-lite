/**
 * Many press twice by habit. The second half of the press that opened something falls where the first one did, on
 * whatever has come there: it closes nothing, chooses nothing and takes the keyboard from no field. A press anywhere else
 * is the buyer's next one and counts at once, and so does one after something was typed.
 */
/** This long after something has opened over the page (ms). */
const SOON = 500;
/** A finger's width around the press (px). */
const SAME_PLACE = 30;

/** Where the last press began. Every page hears it from the start (scripts/storefront-actions.ts), also for a sheet whose code comes with the press. */
let x: number | undefined;
let y = 0;
let typed = 0;
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (event) => { x = event.clientX; y = event.clientY; }, true);
  window.addEventListener("input", (event) => { typed = event.timeStamp; }, true);
}

/** When something opened, and where the press was that opened it (no `x`: nobody has pressed anything yet). */
export interface Opening { at: number; x?: number | undefined; y?: number }
export const openedNow = (): Opening => ({ at: performance.now(), x, y });

/** Whether this press is the second half of the one that opened it. Of an unknown place only what would close it again counts as that (`closes`). */
export const isSecondPress = (opened: Opening, event: MouseEvent, closes: boolean): boolean =>
  event.timeStamp - opened.at < SOON && typed <= opened.at
  && (opened.x === undefined ? closes : Math.hypot(event.clientX - opened.x, event.clientY - opened.y!) <= SAME_PLACE);

/** For its `mousedown`: the keyboard stays in the field that has just got it, unless the press falls on a field itself. */
export const keepKeyboard = (opened: Opening, event: MouseEvent, closes: boolean): void => {
  if (isSecondPress(opened, event, closes) && !(event.target as Element).closest("input,select,textarea")) event.preventDefault();
};
