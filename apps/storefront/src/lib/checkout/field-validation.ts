/**
 * Inline validation for the checkout information form: every problem is shown
 * under its own field at once (with `aria-invalid` and `aria-describedby`),
 * a field is checked when the buyer leaves it with something typed, and each
 * message clears as soon as that field is fixed. Untouched fields are never
 * marked invalid.
 */
import { whenPressEnds } from "../press-end";
import { checkoutText } from "@/lib/checkout-text";
import { storeRegion } from "@/lib/store-time-zone";
import { compactPhone } from "@scalius/shared/phone-input";
import { isAcceptedEmail } from "@scalius/shared/text-scan";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

import { MIN_SHIPPING_ADDRESS_LENGTH } from "./shipping-address";
import {
  isCheckoutFieldRequired,
  type CheckoutDeliveryMode,
  type CheckoutRequiredField,
} from "./delivery-mode";
import { FOREIGN_FIELD_RULE, isLocationCountry, shippingCountryOf } from "./shipping-country";
import type { AddressFieldProblem } from "./address-problems";
import { BILLING_FIELD_RULE, formBillingAsked } from "./billing-address";
import { knownAddressCheck, type AddressCheck } from "./address-checks";
import { contactPhoneResult, type CheckoutPhoneResult } from "./phone-field";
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

function value(root: ParentNode, name: string): string {
  return root.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value.trim() ?? "";
}

/** The country a contact number without its code is of: the address's, else the page's market's one; "" where it has several. */
export const contactCountry = (root: ParentNode, mode: CheckoutDeliveryMode): string =>
  (mode === "delivery" && value(root, "shippingCountryCode")) || (document.documentElement.dataset.phoneCountries ? "" : storeRegion());

/**
 * The WhatsApp number typed, as the API reads it: one without its country code
 * is of the address's country, else of the page's market's one country. A page
 * the API could not tell that of (`data-phone-countries`) has none: `country`.
 */
export function typedWhatsapp(root: ParentNode, mode: CheckoutDeliveryMode): CheckoutPhoneResult {
  const typed = value(root, "customerWhatsapp");
  const country = contactCountry(root, mode);
  if (typed && !country && !compactPhone(typed).startsWith("+")) return { ok: false, value: "", message: "country" };
  return contactPhoneResult(typed, country);
}

