import { isValidPhoneNumber, type CountryCode } from "libphonenumber-js/mobile";

/**
 * Whether digits typed without a code are a mobile number of `country`. The browser's own number rules know lengths
 * alone, by which a Belgian mobile number is a German one too. Its table is large: load it for this question only.
 */
export const isMobileNumber = (typed: string, country: string): boolean => isValidPhoneNumber(typed, country as CountryCode);
