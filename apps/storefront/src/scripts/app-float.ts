// The boxes apps float in (components/apps/AppFloat.astro), loaded only with a page that has one. The store opens and
// closes them, whoever asked: one panel or dialog at a time, one dialog in a visit and never as the page arrives, the
// focus into a panel and back to its button, Escape and the close button. Nothing moves by itself.
import type { StorefrontFloatBox } from "@scalius/shared/plugins/storefront-protocol";

/** A dialog waits until the buyer has done something here, or has stayed this long. */
export const DIALOG_AFTER_MS = 10_000;
const DIALOG_SEEN = "scalius:float-dialog";
const BAR_CLOSED = "scalius:float-bar-closed";

/** What this visit remembers; a browser that keeps nothing remembers for the page. */
const page = new Map<string, string>();
const visit = {
  get(key: string): string | null { try { return sessionStorage.getItem(key) ?? page.get(key) ?? null; } catch { return page.get(key) ?? null; } },
  set(key: string, value: string) { page.set(key, value); try { sessionStorage.setItem(key, value); } catch { /* This page only. */ } },
};

let acted = false;
const listeners = new WeakMap<Element, Set<(open: boolean) => void>>();
/** Where the focus was when a panel opened. */
let from: HTMLElement | null = null;

const kindOf = (box: HTMLElement) => box.dataset.appFloat as "float.button" | "float.bar" | "float.dialog";
const isOpen = (box: HTMLElement) => box instanceof HTMLDialogElement ? box.open : box.hasAttribute("data-open");

function tell(box: HTMLElement): void {
  for (const listener of listeners.get(box) ?? []) call(listener, isOpen(box));
}
function call(listener: (open: boolean) => void, open: boolean): void {
  try { listener(open); } catch (error) { console.warn("App float listener failed", error); }
}

/** A panel, a dialog, the cookie question or one of the store's own drawers already has the buyer. */
function busy(): boolean {
  return document.documentElement.hasAttribute("data-consent-banner")
    || document.querySelector('[data-app-float="float.button"][data-open], dialog[open]') !== null
    || [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].some((each) => each.checkVisibility?.({ visibilityProperty: true }) ?? false);
}

/** The words a screen reader says as the panel opens: its button's, or the dialog's own heading. */
function nameOf(box: HTMLElement): string {
  const inside = box.querySelector(".app-float-in");
  const named = box instanceof HTMLDialogElement ? inside?.querySelector("h1, h2, h3, h4") : inside?.querySelector("button, a, [role=button]");
  return named?.getAttribute("aria-label") ?? named?.textContent?.trim() ?? "";
}

function open(box: HTMLElement): boolean {
  if (isOpen(box)) return true;
  const kind = kindOf(box);
  if (kind === "float.bar") {
    box.setAttribute("data-open", "");
    visit.set(BAR_CLOSED, "");
    tell(box);
    return true;
  }
  if (busy()) return false;
  if (box instanceof HTMLDialogElement) {
    if (visit.get(DIALOG_SEEN) !== null || !(acted || performance.now() >= DIALOG_AFTER_MS)) return false;
    visit.set(DIALOG_SEEN, box.dataset.appFloatId ?? "");
    box.setAttribute("aria-label", nameOf(box));
    box.showModal();
  } else {
    from = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    box.setAttribute("aria-label", nameOf(box));
    box.setAttribute("role", "dialog");
    box.tabIndex = -1;
    box.setAttribute("data-open", "");
  }
  tell(box);
  // The app may have put the focus into its own field already.
  if (!box.contains(document.activeElement) || document.activeElement === from) box.focus({ preventScroll: true });
  return true;
}

function close(box: HTMLElement): void {
  if (!isOpen(box)) return;
  // The browser gives a dialog's focus back, and its `close` event tells the app.
  if (box instanceof HTMLDialogElement) { box.close(); return; }
  const held = box.contains(document.activeElement);
  box.removeAttribute("data-open");
  if (kindOf(box) === "float.bar") visit.set(BAR_CLOSED, box.dataset.appFloatId ?? "");
  else for (const name of ["role", "aria-label", "tabindex"]) box.removeAttribute(name);
  tell(box);
  if (!held || kindOf(box) === "float.bar") return;
  // Its button, or, where the app drew it anew, the first thing in the box.
  const back = from?.isConnected ? from : box.querySelector<HTMLElement>(".app-float-in :is(button, a[href], [tabindex])");
  from = null;
  back?.focus({ preventScroll: true });
}

/** `context.float` for an island in `box`. */
export function floatBox(box: HTMLElement): StorefrontFloatBox {
  return {
    open: () => open(box),
    close: () => close(box),
    onChange(listener) {
      const heard = listeners.get(box) ?? new Set();
      listeners.set(box, heard);
      heard.add(listener);
      call(listener, isOpen(box));
      return () => { heard.delete(listener); };
    },
  };
}

/**
 * The page's own buy button scrolls: while it is under the boxes they are out of its way (`data-yield`). The bar that
 * takes its place is theirs to stand on (`--page-bottom-room`), so this watches the form's buttons alone.
 */
function keepClearOfBuying(strip: HTMLElement, root: Document): void {
  const buying = root.querySelector('[data-sx-buy="ctas"]');
  if (!buying) return;
  let watch: IntersectionObserver | undefined;
  const place = () => {
    const rects = [...strip.children].map((box) => box.getBoundingClientRect()).filter(({ width }) => width > 0);
    watch?.disconnect();
    if (rects.length === 0) return;
    const edge = (value: number) => `${-Math.max(0, Math.floor(value))}px`;
    watch = new IntersectionObserver((entries) => {
      strip.toggleAttribute("data-yield", entries.at(-1)!.isIntersecting);
    }, { rootMargin: [
      edge(Math.min(...rects.map(({ top }) => top))), edge(innerWidth - Math.max(...rects.map(({ right }) => right))),
      edge(innerHeight - Math.max(...rects.map(({ bottom }) => bottom))), edge(Math.min(...rects.map(({ left }) => left))),
    ].join(" ") });
    watch.observe(buying);
  };
  // Another size of the window, the boxes or the store's bar: another place.
  const sizes = new ResizeObserver(place);
  for (const box of [root.documentElement, ...strip.children]) sizes.observe(box);
  new MutationObserver(place).observe(root.documentElement, { attributes: true, attributeFilter: ["data-sticky-buy-visible"] });
  addEventListener("resize", place);
}

/** Wires the page's boxes: once, by the component that draws them. */
export function startAppFloats(root: Document = document): void {
  const act = () => { acted = true; };
  for (const name of ["pointerdown", "keydown"]) root.addEventListener(name, act, { once: true, capture: true, passive: true });
  for (const box of root.querySelectorAll<HTMLElement>("[data-app-float]")) {
    box.querySelector("[data-app-float-close]")?.addEventListener("click", () => close(box));
    if (box instanceof HTMLDialogElement) box.addEventListener("close", () => tell(box));
    if (kindOf(box) === "float.bar" && box.dataset.appFloatId === visit.get(BAR_CLOSED)) { box.removeAttribute("data-open"); tell(box); }
  }
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const at = root.activeElement;
    // A bar only while the buyer is in it; a panel also when the focus is nowhere.
    const box = [...root.querySelectorAll<HTMLElement>("[data-app-floats] > [data-open]")]
      .find((each) => each.contains(at) || (kindOf(each) === "float.button" && (!at || at === root.body)));
    if (box) close(box);
  });
  const strip = root.querySelector<HTMLElement>("[data-app-floats]");
  strip?.setAttribute("data-live", "");
  if (strip) keepClearOfBuying(strip, root);
}
