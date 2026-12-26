// The Bangladesh courier-history fraud checkers behind the courier-history
// port (`courier_history`): FraudBD, eCourier Fraud Alert and the
// fraudchecker.link API, each documented answer read into the port's
// `CourierHistory`. The merchant's manual tool on the order page: it advises,
// it never blocks. They know Bangladesh buyers only
// (`countries: ["BD"]`), so the platform never asks them about anyone else.
//
// Errors are `ProviderError`s with merchant-safe messages: never a credential,
// a provider body, an address (FraudChecker's holds its key) or the buyer's
// phone. Nothing here logs.

import { ProviderError, defineCourierHistoryProvider, type CourierHistory, type CourierHistoryInput, type PluginContext, type ProviderConnection } from "@scalius/plugin-sdk";
import { isObject, parseJsonObject, platformErrorCode, requireText } from "./common";

type Risk = CourierHistory["riskLevel"];
type Answer = Record<string, unknown>;
type Counts = Pick<CourierHistory, "totalParcels" | "delivered" | "cancelled">;

/** E.164 as the services take it: a Bangladesh number in national form (01XXXXXXXXX), else without the plus. */
export function toLocalPhone(phone: string): string {
  return /^\+880\d{10}$/.test(phone) ? `0${phone.slice(4)}` : phone.replace(/^\+/, "");
}

// ── Reading an answer ─────────────────────────────────────────────────────

const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
const count = (value: unknown) => (typeof value === "number" && value >= 0 ? Math.trunc(value) : null);
const rate = (value: unknown) => (typeof value === "number" && value >= 0 ? Math.min(100, value) : undefined);

function counts(total: unknown, delivered: unknown, cancelled: unknown): Counts | null {
  const [totalParcels, came, back] = [count(total), count(delivered), count(cancelled)];
  return totalParcels === null || came === null || back === null ? null : { totalParcels, delivered: came, cancelled: back };
}

/** What each courier network reports, by its name; one that gives no counts is left out. */
function perCourier(value: unknown, read: (one: Answer) => Counts | null): Pick<CourierHistory, "couriers"> {
  const couriers = Object.entries(isObject(value) ? value : {}).slice(0, 50).flatMap(([name, one]) => {
    const found = isObject(one) ? read(one) : null;
    return found ? [[name.slice(0, 64), found] as const] : [];
  });
  return couriers.length > 0 ? { couriers: Object.fromEntries(couriers) } : {};
}

const RISKS: readonly Risk[] = ["unknown", "low", "medium", "high"];
/** What a service says and what the parcels show can disagree (one courier's rating knows nothing of the others): the worse one stands. */
const worst = (...risks: Risk[]) => RISKS[Math.max(...risks.map((risk) => RISKS.indexOf(risk)))]!;

function countedRisk({ totalParcels, cancelled }: Counts): Risk {
  if (totalParcels === 0) return "unknown";
  const share = cancelled / totalParcels;
  return share >= 0.5 ? "high" : share >= 0.2 ? "medium" : "low";
}

/** "very_high", "High Risk", "low": the services' words for a risk. */
function saidRisk(said: unknown): Risk {
  const word = typeof said === "string" ? said.toLowerCase() : "";
  return RISKS.find((risk) => risk !== "unknown" && word.includes(risk)) ?? "unknown";
}

/** `data.Summaries` by courier and `data.totalSummary`, which leaves out a courier that rates the customer (Pathao) and counts nothing. */
function readFraudBd({ data }: Answer): Omit<CourierHistory, "phone"> | null {
  if (!isObject(data) || !isObject(data.totalSummary)) return null;
  const all = data.totalSummary;
  const total = counts(all.total, all.success, all.cancel);
  if (!total) return null;
  const ratings = Object.values(isObject(data.Summaries) ? data.Summaries : {}).filter(isObject).filter((one) => one.data_type === "rating");
  const rated = ratings[0];
  return {
    ...total,
    riskLevel: worst(countedRisk(total), ...ratings.map((one) => saidRisk(one.risk_level))),
    ...(total.totalParcels > 0 ? { successRate: rate(all.successRate), cancelRate: rate(all.cancelRate) } : {}),
    customerTag: text(rated?.customer_rating, 80),
    providerStatus: text(rated?.risk_level, 80),
    message: text(rated?.message, 500),
    ...perCourier(data.Summaries, (one) => (one.data_type === "rating" ? null : counts(one.total, one.success, one.cancel))),
  };
}

