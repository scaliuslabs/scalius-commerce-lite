import * as React from "react";
import { phoneNamesItsCountry, validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { normalizeBdMobile, toLatinDigits } from "@scalius/shared/phone-input";
import { Input } from "@/components/ui/input";
import { getStoreRegion } from "~/lib/store-time-zone";

/** The store's "Phone numbers accepted from" setting. */
export interface PhoneCountryPolicy {
  allowedCountries: readonly string[];
  allowedCountriesMode: "include" | "exclude";
}

/**
 * A Bangladesh mobile as merchants there read it (01XXXXXXXXX), and with its
 * country code in a store of another country, where 01… is one of theirs;
 * anything else as typed, with Latin digits.
 */
export function normalizeAdminPhone(raw: string): string {
  const home = getStoreRegion() === "BD";
  const e164 = home || phoneNamesItsCountry(raw) ? normalizeBdMobile(raw) : null;
  if (e164) return home ? `0${e164.slice(4)}` : e164;
  return toLatinDigits(raw).trim();
}

/**
 * Why a typed phone can't be saved, or null. A number of the store's country
 * in any format, or a full international number (+country…) from a country
 * the store accepts. The server applies the same rule.
 */
export function adminPhoneProblem(
  raw: string,
  policy?: PhoneCountryPolicy,
): "phoneInvalid" | "phoneCountry" | null {
  if (!raw.trim()) return null;
  try {
    validateAndFormatPhone(raw, {
      country: getStoreRegion(),
      accepted: policy && { countries: policy.allowedCountries, mode: policy.allowedCountriesMode },
    });
    return null;
  } catch (error) {
    return error instanceof Error && error.message.includes("not accepted") ? "phoneCountry" : "phoneInvalid";
  }
}

type AdminPhoneInputProps = Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "type"> & {
  value?: string | null;
  onChange: (value: string) => void;
};

/**
 * The dashboard's one phone field. Takes any spacing, dashes and Bangla
 * digits; on blur, and for a stored value, a Bangladesh mobile reads as
 * `normalizeAdminPhone` writes it. Validation belongs to the form around it.
 */
export const AdminPhoneInput = React.forwardRef<HTMLInputElement, AdminPhoneInputProps>(
  function AdminPhoneInput({ value, onChange, onBlur, ...props }, ref) {
    const text = value ?? "";
    return (
      <Input
        placeholder={getStoreRegion() === "BD" ? "01XXXXXXXXX" : undefined}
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
