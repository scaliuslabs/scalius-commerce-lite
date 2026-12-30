import { clearBuyerAttributes } from "../buyer-ui/state";
import { isPaymentMethodIdShape } from "../payment-method-id";
import { logicalPathname } from "@/lib/presence-url";
import type { CheckoutTaxQuote } from "./tax-quote-contract";
import { CHECKOUT_FORM_DRAFT_IDLE_MS, CHECKOUT_FORM_DRAFT_KEY, dropCheckoutFormDraft } from "./draft-lifetime";
import { CART_STORAGE_KEY } from "@/store/cart";

/** The quote the cart page last showed: the payment page draws its summary from it at once. */
const REVIEWED_QUOTE_KEY = "scalius_checkout_quote";

const CHECKOUT_TRANSFER_KEYS = [
  "scalius_checkout_data",
  "scalius_checkout_gateways",
  "scalius_checkout_payment_method",
  REVIEWED_QUOTE_KEY,
  // Gift-card apply handles (gift-cards.ts GIFT_CARD_STORAGE_KEY): gone with the checkout.
  "scalius_checkout_gift_cards",
] as const;

/*
 * The checkout's identity (`checkoutId`, also its abandoned-checkout snapshot's
 * id), whose details these are, and the form draft follow the cart, which
 * lives in localStorage: a checkout reopened in another tab is the same
 * checkout, with the same details and the same snapshot, so the order placed
 * from either tab ends it. The draft (the buyer's name, phone and address)
 * lives only while that checkout is active (draft-lifetime.ts): it goes when
 * the cart empties, when the order is placed, on sign-out or an account
 * switch, and after two hours without checkout activity. The hand-off to the
 * payment page (`scalius_checkout_data` and the rest) stays the tab's own.
 */
const CHECKOUT_ID_KEY = "checkoutId";
const CHECKOUT_OWNER_KEY = "scalius_checkout_owner";
const CHECKOUT_RUNTIME_KEYS = [CHECKOUT_ID_KEY, CHECKOUT_OWNER_KEY] as const;
/** A read keeps the draft alive (sliding), refreshed at most once a minute. */
const DRAFT_TOUCH_MS = 60 * 1000;
const CHECKOUT_FORM_DRAFT_FIELDS = [
  "customerName",
  "customerPhone",
  /** The phone as typed while it is no number the store takes: kept to be corrected, never sent. */
  "customerPhoneTyped",
  "customerEmail",
  "customerWhatsapp",
  "deliveryMode",
  "shippingCountryCode",
  /** Where the page stood when the country was chosen: its own, and the press in the market selector (address-form.ts `begin`). */
  "shippingCountryPage",
  "shippingAddress",
  "shippingAddressLine2",
  "shippingDependentLocality",
  "shippingLocality",
  "shippingAdminArea",
  "shippingPostalCode",
  "city",
  "cityName",
  "zone",
  "zoneName",
  "area",
  "areaName",
  "shippingLocation",
  "notes",
] as const;
const CHECKOUT_TRANSFER_SYNC_FIELDS = [
  ...CHECKOUT_FORM_DRAFT_FIELDS.filter((field) => field !== "customerPhoneTyped"),
  "cartItems",
  "checkoutId",
  "checkoutRequestId",
  "discountCodes",
  "shippingMethodId",
  "shippingMethodName",
  "shippingCharge",
] as const;
const HOSTED_PAYMENT_RECOVERY_STORAGE_KEY = "scalius_hosted_payment_recovery";
const HOSTED_PAYMENT_RECOVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** "cod" or a gateway id. */
type CheckoutRecoveryGateway = string;
type CheckoutFormDraftField = (typeof CHECKOUT_FORM_DRAFT_FIELDS)[number];

export type CheckoutFormDraft = Partial<Record<CheckoutFormDraftField, string>>;

type StoredCheckoutFormDraft = {
  version: 1;
  updatedAt: number;
  values: CheckoutFormDraft;
  /** "guest" or the signed-in customer the details belong to. */
  owner?: string;
};