/** eCourier gives a status and no counts: "Warning!", "Verified by eCourier" or "New Customer for eCourier", whom it does not know. */
function readECourier({ customer_status: status, message }: Answer): Omit<CourierHistory, "phone"> | null {
  const providerStatus = text(status, 80);
  if (!providerStatus) return null;
  return {
    riskLevel: /^warning/i.test(providerStatus) ? "high" : /^verified/i.test(providerStatus) ? "low" : "unknown",
    totalParcels: 0,
    delivered: 0,
    cancelled: 0,
    providerStatus,
    message: text(Array.isArray(message) ? message.join(", ") : message, 500),
  };
}

function readFraudChecker(answer: Answer): Omit<CourierHistory, "phone"> | null {
  const total = counts(answer.total_parcels, answer.total_delivered, answer.total_cancelled);
  if (!total) return null;
  return {
    ...total,
    riskLevel: worst(countedRisk(total), saidRisk(answer.risk_status)),
    ...(total.totalParcels > 0 ? { successRate: rate(answer.delivery_rate) } : {}),
    providerStatus: text(answer.risk_status, 80),
    ...perCourier(answer.couriers, (one) => counts(one.total, one.delivered, one.cancelled)),
  };
}

// ── Asking a service ──────────────────────────────────────────────────────

const REQUEST_TIMEOUT_MS = 10_000;
/** The number a connection test looks up. */
const TEST_PHONE = "+8801700000000";

/** One checker: its settings, its address, its request; the call and the answer are shared. */
interface Checker {
  label: string;
  /** The setting that holds the service address, and the hosts it may name (the app's allowed hosts). */
  urlSetting: string;
  hosts: readonly string[];
  request(phone: string, ctx: PluginContext): { method: "GET" | "POST"; query?: Record<string, string>; headers: Record<string, string>; body?: string };
  /** Whether the service did the check: it refuses one with HTTP 200 too. */
  done: "status" | "success";
  read(answer: Answer): Omit<CourierHistory, "phone"> | null;
}

function hostAllowed(hostname: string, hosts: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return hosts.some((pattern) => (pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern));
}

/** The saved service address, or a misconfiguration (https, one of the checker's hosts, no credentials, query or fragment). */
function serviceUrl(checker: Checker, ctx: PluginContext): string {
  const value = requireText(ctx, checker.urlSetting, `${checker.label} API URL`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ProviderError("misconfigured", `${checker.label} API URL must be a valid HTTPS address.`, { code: "bangladesh_fraud_url" });
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || (parsed.port && parsed.port !== "443") || parsed.search || parsed.hash || !hostAllowed(parsed.hostname, checker.hosts)) {
    throw new ProviderError("misconfigured", `${checker.label} API URL must be an HTTPS address on ${checker.hosts.filter((host) => !host.startsWith("*.")).join(" or ")}.`, { code: "bangladesh_fraud_url" });
  }
  return parsed.href;
}

async function lookup(checker: Checker, phone: string, ctx: PluginContext): Promise<CourierHistory> {
  const url = new URL(serviceUrl(checker, ctx));
  const { query, ...request } = checker.request(phone, ctx);
  for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
  let response;
  try {
    response = await ctx.http.fetch(url.href, { ...request, timeoutMs: REQUEST_TIMEOUT_MS });
  } catch (error) {
    const code = platformErrorCode(error);
    throw new ProviderError("retryable", code === "http_timeout" ? `${checker.label} did not answer in time.` : `${checker.label} could not be reached.`, {
      code: code === "http_timeout" ? "bangladesh_fraud_timeout" : "bangladesh_fraud_unreachable",
    });
  }
  if (!response.ok) {
    const misconfigured = response.status === 401 || response.status === 403;
    throw new ProviderError(
      misconfigured ? "misconfigured" : response.status >= 500 || response.status === 429 ? "retryable" : "declined",
      misconfigured ? `${checker.label} refused the saved credentials (HTTP ${response.status}).` : `${checker.label} could not check this number (HTTP ${response.status}).`,
      { code: `bangladesh.fraud_http_${response.status}` },
    );
  }
  const answer = parseJsonObject(await response.text());
  if (answer?.[checker.done] === false) throw refusal(checker.label, answer.message);
  const history = answer?.[checker.done] === true ? checker.read(answer) : null;
  if (!history) throw new ProviderError("declined", `${checker.label} answered in a form the app doesn't recognise.`, { code: "bangladesh_fraud_unreadable" });
  return { ...history, phone: toLocalPhone(phone) };
}

