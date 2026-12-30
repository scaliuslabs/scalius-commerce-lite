/**
 * Turns a server-rendered location `<select>` into a search-or-scroll
 * combobox (the WAI-ARIA editable combobox with a list popup). The select
 * stays in the form, hidden, as the value that is submitted; its options are
 * the list. Tap or click opens the list, typing filters it (Bangla or
 * English, best match first), arrow keys and Enter choose, Escape closes.
 * On a phone the list opens as a full-height sheet with the search box on
 * top. Choosing closes the list and fires `change` on the select.
 */
import { placeDisplayName } from "@scalius/shared/place-name";
import { onTextEdit } from "@/lib/text-edits";

export interface LocationComboboxCopy {
  /** "No match for {query}". */
  noMatchText: string;
  closeText: string;
  /** Said while `elsewhere` looks. */
  loadingText?: string;
}

/** A place that is not an option of this select, with what choosing it does. */
export interface ElsewhereChoice {
  id: string;
  name: string;
  choose(): void;
}

export interface LocationCombobox {
  /** Re-reads the select's options, value, disabled and busy state. */
  sync(): void;
  focus(): void;
}

type Choice = Pick<ElsewhereChoice, "id" | "name"> & Partial<ElsewhereChoice>;

const PHONE_QUERY = "(max-width: 639px)";
let comboboxCount = 0;

type Places = <T extends { name: string }>(places: readonly T[], query: string) => T[];

/** The place search (Bangla typing, older spellings), loaded with the first list that opens, never with the page. */
let matcher: Places | null = null;
const loadMatcher = () => import("@scalius/shared/place-search").then(({ rankPlaces }) => { matcher = rankPlaces; }, () => { matcher = byLetters; });

/** Until it is here, or where it can't load: the names that hold the letters as typed, those that start with them first. */
const byLetters: Places = (places, query) => {
  const wanted = query.trim().toLocaleLowerCase();
  const at = (place: { name: string }) => place.name.toLocaleLowerCase().indexOf(wanted);
  return places.filter((place) => at(place) >= 0).sort((left, right) => Number(at(left) > 0) - Number(at(right) > 0));
};

