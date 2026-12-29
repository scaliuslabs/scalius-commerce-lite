const RECEIPT_COOKIE_PREFIX = "scalius_receipt_";
const PAY_LINK_COOKIE_PREFIX = "scalius_pay_";
const RECEIPT_FINALIZE_COOKIE_PREFIX = "scalius_receipt_finalize_";
import { trimCharacter } from "@scalius/shared/text-scan";

const ORDER_RECEIPT_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const ORDER_RECEIPT_FINALIZE_COOKIE_MAX_AGE_SECONDS = 10 * 60;
const CHECKOUT_ID_PATTERN = /^[A-Za-z0-9:_-]{16,128}$/;
const CART_FINGERPRINT_HASH_PATTERN = /^cartfp_[A-Za-z0-9_-]{43}$/;

export interface OrderReceiptFinalizeMarker {
  checkoutId: string | null;
  cartFingerprintHash: string | null;
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function safeCookieNameSegment(value: string): string {
  const cleaned = trimCharacter(value.trim().replace(/[^A-Za-z0-9_-]/g, "_").replace(/_+/g, "_"), "_");
  return cleaned.slice(0, 48) || "order";
}

export function getOrderReceiptCookieName(orderId: string): string {
  const normalized = orderId.trim();
  return `${RECEIPT_COOKIE_PREFIX}${safeCookieNameSegment(normalized)}_${fnv1a32(normalized)}`;
}

export function getOrderReceiptFinalizeCookieName(orderId: string): string {
  const normalized = orderId.trim();
  return `${RECEIPT_FINALIZE_COOKIE_PREFIX}${safeCookieNameSegment(normalized)}_${fnv1a32(normalized)}`;
}

export function createOrderReceiptCookieHeader(orderId: string, receiptToken: string): string | null {
  const normalizedOrderId = orderId.trim();
  const normalizedToken = receiptToken.trim();
  if (!normalizedOrderId || !normalizedToken) return null;

  return [
    `${getOrderReceiptCookieName(normalizedOrderId)}=${encodeURIComponent(normalizedToken)}`,
    `Max-Age=${ORDER_RECEIPT_COOKIE_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export function createOrderReceiptFinalizeCookieHeader(
  orderId: string,
  marker?: { checkoutId: string; cartFingerprintHash: string | null }
    | { checkoutId: string; mode: "attempt-only" },
): string | null {
  const normalizedOrderId = orderId.trim();
  if (!normalizedOrderId) return null;

  const normalizedCheckoutId = marker?.checkoutId.trim() ?? "";
  let value = "1";
  if (marker && "mode" in marker) {
    if (!CHECKOUT_ID_PATTERN.test(normalizedCheckoutId)) return null;
    value = `v2.${normalizedCheckoutId}`;
  } else if (marker) {
    const normalizedCartHash = marker.cartFingerprintHash?.trim() ?? "";
    if (CHECKOUT_ID_PATTERN.test(normalizedCheckoutId) && CART_FINGERPRINT_HASH_PATTERN.test(normalizedCartHash)) {
      value = `v1.${normalizedCheckoutId}.${normalizedCartHash}`;
    }
  }

  return [
    `${getOrderReceiptFinalizeCookieName(normalizedOrderId)}=${value}`,
    `Max-Age=${ORDER_RECEIPT_FINALIZE_COOKIE_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export function clearOrderReceiptFinalizeCookieHeader(orderId: string): string | null {
  const normalizedOrderId = orderId.trim();
  if (!normalizedOrderId) return null;

  return [
    `${getOrderReceiptFinalizeCookieName(normalizedOrderId)}=`,
    "Max-Age=0",
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export function readOrderReceiptFinalizeCookie(
  cookieHeader: string | null | undefined,
  orderId: string,
): OrderReceiptFinalizeMarker | null {
  const normalizedOrderId = orderId.trim();
  if (!cookieHeader || !normalizedOrderId) return null;

  const cookieName = getOrderReceiptFinalizeCookieName(normalizedOrderId);
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rawValueParts] = part.trim().split("=");
    if (rawName !== cookieName) continue;
    const rawValue = rawValueParts.join("=");
    if (rawValue === "1") {
      return { checkoutId: null, cartFingerprintHash: null };
    }
    const [version, checkoutId, cartFingerprintHash, ...extra] = rawValue.split(".");
    if (version === "v2" && CHECKOUT_ID_PATTERN.test(checkoutId ?? "") && cartFingerprintHash === undefined) {
      return { checkoutId, cartFingerprintHash: null };
    }
    if (
      version !== "v1"
      || extra.length > 0
      || !CHECKOUT_ID_PATTERN.test(checkoutId ?? "")
      || !CART_FINGERPRINT_HASH_PATTERN.test(cartFingerprintHash ?? "")
    ) {
      return null;
    }
    return { checkoutId, cartFingerprintHash };
  }
  return null;
}

/**
 * The orders this browser holds the receipt of (it placed them, or opened them with a code), with their proofs. An id
 * comes back from its cookie's own name: whole there, or its check does not match and it is left out.
 */
export function heldOrderReceipts(cookieHeader: string | null | undefined): Array<{ orderId: string; proof: string }> {
  return (cookieHeader ?? "").split(";").flatMap((pair) => {
    const name = pair.slice(0, Math.max(0, pair.indexOf("="))).trim();
    if (!name.startsWith(RECEIPT_COOKIE_PREFIX) || name.startsWith(RECEIPT_FINALIZE_COOKIE_PREFIX)) return [];
    const orderId = name.slice(RECEIPT_COOKIE_PREFIX.length, name.lastIndexOf("_"));
    if (!orderId || getOrderReceiptCookieName(orderId) !== name) return [];
    const proof = readOrderReceiptCookie(cookieHeader, orderId);
    return proof ? [{ orderId, proof }] : [];
  });
}

export function readOrderReceiptCookie(cookieHeader: string | null | undefined, orderId: string): string {
  return readProofCookie(cookieHeader, orderId, getOrderReceiptCookieName(orderId));
}

/**
 * The order this browser placed after `orderId`, or "": browsers send a
 * cookie set later later, and a receipt's name carries its order's id.
 */
export function readLaterOrderId(cookieHeader: string | null | undefined, orderId: string): string {
  const names = (cookieHeader ?? "").split(";").map((part) => part.trim().split("=")[0]!);
  const later = names.slice(names.indexOf(getOrderReceiptCookieName(orderId)) + 1).flatMap((name) => {
    const id = name.startsWith(RECEIPT_COOKIE_PREFIX) ? name.slice(RECEIPT_COOKIE_PREFIX.length, name.lastIndexOf("_")) : "";
    return id && getOrderReceiptCookieName(id) === name ? [id] : [];
  });
  return later.at(-1) ?? "";
}

/** The pay link this browser opened for the order (`/pay/<token>`): it opens the payment page only, never the receipt. */
function getPayLinkCookieName(orderId: string): string {
  const normalized = orderId.trim();
  return `${PAY_LINK_COOKIE_PREFIX}${safeCookieNameSegment(normalized)}_${fnv1a32(normalized)}`;
}

export function createPayLinkCookieHeader(orderId: string, token: string): string {
  return [
    `${getPayLinkCookieName(orderId)}=${encodeURIComponent(token)}`,
    `Max-Age=${ORDER_RECEIPT_COOKIE_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

/** What this browser may pay the order with: the link it opened last, else its receipt. */
export function readOrderPaymentProofs(cookieHeader: string | null | undefined, orderId: string): string[] {
  return [readProofCookie(cookieHeader, orderId, getPayLinkCookieName(orderId)), readOrderReceiptCookie(cookieHeader, orderId)]
    .filter((proof) => proof !== "");
}

function readProofCookie(cookieHeader: string | null | undefined, orderId: string, cookieName: string): string {
  if (!cookieHeader || !orderId.trim()) return "";
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rawValueParts] = part.trim().split("=");
    if (rawName !== cookieName) continue;

    const rawValue = rawValueParts.join("=");
    try {
      return decodeURIComponent(rawValue).trim();
    } catch {
      return rawValue.trim();
    }
  }

  return "";
}

/** Forgets a link that no longer opens the order, so the buyer's receipt is used instead. */
export function clearPayLinkCookieHeader(orderId: string): string {
  return `${getPayLinkCookieName(orderId)}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
