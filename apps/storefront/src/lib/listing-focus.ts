// A filter or sort choice opens the listing again: a new document, whose
// focus is on <body>, so a keyboard buyer started from the top of the page
// after every choice. The choice notes its control and the page it opens
// focuses it there.

import { showListingWait } from "./listing-wait";

const KEY = "listing-focus";
/** A page that never opened (offline, another link) must not move the focus of a later visit. */
const GOOD_FOR_MS = 60_000;

interface Note {
  path: string;
  at: number;
  /** The control, as a selector; null for an unnamed button ("Go", "Show 12 products"): the listing's heading takes the focus. */
  control: string | null;
  /** The buyer was on the keyboard: the control is scrolled to. A tap or click keeps the page's top. */
  keyboard: boolean;
  /** How far down the page the buyer was. */
  y: number;
}

/** Its id, else its name (and value: a facet's boxes share one name). */
function selectorOf(control: HTMLElement): string | null {
  if (control.id) return `#${CSS.escape(control.id)}`;
  const name = control.getAttribute("name");
  if (!name) return null;
  const value = control.matches("[type=checkbox],[type=radio]") ? `[value="${CSS.escape((control as HTMLInputElement).value)}"]` : "";
  return `${control.tagName}[name="${CSS.escape(name)}"]${value}`;
}

/** Right before a listing control opens the listing again. */
export function noteListingFocus(): void {
  showListingWait();
  const control = document.activeElement;
  if (!(control instanceof HTMLElement)) return;
  const note: Note = { path: location.pathname, at: Date.now(), control: selectorOf(control), keyboard: control.matches(":focus-visible"), y: window.scrollY };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(note));
  } catch {
    // No storage: the page opens as before.
  }
}

/** Once the listing's controls work: the focus on the control whose choice opened it. */
export function returnListingFocus(): void {
  let note: Note | null = null;
  try {
    note = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Note | null;
    sessionStorage.removeItem(KEY);
  } catch {
    return;
  }
  if (!note || note.path !== location.pathname || Date.now() - note.at > GOOD_FOR_MS) return;
  // A buyer who was down among the goods stays there, but never below the first of the new ones.
  const goods = document.querySelector<HTMLElement>("[data-catalog-results]");
  if (goods && note.y > 0) window.scrollTo(0, Math.min(note.y, goods.getBoundingClientRect().top + window.scrollY - parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop || "0") - 64));
  if (document.activeElement && document.activeElement !== document.body) return;
  const control = note.control ? document.querySelector<HTMLElement>(note.control) : null;
  // A dropdown closes with the page: its toggle stands for the choice inside it.
  const shown = control?.closest("details:not([open])")?.querySelector<HTMLElement>("summary") ?? control;
  shown?.focus({ preventScroll: !note.keyboard });
  if (shown && document.activeElement === shown) return;
  // Not lib/focus-main-heading: sharing it would make it a file of its own that every page's first paint names.
  const heading = document.querySelector<HTMLElement>("main h1");
  heading?.setAttribute("tabindex", "-1");
  heading?.classList.add("focus:outline-none");
  heading?.focus({ preventScroll: true });
}
