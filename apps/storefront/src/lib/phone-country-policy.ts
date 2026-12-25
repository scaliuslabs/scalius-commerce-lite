import {
  validateAndFormatPhone,
  type PhoneReading,
} from "@scalius/shared/customer-utils";
import { BD_MOBILE_REQUIRED_MESSAGE } from "@scalius/shared/phone-input";

export interface StorefrontPhoneValidationResult {
  ok: boolean;
  value: string;
  message?: string;
}

export function validateStorefrontPhone(
  input: string,
  reading: PhoneReading,
  options: { required?: boolean } = {},
): StorefrontPhoneValidationResult {
  const value = input.trim();
  if (!value) {
    return options.required === false
      ? { ok: true, value: "" }
      : { ok: false, value: "", message: "Enter your phone number." };
  }

  try {
    return {
      ok: true,
      value: validateAndFormatPhone(value, reading),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return {
      ok: false,
      value,
      message: message.includes("not accepted")
        ? "This store does not accept phone numbers from that country."
        : message === BD_MOBILE_REQUIRED_MESSAGE
          ? `${BD_MOBILE_REQUIRED_MESSAGE}.`
          : "Enter a valid phone number.",
    };
  }
}

/**
 * A typed number in E.164 as the page reads it, or null. A route that takes a
 * form's number sends this on, never the bare digits: the API knows no page and
 * would read them in the main market's country, where they are somebody else's.
 */
export function readPagePhone(typed: string, country: string | null): string | null {
  const read = validateStorefrontPhone(typed, { country });
  return read.ok && read.value ? read.value : null;
}
