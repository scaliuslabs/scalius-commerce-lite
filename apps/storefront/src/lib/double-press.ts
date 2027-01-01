/** Many press twice by habit: this long after something has opened over the page (ms), a press is the second half of the one that opened it. */
const DOUBLE_PRESS = 500;

/** Whether a press that came at `at` belongs to the one that opened what has stood since `opened` (both `performance.now()` time). It closes nothing and follows no link. */
export const isSecondPress = (opened: number, at: number): boolean => at - opened < DOUBLE_PRESS;

/** The same for its `mousedown`: it takes the keyboard from no field that has just got it, unless it falls on a field itself. */
export function keepKeyboard(opened: number, event: MouseEvent): void {
  if (isSecondPress(opened, event.timeStamp) && !(event.target as Element).closest("input, select, textarea")) event.preventDefault();
}
