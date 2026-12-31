import type { CustomizationDateField, LinePropertyInput } from "@scalius/shared/line-properties";
import type { ProductCustomizationField } from "@/lib/api/types";
import { BUYER_INPUT_FIELD_PREFIX, BUYER_INPUT_TIME_SUFFIX } from "../lib/buy-form";
import { loadBuyerUploads } from "@/lib/buyer-uploads/load";
import {
  buyerInputsSurchargeMinor,
  counterText,
  characterCount,
  customizationSchemaFromView,
  validateBuyerInputs,
  type BuyerInputCopy,
  type BuyerInputsValidation,
} from "../lib/buyer-inputs";
import { dateAnswerValue, dateInputBounds, dateInputProblem, openDateInputTimes } from "@scalius/shared/line-date-input";
import { dateProblemText } from "@/lib/date-input-copy";
import { storeClock } from "@/lib/store-time-zone";
import { onTextEdit } from "@/lib/text-edits";
import { dropQuickPress } from "@/lib/quick-press";

/**
 * The live side of the buyer-inputs form (`ProductBuyerInputs.astro`):
 * character counters, the surcharge for the live price, messages under the
 * fields, and the values for the cart line. Values stay in the page: they
 * are never logged, put in a URL or sent to analytics.
 */
export interface BuyerInputsController {
  form: HTMLFormElement;
  values(): LinePropertyInput[];
  surchargeMinor(): number;
  /** Shows a message under every field that needs one and focuses the first; `focus` false leaves the keyboard where it is. */
  validate(focus?: boolean): BuyerInputsValidation;
}

/** The counter shows from this share of the limit on. */
const COUNT_FROM = 0.8;

type FieldControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

