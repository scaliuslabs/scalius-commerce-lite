import { trimTrailingCharacter } from "@scalius/plugin-sdk";
// The Bangladesh couriers behind the courier port: Pathao and Steadfast.
// Moved from core (packages/core/src/modules/delivery/couriers/{pathao,
// steadfast}.ts, status-mapper.ts and the routes/webhooks/{pathao,steadfast}
// routes) with the same requests, the same status mapping and the same
// webhook authentication. The transport is the app's `ctx.http` (the hosts
// in the manifest's `allowedHosts`).
//
// - Pathao: API V2.0 (its key: pathao-client.ts), the store's places
//   mapped to Pathao's numeric city/zone/area ids (the platform reads them
//   from `externalIds.pathao` and refuses a booking without city and zone
//   before anything is written: the manifest's `locations`), whole-taka
//   cash on delivery, weight in kg. No lookup by order number.
// - Steadfast: API key and secret key headers, a full-text address, and a
//   positive lookup by the order number (its invoice), which recovers a
//   booking whose answer was lost.
//
// Tracking pushes reach `verifyWebhook` through the platform's courier
// webhook route (and the old /webhooks/pathao and /webhooks/steadfast URLs):
// the platform applies the update once; this file only authenticates and
// reads the push. Pathao's answer carries the merchant's secret header (its
// integration check); Steadfast's is its expected JSON.
//
// Errors are `ProviderError`s with merchant-safe messages: never a
// credential, a provider body or the buyer's phone. Nothing here logs.

import {
  ProviderError,
  defineCourierProvider,
  type CourierShipmentInput,
  type CourierShipmentStatus,
  type CourierTracking,
  type CourierWebhook,
  type CourierWebhookReply,
  type AppText,
  type PluginContext,
  type ProviderHttpRequest,
} from "@scalius/plugin-sdk";
import { SETTING_MISSING_CODE, ServiceHttpError, UnexpectedAnswer, isObject, optionalText, parseJsonObject, platformErrorCode, requireText } from "./common";
import { toLocalPhone } from "./fraud";
import { PATHAO_KEY_REFUSED, pathaoClient } from "./pathao-client";

export const STEADFAST_HOSTS = ["portal.packzy.com"];

type Details = NonNullable<CourierTracking["details"]>;

// ── Status mapping ────────────────────────────────────────────────────────

/** Pathao's delivery types by the service our rates name. */
const PATHAO_SERVICES: Record<string, number> = { regular: 48, express: 12 };

/** A courier's status: the state it is, and what it says to staff. */
type Told = readonly [state: CourierShipmentStatus, en: string, bn: string];

// Pathao: webhook event names ("order.pickup-cancelled") and the order info
// endpoint's `order_status_slug` and `order_status` ("Pickup Cancel",
// "Pickup_Cancelled") share one table. `incomplete` is ours, for a booking
// Pathao marks `is_incomplete`.
// None of these words is in a public Pathao document: Pathao lists them behind
// the merchant login (merchant.pathao.com/courier/developer-api). Add one only
// from there or from a real answer. Any other is `unknown`, and staff are told
// that Pathao said something new.
const PATHAO_STATUS: Record<string, Told> = {
  created: ["pending", "Booked", "বুকিং হয়েছে"],
  updated: ["pending", "Booking changed", "বুকিং বদলানো হয়েছে"],
  pending: ["pending", "Waiting", "অপেক্ষমাণ"],
  incomplete: ["pending", "Booked, but the city and zone were not found. Correct the address in Pathao's panel", "বুকিং হয়েছে, কিন্তু শহর ও জোন পাওয়া যায়নি। Pathao-র প্যানেলে ঠিকানা ঠিক করুন"],
  pickup_requested: ["pending", "Pickup requested", "পিকআপের অনুরোধ গেছে"],
  assigned_for_pickup: ["pickup_assigned", "A rider will pick it up", "পিকআপের রাইডার ঠিক হয়েছে"],
  picked: ["picked_up", "Picked up", "পিকআপ হয়েছে"],
  pickup: ["picked_up", "Picked up", "পিকআপ হয়েছে"],
  pickup_failed: ["pickup_failed", "Not picked up", "পিকআপ হয়নি"],
  pickup_cancel: ["cancelled", "Pickup cancelled", "পিকআপ বাতিল"],
  pickup_cancelled: ["cancelled", "Pickup cancelled", "পিকআপ বাতিল"],
  at_the_sorting_hub: ["in_transit", "At the sorting hub", "সর্টিং হাবে আছে"],
  in_transit: ["in_transit", "On the way", "পথে আছে"],
  received_at_last_mile_hub: ["in_transit", "At the hub near the customer", "কাস্টমারের কাছের হাবে পৌঁছেছে"],
  assigned_for_delivery: ["out_for_delivery", "Out for delivery", "ডেলিভারির জন্য বের হয়েছে"],
  delivered: ["delivered", "Delivered", "ডেলিভারি হয়েছে"],
  partial_delivery: ["partial_delivered", "Part of it delivered", "আংশিক ডেলিভারি হয়েছে"],
  partial_delivered: ["partial_delivered", "Part of it delivered", "আংশিক ডেলিভারি হয়েছে"],
  return: ["returned", "Returned", "ফেরত এসেছে"],
  returned: ["returned", "Returned", "ফেরত এসেছে"],
  delivery_failed: ["delivery_failed", "Not delivered", "ডেলিভারি হয়নি"],
  on_hold: ["on_hold", "On hold", "আটকে আছে"],
  paid: ["delivered", "Delivered, and its cash paid to you", "ডেলিভারি হয়েছে, টাকাও আপনাকে দেওয়া হয়েছে"],
  payment_invoice: ["delivered", "Delivered, and its cash is on an invoice", "ডেলিভারি হয়েছে, টাকা ইনভয়েসে উঠেছে"],
  paid_return: ["returned", "Returned; the customer paid the delivery", "ফেরত এসেছে; ডেলিভারি চার্জ কাস্টমার দিয়েছেন"],
  exchange: ["delivered", "Exchanged", "বদলে দেওয়া হয়েছে"],
  exchanged: ["delivered", "Exchanged", "বদলে দেওয়া হয়েছে"],
};

