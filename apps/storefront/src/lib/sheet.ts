/**
 * The one way something opens over a page: the phone's menu, the filters, the search, a product over its list. It is a
 * `<dialog class="sheet" data-side="start|foot|page|middle">` (styles/sheet.css), opened modally, so the browser itself
 * keeps the focus inside, turns the page behind it inert, answers Escape and gives the focus back.
 *
 * Added here: the browser's Back button closes it (one history entry while it is open), so do a press beside it, a
 * control inside it with `data-sheet-close` and a finger that pushes it back where it came from; and a link inside it
 * takes the entry's place, so that Back from the next page leads to this one and not to a sheet that is gone. While a
 * phone's keyboard is up it ends above it (`--keyboard`), so that its last row and its foot can be reached.
 */
import { isSecondPress, keepKeyboard, openedNow } from "./double-press";

const ENTRY = "__sheet";
/** A finger that has pushed the sheet this far (px), or this fast (px a ms), means it. */
const PUSHED = 96;
const FLICKED = 0.5;

const state = (): Record<string, unknown> => (history.state && typeof history.state === "object" ? history.state : {});
const open = new Map<HTMLDialogElement, () => void>();

export interface SheetOptions {
  /** After it has gone, however it went. */
  onClose?: () => void;
  /** Its own address while it is open (a product's page); else the page's stays. */
  href?: string;
  /** What gets the focus: else the first `autofocus`, else the sheet itself. */
  focus?: HTMLElement | null;
}

export const sheetIsOpen = (dialog: HTMLDialogElement): boolean => open.has(dialog);

/** Opens the sheet. A second call while it is open does nothing. */
export function openSheet(dialog: HTMLDialogElement, { onClose, href, focus }: SheetOptions = {}): void {
  if (open.has(dialog)) return;
  const abort = new AbortController();
  const { signal } = abort;
  const key = `${dialog.id || "sheet"}-${open.size}`;
  delete dialog.dataset.leaving;
  dialog.showModal();
  const opened = openedNow();
  const closes = (event: MouseEvent) => event.target === dialog || (event.target as Element).closest("[data-sheet-close]") !== null;
  // It neither closes the sheet beside which it falls, nor takes the link that has come under it.
  dialog.addEventListener("click", (event) => {
    if (!event.isTrusted || event.detail === 0 || !isSecondPress(opened, event, closes(event))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true, signal });
  dialog.addEventListener("mousedown", (event) => keepKeyboard(opened, event, closes(event)), { signal });
  (focus ?? null)?.focus({ preventScroll: true });
  history.pushState({ ...state(), [ENTRY]: key }, "", href ?? location.href);

  const view = window.visualViewport;
  const aboveKeyboard = () => {
    // What the keyboard takes: the window less what is seen of it. Never from the sheet's own box, which is still on its
    // way in. A page the buyer enlarged with two fingers shows less of itself too: that is no keyboard.
    const under = view && view.scale < 1.05 ? window.innerHeight - view.offsetTop - view.height : 0;
    dialog.style.setProperty("--keyboard", `${under > 80 ? Math.round(under) : 0}px`);
  };
  view?.addEventListener("resize", aboveKeyboard, { signal });
  view?.addEventListener("scroll", aboveKeyboard, { signal });
  aboveKeyboard();

  const gone = () => {
    if (!open.delete(dialog)) return;
    abort.abort();
    const stood = window.scrollY;
    const done = () => {
      delete dialog.dataset.leaving;
      dialog.style.removeProperty("translate");
      dialog.close();
      onClose?.();
    };
    dialog.dataset.leaving = "";
    requestAnimationFrame(() => {
      // Back leads a browser to the place it keeps with the entry. After a reload that is where the page stood before it:
      // the page behind the sheet has not moved, so it stays, before anything of it is drawn.
      if (Math.abs(window.scrollY - stood) > 1) window.scrollTo({ top: stood, behavior: "instant" });
      // It leaves as it came; without motion, at once.
      const leaving = dialog.getAnimations().filter((animation) => animation instanceof CSSAnimation);
      void Promise.allSettled(leaving.map((animation) => animation.finished)).then(done);
    });
  };
  /** Closed by hand: the entry goes with it. */
  const leave = () => (state()[ENTRY] === key ? history.back() : gone());
  open.set(dialog, leave);

  window.addEventListener("popstate", () => { if (state()[ENTRY] !== key) gone(); }, { signal });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); leave(); }, { signal });
  dialog.addEventListener("click", (event) => {
    const target = event.target as Element;
    if (event.defaultPrevented) return;
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (link && dialog.contains(link)) {
      const elsewhere = event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || link.target === "_blank" || !/^https?:$/.test(link.protocol);
      if (elsewhere || state()[ENTRY] !== key) return;
      event.preventDefault();
      location.replace(link.href);
      return;
    }
    if (target.closest("[data-sheet-close]")) return leave();
    // A press beside it lands on the dialog's own backdrop.
    if (target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) leave();
  }, { signal });

  const foot = dialog.dataset.side === "foot";
  if (!foot && dialog.dataset.side !== "start") return;
  let from: { x: number; y: number; at: number } | null = null;
  let pushed = 0;
  // From its foot a sheet is pushed by its head alone: what stands under it scrolls. From the side the whole of it is.
  dialog.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || (foot && !(event.target as Element).closest("[data-sheet-head]"))) return;
    from = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    pushed = 0;
  }, { signal });
  dialog.addEventListener("pointermove", (event) => {
    if (!from) return;
    const [x, y] = [event.clientX - from.x, event.clientY - from.y];
    const start = getComputedStyle(dialog).direction === "rtl" ? x : -x;
    if (pushed === 0 && (foot ? y < 8 || Math.abs(x) > y : start < 8 || Math.abs(y) > start)) return;
    pushed = Math.max(0, foot ? y : start);
    dialog.style.translate = foot ? `0 ${pushed}px` : `${start === x ? pushed : -pushed}px`;
  }, { signal });
  const release = (event: PointerEvent) => {
    if (!from) return;
    const speed = pushed / Math.max(1, event.timeStamp - from.at);
    from = null;
    if (event.type === "pointerup" && (pushed > PUSHED || (pushed > 24 && speed > FLICKED))) return leave();
    dialog.style.removeProperty("translate");
  };
  dialog.addEventListener("pointerup", release, { signal });
  dialog.addEventListener("pointercancel", release, { signal });
}

/** Closes it as the buyer would. */
export function closeSheet(dialog: HTMLDialogElement): void {
  open.get(dialog)?.();
}

/** Leaves the page from inside an open sheet, its history entry replaced. */
export function leaveFromSheet(href: string): void {
  if (state()[ENTRY]) location.replace(href);
  else location.assign(href);
}
