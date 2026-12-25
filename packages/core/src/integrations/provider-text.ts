import { replaceEmailAddresses } from "@scalius/shared/text-scan";

/**
 * What of a provider's words may be kept: every sender's answer and failure is
 * cut to this before it reaches a receipt or a log (no phone number, e-mail
 * address or credential, at most 240 characters). `keys` are the ones the call
 * was made with: services quote the key they refuse, whole or in part, and in
 * any sentence.
 */
export function safeProviderText(text: string | undefined, keys: readonly string[] = []): string | undefined {
  const quoted = (piece: string) => keys.some((key) => key.length >= 8 && (key.includes(piece) || piece.includes(key)));
  const safe = replaceEmailAddresses((text ?? "").replace(/[\w.|:+/=~-]{8,}/g, (piece) => quoted(piece.replace(/[.:]+$/, "")) ? "[key]" : piece))
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[phone]")
    // After a colon only what looks like a value: "access token: Session has expired" is a sentence.
    .replace(/((?:bearer|token|api[_ -]?key|secret))\s*(?:=\s*[^\s,;]+|:\s*(?:(?=[^\s,;]*\d)[^\s,;]+|[^\s,;]{16,}))/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return safe || undefined;
}
