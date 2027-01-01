/**
 * Turns a server-rendered location `<select>` into a field that opens its
 * places (place-list.ts) to search or to scroll. The select stays in the
 * form, hidden, as the value that is submitted. On a computer the list hangs
 * under the field, the WAI-ARIA editable combobox: typing filters it, arrow
 * keys and Enter choose, Escape closes. On a phone the field opens the place
 * sheet (place-sheet.ts). Choosing fires `change` on the select.
 */
import { isSecondPress, openedNow, type Opening } from "../double-press";
import { placeDisplayName } from "@scalius/shared/place-name";
import { onTextEdit } from "@/lib/text-edits";
import { loadLazyScript } from "@/scripts/lazy-script";
import { placeIsBusy, placeList, placesOf, type Elsewhere, type PlaceChoice, type PlaceCopy } from "./place-list";
import type { PlaceStep } from "./place-sheet";

export interface LocationCombobox {
  /** Re-reads the select's options, value, disabled and busy state. */
  sync(): void;
  focus(): void;
  /** The field before this one has its answer: this one is next, in the open sheet or on the page. */
  next(): void;
}

export interface LocationComboboxOptions {
  signal?: AbortSignal;
  /** Asked for a typed name no option has (an area typed as a thana). */
  elsewhere?: Elsewhere;
  /** The buyer chose a place here (never the browser, nor a saved address). */
  onChosen?: () => void;
  /** The select this one's places depend on: the sheet leads back to it. */
  parent?: HTMLSelectElement | null;
  /** The page's "try again" of this level while it shows. */
  retry?: () => HTMLElement | null;
}

const PHONE_QUERY = "(max-width: 639px)";
let comboboxCount = 0;

const steps = new WeakMap<HTMLSelectElement, PlaceStep>();
let sheet: typeof import("./place-sheet") | null = null;
const loadSheet = () => loadLazyScript(() => import("./place-sheet")).then((module) => (sheet = module));

