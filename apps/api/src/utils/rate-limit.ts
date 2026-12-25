// Two native Workers Rate Limiting namespaces (apps/api/wrangler*.jsonc):
//   RL_STRICT   5/60s  phone-bearing or abuse-prone writes (checkout phone)
//   RL_STANDARD 6,000 units/60s everything else (search, checkout IP,
//                      abandoned checkout, Meta browser events, agent access);
//                      a call costs 6,000 / its budget's calls a minute (`delta`)
// A namespace's counters are shared by every Worker in the Cloudflare account
// that binds the same namespace_id, and the hosted platform packs many stores
// into one account, so every key is scoped to this store and the purpose.
import { STANDARD_UNITS_PER_WINDOW, storeRateLimitKey } from "@scalius/shared/rate-limit";
import { RateLimitError, ServiceUnavailableError } from "./api-error";

export type RateLimitTier = "RL_STRICT" | "RL_STANDARD";

/** Both namespaces count per 60 s: the wait every refusal of theirs names. */
export const RATE_LIMIT_WINDOW_SECONDS = 60;

export { STANDARD_UNITS_PER_WINDOW };
/** The standard budget: calls a minute per subject, unless the caller names its own. */
const STANDARD_PER_MINUTE = 60;

/** This store's public API host, resolved from Platform settings at Worker entry. */
function storeScope(env: Env): string {
  try {
    return new URL(env.PUBLIC_API_BASE_URL ?? "").hostname.toLowerCase();
  } catch {
    return "unconfigured";
  }
}

/** Store-scoped limiter key. Hashed so phone numbers and IPs never reach the limiter in clear. */
export function rateLimitKey(env: Env, purpose: string, subject: string): Promise<string> {
  return storeRateLimitKey(storeScope(env), purpose, subject);
}

/**
 * Whether one more call is within the subject's budget; fails closed without
 * the binding. The strict tier allows 5 a minute; the standard one allows
 * `perMinute`, counted on one real counter per subject. `calls` charges that
 * many of them at once, all or none.
 */
export async function isWithinRateLimit(
  env: Env,
  tier: RateLimitTier,
  purpose: string,
  subject: string,
  perMinute = STANDARD_PER_MINUTE,
  calls = 1,
): Promise<boolean> {
  const limiter = env[tier];
  if (!limiter) throw new ServiceUnavailableError("Rate limiting is unavailable");
  const key = await rateLimitKey(env, purpose, subject);
  return (await limiter.limit(tier === "RL_STANDARD" ? { key, delta: calls * Math.ceil(STANDARD_UNITS_PER_WINDOW / perMinute) } : { key })).success;
}

/**
 * The one refusal of a native limiter budget: within it, nothing; past it,
 * 429 `rate_limited` with the window as `Retry-After` and
 * `details.retryAfterSeconds` (base-app.ts writes the header).
 */
export async function requireWithinRateLimit(
  env: Env,
  tier: RateLimitTier,
  purpose: string,
  subject: string,
  message: string,
  perMinute = STANDARD_PER_MINUTE,
): Promise<void> {
  if (!(await isWithinRateLimit(env, tier, purpose, subject, perMinute))) {
    throw new RateLimitError(message, RATE_LIMIT_WINDOW_SECONDS);
  }
}
