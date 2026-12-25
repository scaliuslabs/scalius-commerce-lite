/**
 * What is wrong with a field, said under it in the page's words, in place of
 * the browser's pop-up (which speaks the phone's language). A required field
 * carries its sentence (`data-invalid-text`); one without keeps the browser's.
 * The browser still does the checking, so a form without JavaScript is refused
 * just the same.
 */
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const bound = new WeakSet<Document>();
let focusing = false;

/** Where the sentence goes: under the field, the group its choice belongs to, or the picker drawn around it. */
function anchorOf(control: Element): Element {
  return control.closest("[data-invalid-anchor]") ?? (control instanceof HTMLInputElement && control.type === "radio" ? control.closest("fieldset") : null) ?? control;
}

function slotOf(control: Element): HTMLElement | null {
  const next = anchorOf(control).nextElementSibling;
  return next instanceof HTMLElement && next.hasAttribute("data-invalid-note") ? next : null;
}

const described = (control: Element) => (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);

/** Says `text` under the control until the buyer changes it; the first of several takes the focus. */
export function sayInvalid(control: Control, text: string): void {
  const page = control.ownerDocument;
  let slot = slotOf(control);
  if (!slot) {
    slot = page.createElement("p");
    slot.dataset.invalidNote = "";
    slot.id = `${control.id || control.name}-invalid`;
    slot.className = "order-last mt-1 w-full text-sm text-destructive";
    slot.setAttribute("role", "alert");
    anchorOf(control).after(slot);
  }
  slot.textContent = text;
  control.setAttribute("aria-invalid", "true");
  control.setAttribute("aria-describedby", [...new Set([...described(control), slot.id])].join(" "));
  if (focusing) return;
  focusing = true;
  setTimeout(() => { focusing = false; control.focus(); }, 0);
}

function clear(control: Element): void {
  const slot = slotOf(control);
  if (!slot) return;
  const anchor = anchorOf(control);
  for (const each of anchor === control ? [control] : anchor.querySelectorAll("[aria-invalid]")) {
    each.removeAttribute("aria-invalid");
    const rest = described(each).filter((id) => id !== slot.id);
    if (rest.length > 0) each.setAttribute("aria-describedby", rest.join(" "));
    else each.removeAttribute("aria-describedby");
  }
  slot.remove();
}

export function sayInvalidInPageWords(root: Document = document): void {
  if (bound.has(root)) return;
  bound.add(root);
  // `invalid` does not bubble, and fires for a submit and for reportValidity() alike.
  root.addEventListener("invalid", (event) => {
    const control = event.target as Control;
    const text = control.validity.valueMissing ? control.dataset.invalidText : undefined;
    if (!text) return;
    event.preventDefault();
    sayInvalid(control, text);
  }, true);
  for (const type of ["input", "change"]) {
    root.addEventListener(type, (event) => { if (event.target instanceof Element) clear(event.target); });
  }
}