// Steadfast: every word is in its public API document
// (docs.google.com/document/d/e/2PACX-1vTi0sTyR353xu1AK0nR8E_WKe5onCkUXGEf8ch8uoJy9qxGfgGnboSIkNosjQ0OOdXkJhgGuAsWxnIh/pub).
// An "approval pending" one waits for Steadfast's own admin, who may decide
// otherwise: the parcel is still out, and the order waits for the approved word.
// Its `pending` covers the whole trip and it has no word for a parcel that is
// back, so `cancelled` never says that a parcel stayed in the shop.
const STEADFAST_STATUS: Record<string, Told> = {
  pending: ["pending", "Waiting", "অপেক্ষমাণ"],
  in_review: ["pending", "Checking the booking", "বুকিং যাচাই চলছে"],
  hold: ["on_hold", "On hold", "আটকে আছে"],
  delivered: ["delivered", "Delivered", "ডেলিভারি হয়েছে"],
  delivered_approval_pending: ["out_for_delivery", "Delivered, not approved yet", "ডেলিভারি হয়েছে, অনুমোদন বাকি"],
  partial_delivered: ["partial_delivered", "Part of it delivered", "আংশিক ডেলিভারি হয়েছে"],
  partial_delivered_approval_pending: ["out_for_delivery", "Part of it delivered, not approved yet", "আংশিক ডেলিভারি হয়েছে, অনুমোদন বাকি"],
  cancelled: ["returning", "Cancelled", "বাতিল"],
  cancelled_approval_pending: ["on_hold", "Cancelled, not approved yet", "বাতিল, অনুমোদন বাকি"],
  unknown: ["unknown", "It doesn't know: ask its support", "নিজেও জানে না: সাপোর্টে জিজ্ঞেস করুন"],
  unknown_approval_pending: ["unknown", "It doesn't know: ask its support", "নিজেও জানে না: সাপোর্টে জিজ্ঞেস করুন"],
};

const words = (told: Record<string, Told>, prefix = "") => Object.fromEntries(Object.entries(told).map(([code, [, en, bn]]) => [`${prefix}${code}`, { en, bn }]));
/** What each courier's codes say, for the manifest's `statusWords`. */
export const STATUS_WORDS = {
  pathao: { ...words(PATHAO_STATUS), ...words(PATHAO_STATUS, "order_") },
  steadfast: words(STEADFAST_STATUS),
};

export function mapPathaoStatus(raw: string): CourierShipmentStatus {
  return PATHAO_STATUS[raw.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^order_/, "")]?.[0] ?? "unknown";
}

export function mapSteadfastStatus(raw: string): CourierShipmentStatus {
  return STEADFAST_STATUS[raw.toLowerCase()]?.[0] ?? "unknown";
}

// ── Shared pieces ─────────────────────────────────────────────────────────

/** A courier's own facts as the port keeps them: flat values, no contact data. */
function flatDetails(value: unknown, omit: readonly string[] = []): Details {
  const details: Details = {};
  if (!isObject(value)) return details;
  for (const [key, field] of Object.entries(value)) {
    if (key.length > 64 || omit.includes(key) || key.startsWith("recipient")) continue;
    if (typeof field === "string") details[key] = field.slice(0, 500);
    else if ((typeof field === "number" && Number.isFinite(field)) || typeof field === "boolean" || field === null) details[key] = field;
    if (Object.keys(details).length >= 40) break;
  }
  return details;
}

/** Major units of the order currency, as the couriers take cash on delivery. */
function codMajor(input: Pick<CourierShipmentInput, "codAmountMinor" | "decimalPlaces">): number {
  return input.codAmountMinor / 10 ** input.decimalPlaces;
}

/** Constant-time comparison of a presented secret with the configured one. */
function sameSecret(presented: string, expected: string): boolean {
  const a = new TextEncoder().encode(presented);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}

const now = () => new Date().toISOString();

/**
 * One push's identity: what it says, and when the courier says it. A status
 * comes again (a second attempt after a failed one), so without a time there
 * is no id, and the platform applies the push as it stands.
 */
function pushEventId(what: string, ...times: unknown[]): { eventId?: string } {
  const at = times.find((time) => (typeof time === "string" && time.trim()) || typeof time === "number");
  return at === undefined ? {} : { eventId: clip(`${what}:${String(at).trim()}`, 200) };
}
const clip = (value: string, max: number) => value.slice(0, max);
/** The order ID the courier echoes from the booking: the platform refuses a consignment of another order. */
const echoedOrderId = (value: unknown) => (typeof value === "string" && value.trim() ? clip(value.trim(), 256) : undefined);
const rejected = (reason: string, rejectStatus = 400): CourierWebhook => ({ status: "invalid", reason, rejectStatus });

// ── Pathao ────────────────────────────────────────────────────────────────

