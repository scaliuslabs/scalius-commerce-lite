/**
 * Puts a text on the clipboard, or rejects: then say so, for the person looks
 * at a clipboard that still holds something else. A page without https (a shop
 * tried on the local network) has no `navigator.clipboard`, and a browser may
 * refuse it; the older way, a selected field, still works there.
 */
export async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    return;
  } catch {
    const field = document.createElement("textarea");
    field.value = value;
    field.readOnly = true;
    field.style.cssText = "position:fixed;inset:0;opacity:0";
    const before = document.activeElement as HTMLElement | null;
    // Inside an open window, or its focus trap takes the selection away.
    (before?.closest("[role=dialog],[role=alertdialog]") ?? document.body).append(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    before?.focus();
    if (!copied) throw new Error("The browser refused the clipboard");
  }
}
