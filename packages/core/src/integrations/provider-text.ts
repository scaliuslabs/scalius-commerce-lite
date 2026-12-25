import { replaceEmailAddresses } from "@scalius/shared/text-scan";

/**
 * What of a provider's words may be kept: every sender's answer and failure is
 * cut to this before it reaches a receipt or a log (no phone number, e-mail
 * address or credential, at most 240 characters).
 */
export function safeProviderText(text: string | undefined): string | undefined {
  const safe = replaceEmailAddresses(text ?? "")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[phone]")
    .replace(/((?:bearer|token|api[_ -]?key|secret))\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return safe || undefined;
}