const PATHAO_UNKNOWN = "Pathao shipment outcome is unknown. Check the courier account for confirmation before another shipment is created.";
// ponytail: Bound store-list setup calls; prefer provider-side lookup before raising this ceiling.
const MAX_PATHAO_STORE_PAGES = 10;

/**
 * An accepted answer's `data`, else null. V1 also gave the HTTP status in a
 * body `code`; where one stands it must agree.
 */
function pathaoData(ok: boolean, answer: unknown): Record<string, unknown> | null {
  if (!ok || !isObject(answer) || !isObject(answer.data)) return null;
  return answer.code === undefined || (typeof answer.code === "number" && answer.code >= 200 && answer.code < 300) ? answer.data : null;
}

/** Pathao's word for a parcel, or ours while it waits with a city and zone Pathao did not find. */
const pathaoWord = (word: string, facts: Record<string, unknown>) =>
  facts.is_incomplete === true && mapPathaoStatus(word) === "pending" ? "incomplete" : word;

/** Inside a run's 10 s at small capacity, so a slow courier is named by our words and not cut off with the run. */
const TEST_TIMEOUT_MS = 8_000;

/**
 * A failed connection test the merchant can act on, never naming a value.
 * The courier refusing the saved credentials is told apart from the courier
 * not answering: an outage is never reported as wrong credentials, and
 * nothing the merchant saved changes either way. No answer (a time limit, a
 * fault or limit on the courier's side) is thrown as `retryable`, which the
 * platform reads as silence: it never takes a working courier away.
 */
export function connectionTestFailure(courier: string, credentials: string, failure: unknown): { ok: false; message: AppText } {
  const unchanged = "Your saved settings are unchanged.";
  const silent = (message: string) => new ProviderError("retryable", message, { code: "courier_no_answer" });
  // Our own sentence says what to do, never "couldn't be reached". Only a
  // missing setting is one to save; any other names its own fix.
  if (failure instanceof ProviderError) {
    if (failure.category === "retryable") throw failure;
    return {
      ok: false,
      message: failure.code === SETTING_MISSING_CODE ? `${failure.message} Save it in ${courier}'s settings, then test again.` : failure.text,
    };
  }
  if (failure instanceof ServiceHttpError) {
    const { status } = failure;
    if (status === 400 || status === 401 || status === 403 || status === 422) {
      return { ok: false, message: `${courier} refused the saved ${credentials} (HTTP ${status}). Check them, and that the API address is the same environment (sandbox or live) as the account, then test again.` };
    }
    if (status === 429) throw silent(`${courier} is limiting requests (HTTP 429). ${unchanged} Test again in a few minutes.`);
    if (status >= 500) throw silent(`${courier} didn't answer (HTTP ${status}). This is on ${courier}'s side. ${unchanged} Test again later.`);
    return { ok: false, message: `${courier} answered HTTP ${status} at the saved API address. Check the API address setting, then test again.` };
  }
  // An answer that isn't the JSON the API documents (a parking page, an HTML error).
  if (failure instanceof UnexpectedAnswer || failure instanceof SyntaxError) {
    return { ok: false, message: `${courier} answered in a form the app doesn't recognise. Check that the API address points at ${courier}'s API, then test again.` };
  }
  // The address answers, or would have: a time limit says nothing about it.
  if (platformErrorCode(failure) === "http_timeout") throw silent(`${courier} took too long to answer. ${unchanged} Test again later.`);
  return { ok: false, message: `${courier} couldn't be reached at the saved API address. Check the API address, or test again later if ${courier} is down. ${unchanged}` };
}

/** The note the rider reads, led by the number the buyer knows the order by: the courier's own order field holds the reference it is looked up by. */
function riderNote(input: CourierShipmentInput): string | undefined {
  return [input.orderNumber ? `Order #${input.orderNumber}` : null, input.note].filter(Boolean).join(". ") || undefined;
}

const TOO_LONG = {
  name: {
    en: "{courier} takes a name of at most {max} characters, and this one has {length}. Shorten the name in the order's delivery address, then book again.",
    bn: "{courier} নামে সর্বোচ্চ {max} অক্ষর নেয়, আর এটিতে আছে {length}। অর্ডারের ডেলিভারি ঠিকানায় নামটি ছোট করে আবার বুক করুন।",
  },
  address: {
    en: "{courier} takes an address of at most {max} characters, and this one has {length}. Shorten the address on the order, then book again.",
    bn: "{courier} ঠিকানায় সর্বোচ্চ {max} অক্ষর নেয়, আর এটিতে আছে {length}। অর্ডারের ঠিকানাটি ছোট করে আবার বুক করুন।",
  },
  /** Steadfast has no field for the area and city: they stand in the address. */
  fullAddress: {
    en: "{courier} takes an address of at most {max} characters, and this one has {length} with its area and city. Shorten the address on the order, then book again.",
    bn: "{courier} ঠিকানায় সর্বোচ্চ {max} অক্ষর নেয়, আর এলাকা ও শহরসহ এটিতে আছে {length}। অর্ডারের ঠিকানাটি ছোট করে আবার বুক করুন।",
  },
} as const;

/** Refuses, before anything is sent, what the courier's document says it does not take. Never cut: the end of an address is where the parcel goes. */
function refuseLonger(courier: string, what: keyof typeof TOO_LONG, value: string, max: number): void {
  const { length } = [...value];
  if (length > max) throw new ProviderError("declined", { words: TOO_LONG[what], values: { courier, max, length } }, { code: "courier_text_too_long" });
}

