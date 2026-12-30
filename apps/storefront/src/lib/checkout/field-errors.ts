/**
 * Inline validation of a form that takes an order: every problem is shown
 * under its own field at once (with `aria-invalid` and `aria-describedby`),
 * a field is checked when the buyer leaves it with something typed, and each
 * message clears as soon as that field is fixed. Untouched fields are never
 * marked invalid.
 */
import { whenPressEnds } from "../press-end";
import { onTextEdit } from "@/lib/text-edits";
import { openFoldOf } from "./fold-field";

export interface CheckoutField {
  /** Element that receives focus and `aria-invalid`. */
  control: HTMLElement;
  /** Element the message is written into. */
  error: HTMLElement;
  /** The buyer-facing problem, or "" when the value is acceptable. */
  check(): string;
}

export function setFieldError(field: Pick<CheckoutField, "control" | "error">, message: string): void {
  if (!message) field.control.removeAttribute("aria-invalid");
  // A line that two fields share (city and thana) stays while the other still needs it.
  if (!message && document.querySelector(`[aria-invalid="true"][aria-describedby~="${CSS.escape(field.error.id)}"]`)) return;
  field.error.textContent = message;
  field.error.classList.toggle("hidden", !message);
  if (message) {
    // What is wrong is never behind a link.
    openFoldOf(field.control);
    field.control.setAttribute("aria-invalid", "true");
    const described = new Set((field.control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
    described.add(field.error.id);
    field.control.setAttribute("aria-describedby", [...described].join(" "));
  }
}

/**
 * Wires blur and correction handling. Returns `validateAll`, which marks every
 * invalid field and returns the first invalid control (or null).
 */
export function enhanceCheckoutFields(
  fields: CheckoutField[],
  signal?: AbortSignal,
): {
  validateAll(): HTMLElement | null;
  /** Checks typed fields that arrived without a blur (a restored draft), leaving empty ones quiet. */
  checkFilled(): void;
  /** Checks again only the fields already marked (e.g. the delivery options were read again). */
  recheckMarked(): void;
} {
  for (const field of fields) {
    const listenTo = field.control.matches("fieldset")
      ? field.control
      : field.control.closest("[data-location-fields]") ?? field.control;
    // Leaving a field with something typed checks it; an empty untouched field stays quiet.
    field.control.addEventListener("blur", () => {
      const current = field.control as HTMLInputElement;
      if ("value" in current && current.value.trim()) whenPressEnds(() => setFieldError(field, field.check()));
    }, { signal });
    // Once flagged, a field clears the moment it is fixed.
    const recheck = () => {
      if (field.control.getAttribute("aria-invalid") === "true") setFieldError(field, field.check());
    };
    onTextEdit(listenTo, recheck, { signal });
    listenTo.addEventListener("change", recheck, { signal });
  }
  return {
    checkFilled() {
      for (const field of fields) {
        const control = field.control;
        // Not the one being typed in: leaving it checks it.
        const typed = (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) && control !== document.activeElement && control.value.trim();
        if (typed) setFieldError(field, field.check());
      }
    },
    recheckMarked() {
      for (const field of fields) {
        if (field.control.getAttribute("aria-invalid") === "true") setFieldError(field, field.check());
      }
    },
    validateAll() {
      let first: HTMLElement | null = null;
      for (const field of fields) {
        const message = field.check();
        setFieldError(field, message);
        if (message && !first) first = field.control;
      }
      return first;
    },
  };
}
