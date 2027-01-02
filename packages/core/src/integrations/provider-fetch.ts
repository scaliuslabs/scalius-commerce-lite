// The one way the platform calls a provider over the internet (email, Meta,
// Google, TikTok, WhatsApp): every call carries a deadline. Provider sends
// run after the response (`waitUntil`, cut off about 30 s later) or in the
// scheduled drains, so a hung provider must fail fast enough for the
// row to be retried, never hang until the platform kills the invocation and
// the row waits out its lease. `scripts/check-source-policies.mjs` refuses a
// bare `fetch(` to a provider anywhere else in apps/api and packages/core.
// The other outbound calls use it too: a merchant's webhook endpoint, an
// app's own egress, an app release download and a staff media import from a
// URL, each also passing the outbound URL guard (@scalius/shared/outbound-url).
// Each call is counted, so a scheduled run knows what it has spent.
import { countOutsideRequest } from "@scalius/database/read-observer";

/** The longest deadline a provider call may ask for: it must end well inside the after-response window. */
export const MAX_PROVIDER_TIMEOUT_MS = 20_000;

/**
 * The longest deadline for a call made while a request or an app's run waits
 * for it (a dashboard media import, an app's own http.fetch inside its wall
 * time of at most 30 s): that request or run ends it anyway, so it may wait
 * longer than work done after the response. Ask for it with `withinRequest`.
 */
export const MAX_IN_REQUEST_TIMEOUT_MS = 30_000;

/** The usual deadline: a provider that has not answered in 10 s is treated as down, and the send is retried. */
export const PROVIDER_TIMEOUT_MS = 10_000;

export interface ProviderFetchOptions {
  /** The call's deadline (1 ms to MAX_PROVIDER_TIMEOUT_MS, or MAX_IN_REQUEST_TIMEOUT_MS `withinRequest`): it aborts the request and the body read. */
  timeoutMs: number;
  /** The call runs while a request or an app's run waits for it, never after the response. */
  withinRequest?: boolean;
  /** The caller's own cancellation, combined with the deadline. */
  signal?: AbortSignal;
  /**
   * The deadline ends when the answer starts (its headers), not with its
   * body: for a streamed answer a request waits for and relays as it arrives
   * (a model's reply). Needs `withinRequest` and `signal`: the waiting
   * request's own cancellation then bounds the body.
   */
  deadlineUntilHeaders?: boolean;
  /** Tests inject a fetch; production uses the global one. */
  fetcher?: typeof fetch;
}

/** A provider call that ran out of time: retryable, like a lost connection. */
export class ProviderTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`The provider did not answer within ${timeoutMs} ms`);
    this.name = "ProviderTimeoutError";
  }
}

/** Waits for one answer that is no `fetch` (a mail server's line, a binding's method) until its deadline; what comes later is dropped. */
export async function withDeadline<T>(answer: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([answer, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProviderTimeoutError(timeoutMs)), Math.max(0, timeoutMs));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the platform calls itself to a provider. Workers' fetch sends no
 * User-Agent, and some refuse a request without one (Resend answers 403).
 */
const USER_AGENT = "Scalius";

/** Headers are a plain object, so the platform's name can stand beside them; a caller's own User-Agent wins. */
export type ProviderRequestInit = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

export async function providerFetch(input: string | URL, init: ProviderRequestInit, options: ProviderFetchOptions): Promise<Response> {
  const { timeoutMs } = options;
  const ceiling = options.withinRequest ? MAX_IN_REQUEST_TIMEOUT_MS : MAX_PROVIDER_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > ceiling) {
    throw new RangeError(`An outbound call needs a deadline between 1 and ${ceiling} ms`);
  }
  if (options.deadlineUntilHeaders && (!options.withinRequest || !options.signal)) {
    throw new RangeError("A deadline that ends at the headers needs withinRequest and the request's signal");
  }
  const headers = new Headers(init.headers).has("User-Agent") ? init.headers : { "User-Agent": USER_AGENT, ...init.headers };
  countOutsideRequest();
  if (options.deadlineUntilHeaders) {
    const untilHeaders = new AbortController();
    const timer = setTimeout(() => untilHeaders.abort(new ProviderTimeoutError(timeoutMs)), timeoutMs);
    try {
      return await (options.fetcher ?? fetch)(input, { ...init, headers, signal: AbortSignal.any([options.signal!, untilHeaders.signal]) });
    } catch (error) {
      if (untilHeaders.signal.aborted && !options.signal!.aborted) throw new ProviderTimeoutError(timeoutMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    return await (options.fetcher ?? fetch)(input, { ...init, headers, signal });
  } catch (error) {
    if (deadline.aborted && !options.signal?.aborted) throw new ProviderTimeoutError(timeoutMs);
    throw error;
  }
}
