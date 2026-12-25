import * as React from "react";
import { getCountryCallingCode, validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { normalizeBdMobile, phoneNamesItsCountry, toLatinDigits } from "@scalius/shared/phone-input";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { phoneFieldMessages } from "~/i18n/phone-field";
import { phoneProblemKey } from "~/lib/admin-phone";
import { countryName } from "~/lib/country-name";
import { getPhoneCountries, getPhoneCountry, useStoreDefaultsVersion } from "~/lib/store-time-zone";

/** The store's "Phone numbers accepted from" setting. */
export interface PhoneCountryPolicy {
  allowedCountries: readonly string[];
  allowedCountriesMode: "include" | "exclude";
}

/**
 * A Bangladesh mobile as merchants there read it (01XXXXXXXXX), and with its
 * country code in a store that reads a bare number elsewhere or asks for its
 * country; anything else as typed, with Latin digits.
 */
export function normalizeAdminPhone(raw: string): string {
  const home = getPhoneCountry() === "BD";
  const e164 = home || phoneNamesItsCountry(raw) ? normalizeBdMobile(raw) : null;
  if (e164) return home ? `0${e164.slice(4)}` : e164;
  return toLatinDigits(raw).trim();
}

/**
 * Why a typed phone can't be saved, or null. A number of the store's one country
 * in any format, or a full international number (+country…) from a country
 * the store accepts. The server applies the same rule.
 */
export function adminPhoneProblem(
  raw: string,
  policy?: PhoneCountryPolicy,
): "phoneInvalid" | "phoneCodeMissing" | "phoneCountry" | null {
  if (!raw.trim()) return null;
  try {
    validateAndFormatPhone(raw, {
      country: getPhoneCountry(),
      accepted: policy && { countries: policy.allowedCountries, mode: policy.allowedCountriesMode },
    });
    return null;
  } catch (error) {
    return error instanceof Error && error.message.includes("not accepted") ? "phoneCountry" : phoneProblemKey(raw);
  }
}

type AdminPhoneInputProps = Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "type"> & {
  value?: string | null;
  onChange: (value: string) => void;
};

/**
 * The dashboard's one phone field. Takes any spacing, dashes and Bangla
 * digits; on blur, and for a stored value, a Bangladesh mobile reads as
 * `normalizeAdminPhone` writes it. A store whose main market sells to several
 * countries also gets the choice of the number's country in front of it.
 * Validation belongs to the form around it.
 */
export const AdminPhoneInput = React.forwardRef<HTMLInputElement, AdminPhoneInputProps>(
  function AdminPhoneInput({ value, onChange, onBlur, ...props }, ref) {
    useStoreDefaultsVersion();
    const text = value ?? "";
    if (getPhoneCountry() === null) return <PhoneWithCountry {...props} ref={ref} value={text} onChange={onChange} onBlur={onBlur} />;
    return (
      <Input
        placeholder={getPhoneCountry() === "BD" ? "01XXXXXXXXX" : undefined}
        {...props}
        ref={ref}
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        value={text.startsWith("+") && normalizeBdMobile(text) ? normalizeAdminPhone(text) : text}
        onChange={(event) => onChange(event.target.value)}
        onBlur={(event) => {
          const normalized = normalizeAdminPhone(event.target.value);
          if (normalized !== text) onChange(normalized);
          onBlur?.(event);
        }}
      />
    );
  },
);

/** What the form holds for a number typed under a chosen country: E.164 once it is one there, else as typed. */
function phoneOfCountry(typed: string, country: string): string {
  if (!country || phoneNamesItsCountry(typed)) return typed;
  try {
    return validateAndFormatPhone(typed, { country });
  } catch {
    return typed;
  }
}

/**
 * A phone beside its country's code. Nothing is chosen until staff do it: the
 * first country would be a guess. A number typed with + needs no choice.
 */
const PhoneWithCountry = React.forwardRef<HTMLInputElement, AdminPhoneInputProps & { value: string }>(
  function PhoneWithCountry({ value, onChange, ...props }, ref) {
    const t = useMessages(phoneFieldMessages);
    const countryId = React.useId();
    const [country, setCountry] = React.useState("");
    const [typed, setTyped] = React.useState(value);
    // The field shows what was typed for as long as that is what the form holds; a value set from outside replaces it.
    const shown = phoneOfCountry(typed, country) === value ? typed : value;
    const change = (nextTyped: string, nextCountry: string) => {
      setTyped(nextTyped);
      setCountry(nextCountry);
      onChange(phoneOfCountry(nextTyped, nextCountry));
    };
    return (
      <div className="flex gap-2">
        <SearchableSelect
          id={countryId}
          ariaLabel={t("phoneCountry")}
          placeholder="+"
          value={phoneNamesItsCountry(shown) ? "" : country}
          disabled={props.disabled}
          triggerClassName="w-24 shrink-0"
          options={getPhoneCountries().map((code) => ({
            value: code,
            label: `+${getCountryCallingCode(code as Parameters<typeof getCountryCallingCode>[0])}`,
            description: countryName(code),
          }))}
          onValueChange={(next) => change(shown, next)}
        />
        <Input {...props} ref={ref} type="tel" inputMode="tel" autoComplete="tel" value={shown} onChange={(event) => change(event.target.value, country)} />
      </div>
    );
  },
);