export function setFieldError(field: Pick<CheckoutField, "control" | "error">, message: string): void {
  field.error.textContent = message;
  field.error.classList.toggle("hidden", !message);
  if (message) {
    // What is wrong is never behind a link.
    openFoldOf(field.control);
    field.control.setAttribute("aria-invalid", "true");
    const described = new Set((field.control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
    described.add(field.error.id);
    field.control.setAttribute("aria-describedby", [...described].join(" "));
  } else {
    field.control.removeAttribute("aria-invalid");
  }
}

/**
 * The name, email, address, location and delivery fields of the cart form.
 * Which of them apply follows the checkout path (`CHECKOUT_REQUIRED_FIELDS`):
 * delivery asks for everything, pickup for a pickup location, and a cart
 * with nothing to deliver for contact details only. The phone field checks
 * itself (it is required on every path).
 */
export function checkoutInformationFields(
  root: ParentNode,
  copy: CheckoutLanguageData,
  readMode: () => CheckoutDeliveryMode = () => "delivery",
  /** The check of a country's addresses once the page read its rules. */
  readCheck: (countryCode: string) => AddressCheck | null = knownAddressCheck,
): CheckoutField[] {
  const fields: CheckoutField[] = [];
  const add = (controlId: string, errorId: string, check: () => string) => {
    const control = root.querySelector<HTMLElement>(`#${controlId}`);
    const error = root.querySelector<HTMLElement>(`#${errorId}`);
    if (control && error) fields.push({ control, error, check });
  };
  // Bangladesh by default; a store selling to several countries posts the chosen one.
  const country = () => shippingCountryOf(value(root, "shippingCountryCode"));
  const required = (field: CheckoutRequiredField) => isCheckoutFieldRequired(readMode(), field, country());
  add("customerName", "customerName-error", () => value(root, "customerName") ? "" : copy.nameRequiredText);
  // Customer accounts decides whether email is asked and required (the field's `required`).
  add("customerEmail", "customerEmail-error", () => {
    const email = value(root, "customerEmail");
    if (!email) return root.querySelector("#customerEmail[required]") ? copy.emailRequiredText : "";
    return isAcceptedEmail(email) ? "" : copy.emailInvalidText;
  });
  add("customerWhatsapp", "customerWhatsapp-error", () => {
    const typed = typedWhatsapp(root, readMode());
    if (typed.ok || typed.pending || typed.message === "required") return "";
    // The words come with the choice of a number's country (scripts/phone-country-choice.ts), which only such a page loads.
    return (typed.message === "country" && root.querySelector<HTMLElement>("#customerWhatsapp")?.dataset.countryMissing) || copy.whatsappInvalidText;
  });
  // City and zone share one message; the zone is marked only once a city is chosen.
  add("checkout-city", "shippingLocationError", () =>
    !required("city") || value(root, "city") ? "" : copy.cityZoneRequiredText);
  add("checkout-zone", "shippingLocationError", () => {
    if (!required("zone")) return "";
    if (!value(root, "city")) return copy.cityZoneRequiredText;
    return value(root, "zone") ? "" : copy.zoneRequiredText;
  });
  add("shippingAddress", "shippingAddressError", () => {
    if (!required("shippingAddress")) return "";
    const address = value(root, "shippingAddress");
    if (!address) return copy.addressRequiredText;
    // Bangladesh's line keeps its minimum; another country's asks only for one.
    return isLocationCountry(country()) && address.length < MIN_SHIPPING_ADDRESS_LENGTH
      ? checkoutText(copy.addressIncompleteText, { minimum: MIN_SHIPPING_ADDRESS_LENGTH })
      : "";
  });
  // Another country's address: its own rules.
  fields.push(...countryRuleFields(root, copy, [...root.querySelectorAll<HTMLInputElement>("[data-foreign-address] input")], FOREIGN_FIELD_RULE, (values) => {
    const check = readMode() === "delivery" && !isLocationCountry(country()) ? readCheck(country()) : null;
    return check && [check, check.problems.foreignAddressProblems(check.rules, values)];
  }));
  // The delivery options are re-rendered for each address, so the field is their fieldset.
  const methods = root.querySelector<HTMLElement>("#shippingMethods");
  const methodError = root.querySelector<HTMLElement>("#shippingMethodError");
  if (methods && methodError) {
    fields.push({
      control: methods,
      error: methodError,
      check: () => {
        const mode = readMode();
        if (!required("shippingMethod")) return "";
        // The options couldn't be read: their note says so and offers to try again
        // (the buyer has nothing to choose yet, so nothing is their mistake).
        if (methods.closest<HTMLElement>("[data-shipping-methods]")?.dataset.ratesFailed === "true") return "";
        if (root.querySelector<HTMLInputElement>('[name="shippingLocation"]:checked')?.value) return "";
        if (mode === "pickup") return copy.pickupLocationRequiredText;
        // Another country: its shipping zone's options, or none (the options say why).
        if (!isLocationCountry(country())) {
          return methods.querySelector('[name="shippingLocation"]')
            ? copy.deliveryRequiredText
            : copy.noDeliveryToAddressText;
        }
        // Without a city and thana the location message already says what to do.
        return !value(root, "city") || !value(root, "zone") ? "" : copy.deliveryRequiredText;
      },
    });
  }
  // The billing address, when checkout asks for one.
  fields.push(...countryRuleFields(root, copy, [...root.querySelectorAll<HTMLInputElement>("input[data-billing-field]")], BILLING_FIELD_RULE, (values) => {
    const asked = formBillingAsked(root, readMode());
    const check = asked.asked ? readCheck(value(root, "billingCountryCode")) : null;
    return asked.asked && check ? [check, check.problems.billingAddressProblems(check.rules, asked.mode, values)] : null;
  }));
  return fields;
}

/**
 * Fields a country's rules decide (address-problems.ts): checked once the
 * rules are read; a press waits for them (`missingAddressRules`).
 */
function countryRuleFields(
  root: ParentNode,
  copy: CheckoutLanguageData,
  inputs: HTMLInputElement[],
  fieldRule: Readonly<Record<string, string>>,
  /** The country's check and what it says of these values; null when there is nothing to check (yet). */
  read: (values: Record<string, string>) => [AddressCheck, Partial<Record<string, AddressFieldProblem>>] | null,
): CheckoutField[] {
  return inputs.flatMap((input) => {
    const error = root.querySelector<HTMLElement>(`#${input.id}-error`);
    if (!error) return [];
    return [{
      control: input,
      error,
      check: () => {
        if (input.closest<HTMLElement>("[data-address-rule]")?.hidden) return "";
        const [check, problems] = read(Object.fromEntries(inputs.map((entry) => [entry.name, entry.value]))) ?? [];
        const problem = problems?.[input.name];
        const label = root.querySelector(`label[for="${input.id}"]`)?.firstChild?.textContent?.trim() ?? "";
        return check && problem ? check.problems.addressProblemMessage(fieldRule[input.name]!, problem, label, copy) : "";
      },
    }];
  });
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
