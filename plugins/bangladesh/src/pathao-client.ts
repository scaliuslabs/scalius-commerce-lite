// Pathao's courier API V2.0 behind one client, for the courier (couriers.ts)
// and the places refresh (pathao-places.ts).
//
// The merchant saves one key: an API token, which ends within about an hour,
// and a refresh token, which answers a new pair ONCE. So the settings hold the
// pair a key began with, and `ctx.kv` holds the newest one, encrypted, under a
// name made of the saved pair. A new key saved in the settings therefore reads
// its own entry and wins at once, and testing a key never touches another's.
//
// A renewal is claimed by a compare-and-set before Pathao is asked, so of two
// runs one asks; the other keeps the token it has, or waits a moment for the
// new one. A renewal whose answer was lost (a timeout, a stopped run) is asked
// again once its claim is old: Pathao may never have seen it. If it had, it
// refuses. One refusal may be a stray answer, so it is asked again within two
// minutes; refused twice, the key is over: every operation says to make a new
// key, and the hourly job tells staff. A renewal that fails any other way for
// hours counts as that too. Such a key is still asked for hourly, and at once
// by a connection test, so what was only a fault at Pathao mends itself.

import { ProviderError, t, trimTrailingCharacter, type AppText, type PluginContext, type PluginHttpResponse } from "@scalius/plugin-sdk";
import { sha256Hex } from "./bkash/hash";
import { ServiceHttpError, isObject, optionalText, parseJsonObject, platformErrorCode, requireText } from "./common";

export const PATHAO_LIVE_HOST = "courier-api.pathao.com";
export const PATHAO_HOSTS = [PATHAO_LIVE_HOST, "courier-api-sandbox.pathao.com"];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A token this close to its end is renewed while it still works. */
const RENEW_EARLY_MS = 5 * MINUTE;
/**
 * The new pair is in this one answer, so it is waited for, longer than a caller may (the platform holds the run).
 * After a renewal that ran out of time the pair is probably spent already: asking again stays inside a run's 10 s
 * at small capacity, so its caller hears that nothing was sent instead of timing out with a booking in doubt.
 */
const RENEWAL_TIMEOUT_MS = 20_000;
const RENEWAL_RETRY_TIMEOUT_MS = 8_000;
/**
 * No order is sent later than this in its run: at small capacity its caller gives up at 10 s, and an order made
 * after staff read that nothing came of it would be booked twice.
 */
const LAST_ORDER_MS = 8_000;
/** After this a claimed renewal is over, answered or not. */
const RENEWAL_CLAIM_MS = 30_000;
/** No renewal follows a good one sooner: Pathao refusing a new token refuses the key. */
const RENEWAL_REST_MS = 5 * MINUTE;
const REFUSED_ONCE_RETRY_MS = 90_000;
const REFUSED_RETRY_MS = 60 * MINUTE;
/** Refusals that end a key. */
const OVER = 2;
/** Renewals failing this long without a refusal: the pair is taken for lost. */
const GIVE_UP_MS = 6 * 60 * MINUTE;
/** How long a run without a usable token waits for another run's renewal. */
const WAIT_MS = 3_000;
const WAIT_STEP_MS = 500;
/** Longer than a refresh token lives, and set anew by every renewal: the pair of a replaced key goes by itself. */
const KEPT_SECONDS = 60 * 24 * 60 * 60;

interface PathaoKey {
  apiToken: string;
  refreshToken: string | null;
  /** When the API token ends; null for the saved pair, whose age is unknown (used until Pathao refuses it). */
  endsAt: number | null;
  /** A renewal is claimed: under way, or its answer was lost. */
  renewing: boolean;
  /** The last renewal ran out of time. */
  timedOut: boolean;
  /** Renewals Pathao refused since the last good one, to OVER. */
  refusals: number;
  /** No renewal starts before this. */
  renewAfter: number;
  /** Since when renewals fail without an answer; null after a good one. */
  failingSince: number | null;
  /** An unused refresh token dies after about 30 days: the hourly job renews the pair from here on. */
  keepAliveAt: number;
  /** Staff were told the key is over. */
  told: boolean;
}
interface Kept { key: PathaoKey; revision: number | null }

const REFUSED: AppText = {
  en: "The saved Pathao key no longer works. In Pathao's merchant panel (Developer's API, API V2.0, API Keys) make a new key with all five permissions ticked, then save its API token and refresh token in Settings → Shipping and delivery → Couriers → Pathao.",
  bn: "সেভ করা Pathao কী আর কাজ করছে না। Pathao-র মার্চেন্ট প্যানেলে (Developer's API, API V2.0, API Keys) পাঁচটি অনুমতিতেই টিক দিয়ে নতুন কী বানান, তারপর তার এপিআই টোকেন ও রিফ্রেশ টোকেন সেটিংস → শিপিং ও ডেলিভারি → কুরিয়ার → Pathao-তে সেভ করুন।",
};
const NOT_RENEWED: AppText = {
  en: "Pathao's key could not be renewed just now. Nothing was sent. Try again in a minute.",
  bn: "Pathao-র কী এইমাত্র নবায়ন করা যায়নি। কিছু পাঠানো হয়নি। এক মিনিট পরে আবার চেষ্টা করুন।",
};
export const PATHAO_KEY_REFUSED = "pathao_key_refused";
const TOO_LATE: AppText = {
  en: "Pathao took too long to answer. Nothing was sent. Try again.",
  bn: "Pathao উত্তর দিতে বেশি সময় নিয়েছে। কিছু পাঠানো হয়নি। আবার চেষ্টা করুন।",
};
const refused = () => new ProviderError("misconfigured", REFUSED, { code: PATHAO_KEY_REFUSED });
const notRenewed = () => new ProviderError("retryable", NOT_RENEWED, { code: "pathao_key_not_renewed" });

