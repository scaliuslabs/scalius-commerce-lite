// The boxes apps float in (components/apps/AppFloat.astro), loaded only with a page that has one. The store opens and
// closes them, whoever asked: a panel by a press in its own box alone, one panel or dialog at a time, one dialog in a
// visit and never as the page arrives or in the middle of a press; the focus into a panel and back to its button,
// Escape and the close button. What the buyer closed, no app opens again by itself. Nothing moves by itself.
import type { StorefrontFloatBox } from "@scalius/shared/plugins/storefront-protocol";

/** A dialog waits until the buyer has pressed something here, or has had the page this long. */
export const DIALOG_AFTER_MS = 10_000;
/** How long after a press in its box a panel may still open: what an app may have to load first. */
export const PRESS_LASTS_MS = 5_000;
/** How long the store's own drawer may take from being asked for to being there. */
const DRAWER_COMES_MS = 3_000;
/** A dialog that has just come takes no press yet: a finger already on its way was meant for the page. */
export const DIALOG_DEAF_MS = 500;
const DIALOG_SEEN = "scalius:float-dialog";
const BAR_CLOSED = "scalius:float-bar-closed";

/** What this visit remembers (an app's id alone); a browser that keeps nothing remembers for the page. */
const page = new Map<string, string>();
const visit = {
  get(key: string): string | null { try { return sessionStorage.getItem(key) ?? page.get(key) ?? null; } catch { return page.get(key) ?? null; } },
  set(key: string, value: string) { page.set(key, value); try { sessionStorage.setItem(key, value); } catch { /* This page only. */ } },
};

/** When this script began: the page may have taken long to come. */
let began = 0;
/** The buyer has pressed something, anywhere on the page. */
let acted = false;
/** A press is under way: down, and its click not out yet. */
let pressing = false;
/** When the store last began to open a drawer of its own. */
let drawerAt = -Infinity;
/** When a dialog last opened. */
let dialogAt = -Infinity;
/** The buyer's last press inside each box; none once he closed it, or went on to press elsewhere. */
const pressed = new WeakMap<Element, number>();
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
    // A closed drawer stays in the page, inert or hidden from readers: it has nobody, whatever its style says.
    || [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].some((each) =>
      !each.closest('[inert], [aria-hidden="true"]') && (each.checkVisibility?.({ visibilityProperty: true }) ?? false));
}

/** The words a screen reader says as the panel opens: its button's (a picture's, where it has no others), or the dialog's own heading. */
function nameOf(box: HTMLElement): string {
  const named = box.querySelector(`.app-float-in :is(${box instanceof HTMLDialogElement ? "h1, h2, h3, h4" : "button, a, [role=button]"})`);
  return named?.getAttribute("aria-label") || named?.textContent?.trim() || named?.querySelector("img[alt]")?.getAttribute("alt") || named?.getAttribute("title") || "";
}