/** Pathao quotes its fee in taka: minor units, or null when it is not a usable amount. */
function feeMinor(fee: unknown, decimalPlaces: number): number | null {
  if (typeof fee !== "number" || !Number.isFinite(fee) || fee < 0) return null;
  const minor = Math.round(fee * 10 ** decimalPlaces);
  return Number.isSafeInteger(minor) ? minor : null;
}

const PATHAO_SECRET_HEADER = "x-pathao-merchant-webhook-integration-secret";

/** Pathao bills at least 0.5 kg and carries at most 10 kg a parcel. */
const PATHAO_MIN_KG = 0.5;
const PATHAO_MAX_KG = 10;

/**
 * The weight Pathao is quoted and booked at, one rule for both: the parcel's
 * own weight, else the merchant's default, raised to Pathao's minimum. Null
 * for a parcel over Pathao's maximum, which is neither quoted nor booked;
 * NaN for an unusable default.
 */
function pathaoWeightKg(weightGrams: number | null | undefined, settings: PluginContext["settings"]): number | null {
  const kg = weightGrams ? weightGrams / 1000 : Number(settings.pathao_item_weight ?? PATHAO_MIN_KG);
  if (!Number.isFinite(kg) || kg <= 0) return Number.NaN;
  return kg > PATHAO_MAX_KG ? null : Math.max(PATHAO_MIN_KG, kg);
}

/** How many of an account's stores a connection test names; the rest are counted. */
const STORES_NAMED = 4;

/** The key works and no store is chosen yet: the account's own stores, by the ID to save and their name. */
function chooseStore(stores: Array<Record<string, unknown>>, total: unknown): { ok: boolean; message: AppText } {
  const open = stores.filter((store) => Number(store.is_active ?? 1) !== 0);
  if (open.length === 0) {
    return {
      ok: false,
      message: {
        en: "The key works, but this Pathao account has no active store yet. Add one in the Pathao merchant panel, then test again.",
        bn: "কী কাজ করছে, কিন্তু এই Pathao অ্যাকাউন্টে এখনো কোনো সক্রিয় স্টোর নেই। Pathao মার্চেন্ট প্যানেলে একটি যোগ করে আবার টেস্ট করুন।",
      },
    };
  }
  const list = open.slice(0, STORES_NAMED).map((store) => {
    const name = typeof store.store_name === "string" ? store.store_name.trim().slice(0, 40) : "";
    return name ? `${String(store.store_id)} (${name})` : String(store.store_id);
  }).join(", ");
  const more = (Number.isSafeInteger(total) ? Math.max(Number(total) - (stores.length - open.length), open.length) : open.length) - Math.min(open.length, STORES_NAMED);
  return {
    ok: true,
    message: {
      words: more > 0
        ? { en: "The key works. Now save the ID of the store parcels leave from: {list}, and {more} more in the Pathao merchant panel.", bn: "কী কাজ করছে। এবার যে স্টোর থেকে পার্সেল যায় তার আইডি সেভ করুন: {list}, Pathao মার্চেন্ট প্যানেলে আরও {more}টি আছে।" }
        : { en: "The key works. Now save the ID of the store parcels leave from: {list}.", bn: "কী কাজ করছে। এবার যে স্টোর থেকে পার্সেল যায় তার আইডি সেভ করুন: {list}।" },
      values: { list, ...(more > 0 ? { more } : {}) },
    },
  };
}