function readJson<T>(root: ParentNode, id: string): T | null {
  const text = root.querySelector(`#${id}`)?.textContent;
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** `form`: the buy form with buyer inputs (ProductBuyerInputs.astro); its fields and their schema are inside it. */
export function initBuyerInputs(form: HTMLFormElement, onChange: () => void): BuyerInputsController | null {
  const fields = readJson<ProductCustomizationField[]>(form, "product-customization-data");
  const copy = readJson<BuyerInputCopy>(form, "product-customization-copy");
  const schema = customizationSchemaFromView({ fields: Array.isArray(fields) ? fields : [] });
  if (!schema || !copy) return null;
  // Our own messages replace the browser's bubbles once the script runs.
  form.noValidate = true;

  const control = (key: string) =>
    form.elements.namedItem(`${BUYER_INPUT_FIELD_PREFIX}${key}`) as FieldControl | null;
  /** The time beside a date input's day, when the store offers times. */
  const timeControl = (key: string) =>
    form.elements.namedItem(`${BUYER_INPUT_FIELD_PREFIX}${key}${BUYER_INPUT_TIME_SUFFIX}`) as HTMLSelectElement | null;
  const container = (key: string) =>
    form.querySelector<HTMLElement>(`[data-buyer-input="${CSS.escape(key)}"]`);

  const valueOf = (key: string): string => {
    const element = control(key);
    if (!element) return "";
    if (element instanceof HTMLInputElement && element.type === "checkbox") {
      return element.checked ? "true" : "";
    }
    const time = timeControl(key);
    return time ? dateAnswerValue(element.value, time.value) : element.value;
  };

  // An app's input for other SKUs (a disabled fieldset, product-controller.ts) is not this line's.
  const applies = (key: string) => !container(key)?.closest("fieldset")?.disabled;
  const current = () => ({ ...schema, fields: schema.fields.filter((field) => applies(field.key)) });
  const values = (): LinePropertyInput[] =>
    current().fields.map((field) => ({ key: field.key, value: valueOf(field.key) }));

  const showError = (key: string, message: string) => {
    const note = container(key)?.querySelector<HTMLElement>("[data-buyer-input-error]");
    const element = control(key);
    if (note) {
      note.textContent = message;
      note.hidden = !message;
    }
    for (const part of [element, timeControl(key)]) {
      if (message) part?.setAttribute("aria-invalid", "true");
      else part?.removeAttribute("aria-invalid");
    }
  };

  const updateCounter = (key: string) => {
    const element = control(key);
    const counter = container(key)?.querySelector<HTMLElement>("[data-buyer-input-counter]");
    const max = Number(element?.dataset.buyerInputMax);
    if (!element || !counter || !(max > 0)) return;
    const used = characterCount(element.value);
    counter.textContent = counterText(copy, element.value, max);
    // A number nobody asked for, until the end is near.
    counter.hidden = used < max * COUNT_FROM;
    const over = used > max;
    counter.classList.toggle("text-destructive", over);
    counter.classList.toggle("text-muted-foreground", !over);
  };

  /** What can be chosen now: the page may have been drawn earlier. */
  const updateDate = (field: CustomizationDateField) => {
    const element = control(field.key);
    if (!(element instanceof HTMLInputElement)) return;
    const { min, max } = dateInputBounds(field.date, storeClock());
    element.min = min;
    element.max = max;
    const open = element.value ? openDateInputTimes(field.date, element.value, storeClock()) : field.date.times;
    for (const option of timeControl(field.key)?.options ?? []) option.disabled = option.value !== "" && !open.includes(option.value);
  };
  /** A day that can't be had is said at once, not first at the button; a day still without its time is not. */
  const sayDateProblem = (field: CustomizationDateField) => {
    const value = valueOf(field.key);
    const problem = value ? dateInputProblem(field.date, value, storeClock()) : null;
    if (problem && problem.kind !== "time_required") showError(field.key, dateProblemText(problem));
  };

  for (const field of schema.fields) {
    const element = control(field.key);
    if (!element) continue;
    if (field.type === "date") {
      updateDate(field);
      for (const part of [element, timeControl(field.key)]) {
        part?.addEventListener("change", () => {
          showError(field.key, "");
          updateDate(field);
          sayDateProblem(field);
          onChange();
        });
      }
      continue;
    }
    const onEdit = () => {
      showError(field.key, "");
      updateCounter(field.key);
      onChange();
    };
    onTextEdit(element, onEdit);
    element.addEventListener("change", onEdit);
    updateCounter(field.key);
  }
  // An app's file input: its upload control (loaded only when the form has one) shows the answer the page filled.
  void loadBuyerUploads(form);

  /** The control the buyer reaches for a field: a file input's picker, else the field itself. */
  const focusable = (key: string): HTMLElement | null =>
    container(key)?.querySelector<HTMLInputElement>("input[type=file][data-buyer-upload-input]") ?? control(key);

  return {
    form,
    values,
    surchargeMinor: () => buyerInputsSurchargeMinor(current(), values()),
    validate(focus = true) {
      for (const field of schema.fields) showError(field.key, "");
      let result = validateBuyerInputs(current(), values(), copy);
      // A file still uploading: the line waits for it (the picker carries the control's words).
      const sending = result.ok ? form.querySelector<HTMLElement>("[data-buyer-input] [data-buyer-upload][data-buyer-upload-busy]") : null;
      const sendingKey = sending?.closest<HTMLElement>("[data-buyer-input]")?.dataset.buyerInput;
      if (sending && sendingKey) {
        const picker = sending.querySelector<HTMLInputElement>("input[type=file]");
        result = { ok: false, errors: [{ key: sendingKey, message: picker?.validationMessage ?? "" }] };
      }
      if (!result.ok) {
        for (const error of result.errors) showError(error.key, error.message);
        const first = focusable(result.errors[0]!.key);
        if (first && focus) {
          container(result.errors[0]!.key)?.scrollIntoView({ behavior: "smooth", block: "center" });
          first.focus({ preventScroll: true });
          dropQuickPress();
        }
      }
      return result;
    },
  };
}