/** Who is filling the checkout now; set by the cart page once it knows. */
let currentDraftOwner: string | null = null;

export function setCheckoutFormDraftOwner(owner: string): void {
  currentDraftOwner = owner;
}

export interface HostedPaymentRecoverySession {
  href: string;
  gateway: CheckoutRecoveryGateway;
  orderId: string;
  checkoutId: string | null;
  cartFingerprint: string | null;
  createdAt: number;
}


function removeSessionKeys(keys: readonly string[]): void {
  for (const key of keys) {
    sessionStorage.removeItem(key);
  }
}

/** Keeps the authoritative quote the cart page shows (it never leaves the browser). */
export function writeReviewedCheckoutQuote(quote: CheckoutTaxQuote): void {
  try {
    sessionStorage.setItem(REVIEWED_QUOTE_KEY, JSON.stringify(quote));
  } catch {
    // Storage blocked: the payment page waits for its own quote.
  }
}

/**
 * The quote the cart page showed for this checkout (its fingerprint is the
 * one the buyer reviewed), else null. Only drawn, never sent: the payment
 * page prices the order again before any payment action.
 */
export function readReviewedCheckoutQuote(expectedFingerprint: unknown): CheckoutTaxQuote | null {
  if (typeof expectedFingerprint !== "string" || !expectedFingerprint) return null;
  try {
    const parsed = JSON.parse(sessionStorage.getItem(REVIEWED_QUOTE_KEY) ?? "null") as Partial<CheckoutTaxQuote> | null;
    if (!parsed || typeof parsed !== "object" || parsed.quoteFingerprint !== expectedFingerprint) return null;
    if (!Array.isArray(parsed.items) || !Array.isArray(parsed.discounts) || typeof parsed.totalAmount !== "number") return null;
    return parsed as CheckoutTaxQuote;
  } catch {
    return null;
  }
}

export function clearCheckoutTransferSession(): void {
  try {
    removeSessionKeys(CHECKOUT_TRANSFER_KEYS);
  } catch {
    // ignore storage access errors
  }
}

/**
 * The cart this browser holds has a line. Read from storage, so a cart
 * another tab emptied counts as empty here too.
 */
function cartHoldsLines(): boolean {
  try {
    const stored = JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? "null") as { items?: unknown } | null;
    return Boolean(stored?.items && typeof stored.items === "object" && Object.keys(stored.items).length > 0);
  } catch {
    return false;
  }
}

/**
 * Keeps what the buyer typed, only while there is a cart to check out: a
 * write after the cart emptied (a debounced save, another tab's form, the
 * phone field) is dropped instead, so emptying the cart by any path never
 * leaves the details behind (the cart store drops the stored copy).
 */
export function writeCheckoutFormDraft(values: CheckoutFormDraft): void {
  if (!cartHoldsLines()) {
    dropCheckoutFormDraft();
    return;
  }
  const safeValues: CheckoutFormDraft = {};
  for (const field of CHECKOUT_FORM_DRAFT_FIELDS) {
    const value = values[field];
    if (typeof value === "string") safeValues[field] = value.slice(0, 5000);
  }

  const owner = currentDraftOwner ?? readStoredDraft()?.owner;
  const stored: StoredCheckoutFormDraft = {
    version: 1,
    updatedAt: Date.now(),
    values: safeValues,
    ...(owner ? { owner } : {}),
  };
  try {
    localStorage.setItem(CHECKOUT_FORM_DRAFT_KEY, JSON.stringify(stored));
  } catch {
    // Draft persistence is a convenience; checkout submission still fails closed
    // through the required transfer-state write below.
  }
}