const pathao = defineCourierProvider({
  async rates(input, ctx) {
    if (input.destination.country !== "BD" || input.currency !== "BDT" || input.decimalPlaces !== 2) return { rates: [] };
    const city = Number(input.destination.placeIds?.city);
    const zone = Number(input.destination.placeIds?.zone);
    if (![city, zone].every((id) => Number.isSafeInteger(id) && id > 0)) {
      throw new ProviderError("declined", "Pathao requires mapped city and zone IDs before quoting delivery.", { code: "pathao_locations" });
    }
    const storeId = Number(optionalText(ctx, "pathao_store_id"));
    const deliveryType = Number(ctx.settings.pathao_delivery_type ?? 48);
    const itemType = Number(ctx.settings.pathao_item_type ?? 2);
    // Quoted at the weight a booking sends (`pathaoWeightKg`).
    const weight = pathaoWeightKg(input.parcel.weightGrams, ctx.settings);
    if (!Number.isSafeInteger(storeId) || storeId <= 0 || ![48, 12].includes(deliveryType) || ![1, 2].includes(itemType) || Number.isNaN(weight)) {
      throw new ProviderError("misconfigured", "Check Pathao's store, delivery type, item type and weight settings.", { code: "pathao_rates_settings" });
    }
    if (weight === null) return { rates: [] };
    try {
      const response = await pathaoClient(ctx).send("/v2/merchant/price-plan", {
        store_id: storeId, item_type: itemType, delivery_type: deliveryType, item_weight: weight, recipient_city: city, recipient_zone: zone,
      });
      const data = pathaoData(response.ok, await response.json());
      const amountMinor = feeMinor(data?.final_price, input.decimalPlaces);
      if (!data || amountMinor === null) throw new Error("Invalid Pathao price plan");
      if (input.cod && Number(data.cod_enabled) !== 1) return { rates: [] };
      // This is transport only: COD settlement fees depend on the eventual collection amount, not cart line totals.
      return { rates: [{ service: Object.keys(PATHAO_SERVICES).find((service) => PATHAO_SERVICES[service] === deliveryType)!, name: deliveryType === 12 ? "Pathao Express" : "Pathao Regular", amountMinor, estimatedDays: null }] };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("retryable", "Pathao could not quote delivery. Try again or choose another delivery method.", { code: "pathao_rates_failed" });
    }
  },

  async testConnection(_input, ctx) {
    try {
      const pathao = pathaoClient(ctx, { timeoutMs: TEST_TIMEOUT_MS, askNow: true });
      const storeId = optionalText(ctx, "pathao_store_id");
      for (let page = 1; page <= MAX_PATHAO_STORE_PAGES; page += 1) {
        const answer = await pathao.get<unknown>(`/v2/stores${page > 1 ? `?page=${page}` : ""}`);
        const { data: stores, last_page: lastPage } = isObject(answer) && isObject(answer.data) ? answer.data : {};
        if (!Array.isArray(stores) || !stores.every(isObject) || typeof lastPage !== "number") throw new UnexpectedAnswer();
        if (!storeId) return chooseStore(stores, (answer as { data: Record<string, unknown> }).data.total);
        const configured = stores.find((store) => String(store.store_id) === storeId);
        if (configured && Number(configured.is_active ?? 1) === 0) {
          return { ok: false, message: "Selected Pathao store is inactive. Choose an active store and test again." };
        }
        if (configured && pathao.live && !pathao.renewable) {
          return {
            ok: false,
            message: {
              en: "The API token works, but without the refresh token it stops within about an hour. Save the refresh token Pathao showed with this key, then test again.",
              bn: "এপিআই টোকেনটি কাজ করছে, কিন্তু রিফ্রেশ টোকেন ছাড়া প্রায় এক ঘণ্টার মধ্যে বন্ধ হয়ে যাবে। এই কী-র সাথে Pathao যে রিফ্রেশ টোকেন দেখিয়েছিল সেটি সেভ করে আবার টেস্ট করুন।",
            },
          };
        }
        if (configured) return { ok: true, message: "Connection successful" };
        if (page >= lastPage) {
          return { ok: false, message: "The key works, but the saved store ID isn't one of this Pathao account's stores. Copy the store ID from the Pathao merchant panel, then test again." };
        }
      }
      return { ok: false, message: `The key works, but the saved store ID wasn't in the first ${MAX_PATHAO_STORE_PAGES} pages of this account's Pathao stores. Check the store ID in the Pathao merchant panel.` };
    } catch (error) {
      if (error instanceof ProviderError && error.code === PATHAO_KEY_REFUSED) {
        return {
          ok: false,
          message: {
            en: "Pathao refused the saved key. Check that the API address is the same environment (sandbox or live) as the account the key was made in. If it is, the key has ended: make a new one in Developer's API, API V2.0, API Keys, save it and test again.",
            bn: "সেভ করা কী Pathao নেয়নি। দেখুন এপিআই ঠিকানা আর যে অ্যাকাউন্টে কী বানিয়েছেন দুটোই একই (স্যান্ডবক্স বা লাইভ) কি না। একই হলে কী-র মেয়াদ শেষ: Developer's API, API V2.0, API Keys থেকে নতুন কী বানিয়ে সেভ করে আবার টেস্ট করুন।",
          },
        };
      }
      return connectionTestFailure("Pathao", "API token or its permissions", error);
    }
  },

  async createShipment(input, ctx) {
    const amountToCollect = codMajor(input);
    // Pathao collects whole taka only.
    if (!Number.isSafeInteger(amountToCollect) || amountToCollect < 0) {
      throw new ProviderError("declined", "Pathao requires a whole-taka COD amount. Use another courier for this balance.", { code: "pathao_cod_fraction" });
    }
    // Booked at the weight it was quoted at (`pathaoWeightKg`).
    const weight = pathaoWeightKg(input.parcel.weightGrams, ctx.settings);
    if (weight === null) {
      throw new ProviderError("declined", `Pathao carries parcels up to ${PATHAO_MAX_KG} kg. Split the parcel or use another courier.`, { code: "pathao_weight" });
    }
    const ids = input.recipient.locationIds;
    if (!ids?.city || !ids.zone) {
      throw new ProviderError("declined", "Pathao requires precisely mapped numeric location IDs. Missing mapping for: city, zone. Please configure these in the Delivery Locations settings.", { code: "pathao_locations" });
    }
    // Its "Create an Order": a name to 100 characters, an address to 220.
    const address = [input.recipient.line1, input.recipient.line2].filter(Boolean).join(", ");
    refuseLonger("Pathao", "name", input.recipient.name, 100);
    refuseLonger("Pathao", "address", address, 220);
    let pathao: ReturnType<typeof pathaoClient>;
    let body: Record<string, unknown>;
    try {
      pathao = pathaoClient(ctx);
      // The staff's booking choices (the declared `bookingOptions`), else the store's defaults.
      const deliveryType = Number(input.options.deliveryType ?? PATHAO_SERVICES[input.service ?? ""] ?? ctx.settings.pathao_delivery_type ?? 48);
      const itemType = Number(input.options.itemType ?? ctx.settings.pathao_item_type ?? 2);
      if (Number.isNaN(weight)) throw new Error("Unusable Pathao weight");
      // Pathao takes no null: what is not known is left out.
      body = {
        store_id: Number.parseInt(requireText(ctx, "pathao_store_id", "Pathao: store ID"), 10),
        merchant_order_id: input.orderId,
        recipient_name: input.recipient.name,
        recipient_phone: toLocalPhone(input.recipient.phone),
        recipient_address: address || undefined,
        recipient_city: Number(ids.city),
        recipient_zone: Number(ids.zone),
        recipient_area: ids.area ? Number(ids.area) : undefined,
        delivery_type: deliveryType,
        item_type: itemType,
        special_instruction: riderNote(input),
        item_quantity: input.itemCount || 1,
        item_weight: weight,
        item_description: input.itemDescription || undefined,
        amount_to_collect: amountToCollect,
      };
    } catch {
      // Nothing was sent: correcting the setup and booking again is safe.
      throw new ProviderError(
        "retryable",
        "Pathao shipment could not be prepared. Check the provider settings and delivery location mappings before retrying.",
        { code: "pathao_prepare_failed" },
      );
    }

    let status: number;
    let ok: boolean;
    let answer: Record<string, unknown>;
    try {
      const response = await pathao.send("/v2/orders", body, { order: true });
      status = response.status;
      ok = response.ok;
      answer = (await response.json<Record<string, unknown>>()) ?? {};
    } catch (error) {
      // No usable key: Pathao booked nothing (its 401 is an answer too).
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("retryable", PATHAO_UNKNOWN, { uncertain: true, code: "pathao_outcome_unknown" });
    }
    const data = pathaoData(ok, answer);
    // The id is the booking: without a status word the parcel is booked and its status unknown.
    if (typeof data?.consignment_id === "string" && data.consignment_id.trim()) {
      const said = pathaoWord(typeof data.order_status === "string" ? data.order_status : "", data);
      return {
        externalId: data.consignment_id,
        trackingId: data.consignment_id,
        status: mapPathaoStatus(said),
        rawStatus: clip(said, 100),
        chargeMinor: feeMinor(data.delivery_fee, input.decimalPlaces),
        label: null,
        details: flatDetails(data),
      };
    }
    // Only an explicit rejection proves that creating a corrected shipment is safe.
    const code = answer.code ?? status;
    if (typeof code === "number" && [400, 401, 403, 404, 422].includes(code) && (ok || status === code)) {
      throw new ProviderError(
        "declined",
        `Pathao rejected the shipment (HTTP ${status}). Check the shipment details and provider settings before retrying.`,
        { code: "pathao_rejected" },
      );
    }
    throw new ProviderError("retryable", PATHAO_UNKNOWN, { uncertain: true, code: "pathao_outcome_unknown" });
  },

  async trackShipment({ externalId }, ctx) {
    try {
      const response = await pathaoClient(ctx).send(`/v2/orders/${encodeURIComponent(externalId)}/info`);
      const text = await response.text();
      const answer = parseJsonObject(text);
      if (!answer) {
        // Pathao answers some failures with an HTML page.
        const title = /<title>(.*?)<\/title>/.exec(text)?.[1];
        throw new Error(title && (text.includes("<html") || text.includes("<!DOCTYPE"))
          ? `Pathao server error: ${clip(title, 120)}`
          : `Pathao API returned non-JSON (status ${response.status})`);
      }
      const data = pathaoData(response.ok, answer);
      // The slug is Pathao's fixed key for the status; the words beside it may be reworded.
      const said = [data?.order_status_slug, data?.order_status].filter((word): word is string => typeof word === "string" && word !== "");
      const status = said.find((word) => mapPathaoStatus(word) !== "unknown") ?? said[0];
      if (!data || !status) throw new Error(`Failed to check status: HTTP ${response.status}`);
      return { status: mapPathaoStatus(status), rawStatus: clip(status, 100), updatedAt: now(), details: flatDetails(data) };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("retryable", error instanceof Error ? clip(error.message, 300) : "Pathao tracking failed.", { code: "pathao_tracking_failed" });
    }
  },

  /**
   * Pathao sends the merchant's secret as `X-PATHAO-Signature` and expects
   * 202 with the same secret in `X-Pathao-Merchant-Webhook-Integration-Secret`
   * (its integration check sends `webhook_integration`). Without a secret
   * nothing is accepted (503: the push comes back once one is saved).
   */
  async verifyWebhook(request: ProviderHttpRequest, ctx): Promise<CourierWebhook> {
    const secret = optionalText(ctx, "pathao_webhook_secret");
    if (!secret) throw new ProviderError("misconfigured", "Pathao's webhook secret is not set.", { code: "pathao_webhook_secret_missing" });
    const signature = request.headers["x-pathao-signature"];
    if (!signature || !sameSecret(signature, secret)) return { status: "invalid", reason: "Pathao signature missing or wrong." };
    const reply = (body: CourierWebhookReply["body"]): CourierWebhookReply => ({ status: 202, headers: { [PATHAO_SECRET_HEADER]: secret }, body });

    const payload = parseJsonObject(request.rawBody);
    if (!payload) return rejected("The push is not JSON.");
    const event = typeof payload.event === "string" ? payload.event : "";
    if (!event) return rejected("Missing event field");
    if (event === "webhook_integration") {
      return { status: "ignored", reason: "Pathao integration check.", reply: reply({ success: true, message: "Webhook integration verified" }) };
    }
    if (event.startsWith("store.")) {
      return { status: "ignored", reason: "Pathao store event.", reply: reply({ success: true, message: "Store event ignored" }) };
    }
    const consignmentId = typeof payload.consignment_id === "string" || typeof payload.consignment_id === "number" ? String(payload.consignment_id).trim() : "";
    if (!consignmentId) return rejected("Missing consignment_id");

    const orderId = echoedOrderId(payload.merchant_order_id);
    const said = pathaoWord(event, payload);
    const status = mapPathaoStatus(said);
    const details: Details = {};
    if (typeof payload.collected_amount === "number" && Number.isFinite(payload.collected_amount)) details.collectedAmount = payload.collected_amount;
    if (typeof payload.delivery_fee === "number" && Number.isFinite(payload.delivery_fee)) details.deliveryFee = payload.delivery_fee;
    if (typeof payload.reason === "string" && payload.reason) details.lastReason = clip(payload.reason, 500);
    return {
      status: "update",
      ...pushEventId(event, payload.timestamp, payload.updated_at),
      externalId: clip(consignmentId, 256),
      ...(orderId ? { orderId } : {}),
      tracking: { status, rawStatus: clip(said, 100), updatedAt: now(), details },
      reply: reply({ success: true, status }),
    };
  },
});

