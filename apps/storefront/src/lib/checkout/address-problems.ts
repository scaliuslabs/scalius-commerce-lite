/**
 * The address checks checkout makes before the payment step: the country
 * rules the API applies when the order is placed (`validatePostalAddress`),
 * so a required field left empty, or a postal code its country does not use,
 * is said at its field instead of after the buyer typed a card number. The
 * browser checks with the rules it loaded (country-address.ts); the
 * no-JavaScript checkout with the rules it read on the server.
 */
import { checkoutText } from "@/lib/checkout-text";
import { validatePostalAddress, type AddressField, type AddressRules } from "@scalius/shared/address";
import { billingAddressFields, MINIMAL_BILLING_IGNORED_FIELDS, type BillingAddressMode } from "@scalius/shared/billing-address";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { BILLING_FIELD_RULE, type BillingAddressField } from "./billing-address";
import { FOREIGN_FIELD_RULE, type ForeignAddressField } from "./shipping-country";

export type AddressFieldProblem = "required" | "invalid";
type AddressValues<Field extends string> = Partial<Record<Field, string | null | undefined>>;

/** The form fields (each names the canonical field it fills) the country's rules refuse. */
function problemsOf<Field extends string>(
  rules: AddressRules,
  fieldRule: Readonly<Record<Field, string>>,
  values: AddressValues<Field>,
  ignore: readonly AddressField[] = [],
): Partial<Record<Field, AddressFieldProblem>> {
  const fields = Object.keys(fieldRule) as Field[];
  const { issues } = validatePostalAddress({
    countryCode: rules.countryCode,
    ...Object.fromEntries(fields.map((field) => [fieldRule[field], values[field]])),
  }, rules, { ignore });
  return Object.fromEntries(fields.flatMap((field) => {
    const issue = issues.find((entry) => entry.field === fieldRule[field]);
    return issue ? [[field, issue.code === "required" ? "required" : "invalid"]] : [];
  })) as Partial<Record<Field, AddressFieldProblem>>;
}

/** What is wrong with a delivery address outside Bangladesh, by form field (its street line is checked on its own). */
export function foreignAddressProblems(rules: AddressRules, values: AddressValues<ForeignAddressField>) {
  return problemsOf(rules, FOREIGN_FIELD_RULE, values);
}

/** What is wrong with a billing address of a mode, by form field. */
export function billingAddressProblems(rules: AddressRules, mode: BillingAddressMode, values: AddressValues<BillingAddressField>) {
  return problemsOf(rules, BILLING_FIELD_RULE, values, mode === "minimal" ? MINIMAL_BILLING_IGNORED_FIELDS : []);
}

/** What the field says: "City is required.", "Enter a valid postal code.", "Choose a region from the list." */
export function addressProblemMessage(
  /** The canonical field (`postalCode`). */
  rule: string,
  problem: AddressFieldProblem,
  label: string,
  copy: Pick<CheckoutLanguageData, "billingFieldRequiredText" | "billingPostalCodeInvalidText" | "billingAdminAreaInvalidText">,
): string {
  if (problem === "invalid" && rule === "postalCode") return copy.billingPostalCodeInvalidText;
  if (problem === "invalid" && rule === "adminArea") return copy.billingAdminAreaInvalidText;
  return checkoutText(copy.billingFieldRequiredText, { field: label });
}

/** A country's rules as a billing address of a mode uses them: a minimal one only its required region and postal code. */
export function billingRules(rules: AddressRules, mode: BillingAddressMode): AddressRules {
  const fields = billingAddressFields(rules, mode);
  return {
    ...rules,
    allowedFields: fields,
    requiredFields: rules.requiredFields.filter((field) => fields.includes(field)),
  };
}

/** Shows a country's fields as its rules describe them. */
export function applyAddressRules(block: HTMLElement, rules: AddressRules): void {
  const allowed = new Set<string>(rules.allowedFields);
  const required = new Set<string>(rules.requiredFields);
  for (const wrapper of block.querySelectorAll<HTMLElement>("[data-address-rule]")) {
    const rule = wrapper.dataset.addressRule ?? "";
    wrapper.hidden = !allowed.has(rule);
    const input = wrapper.querySelector<HTMLInputElement>("input");
    wrapper.querySelector<HTMLElement>("[data-required-mark]")?.classList.toggle("hidden", !required.has(rule));
    if (!input) continue;
    if (required.has(rule)) input.setAttribute("aria-required", "true");
    else input.removeAttribute("aria-required");
    if (rule === "postalCode") input.placeholder = rules.postalCodeExamples[0] ?? "";
    if (rule === "adminArea" && input.list) {
      input.list.replaceChildren(...rules.adminAreas.map((area) => {
        const option = document.createElement("option");
        option.value = area.name;
        return option;
      }));
    }
  }
}
