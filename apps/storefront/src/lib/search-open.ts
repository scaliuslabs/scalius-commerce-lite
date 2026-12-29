/**
 * Opens the search over the page (components/search/SearchSheet.astro), at once and with its field ready to take
 * letters: the sheet is in the page already. What it answers with (search-answers.ts) loads behind it and reads the
 * field when it comes, so nothing typed meanwhile is lost.
 */
import { loadLazyScript } from "@/scripts/lazy-script";
import { openSheet, sheetIsOpen } from "./sheet";
import { pagePath } from "./presence-url";

const dialogOf = () => document.getElementById("site-search") as HTMLDialogElement | null;

/** Lays the panel over the field it was opened from; from a lens it stands under the top edge. */
function place(dialog: HTMLDialogElement, field: Element | null): void {
  const box = field?.getBoundingClientRect();
  const style = dialog.style;
  for (const name of ["--srch-top", "--srch-left", "--srch-wide"]) style.removeProperty(name);
  if (!box || box.width < 240) return;
  const wide = Math.max(560, box.width);
  style.setProperty("--srch-top", `${Math.max(4, Math.round(box.top - 2))}px`);
  style.setProperty("--srch-left", `${Math.round(Math.min(Math.max(8, box.left), innerWidth - wide - 8))}px`);
  style.setProperty("--srch-wide", `${Math.round(wide)}px`);
}

/** `typed`: what stands in the field it was opened from. */
export function openSearch(typed?: string, from: Element | null = null): void {
  const dialog = dialogOf();
  if (!dialog) return location.assign(pagePath("/search"));
  const input = dialog.querySelector<HTMLInputElement>("input[name='q']")!;
  if (typed !== undefined) input.value = typed;
  if (!sheetIsOpen(dialog)) {
    place(dialog, from);
    openSheet(dialog, { focus: input });
    document.dispatchEvent(new CustomEvent("open-search"));
  }
  input.setSelectionRange(input.value.length, input.value.length);
  // Without its answers the sheet is still a form that searches.
  void loadLazyScript(() => import("./search-answers")).then(({ startSearchAnswers }) => startSearchAnswers(dialog), () => undefined);
}