// ── Steadfast ─────────────────────────────────────────────────────────────

function steadfastHeaders(ctx: PluginContext): { baseUrl: string; headers: Record<string, string> } {
  return {
    baseUrl: trimTrailingCharacter(requireText(ctx, "steadfast_base_url", "Steadfast: API address"), "/"),
    headers: {
      "Api-Key": requireText(ctx, "steadfast_api_key", "Steadfast: API key"),
      "Secret-Key": requireText(ctx, "steadfast_secret_key", "Steadfast: secret key"),
      "Content-Type": "application/json",
    },
  };
}

const STEADFAST_UNKNOWN = "Steadfast shipment outcome is unknown. Check the courier account for confirmation before another shipment is created.";
const STEADFAST_OK = { status: 200, body: { status: "success", message: "Webhook received successfully." } } satisfies CourierWebhookReply;

/** A tracking message's dedup identity: its time, else its words. */
export function steadfastNoteEventId(payload: Record<string, unknown>): string {
  const part = (value: unknown) => {
    const raw = value === undefined || value === null || value === "" ? "unknown" : String(value);
    return trimTrailingCharacter(raw.toLowerCase().replace(/[^a-z0-9:_-]+/g, "-").replace(/-+/g, "-").replace(/^-/, ""), "-").slice(0, 120) || "unknown";
  };
  return `tracking_update:${part(payload.updated_at ?? payload.tracking_message)}`;
}

