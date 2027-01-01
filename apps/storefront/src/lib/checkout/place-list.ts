/**
 * The places of one location `<select>` as a list to search and press: what
 * the dropdown on a computer (location-combobox.ts) and the sheet on a phone
 * (place-sheet.ts) both show. The options are the select's own; a typed name
 * filters them (Bangla or English, best match first).
 */
import { placeDisplayName } from "@scalius/shared/place-name";

export interface PlaceCopy {
  /** "No match for {query}". */
  noMatchText: string;
  closeText: string;
  /** Said while a level or `elsewhere` is on its way. */
  loadingText?: string;
  /** The search box's own word. */
  searchText?: string;
}

/** A place that is not an option of this select, with what choosing it does. */
export interface ElsewhereChoice {
  id: string;
  name: string;
  choose(): void;
}
export type Elsewhere = (query: string) => Promise<ElsewhereChoice[]>;
export type PlaceChoice = Pick<ElsewhereChoice, "id" | "name"> & Partial<ElsewhereChoice>;

export interface PlaceList {
  list: HTMLUListElement;
  /** "No match", or that the places are on their way. */
  note: HTMLParagraphElement;
  render(query: string): void;
  /** Arrows, Enter: true when the key was the list's. */
  key(event: KeyboardEvent): boolean;
}

type Places = <T extends { name: string }>(places: readonly T[], query: string) => T[];

/** The place search (Bangla typing, older spellings), loaded with the first list that opens, never with the page. */
let matcher: Places | null = null;
let coming: Promise<void> | null = null;
const loadMatcher = () => (coming ??= import("@scalius/shared/place-search").then(({ rankPlaces }) => { matcher = rankPlaces; }, () => { matcher = byLetters; }));

/** Until it is here, or where it can't load: the names that hold the letters as typed, those that start with them first. */
const byLetters: Places = (places, query) => {
  const wanted = query.trim().toLocaleLowerCase();
  const at = (place: { name: string }) => place.name.toLocaleLowerCase().indexOf(wanted);
  return places.filter((place) => at(place) >= 0).sort((left, right) => Number(at(left) > 0) - Number(at(right) > 0));
};

export const placesOf = (select: HTMLSelectElement): PlaceChoice[] => Array.from(select.options)
  .filter((option) => option.value && !option.disabled)
  .map((option) => ({ id: option.value, name: option.text }));

export const placeIsBusy = (select: HTMLSelectElement) => select.getAttribute("aria-busy") === "true";

export function placeList({ select, id, copy, elsewhere, isOpen, onChoose }: {
  select: HTMLSelectElement;
  id: string;
  copy: PlaceCopy;
  elsewhere?: Elsewhere;
  isOpen: () => boolean;
  onChoose: (choice: PlaceChoice) => void;
}): PlaceList {
  const doc = select.ownerDocument;
  const list = doc.createElement("ul");
  list.id = id;
  list.className = "places-list";
  list.setAttribute("role", "listbox");
  const note = doc.createElement("p");
  note.className = "places-note";
  note.setAttribute("role", "status");
  note.hidden = true;

  let shown: PlaceChoice[] = [];
  let active = -1;
  /** What the list was last asked for: asked again once the matcher is here. */
  let asked = "";
  /** The last name looked for elsewhere, and what was found once it answered. */
  let sought: { query: string; found?: ElsewhereChoice[] } | undefined;

  const mark = (index: number) => {
    active = shown.length ? Math.max(-1, Math.min(index, shown.length - 1)) : -1;
    Array.from(list.children).forEach((item, at) => item.toggleAttribute("data-active", at === active));
    if (active >= 0) list.children[active]?.scrollIntoView?.({ block: "nearest" });
    // Told to whatever has the focus: the box that searches it, or the list itself.
    for (const holder of [list, ...doc.querySelectorAll(`[aria-controls="${id}"]`)]) {
      if (active >= 0) holder.setAttribute("aria-activedescendant", `${id}-${active}`);
      else holder.removeAttribute("aria-activedescendant");
    }
  };

  const render = (query: string) => {
    asked = query;
    if (!matcher) void loadMatcher().then(() => { if (isOpen() && asked) render(asked); });
    const wanted = query.trim();
    shown = wanted ? (matcher ?? byLetters)(placesOf(select), query) : placesOf(select);
    // Nothing found by its letters alone says nothing yet: the matcher reads Bangla and older spellings.
    if (!elsewhere || !matcher || shown.length > 0 || wanted.length < 3) sought = undefined;
    else if (sought?.query !== query) {
      const search: NonNullable<typeof sought> = sought = { query };
      void elsewhere(query).catch(() => []).then((found) => {
        search.found = found;
        if (sought === search && isOpen()) render(query);
      });
    }
    if (sought?.found) shown = sought.found;
    list.replaceChildren(...shown.map((choice, index) => {
      const item = doc.createElement("li");
      item.id = `${id}-${index}`;
      item.dataset.value = choice.id;
      item.textContent = placeDisplayName(choice.name);
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(choice.id === select.value));
      return item;
    }));
    const busy = placeIsBusy(select);
    // Still looking (elsewhere, or the matcher is on its way): never "no match" before it was asked.
    const seeking = (sought && !sought.found) || (shown.length === 0 && !!wanted && !matcher);
    note.textContent = busy || seeking
      ? copy.loadingText || (select.options[0]?.text ?? "")
      : shown.length === 0 && wanted
        ? copy.noMatchText.replace("{query}", wanted)
        : "";
    note.hidden = !note.textContent;
    mark(wanted ? 0 : shown.findIndex((choice) => choice.id === select.value));
  };

  // Keep the focus where it is while an option is pressed, then choose it. The mouse's press, not the finger's:
  // WebKit sends no click for a tap whose pointerdown was cancelled.
  list.addEventListener("mousedown", (event) => event.preventDefault());
  list.addEventListener("click", (event) => {
    const item = (event.target as Element | null)?.closest<HTMLElement>("[role=option]");
    const choice = item && shown.find((each) => each.id === item.dataset.value);
    if (choice) onChoose(choice);
  });

  return {
    list,
    note,
    render,
    key(event) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (!step && event.key !== "Enter") return false;
      // Enter chooses; it never submits the checkout from here. While a word is composed the key belongs to it.
      event.preventDefault();
      if (event.isComposing) return true;
      if (step) mark(active < 0 ? 0 : Math.max(0, active + step));
      else if (shown[active]) onChoose(shown[active]);
      return true;
    },
  };
}
