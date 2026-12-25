// Apart from list-search.ts, so that the menu (the shell every page loads) carries only this.

export const LIST_SEARCH_PREFIX = "admin.listSearch.";
/** What the terms' own module does once they are gone (`list-search.ts`). */
export const onClear: Array<() => void> = [];

/** Every list opens whole again. */
export function clearListSearches(): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(LIST_SEARCH_PREFIX)) sessionStorage.removeItem(key);
  } catch {
    // Storage blocked: the terms live in memory only.
  }
  for (const clear of onClear) clear();
}