const steadfastConsignment = (value: unknown) => (Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : null);

const steadfast = defineCourierProvider({
  async testConnection(_input, ctx) {
    try {
      const { baseUrl, headers } = steadfastHeaders(ctx);
      const response = await ctx.http.fetch(`${baseUrl}/get_balance`, { method: "GET", headers, timeoutMs: TEST_TIMEOUT_MS });
      if (!response.ok) throw new ServiceHttpError(response.status);
      const data = await response.json();
      if (!isObject(data)) throw new UnexpectedAnswer();
      if (data.status === 200) return { ok: true, message: "Connection successful" };
      // Steadfast reports a refused key in the body's status.
      throw typeof data.status === "number" && data.status >= 400 ? new ServiceHttpError(data.status) : new UnexpectedAnswer();
    } catch (error) {
      return connectionTestFailure("Steadfast", "API key or secret key", error);
    }
  },

  async createShipment(input, ctx) {
    const { recipient } = input;
    // Its "Placing an order": a name to 100 characters, an address to 250.
    const address = [recipient.line1, recipient.line2, recipient.placeNames.area, recipient.placeNames.zone, recipient.placeNames.city].filter(Boolean).join(", ");
    refuseLonger("Steadfast", "name", recipient.name, 100);
    refuseLonger("Steadfast", "fullAddress", address, 250);
    let request: { baseUrl: string; headers: Record<string, string>; body: string };
    try {
      request = {
        ...steadfastHeaders(ctx),
        body: JSON.stringify({
          invoice: input.orderId,
          recipient_name: recipient.name,
          recipient_phone: toLocalPhone(recipient.phone),
          recipient_address: address,
          cod_amount: codMajor(input),
          note: riderNote(input),
        }),
      };
    } catch {
      throw new ProviderError(
        "retryable",
        "Steadfast shipment could not be prepared. Check the provider settings and shipment details before retrying.",
        { code: "steadfast_prepare_failed" },
      );
    }

    let status: number;
    let ok: boolean;
    let answer: Record<string, unknown>;
    try {
      const response = await ctx.http.fetch(`${request.baseUrl}/create_order`, { method: "POST", headers: request.headers, body: request.body });
      status = response.status;
      ok = response.ok;
      answer = (await response.json<Record<string, unknown>>()) ?? {};
    } catch {
      throw new ProviderError("retryable", STEADFAST_UNKNOWN, { uncertain: true, code: "steadfast_outcome_unknown" });
    }
    const consignment = isObject(answer.consignment) ? answer.consignment : null;
    const consignmentId = consignment?.consignment_id;
    if (ok && answer.status === 200 && Number.isSafeInteger(consignmentId) && Number(consignmentId) > 0) {
      const said = typeof consignment?.status === "string" ? consignment.status : "";
      return {
        externalId: String(consignmentId),
        trackingId: typeof consignment?.tracking_code === "string" && consignment.tracking_code ? consignment.tracking_code : null,
        status: mapSteadfastStatus(said),
        rawStatus: clip(said, 100),
        chargeMinor: null,
        label: null,
        // The booking's facts, without the recipient's contact data.
        details: flatDetails(consignment),
      };
    }
    const code = answer.status;
    if (typeof code === "number" && [400, 401, 403, 404, 422].includes(code) && (ok || status === code)) {
      throw new ProviderError(
        "declined",
        `Steadfast rejected the shipment (HTTP ${status}). Check the shipment details and provider settings before retrying.`,
        { code: "steadfast_rejected" },
      );
    }
    throw new ProviderError("retryable", STEADFAST_UNKNOWN, { uncertain: true, code: "steadfast_outcome_unknown" });
  },

  async trackShipment({ externalId }, ctx) {
    try {
      const { baseUrl, headers } = steadfastHeaders(ctx);
      const response = await ctx.http.fetch(`${baseUrl}/status_by_cid/${encodeURIComponent(externalId)}`, { method: "GET", headers });
      if (!response.ok) throw new Error(`API Error: HTTP ${response.status}`);
      const data = parseJsonObject(await response.text());
      if (!data || typeof data.delivery_status !== "string") throw new Error("Failed to parse API response");
      return { status: mapSteadfastStatus(data.delivery_status), rawStatus: clip(data.delivery_status, 100), updatedAt: now(), details: flatDetails(data) };
    } catch (error) {
      throw new ProviderError("retryable", error instanceof Error ? clip(error.message, 300) : "Steadfast tracking failed.", { code: "steadfast_tracking_failed" });
    }
  },

  // Only Steadfast's own 404 is "not found". A lookup that failed (no answer, a refused key, an error, an answer that
  // can't be read) throws: the platform then keeps the order's booking lock, or a second cash parcel could go out.
  async findShipment({ orderId }, ctx) {
    const { baseUrl, headers } = steadfastHeaders(ctx);
    let status: number;
    let data: Record<string, unknown> | null;
    try {
      const response = await ctx.http.fetch(`${baseUrl}/status_by_invoice/${encodeURIComponent(orderId)}`, { method: "GET", headers });
      status = response.status;
      data = parseJsonObject(await response.text());
    } catch {
      throw new ProviderError("retryable", "Steadfast could not be asked about this order.", { code: "steadfast_lookup_failed" });
    }
    if (status === 404 || (status === 200 && data?.status === 404)) {
      return { found: false, message: "Steadfast did not confirm a shipment for this order. The recovery lock remains active." };
    }
    if (status !== 200 || data?.status !== 200 || typeof data.delivery_status !== "string" || !data.delivery_status.trim()) {
      throw new ProviderError("retryable", `Steadfast gave no usable answer about this order (HTTP ${status}).`, { code: "steadfast_lookup_failed" });
    }
    return {
      found: true,
      externalId: null,
      tracking: { status: mapSteadfastStatus(data.delivery_status), rawStatus: clip(data.delivery_status, 100), updatedAt: now() },
    };
  },

  /**
   * Steadfast sends `Authorization: Bearer <token>`: the webhook secret, else
   * the API secret key. `delivery_status` moves the
   * shipment; `tracking_update` adds its message. With the invoice (the
   * order number), the platform refuses a consignment of another order and
   * binds a booking recovered by lookup.
   */
  async verifyWebhook(request: ProviderHttpRequest, ctx): Promise<CourierWebhook> {
    const secret = optionalText(ctx, "steadfast_webhook_secret") ?? optionalText(ctx, "steadfast_secret_key");
    if (!secret) throw new ProviderError("misconfigured", "Steadfast's webhook secret is not set.", { code: "steadfast_webhook_secret_missing" });
    const authorization = request.headers.authorization ?? "";
    if (!authorization.toLowerCase().startsWith("bearer ") || !sameSecret(authorization.slice(7).trim(), secret)) {
      return { status: "invalid", reason: "Steadfast bearer token missing or wrong." };
    }
    const payload = parseJsonObject(request.rawBody);
    if (!payload) return rejected("The push is not JSON.");
    const type = payload.notification_type;
    const externalId = steadfastConsignment(payload.consignment_id);
    const orderId = echoedOrderId(payload.invoice);
    if (type === "tracking_update") {
      if (!externalId) return { status: "ignored", reason: "A tracking message without a consignment.", reply: STEADFAST_OK };
      const details: Details = {};
      if (typeof payload.tracking_message === "string") details.lastTrackingMessage = clip(payload.tracking_message, 500);
      if (typeof payload.updated_at === "string") details.lastTrackingUpdate = clip(payload.updated_at, 100);
      return { status: "note", eventId: steadfastNoteEventId(payload), externalId, ...(orderId ? { orderId } : {}), details, reply: STEADFAST_OK };
    }
    if (type !== "delivery_status") return rejected(`Unknown notification_type: ${clip(String(type ?? ""), 60)}`);
    const rawStatus = typeof payload.status === "string" ? payload.status : "";
    if (!rawStatus || (!externalId && !orderId)) return rejected("Missing status or consignment identifiers");
    if (!externalId) return { status: "ignored", reason: "A status without a consignment.", reply: STEADFAST_OK };

    const details: Details = {};
    if (typeof payload.cod_amount === "number" && Number.isFinite(payload.cod_amount)) details.codAmount = payload.cod_amount;
    if (typeof payload.delivery_charge === "number" && Number.isFinite(payload.delivery_charge)) details.deliveryCharge = payload.delivery_charge;
    if (typeof payload.tracking_message === "string" && payload.tracking_message) details.lastTrackingMessage = clip(payload.tracking_message, 500);
    return {
      status: "update",
      ...pushEventId(`delivery_status:${rawStatus.toLowerCase()}`, payload.updated_at),
      externalId,
      ...(orderId ? { orderId } : {}),
      tracking: { status: mapSteadfastStatus(rawStatus), rawStatus: clip(rawStatus, 100), updatedAt: now(), details },
      reply: STEADFAST_OK,
    };
  },
});

export const courierProviders = { pathao, steadfast };
