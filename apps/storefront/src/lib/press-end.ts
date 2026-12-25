/**
 * Runs `show` once no press is in progress. Leaving a field by pressing
 * another control blurs it before that control's click: an error drawn then
 * moves the control under the pointer (the address's "too short" pushed City
 * down, and the press missed it). The error waits for the press to end (its
 * click has landed); a keyboard move shows it at once.
 *
 * A mouse blurs the field on the press; a tap blurs it after the finger is up
 * (pointerdown, pointerup, then the browser's own mousedown, blur and click),
 * so a tap ends at its click, or `TAP_CLICK_MS` after the finger when it makes
 * none (a scroll, a tap on nothing).
 */
const TAP_CLICK_MS = 400;
let pressing = false;
const afterPress: Array<() => void> = [];

export function whenPressEnds(show: () => void): void {
  if (pressing) afterPress.push(show);
  else show();
}

if (typeof document !== "undefined") {
  let ending: ReturnType<typeof setTimeout> | undefined;
  // The timer runs after the event that set it, so after the press's own click handlers.
  const endIn = (ms: number) => {
    clearTimeout(ending);
    ending = setTimeout(() => {
      pressing = false;
      for (const show of afterPress.splice(0)) show();
    }, ms);
  };
  document.addEventListener("pointerdown", () => {
    clearTimeout(ending);
    pressing = true;
  }, true);
  document.addEventListener("pointerup", (event) => endIn(event.pointerType === "mouse" ? 0 : TAP_CLICK_MS), true);
  document.addEventListener("click", () => endIn(0), true);
  document.addEventListener("pointercancel", () => endIn(0), true);
}