function open(box: HTMLElement): boolean {
  if (isOpen(box)) return true;
  const kind = kindOf(box);
  if (kind === "float.bar") {
    if (visit.get(BAR_CLOSED) === box.dataset.appFloatId) return false;
    box.setAttribute("data-open", "");
    tell(box);
    return true;
  }
  const now = performance.now();
  if (busy()) return false;
  if (box instanceof HTMLDialogElement) {
    if (pressing || now - drawerAt < DRAWER_COMES_MS || visit.get(DIALOG_SEEN) !== null || !(acted || now - began >= DIALOG_AFTER_MS)) return false;
    visit.set(DIALOG_SEEN, box.dataset.appFloatId ?? "");
    box.setAttribute("aria-label", nameOf(box));
    dialogAt = now;
    box.showModal();
  } else {
    if (now - (pressed.get(box) ?? -Infinity) > PRESS_LASTS_MS) return false;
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
  if (kindOf(box) === "float.button") for (const name of ["role", "aria-label", "tabindex"]) box.removeAttribute(name);
  tell(box);
  if (held && kindOf(box) === "float.button") giveBack(box);
  from = null;
}

/** The buyer closed it: the app cannot open it again by itself, not from `onChange` either. */
function closeForBuyer(box: HTMLElement): void {
  pressed.delete(box);
  if (kindOf(box) === "float.bar") visit.set(BAR_CLOSED, box.dataset.appFloatId ?? "");
  close(box);
}

/** The focus goes back to the panel's button, or to what the app draws in its place, now or a moment later. */
function giveBack(box: HTMLElement): void {
  const before = from;
  const give = () => {
    for (const back of [before, ...box.querySelectorAll<HTMLElement>(".app-float-in :is(button, a[href], [tabindex])")]) {
      if (!back?.isConnected) continue;
      back.focus({ preventScroll: true });
      if (document.activeElement === back) return;
    }
  };
  give();
  const redrawn = new MutationObserver(() => {
    const at = document.activeElement;
    if (!at || at === document.body || at === box) give();
  });
  redrawn.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class", "style"] });
  setTimeout(() => redrawn.disconnect(), 1_000);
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
 * takes its place is theirs to stand on, so this watches the form's buttons alone.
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
  new MutationObserver(place).observe(root.documentElement, { attributes: true, attributeFilter: ["data-sticky-buy-visible", "data-sticky-buy-reserve"] });
  addEventListener("resize", place);
}

/** Hears the buyer's own presses, never one a script made. */
function hearPresses(root: Document): void {
  let up: ReturnType<typeof setTimeout> | undefined;
  const strip = root.querySelector("[data-app-floats]");
  const boxOf = ({ target }: Event) => target instanceof Element ? target.closest("[data-app-float]") : null;
  const deaf = () => performance.now() - dialogAt < DIALOG_DEAF_MS;
  /** The press under way went down while its dialog was still deaf: its click is lost too, however late. */
  let tooEarly = false;
  root.addEventListener("pointerdown", (event) => {
    clearTimeout(up);
    pressing = true;
    // He has gone on: a panel still loading would open under this finger.
    for (const box of root.querySelectorAll("[data-app-float]")) if (box !== boxOf(event)) pressed.delete(box);
    strip?.removeAttribute("data-tabbed");
  }, { capture: true, passive: true });
  // The keyboard's focus keeps its box in sight, and only the keyboard's: a text field a finger tapped shows its ring as well.
  root.addEventListener("keydown", (event) => { if (event.key === "Tab" && event.isTrusted) strip?.setAttribute("data-tabbed", ""); }, { capture: true, passive: true });
  for (const name of ["pointerdown", "click"]) addEventListener(name, (event) => {
    if (name === "pointerdown") tooEarly = deaf();
    if (!(tooEarly || deaf()) || !(boxOf(event) instanceof HTMLDialogElement)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });
  // The click comes right after the finger leaves; a press that ends without one (a scroll) is over soon after.
  for (const name of ["pointerup", "pointercancel"]) root.addEventListener(name, () => { clearTimeout(up); up = setTimeout(() => { pressing = false; }, 400); }, { capture: true, passive: true });
  root.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    acted = true;
    const inside = event.target instanceof Element ? event.target.closest(".app-float-in")?.parentElement : null;
    if (inside) pressed.set(inside, performance.now());
  }, { capture: true, passive: true });
  // Out once every listener has had the click: the order goes first.
  addEventListener("click", () => { setTimeout(() => { pressing = false; }); }, { passive: true });
}

/** Wires the page's boxes: once, by the component that draws them. */
export function startAppFloats(root: Document = document): void {
  began = performance.now();
  hearPresses(root);
  for (const box of root.querySelectorAll<HTMLElement>("[data-app-float]")) {
    box.querySelector(":scope > [data-app-float-close]")?.addEventListener("click", () => closeForBuyer(box));
    if (box instanceof HTMLDialogElement) box.addEventListener("close", () => tell(box));
    if (kindOf(box) === "float.bar" && box.dataset.appFloatId === visit.get(BAR_CLOSED)) { box.removeAttribute("data-open"); tell(box); }
  }
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const at = root.activeElement;
    // A bar only while the buyer is in it; a panel also when the focus is nowhere.
    const box = [...root.querySelectorAll<HTMLElement>("[data-app-floats] > [data-open]")]
      .find((each) => each.contains(at) || (kindOf(each) === "float.button" && (!at || at === root.body)));
    if (box) closeForBuyer(box);
  });
  // The store's own drawers go before an app's dialog, which stands over everything (lazy-global-ui.ts opens them).
  const drawer = () => {
    drawerAt = performance.now();
    for (const box of root.querySelectorAll<HTMLElement>("dialog[data-app-float][open]")) close(box);
  };
  // First of all listeners: the one that loads a drawer keeps the event to itself until the drawer is there.
  for (const name of ["open-cart", "add-to-cart", "open-search-palette"]) root.addEventListener(name, drawer, { capture: true });
  addEventListener("open-auth-modal", drawer, { capture: true });
  const strip = root.querySelector<HTMLElement>("[data-app-floats]");
  strip?.setAttribute("data-live", "");
  if (strip) keepClearOfBuying(strip, root);
}
