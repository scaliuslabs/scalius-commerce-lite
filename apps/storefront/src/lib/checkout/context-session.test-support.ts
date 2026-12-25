/**
 * Test support: a fake storefront-context API behind the storefront's `apiFetch`.
 * The browser's cart check, quote and order all run the same context sequence
 * (start a context, put the cart in it, ask the step); a test that used to
 * answer `/orders/cart-validation`, `/orders/tax-quote` or `POST /orders` now
 * answers the step it exercises and reads what the storefront sent for it.
 *
 *   const api = fakeContextApi();
 *   api.answer("quote", new Response(JSON.stringify(envelope), { status: 200 }));
 *   mocks.apiFetch.mockImplementation(api.apiFetch);
 *   ...
 *   expect(api.step("quote")[0]!.body).toMatchObject({ city: "city_1" });
 */
import { expect } from "vitest";
import {
  formatStorefrontContextCookie,
  type StorefrontContextSession,
} from "@scalius/shared/storefront-context-checkout";

export const CONTEXT_ID = `asc_${"testcontext".padEnd(20, "0")}`;
export const CONTEXT_TOKEN = `sbt_${"testcontexttoken".padEnd(43, "0")}`;
export const CONTEXT_SESSION: StorefrontContextSession = { contextId: CONTEXT_ID, token: CONTEXT_TOKEN };
/** A request cookie header that already names a context (no new context starts). */
export const CONTEXT_COOKIE = `scalius_checkout_context=${encodeURIComponent(formatStorefrontContextCookie(CONTEXT_SESSION))}`;
/** What the cookie a started context sets carries. */
export const CONTEXT_COOKIE_VALUE = formatStorefrontContextCookie(CONTEXT_SESSION);

type ContextCallKind = "create" | "state" | "read" | "validate" | "quote" | "submit";

interface ContextCall {
  kind: ContextCallKind;
  /** The path as the storefront gave `apiFetch` (no `/api/v1`). */
  path: string;
  method: string;
  headers: Headers;
  /** The JSON body, when one was sent. */
  body: Record<string, unknown> | null;
  /** The transport policy the call ran under (retries, timeout, auth). */
  policy: Record<string, unknown> | undefined;
  init: Record<string, unknown>;
}

type Answer = Response | ((call: ContextCall) => Response | Promise<Response>);

export interface FakeContextApi {
  /** Pass to `mocks.apiFetch.mockImplementation(...)`. */
  apiFetch: (path: string, init?: Record<string, unknown>, policy?: Record<string, unknown>) => Promise<Response>;
  /** Every call, in order. */
  calls: ContextCall[];
  /** The calls of one kind. */
  step: (kind: ContextCallKind) => ContextCall[];
  /**
   * What a step answers. `once` queues one answer for the next ask of the
   * step; without it the answer stands for every ask (a Response is cloned).
   */
  answer: (kind: "validate" | "quote" | "submit", answer: Answer, options?: { once?: boolean }) => void;
  /** What the state sync answers (default: 200 at the context's revision). */
  answerState: (answer: Answer, options?: { once?: boolean }) => void;
  /** Sets the revision the context holds (what a sync and a read answer). */
  setRevision: (revision: number) => void;
  /** Forgets calls and answers. */
  reset: () => void;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const CONTEXT_PATH = /^\/storefront\/agent-contexts\/(asc_[A-Za-z0-9_-]{20})(\/state|\/checkout\/(check|quote|submit))?$/;

export function fakeContextApi(options: { revision?: number } = {}): FakeContextApi {
  let revision = options.revision ?? 1;
  const calls: ContextCall[] = [];
  const defaults = new Map<string, Answer>();
  const queued = new Map<string, Answer[]>();

  const take = async (key: string, call: ContextCall): Promise<Response | null> => {
    const queue = queued.get(key);
    const next = queue?.shift() ?? defaults.get(key);
    if (!next) return null;
    return typeof next === "function" ? next(call) : next.clone();
  };
  const set = (key: string, answer: Answer, once?: boolean) => {
    if (once) queued.set(key, [...(queued.get(key) ?? []), answer]);
    else defaults.set(key, answer);
  };

  const apiFetch: FakeContextApi["apiFetch"] = async (path, init = {}, policy) => {
    const method = String(init.method ?? "GET");
    const match = CONTEXT_PATH.exec(path);
    const isCreate = path === "/storefront/agent-contexts/browser";
    if (!isCreate && !match) throw expect.unreachable(`Unexpected API call ${method} ${path} (the fake serves only the storefront context)`);
    const kind: ContextCallKind = isCreate
      ? "create"
      : !match![2]
        ? "read"
        : match![2] === "/state"
          ? "state"
          // A browser's cart check is the context's `check` (its validate, nothing stored).
          : match![3] === "check" ? "validate" : (match![3] as ContextCallKind);
    const call: ContextCall = {
      kind,
      path,
      method,
      headers: new Headers(init.headers as HeadersInit | undefined),
      body: typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null,
      policy,
      init,
    };
    calls.push(call);
    if (kind === "create") return json({ data: { context: { id: CONTEXT_ID, revision }, token: CONTEXT_TOKEN } }, 201);
    if (kind === "read") return (await take("read", call)) ?? json({ data: { id: CONTEXT_ID, revision } });
    if (kind === "state") return (await take("state", call)) ?? json({ data: { revision } });
    const answered = await take(kind, call);
    if (!answered) throw new Error(`The fake context API has no answer for ${kind}; call api.answer("${kind}", ...)`);
    return answered;
  };

  return {
    apiFetch,
    calls,
    step: (kind) => calls.filter((call) => call.kind === kind),
    answer: (kind, answer, answerOptions) => set(kind, answer, answerOptions?.once),
    answerState: (answer, answerOptions) => set("state", answer, answerOptions?.once),
    setRevision: (next) => { revision = next; },
    reset: () => {
      calls.length = 0;
      defaults.clear();
      queued.clear();
      revision = options.revision ?? 1;
    },
  };
}
