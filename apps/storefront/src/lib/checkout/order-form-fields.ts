/**
 * What is missing in the landing order form: in the store's words, under each
 * field, all of it at once, the first one ready to be filled in. Without a
 * script the browser says it, in its own words and one at a time.
 */
import { enhanceCheckoutFields, type CheckoutField } from "./field-errors";

export function enhanceOrderFields(form: HTMLFormElement): void {
  const posted = (name: string) => String(new FormData(form).get(name) ?? "");
  const errorOf = (id: string | undefined) => (id ? form.querySelector<HTMLElement>(`#${CSS.escape(id)}`) : null);
  const fields = [...form.querySelectorAll<HTMLElement>("[data-missing], [data-order-place]")].flatMap((element): CheckoutField[] => {
    const { missing = "", wrong = "", missingAt, zoneMissing = "" } = element.dataset;
    const error = errorOf(missingAt);
    if (!error) return [];
    if (element.hasAttribute("data-order-place")) {
      // The city and thana share one line; the thana is asked for once there is a city, and never of the city.
      return (["city", "zone"] as const).flatMap((level) => {
        const control = element.querySelector<HTMLElement>(`[id$="-${level}"]`);
        return control ? [{ control, error, check: () => (!posted("city") ? missing : level === "city" || posted("zone") ? "" : zoneMissing) }] : [];
      });
    }
    if (element instanceof HTMLFieldSetElement) {
      // The list of combinations stands aside where each option has its own group.
      const aside = () => element.hasAttribute("data-order-options") && form.dataset.optionsReady !== undefined && form.querySelector("[data-order-axes]") !== null;
      return [{ control: element, error, check: () => (aside() || element.querySelector("input:checked") ? "" : missing) }];
    }
    const control = element as HTMLInputElement | HTMLTextAreaElement;
    return [{ control, error, check: () => (!control.value.trim() ? (control.required ? missing : "") : control.validity.typeMismatch ? wrong : "") }];
  });
  if (fields.length === 0) return;
  const { validateAll } = enhanceCheckoutFields(fields);
  form.noValidate = true;
  form.addEventListener("submit", (event) => {
    if ((event.submitter as HTMLButtonElement | null)?.formNoValidate) return;
    const first = validateAll();
    if (!first) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    (first instanceof HTMLFieldSetElement ? first.querySelector<HTMLElement>("input:not(:disabled)") : first)?.focus();
  });
}