export function enhanceLocationCombobox(select: HTMLSelectElement, copy: PlaceCopy, options: LocationComboboxOptions = {}): LocationCombobox {
  const { signal, elsewhere, onChosen, parent, retry } = options;
  const doc = select.ownerDocument;
  const id = select.id || `location-combobox-${++comboboxCount}`;
  const listId = `${id}-list`;
  const label = select.id ? doc.querySelector<HTMLLabelElement>(`label[for="${select.id}"]`) : null;
  if (label && !label.id) label.id = `${id}-label`;
  const phone = doc.defaultView?.matchMedia?.(PHONE_QUERY);
  const isPhone = () => phone?.matches === true;

  // The visible field takes over the select's id, so its label, error
  // messages and validation focus land on it.
  const input = doc.createElement("input");
  input.type = "text";
  input.id = id;
  select.id = `${id}-native`;
  input.className = "places-field";
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", listId);
  input.setAttribute("autocomplete", select.getAttribute("autocomplete") || "off");
  input.spellcheck = false;
  for (const name of ["aria-describedby", "aria-required", "aria-invalid"]) {
    const value = select.getAttribute(name);
    if (value !== null) input.setAttribute(name, value);
  }
  // The hidden select cannot take the browser's required prompt; the page validates.
  if (select.required) {
    input.setAttribute("aria-required", "true");
    select.required = false;
  }

  const chevron = doc.createElement("span");
  chevron.setAttribute("aria-hidden", "true");
  chevron.className = "places-chevron";
  chevron.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

  // A computer's list, under the field. It floats over the form, so it keeps the store's own look whatever the theme
  // gives the form (`data-part="floating"`).
  const popup = doc.createElement("div");
  popup.hidden = true;
  popup.className = "places-drop";
  popup.dataset.part = "floating";

  // The field's box (its label inside it) takes the visible field in the select's place; the list hangs under the box.
  const box = select.closest<HTMLElement>("[data-field]") ?? select;
  const wrapper = doc.createElement("div");
  wrapper.className = "relative";
  wrapper.dataset.invalidAnchor = "";
  // The field a failed post asked the buyer to fix keeps the focus.
  const hadFocus = doc.activeElement === select || select.autofocus;
  select.autofocus = false;
  box.before(wrapper);
  if (box === select) wrapper.append(input, chevron, select);
  else {
    select.before(input, chevron);
    wrapper.append(box);
  }
  wrapper.append(popup);
  select.hidden = true;
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");

  let open = false;
  const selectedName = () => (select.value ? placeDisplayName(select.options[select.selectedIndex]?.text ?? "") : "");
  const inSheet = () => sheet?.placeSheetShows(step) === true;

  const choose = (choice: PlaceChoice) => {
    const changed = choice.id !== select.value;
    if (!choice.choose) {
      select.value = choice.id;
      input.value = selectedName();
    }
    closeList();
    if (choice.choose) choice.choose();
    else if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
    // The next field may take the sheet over; else it has done its work.
    onChosen?.();
    sheet?.leavePlaceStep(step);
  };

  const places = placeList({ select, id: listId, copy, elsewhere, isOpen: () => open || inSheet(), onChoose: choose });
  if (label) places.list.setAttribute("aria-labelledby", label.id);
  popup.append(places.list, places.note);

  const step: PlaceStep = {
    select,
    field: input,
    title: label?.firstChild?.textContent?.trim() ?? "",
    places,
    copy,
    retry,
    onClose: () => {
      input.setAttribute("aria-expanded", "false");
      popup.append(places.list, places.note);
    },
  };
  steps.set(select, step);

  const showSheet = async () => {
    // A connection that cannot bring the sheet never keeps a buyer from an address: the phone's own list stands in.
    const module = sheet ?? await loadSheet().catch(() => null);
    if (!module) return plainSelect();
    if (!isPhone() || input.disabled) return;
    const before = parent ? steps.get(parent) : undefined;
    step.before = before && parent!.value ? { step: before, name: placeDisplayName(parent!.options[parent!.selectedIndex]?.text ?? "") } : null;
    module.showPlaceStep(step);
    input.setAttribute("aria-expanded", "true");
  };

  const plainSelect = () => {
    if (!select.hidden) return;
    [input.id, select.id] = [select.id, input.id];
    input.hidden = chevron.hidden = true;
    select.hidden = false;
    select.removeAttribute("aria-hidden");
    select.tabIndex = 0;
    select.focus();
  };

  let opened: Opening = { at: 0, place: null };
  const openList = () => {
    if (open || input.disabled) return;
    if (isPhone()) return void showSheet();
    open = true;
    popup.hidden = false;
    opened = openedNow();
    input.setAttribute("aria-expanded", "true");
    places.render("");
  };

  function closeList() {
    if (!open) return;
    open = false;
    popup.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    input.value = selectedName();
  }

  const onType = () => {
    // Letters an input method finishes after a place was pressed: the name stands, nothing is searched.
    if (!open && input.value === selectedName()) return;
    openList();
    if (open) places.render(input.value);
  };

  const listen = { signal };
  input.addEventListener("click", (event) => {
    if (!open) openList();
    else if (!isSecondPress(opened, event, true)) closeList();
  }, listen);
  // Typing over the chosen name searches afresh instead of adding to it.
  // An input method starts its word on compositionstart: clearing the field
  // mid-composition would cancel the word.
  const clearChosenName = (event: Event) => {
    if ((event as InputEvent).isComposing) return;
    if (select.value && input.value === selectedName()) input.value = "";
  };
  input.addEventListener("beforeinput", clearChosenName, listen);
  input.addEventListener("compositionstart", clearChosenName, listen);
  onTextEdit(input, onType, listen, { live: true });
  input.addEventListener("keydown", (event) => {
    if (["ArrowDown", "ArrowUp", "Enter"].includes(event.key) && !open) {
      // Enter opens it; it never submits the checkout from this field.
      event.preventDefault();
      openList();
    } else if (open && places.key(event)) return;
    else if (event.key === "Escape" && open) {
      event.preventDefault();
      closeList();
    } else if (event.key === "Tab") closeList();
  }, listen);
  // A browser autofill types the name: take it when it names one place.
  input.addEventListener("change", () => {
    if (open) return;
    const typed = input.value.trim().toLocaleLowerCase();
    const match = placesOf(select).filter(({ name }) => [name.trim(), placeDisplayName(name)].some((each) => each.toLocaleLowerCase() === typed));
    if (match.length !== 1) input.value = selectedName();
    else if (match[0]!.id !== select.value) {
      select.value = match[0]!.id;
      input.value = placeDisplayName(match[0]!.name);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, listen);
  wrapper.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (open && !(next && wrapper.contains(next))) closeList();
  }, listen);
  // The sheet is there before the finger has left the glass.
  input.addEventListener("pointerdown", () => { if (isPhone() && !sheet) void loadSheet().catch(() => undefined); }, listen);
  // A phone turned to landscape (or a resized window) swaps sheet and dropdown.
  phone?.addEventListener?.("change", () => {
    closeList();
    sheet?.leavePlaceStep(step);
    sync();
  }, listen);
  signal?.addEventListener("abort", () => sheet?.leavePlaceStep(step));

  const sync = () => {
    const busy = placeIsBusy(select);
    input.disabled = select.disabled && !busy;
    input.readOnly = isPhone();
    input.inputMode = isPhone() ? "none" : "text";
    input.setAttribute("aria-haspopup", isPhone() ? "dialog" : "listbox");
    const asks = select.options[0] && !select.options[0].value ? select.options[0].text : "";
    // In a box with its label inside, the label asks; the words stand there only while the list is on its way.
    input.placeholder = box === select || busy ? asks : "";
    if (busy) input.setAttribute("aria-busy", "true");
    else input.removeAttribute("aria-busy");
    if (input.disabled) closeList();
    if (open) places.render(input.value);
    else input.value = selectedName();
    if (inSheet()) {
      sheet!.refreshPlaceSheet(step);
      // A city without a thana to choose asks for none: known once the change is through (a level read again is off, then busy).
      queueMicrotask(() => { if (input.disabled && !placeIsBusy(select) && !retry?.()) sheet!.leavePlaceStep(step); });
    }
  };
  sync();
  if (hadFocus) input.focus();

  return {
    sync,
    focus: () => input.focus(),
    next: () => {
      if (isPhone()) void showSheet();
      else input.focus();
    },
  };
}