const seconds = (value: unknown, otherwise: number) => (typeof value === "number" && value > 0 ? value : otherwise) * 1000;

export type PathaoClient = ReturnType<typeof pathaoClient>;

/**
 * A client for one run (it keeps the token it read). `onCall` hears of every
 * platform call before it is made. `askNow` (a connection test): asks Pathao
 * even soon after a refusal, and calls one refusal by its name. Throws `misconfigured` when a setting is missing.
 */
export function pathaoClient(ctx: PluginContext, { timeoutMs, askNow = false, onCall = () => undefined }: { timeoutMs?: number; askNow?: boolean; onCall?: () => void } = {}) {
  const began = Date.now();
  const base = trimTrailingCharacter(requireText(ctx, "pathao_base_url", "Pathao: API address"), "/");
  const saved: PathaoKey = {
    apiToken: requireText(ctx, "pathao_api_token", "Pathao: API token"),
    refreshToken: optionalText(ctx, "pathao_refresh_token") ?? null,
    endsAt: null, renewing: false, timedOut: false, refusals: 0, renewAfter: 0, failingSince: null, keepAliveAt: 0, told: false,
  };
  let entry: Promise<string> | undefined;
  const entryKey = () => (entry ??= sha256Hex([base, saved.apiToken, saved.refreshToken].join("\n")).then((hash) => `pathao-key:${hash.slice(0, 32)}`));
  let token: string | undefined;

  async function read(): Promise<Kept> {
    onCall();
    const kept = await ctx.kv.getVersion<PathaoKey | null>(await entryKey());
    return { key: kept?.value ?? saved, revision: kept?.revision ?? null };
  }
  async function write(key: PathaoKey, revision: number | null): Promise<number> {
    onCall();
    return (await ctx.kv.compareAndSet(await entryKey(), revision, key, { secret: true, ttlSeconds: KEPT_SECONDS })).revision;
  }

  /**
   * Keeps what a renewal of `spent` came to, whatever was written since,
   * unless a newer pair is there; answers the key that stands. A pair that
   * cannot be saved still serves this run, and the next renewal is refused.
   */
  async function settle(next: PathaoKey, spent: PathaoKey, revision: number | null): Promise<PathaoKey> {
    let at = revision;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await write(next, at);
        return next;
      } catch {
        // Changed since, or the store failed: what is there now decides.
        const now = await read().catch(() => null);
        if (now && now.key.apiToken !== spent.apiToken) return now.key;
        if (now) at = now.revision;
      }
    }
    ctx.log.error("Pathao's key could not be saved after its renewal", { refusals: next.refusals });
    return next;
  }

  /** Pathao gave no new pair: keeps how often it refused, and throws unless a newer pair is there. */
  async function refuse(key: PathaoKey, revision: number | null, refusals: number): Promise<string> {
    const over = refusals >= OVER;
    const next: PathaoKey = {
      ...key, renewing: false, refusals: Math.min(refusals, OVER),
      renewAfter: Date.now() + (over ? REFUSED_RETRY_MS : REFUSED_ONCE_RETRY_MS),
    };
    const stands = await settle(next, key, revision);
    if (stands !== next) return stands.apiToken;
    throw over || askNow ? refused() : notRenewed();
  }

  /** A new API token, or null when another run took the renewal. */
  async function renew({ key, revision }: Kept): Promise<string | null> {
    if (!key.refreshToken) return refuse(key, revision, OVER);
    const started = Date.now();
    const claimed: PathaoKey = { ...key, renewing: true, timedOut: false, renewAfter: started + RENEWAL_CLAIM_MS, failingSince: key.failingSince ?? started };
    let claim: number;
    try {
      claim = await write(claimed, revision);
    } catch (error) {
      if (platformErrorCode(error) === "kv_conflict") return null;
      throw error;
    }
    const unanswered = async (timedOut = false) => {
      const next = { ...claimed, timedOut };
      if (key.refusals >= OVER || started - claimed.failingSince! > GIVE_UP_MS) return refuse(next, claim, OVER);
      const stands = timedOut ? await settle(next, key, claim) : next;
      if (stands !== next) return stands.apiToken;
      throw notRenewed();
    };
    let status: number;
    let answer: Record<string, unknown> | null;
    try {
      onCall();
      const response = await ctx.http.fetch(`${base}/v2/refresh-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ refresh_token: key.refreshToken }),
        timeoutMs: key.timedOut ? RENEWAL_RETRY_TIMEOUT_MS : RENEWAL_TIMEOUT_MS,
      });
      status = response.status;
      answer = parseJsonObject(await response.text());
    } catch (error) {
      return unanswered(platformErrorCode(error) === "http_timeout");
    }
    // Only Pathao's own answer refuses: a page of something before it says nothing about the pair.
    if (answer && [400, 401, 403, 422].includes(status)) return refuse(claimed, claim, key.refusals + 1);
    // Pathao wraps its other answers in `data`; a pair read wrongly here could never be asked for again.
    const pair = isObject(answer?.data) ? answer.data : answer;
    if (status < 200 || status > 299 || typeof pair?.api_token !== "string" || !pair.api_token) return unanswered();
    const now = Date.now();
    const life = seconds(pair.expires_in, 3600);
    const stands = await settle({
      apiToken: pair.api_token,
      refreshToken: typeof pair.refresh_token === "string" && pair.refresh_token ? pair.refresh_token : null,
      endsAt: now + life,
      renewing: false,
      timedOut: false,
      refusals: 0,
      renewAfter: now + Math.min(RENEWAL_REST_MS, life / 2),
      failingSince: null,
      keepAliveAt: now + seconds(pair.refresh_token_expires_in, 30 * DAY / 1000) / 4,
      told: false,
    }, key, claim);
    return stands.apiToken;
  }

  /** A token Pathao should take: any but `rejected`, which it just answered with 401. */
  async function usableToken(rejected?: string): Promise<string> {
    for (let waited = 0; ; waited += WAIT_STEP_MS) {
      const kept = await read();
      const { key } = kept;
      const now = Date.now();
      const left = (key.endsAt ?? Number.POSITIVE_INFINITY) - now;
      const works = key.apiToken !== rejected && left > 0;
      if (works && left > RENEW_EARLY_MS) return key.apiToken;
      if (now >= key.renewAfter || (askNow && !key.renewing)) {
        try {
          const renewed = await renew(kept);
          if (renewed) return renewed;
        } catch (error) {
          if (!works) throw error;
        }
      }
      if (works) return key.apiToken;
      if (!key.renewing && now < key.renewAfter) throw key.refusals === 1 ? notRenewed() : refused();
      if (waited >= WAIT_MS) throw notRenewed();
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
    }
  }
  /** Until Pathao is asked, every failure is certain: a `ProviderError`. */
  async function authorize(rejected?: string): Promise<string> {
    try {
      return (token = await usableToken(rejected));
    } catch (error) {
      throw error instanceof ProviderError ? error : notRenewed();
    }
  }

  /**
   * One request. A 401 did nothing at Pathao, so it is sent once more with a
   * new token. It throws a certain `ProviderError` when no token could be had;
   * any other throw is the request's own, whose outcome is unknown. An
   * `order` is not sent late (LAST_ORDER_MS); that throw is certain too.
   */
  async function send(path: string, body?: unknown, { order = false } = {}): Promise<PluginHttpResponse> {
    const request = (bearer: string) => {
      if (order && Date.now() - began > LAST_ORDER_MS) throw new ProviderError("retryable", TOO_LATE, { code: "pathao_too_late" });
      onCall();
      return ctx.http.fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(timeoutMs ? { timeoutMs } : {}),
      });
    };
    const first = token ?? await authorize();
    const response = await request(first);
    if (response.status !== 401) return response;
    const again = await request(await authorize(first));
    if (again.status === 401) throw refused();
    return again;
  }

  return {
    /** The live system, whose keys come with a refresh token. */
    live: base === `https://${PATHAO_LIVE_HOST}`,
    renewable: saved.refreshToken !== null,
    send,
    async get<T>(path: string): Promise<T> {
      const response = await send(path);
      if (!response.ok) throw new ServiceHttpError(response.status);
      return response.json<T>();
    },
    /** The hourly job: renews a pair before it dies unused, and tells staff once of a refused key. */
    async keepAlive(): Promise<void> {
      let kept = await read();
      const now = Date.now();
      if (kept.key.refreshToken && now >= kept.key.renewAfter && (now >= kept.key.keepAliveAt || kept.key.renewing || kept.key.refusals > 0)) {
        await renew(kept).catch((error: unknown) => {
          if (!(error instanceof ProviderError)) throw error;
        });
        kept = await read();
      }
      if (kept.key.refusals < OVER || kept.key.told) return;
      onCall();
      await ctx.messaging.notifyStaff({
        title: t(ctx, { en: "Pathao needs a new key", bn: "Pathao-র নতুন কী লাগবে" }),
        body: t(ctx, REFUSED),
        url: "/admin/apps/scalius.bangladesh/pathao",
      });
      await settle({ ...kept.key, told: true }, kept.key, kept.revision);
    },
  };
}

/** The `pathao_key` job, for a store that saved a key. */
export async function keepPathaoKeyAlive(ctx: PluginContext): Promise<void> {
  if (optionalText(ctx, "pathao_api_token")) await pathaoClient(ctx).keepAlive();
}
