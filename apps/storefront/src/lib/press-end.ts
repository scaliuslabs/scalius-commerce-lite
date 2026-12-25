/**
 * What a press leaves alone until it has ended. Pressing a control first takes
 * the focus off the field before it: that field's error, and whatever its new
 * value redraws, would move or replace the control between the press and its
 * click, and the click would land beside it (the address's "too short" pushed
 * City down, and the press missed it).
 *
 * - A text field's `change` that a press causes reaches the page's listeners
 *   once the press has ended, every one of them, without their doing.
 * - `whenPressEnds` waits the same way: for an error, or an answer drawn.
 * - `keepPress` carries a button's press through what still moved it.
 *
 * A mouse blurs the field on the press; a tap blurs it after the finger is up
 * (pointerdown, pointerup, then the browser's own mousedown, blur and click),
 * so a tap ends at its click, or `TAP_CLICK_MS` after the finger when it makes
 * none (a scroll, a tap on nothing). A key is no press: nothing waits.
 */
const TAP_CLICK_MS = 400;
/** A finger or mouse let go farther off than this left the button on purpose. */
const HELD_WITHIN_PX = 12;
let pressing = false;
const afterPress: Array<() => void> = [];
const kept = new Map<HTMLElement, () => void>();
/** The kept button under the press, until its click arrives. */
let held: { run: () => void; x: number; y: number } | null = null;

export function whenPressEnds(show: () => void): void {
  if (pressing) afterPress.push(show);
  else show();
}

/** Resolves once no press is in progress and what waited for it has run. */
export const pressEnded = (): Promise<void> => new Promise(whenPressEnds);

/**
 * A press that began on `button` while it was on arrives even when its click
 * does not: an answer that landed under the finger moved the button or
 * switched it off. `run` is the button's own action, which refuses a second
 * press while one is under way.
 */
export function keepPress(button: HTMLElement, run: () => void, signal?: AbortSignal): void {
  kept.set(button, run);
  signal?.addEventListener("abort", () => kept.delete(button), { once: true });
}

if (typeof document !== "undefined") {
  let ending: ReturnType<typeof setTimeout> | undefined;
  // The timer runs after the event that set it, so after the press's own click handlers.
  const endIn = (ms: number) => {
    clearTimeout(ending);
    ending = setTimeout(() => {
      pressing = false;
      const lost = held;
      held = null;
      for (const show of afterPress.splice(0)) show();
      lost?.run();
    }, ms);
  };
  document.addEventListener("pointerdown", (event) => {
    clearTimeout(ending);
    pressing = true;
    const button = event.button === 0 && event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button") : null;
    const run = button && !button.disabled ? kept.get(button) : undefined;
    held = run ? { run, x: event.clientX, y: event.clientY } : null;
  }, true);
  document.addEventListener("pointerup", (event) => {
    if (held && Math.hypot(event.clientX - held.x, event.clientY - held.y) > HELD_WITHIN_PX) held = null;
    endIn(event.pointerType === "mouse" ? 0 : TAP_CLICK_MS);
  }, true);
  document.addEventListener("click", (event) => {
    if (event.target instanceof Element && [...kept.keys()].some((button) => button.contains(event.target as Element))) held = null;
    endIn(0);
  }, true);
  document.addEventListener("pointercancel", () => {
    held = null;
    endIn(0);
  }, true);
  // Before every other listener: the window's capture phase comes first.
  window.addEventListener("change", (event) => {
    const field = event.target;
    const text = field instanceof HTMLTextAreaElement
      || (field instanceof HTMLInputElement && !["checkbox", "radio", "file", "range", "color"].includes(field.type));
    if (!pressing || !event.isTrusted || !text) return;
    event.stopImmediatePropagation();
    afterPress.push(() => field.dispatchEvent(new Event("change", { bubbles: true })));
  }, true);
}