export function enhanceLocationCombobox(
  select: HTMLSelectElement,
  copy: LocationComboboxCopy,
  signal?: AbortSignal,
  /** Asked for a typed name no option has (an area typed as a thana). */
  elsewhere?: (query: string) => Promise<ElsewhereChoice[]>,
): LocationCombobox {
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
  input.className = "cursor-pointer pe-section text-ellipsis";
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
  chevron.className = "pointer-events-none me-field self-center justify-self-end text-muted-foreground";
  chevron.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

  // Below the field on a wide screen; a full-height sheet on a phone.
  const popup = doc.createElement("div");
  popup.hidden = true;
  popup.className = "fixed inset-0 z-[var(--scalius-z-overlay,70)] flex flex-col bg-background sm:absolute sm:inset-x-0 sm:bottom-auto sm:top-full sm:z-[var(--scalius-z-overlay,70)] sm:mt-tie sm:block sm:rounded-card sm:border sm:border-border sm:shadow-float";

  const sheetHead = doc.createElement("div");
  sheetHead.className = "flex items-center gap-pair border-b border-border p-field sm:hidden";
  const search = doc.createElement("input");
  search.type = "search";
  // The list has its own way out beside it: no second cross inside the field.
  search.className = "field min-w-0 flex-1 [&::-webkit-search-cancel-button]:hidden";
  search.autocomplete = "off";
  search.spellcheck = false;
  search.enterKeyHint = "search";
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-autocomplete", "list");
  search.setAttribute("aria-expanded", "true");
  search.setAttribute("aria-controls", listId);
  if (label) search.setAttribute("aria-labelledby", label.id);
  const close = doc.createElement("button");
  close.type = "button";
  close.className = "button-icon shrink-0";
  close.setAttribute("aria-label", copy.closeText);
  close.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  sheetHead.append(search, close);

  const list = doc.createElement("ul");
  list.id = listId;
  list.setAttribute("role", "listbox");
  if (label) list.setAttribute("aria-labelledby", label.id);
  list.className = "min-h-0 flex-1 overflow-y-auto overscroll-contain py-tie sm:max-h-72";
  const empty = doc.createElement("p");
  empty.className = "p-inside text-sm text-muted-foreground";
  empty.setAttribute("role", "status");
  empty.hidden = true;
  popup.append(sheetHead, list, empty);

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

  let shown: Choice[] = [];
  let active = -1;
  let open = false;

  const choices = (): Choice[] =>
    Array.from(select.options)
      .filter((option) => option.value && !option.disabled)
      .map((option) => ({ id: option.value, name: option.text }));
  const selectedName = () => (select.value ? select.options[select.selectedIndex]?.text ?? "" : "");
  const typing = () => (isPhone() ? search : input);

  const setActive = (index: number) => {
    active = shown.length ? Math.max(0, Math.min(index, shown.length - 1)) : -1;
    const items = list.children;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as HTMLElement;
      const on = i === active;
      item.classList.toggle("bg-muted", on);
      if (on) item.scrollIntoView?.({ block: "nearest" });
    }
    const current = active >= 0 ? `${listId}-${active}` : "";
    for (const field of [input, search]) {
      if (current) field.setAttribute("aria-activedescendant", current);
      else field.removeAttribute("aria-activedescendant");
    }
  };

  /** What the list was last asked for: asked again once the matcher is here. */
  let asked = "";

  /** The last name looked for elsewhere, and what was found once it answered. */
  let sought: { query: string; found?: ElsewhereChoice[] } | undefined;

  const render = (query: string) => {
    asked = query;
    shown = query.trim() ? (matcher ?? byLetters)(choices(), query) : choices();
    // Nothing found by its letters alone says nothing yet: the matcher reads Bangla and older spellings.
    if (!elsewhere || !matcher || shown.length > 0 || query.trim().length < 3) sought = undefined;
    else if (sought?.query !== query) {
      const search: NonNullable<typeof sought> = sought = { query };
      void elsewhere(query).catch(() => []).then((found) => {
        search.found = found;
        if (sought === search && open) render(query);
      });
    }
    if (sought?.found) shown = sought.found;
    list.replaceChildren(...shown.map((choice, index) => {
      const item = doc.createElement("li");
      item.id = `${listId}-${index}`;
      item.setAttribute("role", "option");
      const selected = choice.id === select.value;
      item.setAttribute("aria-selected", String(selected));
      item.dataset.value = choice.id;
      item.className = `flex min-h-control cursor-pointer items-center justify-between gap-field px-inside text-base text-foreground hover:bg-muted ${selected ? "font-semibold" : ""}`;
      item.textContent = placeDisplayName(choice.name);
      if (selected) {
        const check = doc.createElement("span");
        check.setAttribute("aria-hidden", "true");
        check.className = "text-foreground";
        check.textContent = "✓";
        item.append(check);
      }
      return item;
    }));
    const busy = select.getAttribute("aria-busy") === "true";
    // Still looking (elsewhere, or the matcher is on its way): never "no match" before it was asked.
    const seeking = (sought && !sought.found) || (shown.length === 0 && !!query.trim() && !matcher);
    empty.textContent = busy || seeking
      ? (seeking && copy.loadingText) || (select.options[0]?.text ?? "")
      : shown.length === 0
        ? copy.noMatchText.replace("{query}", query.trim())
        : "";
    empty.hidden = !empty.textContent;
    const selectedIndex = query ? -1 : shown.findIndex((choice) => choice.id === select.value);
    setActive(selectedIndex >= 0 ? selectedIndex : query ? 0 : -1);
  };

  const lockPage = (locked: boolean) => {
    doc.documentElement.style.overflow = locked ? "hidden" : "";
  };

  const openList = () => {
    if (open || input.disabled) return;
    open = true;
    popup.hidden = false;
    input.setAttribute("aria-expanded", "true");
    if (isPhone()) {
      lockPage(true);
      search.value = "";
      search.focus();
    }
    render("");
    if (!matcher) void loadMatcher().then(() => { if (open && asked) render(asked); });
  };

  const closeList = (refocus = true) => {
    if (!open) return;
    open = false;
    popup.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    input.value = selectedName();
    if (isPhone()) {
      lockPage(false);
      if (refocus) input.focus();
    }
  };

  const choose = (choice: Choice | undefined) => {
    if (!choice) return;
    if (choice.choose) {
      closeList();
      choice.choose();
      return;
    }
    const changed = choice.id !== select.value;
    select.value = choice.id;
    closeList();
    input.value = placeDisplayName(choice.name);
    if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const onType = (field: HTMLInputElement) => {
    if (!open) openList();
    render(field.value);
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openList();
        return;
      }
      setActive(active < 0 ? 0 : active + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter") {
      // Enter chooses; it never submits the checkout from this field.
      event.preventDefault();
      if (open) choose(shown[active]);
      else openList();
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      closeList();
    } else if (event.key === "Tab" && open) {
      closeList(false);
    }
  };

  const listen = { signal };
  input.addEventListener("click", () => (open ? closeList() : openList()), listen);
  // Typing over the chosen name searches afresh instead of adding to it.
  // An input method starts its word on compositionstart: clearing the field
  // mid-composition would cancel the word.
  const clearChosenName = (event: Event) => {
    if ((event as InputEvent).isComposing) return;
    if (select.value && input.value === selectedName()) input.value = "";
  };
  input.addEventListener("beforeinput", clearChosenName, listen);
  input.addEventListener("compositionstart", clearChosenName, listen);
  onTextEdit(input, () => onType(input), listen, { live: true });
  input.addEventListener("keydown", onKey, listen);
  // A browser autofill types the name: take it when it names one place.
  input.addEventListener("change", () => {
    if (open) return;
    const typed = input.value.trim().toLocaleLowerCase();
    const match = choices().filter((choice) => choice.name.trim().toLocaleLowerCase() === typed);
    if (match.length === 1) choose(match[0]);
    else input.value = selectedName();
  }, listen);
  onTextEdit(search, () => onType(search), listen, { live: true });
  search.addEventListener("keydown", onKey, listen);
  close.addEventListener("click", () => closeList(), listen);
  // Keep focus in the field while pressing an option, then choose it. The mouse's
  // press, not the finger's: WebKit sends no click for a tap whose pointerdown was cancelled.
  list.addEventListener("mousedown", (event) => event.preventDefault(), listen);
  list.addEventListener("click", (event) => {
    const item = (event.target as Element | null)?.closest<HTMLElement>("[role=option]");
    if (item) choose(shown.find((choice) => choice.id === item.dataset.value));
  }, listen);
  wrapper.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (open && !isPhone() && !(next && wrapper.contains(next))) closeList(false);
  }, listen);
  // A phone turned to landscape (or a resized window) swaps sheet and dropdown.
  phone?.addEventListener?.("change", () => {
    closeList(false);
    sync();
  }, listen);
  signal?.addEventListener("abort", () => lockPage(false));

  const sync = () => {
    const busy = select.getAttribute("aria-busy") === "true";
    input.disabled = select.disabled && !busy;
    input.readOnly = isPhone();
    input.inputMode = isPhone() ? "none" : "text";
    const asks = select.options[0] && !select.options[0].value ? select.options[0].text : "";
    // In a box with its label inside, the label asks; the words stand there only while the list is on its way.
    input.placeholder = box === select || busy ? asks : "";
    search.placeholder = asks;
    if (busy) input.setAttribute("aria-busy", "true");
    else input.removeAttribute("aria-busy");
    if (input.disabled) closeList(false);
    if (open) render(typing().value);
    else input.value = selectedName();
  };
  sync();
  if (hadFocus) input.focus();

  return {
    sync,
    focus: () => input.focus(),
  };
}
