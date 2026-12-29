/** Opens what a field is folded in (FoldField.astro, or a place folded to its one line): an answer the buyer gave, or one that is wrong, is never hidden. */
export function openFoldOf(field: Element | null | undefined): void {
  const fold = field?.closest<HTMLDetailsElement>("details[data-fold-field]");
  if (fold && !fold.open) fold.open = true;
  // Its line's own "change" unfolds it, the same way for both.
  field?.closest<HTMLElement>("[data-folded]")?.previousElementSibling?.querySelector<HTMLButtonElement>("button")?.click();
}
