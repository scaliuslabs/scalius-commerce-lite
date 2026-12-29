/** Opens the fold a field lies in (FoldField.astro): an answer the buyer gave, or one that is wrong, is never hidden. */
export function openFoldOf(field: Element | null | undefined): void {
  const fold = field?.closest<HTMLDetailsElement>("details[data-fold-field]");
  if (fold && !fold.open) fold.open = true;
}
