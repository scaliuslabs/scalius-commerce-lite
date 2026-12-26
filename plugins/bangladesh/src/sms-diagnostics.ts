import { replaceEmailAddresses, type ProviderErrorCategory } from "@scalius/plugin-sdk";

// What an SMS gateway's refusal means and what of it may be kept. BDBulkSMS
// and MIM SMS document no codes for it, only words, so this is the one place
// that reads them: it knows the gateways, and the platform reads the category.

/** Ends this one message: its number, its text, or no balance left for it. */
const MESSAGE_WORDS = [
  /invalid\s+(?:number|mobile|recipient|msisdn)/i,
  /blacklist/i,
  /message\s+(?:empty|too\s+long|length)/i,
  /\bbalance\b|insufficient\s+credit/i,
];

/** About the store's account: every message fails until the merchant acts. */
const ACCOUNT_WORDS = [
  /auth(?:orization|entication)?\s+(?:required|failed|error)/i,
  /unauthori[sz]ed/i,
  /forbidden/i,
  /\b(?:invalid|missing|expired|no)\s+(?:api\s*)?(?:key|token|credential)/i,
  /(?:key|token)\s+(?:is\s+)?(?:invalid|expired|missing|empty|required)/i,
  // MIM SMS takes calls only from the addresses its panel lists.
  /white-?list/i,
  /permission/i,
  /sender/i,
  /account\s+(?:expired|suspended|inactive|disabled)/i,
];

/** The category of a refusal: a passing HTTP status first, then the gateway's words, then what is left of the status. */
export function smsRefusal(words: string | undefined, httpStatus?: number): ProviderErrorCategory {
  if (httpStatus !== undefined && ([408, 409, 425, 429].includes(httpStatus) || httpStatus >= 500)) return "retryable";
  if (words && MESSAGE_WORDS.some((pattern) => pattern.test(words))) return "declined";
  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403) return "misconfigured";
  if (words && ACCOUNT_WORDS.some((pattern) => pattern.test(words))) return "misconfigured";
  return httpStatus === undefined ? "retryable" : "declined";
}

/** The gateway's text with contact data and credentials removed, at most 240 characters. */
export function sanitizeSmsProviderDiagnostic(rawStatus: string | undefined): string | undefined {
  const sanitized = replaceEmailAddresses(rawStatus ?? "")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[phone]")
    .replace(/((?:bearer|token|api[_ -]?key|secret))\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return sanitized || undefined;
}
