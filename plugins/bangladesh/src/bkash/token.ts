// The bKash token every call carries, shared by all of the store's runs.
//
// bKash lets an app sign in (Grant Token and Refresh Token together) twice an
// hour and blocks it for an hour after a third time. A token lives an hour, so
// one is refreshed in its last ten minutes: two sign-ins an hour at most. The
// newest token, its refresh token and the times of the last sign-ins are one
// encrypted `ctx.kv` entry, named by a hash of the saved keys: new keys start
// their own.
//
// A sign-in is claimed by a compare-and-set before bKash is asked, and the
// claim itself counts as one, so of many runs one asks, whatever becomes of
// it; the others use the token that still works or wait a moment for the new
// one. A refresh bKash refuses is followed by a grant, when one is left.

import { ProviderError, type PluginContext } from "@scalius/plugin-sdk";
import { platformErrorCode } from "../common";
import { sha256Hex } from "./hash";
import { KEYS_REFUSED, SIGN_IN_LIMIT, SIGNING_IN } from "./words";

const MINUTE = 60_000;
/** A little over bKash's hour: two clocks never agree. */
const LIMIT_WINDOW_MS = 61 * MINUTE;
const SIGN_INS = 2;
/** bKash's advice: refresh between the 50th and the 55th minute. */
const REFRESH_EARLY_MS = 10 * MINUTE;
/** A token this close to its end is not sent any more. */
const ENDS_EARLY_MS = 30_000;
const REFRESH_TOKEN_DAYS = 30;
/** A run whose token still works waits only this long for a new one. */
const EARLY_TIMEOUT_MS = 4_000;
/** After its call's time and this a claimed sign-in is over, answered or not. */
const CLAIM_SLACK_MS = 5_000;
/** Sign-ins that did not reach bKash: no connection, or turned away by the store's own limit or the firewall before bKash. */
const NEVER_ASKED = new Set(["bkash_unreachable", "bkash_turned_away", "bkash_rate_limited", "bkash_request"]);
const WAIT_MS = 4_000;
const WAIT_STEP_MS = 400;

interface Kept {
  idToken: string | null;
  endsAt: number;
  refreshToken: string | null;
  /** When bKash was last asked for a token, newest last: those inside its hour. */
  signIns: number[];
  /** A run is asking until then. */
  askingUntil: number;
  /** The last sign-in was refused for the keys themselves. */
  keysRefused: boolean;
}
const NOTHING: Kept = { idToken: null, endsAt: 0, refreshToken: null, signIns: [], askingUntil: 0, keysRefused: false };

export interface GrantedToken { idToken: string; refreshToken: string | null; lifeSeconds: number }

export const keysRefused = () => new ProviderError("misconfigured", KEYS_REFUSED, { code: "bkash_credentials" });

/** bKash did not refresh; `blamesKeys` when it said the keys are wrong. Only a grant proves that. */
export interface RefreshRefused { blamesKeys: boolean }

/** Asks bKash for a token, with the refresh token when one is given. A refused grant throws. */
export type SignIn = (refreshToken: string | null, timeoutMs: number) => Promise<GrantedToken | RefreshRefused>;

/**
 * A token bKash should take: any but `rejected`, which it just answered with
 * 401. Throws a certain `ProviderError` when there is none now.
 */
export async function usableToken(
  ctx: PluginContext,
  credentials: readonly string[],
  signIn: SignIn,
  timeLeft: () => number,
  rejected?: string,
): Promise<string> {
  const key = `bkash-token:${(await sha256Hex(credentials.join("\n"))).slice(0, 32)}`;
  const save = async (next: Kept, revision: number | null) =>
    (await ctx.kv.compareAndSet(key, revision, next, { secret: true, ttlSeconds: REFRESH_TOKEN_DAYS * 24 * 60 * 60 })).revision;

  /** A new token, or null when another run took the sign-in or bKash refused the refresh token. */
  async function renew(kept: Kept, revision: number | null, signIns: number[], timeoutMs: number): Promise<string | null> {
    const now = Date.now();
    const claimed: Kept = { ...kept, signIns: [...signIns, now], askingUntil: now + timeoutMs + CLAIM_SLACK_MS };
    let claim: number;
    try {
      claim = await save(claimed, revision);
    } catch (error) {
      if (platformErrorCode(error) === "kv_conflict") return null;
      throw error;
    }
    const settle = (next: Kept) => save(next, claim).catch((error: unknown) => {
      ctx.log.error("The bKash token could not be saved", { code: platformErrorCode(error) });
    });
    let granted: GrantedToken | RefreshRefused;
    try {
      granted = await signIn(kept.refreshToken, timeoutMs);
    } catch (error) {
      const asked = !(error instanceof ProviderError && NEVER_ASKED.has(error.code));
      await settle({ ...claimed, signIns: asked ? claimed.signIns : signIns, askingUntil: 0, keysRefused: error instanceof ProviderError && error.category === "misconfigured" });
      throw error;
    }
    if ("blamesKeys" in granted) {
      await settle({ ...claimed, refreshToken: null, askingUntil: 0, keysRefused: granted.blamesKeys });
      return null;
    }
    await settle({
      idToken: granted.idToken,
      endsAt: Date.now() + granted.lifeSeconds * 1000,
      refreshToken: granted.refreshToken,
      signIns: claimed.signIns,
      askingUntil: 0,
      keysRefused: false,
    });
    return granted.idToken;
  }

  const waitUntil = Date.now() + WAIT_MS;
  for (;;) {
    const entry = await ctx.kv.getVersion<Kept | null>(key);
    const kept = entry?.value ?? NOTHING;
    const now = Date.now();
    const works = kept.idToken !== rejected && kept.endsAt - ENDS_EARLY_MS > now ? kept.idToken : null;
    if (works && kept.endsAt - REFRESH_EARLY_MS > now) return works;
    const signIns = kept.signIns.filter((at) => at > now - LIMIT_WINDOW_MS);
    const asking = kept.askingUntil > now;
    if (!asking && signIns.length < SIGN_INS) {
      try {
        const token = await renew(kept, entry?.revision ?? null, signIns, works ? Math.min(EARLY_TIMEOUT_MS, timeLeft()) : timeLeft());
        if (token) return token;
      } catch (error) {
        if (!works) throw error;
      }
    }
    if (works) return works;
    if (!asking && signIns.length >= SIGN_INS) {
      throw kept.keysRefused ? keysRefused() : new ProviderError("retryable", SIGN_IN_LIMIT, { code: "bkash_sign_in_limit" });
    }
    if (now >= waitUntil) throw new ProviderError("retryable", SIGNING_IN, { code: "bkash_signing_in" });
    await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_STEP_MS, timeLeft())));
  }
}
