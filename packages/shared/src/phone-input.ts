/**
 * Phone typing rules shared by every buyer and merchant phone field. No
 * libphonenumber here, so browser bundles can import it on the critical path.
 */

import { localeDigits } from "./locale-format";

const LOCAL_DIGIT_RANGES = [0x09e6, 0x0660, 0x06f0] as const; // Bengali, Arabic-Indic, Persian

/** Bengali (০-৯) and Arabic-Indic digits to 0-9; everything else unchanged. */
export function toLatinDigits(raw: string): string {
  return raw.replace(/[০-৯٠-٩۰-۹]/g, (digit) => {
    const code = digit.charCodeAt(0);
    const base = LOCAL_DIGIT_RANGES.find((start) => code >= start && code <= start + 9)!;
    return String(code - base);
  });
}

/** A Bangladesh mobile number: 01, then 3-9, then 8 digits (with or without +880). */
const BD_MOBILE = /^(?:\+?880|0)?(1[3-9]\d{8})$/;

/** Digits in any script, spaces, dashes, dots and brackets removed. */
export function compactPhone(raw: string): string {
  return toLatinDigits(raw).replace(/[\s().-]/g, "");
}

/** Whether a typed number names its own country (`+44 …`), so no country is needed to read it. */
export function phoneNamesItsCountry(input: string): boolean {
  return compactPhone(input).startsWith("+");
}

/** `+8801XXXXXXXXX` for a valid Bangladesh mobile number, else null. */
export function normalizeBdMobile(raw: string): string | null {
  const match = BD_MOBILE.exec(compactPhone(raw));
  return match ? `+880${match[1]}` : null;
}

/** The one buyer-facing reason a Bangladesh number is refused. */
export const BD_MOBILE_REQUIRED_MESSAGE = "Enter a Bangladeshi mobile number (01XXXXXXXXX)";

/**
 * A number written as a Bangladesh number: +880/880, or a national number
 * starting with 0. Only mobile numbers (`01[3-9]` + 8 digits) are accepted for
 * these; landlines (02…) and 012… are refused with BD_MOBILE_REQUIRED_MESSAGE.
 */
export function isBangladeshNumber(raw: string): boolean {
  return /^(?:\+?880|0)\d/.test(compactPhone(raw));
}

// Country calling codes are prefix-free: these start with 1 or 7 (one digit)
// or are two digits long; every other code has three digits.
const TWO_DIGIT_CALLING_CODE = /^(?:2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58])/;

/**
 * An E.164 number for reading in the dashboard. In its own country (`home`, the
 * store's) a number reads as people there write it: a Bangladesh mobile as
 * "01712-345678". Anywhere else the
 * country code is set apart: "+880 1712 345678", "+44 7700900123". No phone
 * metadata, so lists and cards can show numbers without downloading it.
 */
export function formatPhoneForDisplay(e164: string, home?: string | null): string {
  const country = home?.trim().toUpperCase();
  const mobile = normalizeBdMobile(e164);
  if (mobile) return country === "BD" ? formatBdMobile(mobile) : `+880 ${mobile.slice(4, 8)} ${mobile.slice(8)}`;
  const digits = /^\+(\d{7,15})$/.exec(e164.trim())?.[1];
  if (!digits) return e164;
  const codeLength = /^[17]/.test(digits) ? 1 : TWO_DIGIT_CALLING_CODE.test(digits) ? 2 : 3;
  return `+${digits.slice(0, codeLength)} ${digits.slice(codeLength)}`;
}

/**
 * A phone as a reader reads it: `formatPhoneForDisplay` in `locale`'s digits
 * ("০১৭১২-৩৪৫৬৭৮" in Bangla). A phone is read aloud and dialled by people, so
 * every surface written in a language shows it in the reader's digits; the
 * values a device or another system takes keep Latin digits: `tel:`,
 * `wa.me` and SMS links, form fields, copy buttons, exports and the API.
 */
export function formatPhoneIn(e164: string, home: string | null | undefined, locale: string): string {
  return localeDigits(formatPhoneForDisplay(e164, home), locale);
}

/** "01712-345678" for a Bangladesh mobile number; any other value unchanged. */
export function formatBdMobile(phone: string): string {
  const e164 = normalizeBdMobile(phone);
  if (!e164) return phone;
  const local = `0${e164.slice(4)}`;
  return `${local.slice(0, 5)}-${local.slice(5)}`;
}