function readStoredDraft(): { values: CheckoutFormDraft; owner?: string } | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(CHECKOUT_FORM_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredCheckoutFormDraft>;
    if (
      parsed.version !== 1 ||
      typeof parsed.updatedAt !== "number" ||
      Date.now() - parsed.updatedAt > CHECKOUT_FORM_DRAFT_IDLE_MS ||
      !parsed.values ||
      typeof parsed.values !== "object" ||
      Array.isArray(parsed.values)
    ) {
      localStorage.removeItem(CHECKOUT_FORM_DRAFT_KEY);
      return null;
    }

    const safeValues: CheckoutFormDraft = {};
    for (const field of CHECKOUT_FORM_DRAFT_FIELDS) {
      const value = parsed.values[field];
      if (typeof value === "string") safeValues[field] = value.slice(0, 5000);
    }
    // The checkout read it: the buyer is still here, so the idle clock starts again.
    if (Date.now() - parsed.updatedAt > DRAFT_TOUCH_MS) {
      localStorage.setItem(CHECKOUT_FORM_DRAFT_KEY, JSON.stringify({ ...parsed, updatedAt: Date.now() }));
    }
    return {
      values: safeValues,
      ...(typeof parsed.owner === "string" ? { owner: parsed.owner } : {}),
    };
  } catch {
    try {
      localStorage.removeItem(CHECKOUT_FORM_DRAFT_KEY);
    } catch {
      // ignore storage cleanup errors
    }
    return null;
  }
}

export function readCheckoutFormDraft(): CheckoutFormDraft | null {
  return readStoredDraft()?.values ?? null;
}

/** What belongs to the old country's address, never the next one's; the street, the name and the contact stay. */
export const COUNTRY_ADDRESS_FIELDS = [
  "shippingDependentLocality", "shippingLocality", "shippingAdminArea", "shippingPostalCode",
  "city", "cityName", "zone", "zoneName", "area", "areaName",
] as const;

/** Takes the old country's address and delivery rate out of the draft, whoever's it is, and out of the hand-off to the payment page. */
export function forgetDraftAddress(alsoCountry = false): void {
  const gone: readonly string[] = [...COUNTRY_ADDRESS_FIELDS, "shippingLocation", ...(alsoCountry ? ["shippingCountryCode"] : [])];
  syncCheckoutTransferSession(Object.fromEntries([...gone, "shippingMethodId", "shippingMethodName", "shippingCharge"].map((field) => [field, null])));
  const stored = readStoredDraft();
  if (!stored) return;
  const values = Object.fromEntries(Object.entries(stored.values).filter(([field]) => !gone.includes(field)));
  try {
    localStorage.setItem(CHECKOUT_FORM_DRAFT_KEY, JSON.stringify({ version: 1, updatedAt: Date.now(), ...stored, values }));
  } catch {
    // The draft is a convenience.
  }
}

/**
 * Drops a draft written by someone else (a guest before sign-in, another
 * account, or an account that has since signed out), so a shared phone never
 * shows the previous buyer's name, phone or address. Returns true when dropped.
 */
export function discardCheckoutFormDraftOfOtherOwner(owner: string): boolean {
  setCheckoutFormDraftOwner(owner);
  const stored = readStoredDraft();
  if (!stored || (stored.owner ?? "guest") === owner) return false;
  // Keep an existing account's identity when an expired session clears its draft.
  try {
    if (!localStorage.getItem(CHECKOUT_OWNER_KEY) && stored.owner && stored.owner !== "guest" && stored.owner !== "customer") {
      localStorage.setItem(CHECKOUT_OWNER_KEY, stored.owner);
    }
  } catch {
    // Storage may be unavailable.
  }
  clearCheckoutFormDraft();
  clearBuyerAttributes();
  return true;
}