/** A check the service did not do: only its words say whether that is about this number or about the store's account. */
function refusal(label: string, words: unknown): ProviderError {
  return typeof words === "string" && /\bnumber\b/i.test(words)
    ? new ProviderError("declined", `${label} does not take this phone number.`, { code: "bangladesh_fraud_number" })
    : new ProviderError("misconfigured", `${label} refused the check. See in your account there that the key works, the plan is active and its limit or balance is not used up.`, { code: "bangladesh_fraud_refused" });
}

function fraudProvider(checker: Checker) {
  return defineCourierHistoryProvider({
    check: (input: CourierHistoryInput, ctx: PluginContext) => lookup(checker, input.phone, ctx),
    async testConnection(_input: Record<string, never>, ctx: PluginContext): Promise<ProviderConnection> {
      try {
        await lookup(checker, TEST_PHONE, ctx);
        return { ok: true, message: "Connection successful" };
      } catch (error) {
        if (error instanceof ProviderError) return { ok: false, message: error.message };
        throw error;
      }
    },
  });
}

const json = { "Content-Type": "application/json", Accept: "application/json" };
const secret = (ctx: PluginContext, key: string, label: string) => requireText(ctx, key, label);

/** The services' hosts, for the manifest's allowed hosts. */
export const FRAUD_CHECKERS: Readonly<Record<"fraudchecker" | "fraudbd" | "ecourier", Checker>> = {
  // Its document has one form: GET with the key in the address, so the address is never logged or quoted.
  fraudchecker: {
    label: "FraudChecker",
    urlSetting: "fraudchecker_api_url",
    hosts: ["fraudchecker.link", "*.fraudchecker.link"],
    request: (phone, ctx) => ({
      method: "GET",
      query: { api_key: secret(ctx, "fraudchecker_api_key", "FraudChecker API key"), phone: toLocalPhone(phone) },
      headers: { Accept: "application/json" },
    }),
    done: "success",
    read: readFraudChecker,
  },
  fraudbd: {
    label: "FraudBD",
    urlSetting: "fraudbd_api_url",
    hosts: ["fraudbd.com", "*.fraudbd.com"],
    request: (phone, ctx) => ({
      method: "POST",
      headers: {
        ...json,
        api_key: secret(ctx, "fraudbd_api_key", "FraudBD API key"),
      },
      body: JSON.stringify({ phone_number: toLocalPhone(phone) }),
    }),
    done: "status",
    read: readFraudBd,
  },
  ecourier: {
    label: "eCourier Fraud Alert",
    urlSetting: "ecourier_api_url",
    hosts: ["backoffice.ecourier.com.bd", "*.ecourier.com.bd"],
    request: (phone, ctx) => ({
      method: "POST",
      headers: {
        ...json,
        "API-KEY": secret(ctx, "ecourier_api_key", "eCourier API key"),
        "API-SECRET": secret(ctx, "ecourier_api_secret", "eCourier API secret"),
        "USER-ID": secret(ctx, "ecourier_user_id", "eCourier user ID"),
      },
      body: JSON.stringify({ number: toLocalPhone(phone) }),
    }),
    done: "success",
    read: readECourier,
  },
};

export const fraudProviders = {
  fraudchecker: fraudProvider(FRAUD_CHECKERS.fraudchecker),
  fraudbd: fraudProvider(FRAUD_CHECKERS.fraudbd),
  ecourier: fraudProvider(FRAUD_CHECKERS.ecourier),
};
