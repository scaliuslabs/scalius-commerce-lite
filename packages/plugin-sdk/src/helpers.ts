// Small things almost every app that talks to a service needs, and that are
// easy to get wrong: one tested copy each, in no app's bundle that does not
// import it.

import { currencyExponent } from "@scalius/shared/currency-policy";
import { isAppErrorCodeName } from "@scalius/shared/plugins/app-error-code-names";
import type { AppErrorCode } from "@scalius/shared/plugins/app-errors";

/**
 * The platform's code when a `ctx` call was refused, null for any other
 * error (yours, or a `ProviderError`):
 *
 *   catch (error) {
 *     if (platformErrorCode(error) !== "object_conflict") throw error;
 *   }
 */
export function platformErrorCode(error: unknown): AppErrorCode | null {
  const code = error instanceof Error && "code" in error ? error.code : null;
  return isAppErrorCodeName(code) ? code : null;
}

/**
 * A service's decimal amount as integer minor units of its ISO currency,
 * exactly: the digits are read as text, never multiplied as a float. Null for
 * anything that is not such an amount: a sign, an exponent, grouping, or more
 * decimals than the currency has (unless they are zeros).
 *
 *   decimalToMinor("125.5", "BDT")   // 12550
 *   decimalToMinor("125.505", "BDT") // null
 */
export function decimalToMinor(decimal: string, currency: string): number | null {
  const match = /^(\d{1,16})(?:\.(\d{1,16}))?$/.exec(decimal.trim());
  if (!match) return null;
  const places = currencyExponent(currency);
  const decimals = (match[2] ?? "").padEnd(places, "0");
  if (/[^0]/.test(decimals.slice(places))) return null;
  const minor = Number(match[1]! + decimals.slice(0, places));
  return Number.isSafeInteger(minor) ? minor : null;
}

/**
 * Whether a presented secret (a webhook's token or signature) is the expected
 * one, in the same time wherever the two differ, so an answer's delay tells
 * nobody how much was right. An empty expected secret never matches.
 */
export function sameSecret(presented: string, expected: string): boolean {
  const a = new TextEncoder().encode(presented);
  const b = new TextEncoder().encode(expected);
  let difference = a.length ^ b.length;
  for (let index = 0; index < b.length; index += 1) difference |= (a[index] ?? 0) ^ b[index]!;
  return b.length > 0 && difference === 0;
}

/**
 * Text fields as a `multipart/form-data` request (a `ctx.http` body is text):
 *
 *   ctx.http.fetch(url, { method: "POST", ...multipartForm({ api_key: key, to, msg: text }) })
 *
 * Other headers of yours go beside its `Content-Type`.
 */
export function multipartForm(fields: Readonly<Record<string, string>>): { headers: { "Content-Type": string }; body: string } {
  const boundary = `form-${crypto.randomUUID()}`;
  // A field name is quoted in a header line: the characters that would end it are escaped, as browsers do.
  const quoted = (name: string) => name.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
  const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"\r\n\r\n${value}\r\n`);
  return { headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, body: `${parts.join("")}--${boundary}--\r\n` };
}
