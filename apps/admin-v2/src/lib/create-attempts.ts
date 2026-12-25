import { newRequestKey } from "./intent-request-key";

/**
 * The API paths where a POST makes a new record (`+` is an id), below
 * `/api/v1/admin`. A create that takes a request key in its body (an order, a
 * gift card) sends its own and is not here; create-attempts.test.ts fails for
 * a new create of the API that is in neither.
 */
export const CREATE_PATHS = [
  "agent-access/tokens", "analytics", "attributes", "attributes/+/normalized-values", "attributes/+/values", "attributes/groups",
  "auth/users", "brands", "categories", "collections", "custom-field-definitions", "customers", "customers/+/addresses",
  "customers/segments", "discounts", "fraud-checker", "inventory/locations",
  "media/folders", "media/uploads/import-url", "navigation/menus", "navigation/menus/+/items", "objects/types",
  "orders/+/timeline", "pages", "price-lists", "products", "products/+/digital-assets", "products/+/duplicate", "products/+/variants",
  "rbac/roles", "resources/inventory-transfers", "resources/purchase-orders", "resources/suppliers", "resources/tax-classes", "resources/tax-rates", "resources/tax-regions", "settings/checkout-languages", "settings/delivery-locations", "settings/delivery-providers", "settings/languages",
  "settings/markets", "settings/shipping-methods", "settings/shipping-methods/profiles",
  "url-redirects", "warranty-policies", "webhooks",
] as const;
const CREATE_PATH = new RegExp(`/api/v1/admin/(?:${CREATE_PATHS.join("|").replaceAll("+", "[^/]+")})/?$`);

export const isCreatePath = (path: string): boolean => CREATE_PATH.test(path);

interface Attempt {
  key: string;
  body: string | null;
  /** Sends still waiting for an answer. */
  sending: number;
}

/** The attempts at each path whose outcome nobody knows yet. */
const attempts = new Map<string, Attempt[]>();
const storageKey = (path: string) => `scalius.dashboard.create:${path}`;

/** An attempt a reload cut off: its page comes back with the draft, so its key must too. */
function attemptsAt(path: string): Attempt[] {
  const known = attempts.get(path);
  if (known) return known;
  let key: string | null = null;
  try {
    key = globalThis.sessionStorage?.getItem(storageKey(path)) ?? null;
  } catch {
    // Storage blocked: the key lasts as long as the page.
  }
  const list: Attempt[] = key ? [{ key, body: null, sending: 0 }] : [];
  attempts.set(path, list);
  return list;
}

function remember(path: string, open: readonly Attempt[]): void {
  try {
    const last = open.at(-1);
    if (last) globalThis.sessionStorage?.setItem(storageKey(path), last.key);
    else globalThis.sessionStorage?.removeItem(storageKey(path));
  } catch {
    // As above.
  }
}

/** Refusals given before the request was read: they say nothing about an earlier send. */
const NOT_READ = new Set([401, 403, 408, 425, 429]);

/**
 * What the server says of a key's first send → the refusal a page shows
 * (`i18n/api-refusals.ts`). A 422 of its own: pages read a 409 as "someone
 * else changed this", and a page's own key ends on `idempotency_key_reused`.
 */
const FIRST_TRY: Readonly<Record<string, string>> = {
  idempotency_key_reused: "create_already_saved",
  idempotency_in_progress: "create_still_saving",
  idempotency_outcome_unknown: "create_maybe_saved",
  idempotency_secret_not_replayed: "create_secret_shown",
};

async function refusalCode(answer: Response): Promise<string | undefined> {
  const body = await answer.clone().json().catch(() => null) as { error?: { code?: string } } | null;
  return body?.error?.code;
}

/**
 * Sends a create so that a lost answer never makes a second record. The
 * attempt keeps one `Idempotency-Key` until the server settles it: the same
 * form saved again gets the first answer, and a changed one is refused when
 * the first was saved after all. Every create goes through here (lib/api.ts),
 * so no page has to remember it.
 */
export async function sendCreate(path: string, body: string, send: (key: string) => Promise<Response>): Promise<Response> {
  const open = attemptsAt(path);
  let attempt = open.find((item) => item.body === body) ?? open.find((item) => item.sending === 0);
  if (!attempt) {
    attempt = { key: newRequestKey(), body, sending: 0 };
    open.push(attempt);
  }
  attempt.body = body;
  attempt.sending += 1;
  remember(path, open);
  try {
    const answer = await send(attempt.key);
    const firstTry = answer.ok ? undefined : FIRST_TRY[await refusalCode(answer) ?? ""];
    // Settled: the record was made, or the server did nothing and says so.
    if (answer.ok || (answer.status < 500 && !NOT_READ.has(answer.status) && firstTry !== "create_still_saving")) {
      if (open.includes(attempt)) open.splice(open.indexOf(attempt), 1);
      remember(path, open);
    }
    return firstTry ? Response.json({ success: false, error: { code: firstTry, message: firstTry } }, { status: 422 }) : answer;
  } finally {
    attempt.sending -= 1;
  }
}
