/**
 * The place picker on a phone: one sheet over the whole screen (lib/sheet.ts)
 * that asks for the city, then its thana, without closing between the two.
 * Loaded when a phone first needs it.
 *
 * The sheet stands in the browser's top layer, outside the checkout form: no
 * theme's colours for the form reach it (it is never see-through), and the
 * browser does not take its search box for a field of the address. Each step
 * has a search box of its own: letters a phone's keyboard still held when a
 * place was pressed belong to the box that is gone, and ask for nothing.
 */
import { isSecondPress, openedNow } from "../double-press";
import { closeSheet, openSheet, sheetIsOpen } from "@/lib/sheet";
import { onTextEdit } from "@/lib/text-edits";
import { placeIsBusy, placesOf, type PlaceCopy, type PlaceList } from "./place-list";

export interface PlaceStep {
  select: HTMLSelectElement;
  /** The field on the page, which gets the focus once the sheet is gone. */
  field: HTMLElement;
  /** "City", "Thana". */
  title: string;
  places: PlaceList;
  copy: PlaceCopy;
  /** The step before this one, with the place chosen there: the way back to it. */
  before?: { step: PlaceStep; name: string } | null;
  /** The page's own "couldn't load, try again" of this level, while it stands there. */
  retry?: () => HTMLElement | null;
  onClose: () => void;
}

/** Fewer places than this are seen at once: nothing to search. */
const SEARCHED_FROM = 9;
const ICON = (path: string) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;

let dialog: HTMLDialogElement | null = null;
let current: PlaceStep | null = null;
let search: HTMLInputElement | null = null;

const part = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string) => {
  const element = document.createElement(tag);
  element.className = className;
  return element;
};

export const placeSheetShows = (step: PlaceStep) => current === step && dialog !== null && sheetIsOpen(dialog);

/** Again as the select is now: its level came, failed, or is on its way. */
export function refreshPlaceSheet(step: PlaceStep): void {
  if (!placeSheetShows(step)) return;
  const waiting = placeIsBusy(step.select);
  // It stands while the places are on their way: the keyboard a buyer has up stays up, and what he types meanwhile counts.
  const few = !waiting && placesOf(step.select).length < SEARCHED_FROM;
  if (few && document.activeElement === search) step.places.list.focus({ preventScroll: true });
  search!.parentElement!.hidden = few;
  step.places.render(search!.value);
  const failed = waiting ? null : step.retry?.() ?? null;
  const again = dialog!.querySelector<HTMLButtonElement>("[data-places-retry]")!;
  again.hidden = !failed;
  again.textContent = failed?.textContent?.trim() ?? "";
  again.onclick = () => failed?.click();
}

/** Asks for `step`'s place: in the open sheet, or opens it. */
export function showPlaceStep(step: PlaceStep): void {
  // The keyboard stays up from one step to the next only where the buyer was typing.
  const typing = search !== null && document.activeElement === search;
  const open = dialog !== null && dialog.isConnected && sheetIsOpen(dialog);
  if (current && current !== step) current.onClose();
  current = step;

  if (!dialog?.isConnected) {
    dialog = part("dialog", "sheet places");
    dialog.dataset.side = "page";
    dialog.id = "places";
  }
  // Beside the form, never in it. A browser closes every popover a modal does not stand in: the account's address
  // form is one, with what the buyer has typed.
  const host = step.field.closest("[popover]") ?? document.body;
  if (dialog.parentElement !== host) host.append(dialog);

  const head = part("div", "sheet-head");
  const { before } = step;
  if (before) {
    const back = part("button", "button-icon");
    back.type = "button";
    back.setAttribute("aria-label", `${before.step.title}: ${before.name}`);
    back.innerHTML = ICON('<path d="m15 18-6-6 6-6"/>').replace("<svg", "<svg data-dir-icon");
    back.addEventListener("click", () => showPlaceStep(before.step));
    head.append(back);
  }
  const words = part("div", "places-title");
  const title = part("h2", "");
  title.id = "places-title";
  title.textContent = step.title;
  words.append(title);
  if (before) {
    const where = part("p", "");
    where.textContent = before.name;
    words.append(where);
  }
  const close = part("button", "button-icon");
  close.type = "button";
  close.dataset.sheetClose = "";
  close.setAttribute("aria-label", step.copy.closeText);
  close.innerHTML = ICON('<path d="M18 6 6 18M6 6l12 12"/>');
  head.append(words, close);

  search = part("input", "field");
  search.type = "search";
  search.name = "q";
  search.autocomplete = "off";
  search.spellcheck = false;
  search.enterKeyHint = "done";
  search.placeholder = step.copy.searchText ?? "";
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-expanded", "true");
  search.setAttribute("aria-autocomplete", "list");
  search.setAttribute("aria-controls", step.places.list.id);
  search.setAttribute("aria-label", step.copy.searchText ?? step.title);
  const own = search;
  onTextEdit(own, () => { if (own === search) step.places.render(own.value); }, undefined, { live: true });
  const box = part("div", "places-search");
  box.append(own);

  const middle = part("div", "sheet-middle");
  // The second half of the press that led to this step falls where a place stands now, and chooses none.
  const came = openedNow();
  middle.addEventListener("click", (event) => { if (isSecondPress(came, event, false)) event.stopPropagation(); }, true);
  const again = part("button", "link places-retry");
  again.type = "button";
  again.dataset.placesRetry = "";
  step.places.list.setAttribute("aria-labelledby", title.id);
  step.places.list.tabIndex = 0;
  middle.append(step.places.list, step.places.note, again);

  dialog.setAttribute("aria-labelledby", title.id);
  dialog.replaceChildren(head, box, middle);
  dialog.onkeydown = (event) => {
    if (event.target instanceof HTMLButtonElement) return;
    if (!step.places.key(event) && event.key.length === 1 && !event.ctrlKey && !event.metaKey && event.target !== own && !own.parentElement!.hidden) own.focus();
  };

  if (!open) {
    openSheet(dialog, {
      focus: matchMedia("(pointer: fine)").matches ? own : step.places.list,
      onClose: () => {
        const last = current;
        current = null;
        last?.onClose();
        last?.field.focus({ preventScroll: true });
      },
    });
  }
  refreshPlaceSheet(step);
  if (open) (typing && !own.parentElement!.hidden ? own : step.places.list).focus({ preventScroll: true });
  middle.scrollTop = 0;
  step.places.list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "center" });
}

/** The place is chosen: the sheet goes, unless the next step has taken it. */
export function leavePlaceStep(step: PlaceStep): void {
  if (placeSheetShows(step)) closeSheet(dialog!);
}
