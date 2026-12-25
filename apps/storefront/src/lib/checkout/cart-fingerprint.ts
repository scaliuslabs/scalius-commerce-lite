import { bytesToBase64Url } from "@scalius/shared/base64url";
import { fingerprintCheckoutCart } from "./session-state";

/** The cart a receipt was made for, as a hash. Apart from session-state: the cart page loads that one and never hashes. */
export async function hashCheckoutCartFingerprint(value: unknown): Promise<string | null> {
  const fingerprint = fingerprintCheckoutCart(value);
  if (!fingerprint) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(fingerprint),
  );
  return `cartfp_${bytesToBase64Url(new Uint8Array(digest))}`;
}