/** A proven account switch ends private checkout state, while the product cart stays. */
export function reconcileCheckoutAfterSignIn(customerId: string): boolean {
  let previousOwner: string | undefined | null;
  try {
    previousOwner = localStorage.getItem(CHECKOUT_OWNER_KEY) ?? readStoredDraft()?.owner;
  } catch {
    return false;
  }
  const changedAccount = Boolean(previousOwner && previousOwner !== "guest" && previousOwner !== "customer"
    && previousOwner !== customerId);
  if (changedAccount) {
    clearBuyerAttributes();
    clearCheckoutAttemptSession();
    clearHostedPaymentRecoverySession();
    try {
      removeSessionKeys(["scalius_submitted_cart", "scalius_last_order"]);
    } catch {
      // Storage may be unavailable.
    }
  }
  setCheckoutFormDraftOwner(customerId);
  try {
    localStorage.setItem(CHECKOUT_OWNER_KEY, customerId);
  } catch {
    // Signing in remains available when checkout storage is blocked.
  }
  return changedAccount;
}

export function clearCheckoutFormDraft(): void {
  dropCheckoutFormDraft();
}

/** A method's id: a built-in one's, or an app's (`<plugin id>:<provider id>`). */
const PAYMENT_METHOD_ID = /^[a-z0-9_.:-]{1,64}$/i;

export function writeCheckoutPaymentSelection(methodId: string): void {
  if (!PAYMENT_METHOD_ID.test(methodId)) return;
  try {
    sessionStorage.setItem("scalius_checkout_payment_method", methodId);
  } catch {
    // fall back to the merchant default when storage is unavailable
  }
}

export function readCheckoutPaymentSelection(): string | null {
  try {
    const methodId = sessionStorage.getItem("scalius_checkout_payment_method");
    return methodId && PAYMENT_METHOD_ID.test(methodId) ? methodId : null;
  } catch {
    return null;
  }
}

/** Updates an existing checkout transfer: a string sets the field, null removes it. */
export function syncCheckoutTransferSession(
  values: Record<string, string | null>,
): boolean {
  try {
    const raw = sessionStorage.getItem("scalius_checkout_data");
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const next = { ...(parsed as Record<string, unknown>) };
    for (const field of CHECKOUT_TRANSFER_SYNC_FIELDS) {
      const value = values[field];
      if (typeof value === "string") next[field] = value.slice(0, 50_000);
      else if (value === null) delete next[field];
    }
    sessionStorage.setItem("scalius_checkout_data", JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

export function writeCheckoutTransferSession(
  checkoutData: Record<string, unknown>,
  gatewaysJson: string,
): { ok: true } | { ok: false; copyKey: "checkoutStorageBlockedText" } {
  const checkoutDataJson = JSON.stringify(checkoutData);

  try {
    sessionStorage.setItem("scalius_checkout_data", checkoutDataJson);

    if (sessionStorage.getItem("scalius_checkout_data") !== checkoutDataJson) {
      throw new Error("Checkout transfer storage was not persisted.");
    }
    const owner = currentDraftOwner ?? readStoredDraft()?.owner;
    if (owner && owner !== "customer" && !owner.includes("@")) localStorage.setItem(CHECKOUT_OWNER_KEY, owner);
  } catch {
    try {
      removeSessionKeys(CHECKOUT_TRANSFER_KEYS);
    } catch {
      // ignore cleanup failures after storage denial
    }

    // The page says why in its own words (the checkout language).
    return { ok: false, copyKey: "checkoutStorageBlockedText" };
  }

  try {
    sessionStorage.setItem("scalius_checkout_gateways", gatewaysJson);

    if (sessionStorage.getItem("scalius_checkout_gateways") !== gatewaysJson) {
      throw new Error("Checkout gateway transfer storage was not persisted.");
    }
  } catch {
    try {
      removeSessionKeys(["scalius_checkout_gateways"]);
    } catch {
      // ignore optional gateway snapshot cleanup failures
    }
  }

  return { ok: true };
}

/** This browser's checkout identity, or null before one is begun (or when storage is blocked). */
export function readCheckoutId(): string | null {
  try {
    return localStorage.getItem(CHECKOUT_ID_KEY);
  } catch {
    return null;
  }
}

/** The checkout identity, begun with `create` when there is none; every tab of this browser shares it. */
export function ensureCheckoutId(create: () => string): string {
  const existing = readCheckoutId();
  if (existing) return existing;
  const checkoutId = create();
  try {
    localStorage.setItem(CHECKOUT_ID_KEY, checkoutId);
  } catch {
    // Blocked storage: this page keeps the identity it shows; a reload begins another.
  }
  return checkoutId;
}

export function clearCheckoutSession(): void {
  clearCheckoutAttemptSession();
}

export function clearCheckoutAttemptSession(options?: {
  preserveFormDraft?: boolean;
}): void {
  try {
    clearCheckoutTransferSession();
    if (options?.preserveFormDraft !== true) clearCheckoutFormDraft();
    for (const key of CHECKOUT_RUNTIME_KEYS) localStorage.removeItem(key);
  } catch {
    // ignore storage access errors
  }
}

function checkoutRecoveryBaseOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "https://storefront.local";
}

function normalizeCheckoutRecoveryGateway(value: unknown): CheckoutRecoveryGateway | null {
  return isPaymentMethodIdShape(value) ? value : null;
}

function normalizeHostedPaymentRecoveryHref(
  href: string,
  expectedGateway?: string | null,
): Pick<HostedPaymentRecoverySession, "href" | "gateway" | "orderId"> | null {
  try {
    const baseOrigin = checkoutRecoveryBaseOrigin();
    const url = new URL(href, baseOrigin);
    if (url.origin !== baseOrigin) return null;
    if (logicalPathname(url.pathname) !== "/order-success") return null;

    const storedGateway = normalizeCheckoutRecoveryGateway(expectedGateway);
    const queryGateway = normalizeCheckoutRecoveryGateway(url.searchParams.get("payment"));
    const gateway = storedGateway ?? queryGateway;
    if (!gateway || (queryGateway && queryGateway !== gateway)) return null;
    if (
      url.searchParams.has("token") ||
      url.searchParams.has("receipt_token") ||
      url.searchParams.has("receiptToken")
    ) {
      return null;
    }
    const orderId = url.searchParams.get("orderId")?.trim() ?? "";
    if (!orderId) return null;

    return {
      href: `${url.pathname}${url.search}`,
      gateway,
      orderId,
    };
  } catch {
    return null;
  }
}

function normalizeCheckoutId(checkoutData: Record<string, unknown> | undefined): string | null {
  const value = checkoutData?.checkoutRequestId ?? checkoutData?.checkoutId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

type FingerprintLine = {
  key: string;
  productId: string;
  variantId: string | null;
  quantity: number;
};

export function fingerprintCheckoutCart(value: unknown): string | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const lines = Object.entries(parsed as Record<string, unknown>)
    .map<FingerprintLine | null>(([key, raw]) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const item = raw as Record<string, unknown>;
      const productId = typeof item.id === "string" ? item.id.trim() : "";
      const variantId = typeof item.variantId === "string" && item.variantId.trim()
        ? item.variantId.trim()
        : null;
      const quantity = typeof item.quantity === "number" && Number.isFinite(item.quantity)
        ? Math.max(1, Math.floor(item.quantity))
        : 1;
      return productId ? { key, productId, variantId, quantity } : null;
    })
    .filter((line): line is FingerprintLine => line !== null)
    .sort((left, right) => left.key.localeCompare(right.key));

  return lines.length > 0 ? JSON.stringify(lines) : null;
}

export function matchesCheckoutRecoveryCart(
  recovery: HostedPaymentRecoverySession | null | undefined,
  cartItems: unknown,
): boolean {
  return Boolean(
    recovery?.cartFingerprint &&
    recovery.cartFingerprint === fingerprintCheckoutCart(cartItems),
  );
}

export function matchesCheckoutRecoverySession(
  recovery: HostedPaymentRecoverySession | null | undefined,
  cartItems: unknown,
): boolean {
  if (!matchesCheckoutRecoveryCart(recovery, cartItems)) return false;
  if (!recovery?.checkoutId) return true;
  try {
    return readCheckoutId() === recovery.checkoutId;
  } catch {
    return false;
  }
}

export function writeHostedPaymentRecoverySession(
  href: string | undefined,
  checkoutData?: Record<string, unknown>,
  gateway?: string | null,
): boolean {
  if (!href) return false;
  const normalized = normalizeHostedPaymentRecoveryHref(href, gateway);
  if (!normalized) return false;
  const previous = readHostedPaymentRecoverySession();
  const canPreservePrevious = previous?.orderId === normalized.orderId;
  const hasCheckoutIdentity = Boolean(
    checkoutData && (
      Object.prototype.hasOwnProperty.call(checkoutData, "checkoutRequestId") ||
      Object.prototype.hasOwnProperty.call(checkoutData, "checkoutId")
    ),
  );
  const hasCartSnapshot = Boolean(
    checkoutData && Object.prototype.hasOwnProperty.call(checkoutData, "cartItems"),
  );
  const recovery: HostedPaymentRecoverySession = {
    ...normalized,
    checkoutId: hasCheckoutIdentity
      ? normalizeCheckoutId(checkoutData)
      : canPreservePrevious ? previous.checkoutId : null,
    cartFingerprint: hasCartSnapshot
      ? fingerprintCheckoutCart(checkoutData?.cartItems)
      : canPreservePrevious ? previous.cartFingerprint : null,
    createdAt: Date.now(),
  };

  try {
    localStorage.setItem(
      HOSTED_PAYMENT_RECOVERY_STORAGE_KEY,
      JSON.stringify(recovery),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearHostedPaymentRecoverySession(): void {
  try {
    localStorage.removeItem(HOSTED_PAYMENT_RECOVERY_STORAGE_KEY);
  } catch {
    // ignore storage access errors
  }
  try {
    sessionStorage.removeItem(HOSTED_PAYMENT_RECOVERY_STORAGE_KEY);
  } catch {
    // ignore storage access errors
  }
}

export function readHostedPaymentRecoverySession(
  now = Date.now(),
): HostedPaymentRecoverySession | null {
  try {
    const localRaw = localStorage.getItem(HOSTED_PAYMENT_RECOVERY_STORAGE_KEY);
    const sessionRaw = sessionStorage.getItem(HOSTED_PAYMENT_RECOVERY_STORAGE_KEY);
    const raw = localRaw ?? sessionRaw;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<HostedPaymentRecoverySession>;
    if (
      typeof parsed.href !== "string" ||
      typeof parsed.createdAt !== "number" ||
      now - parsed.createdAt > HOSTED_PAYMENT_RECOVERY_TTL_MS
    ) {
      clearHostedPaymentRecoverySession();
      return null;
    }

    const normalized = normalizeHostedPaymentRecoveryHref(parsed.href, parsed.gateway);
    if (
      !normalized ||
      normalized.gateway !== parsed.gateway ||
      (typeof parsed.orderId === "string" && parsed.orderId !== normalized.orderId)
    ) {
      clearHostedPaymentRecoverySession();
      return null;
    }

    const recovery: HostedPaymentRecoverySession = {
      ...normalized,
      checkoutId: typeof parsed.checkoutId === "string" ? parsed.checkoutId : null,
      cartFingerprint: typeof parsed.cartFingerprint === "string"
        ? parsed.cartFingerprint
        : null,
      createdAt: parsed.createdAt,
    };
    if (!localRaw && sessionRaw) {
      try {
        localStorage.setItem(HOSTED_PAYMENT_RECOVERY_STORAGE_KEY, JSON.stringify(recovery));
        sessionStorage.removeItem(HOSTED_PAYMENT_RECOVERY_STORAGE_KEY);
      } catch {
        // Keep the session copy when durable storage is unavailable.
      }
    }
    return recovery;
  } catch {
    clearHostedPaymentRecoverySession();
    return null;
  }
}
