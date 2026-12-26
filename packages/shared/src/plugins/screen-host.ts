// What stands behind a full screen's `ScreenApi` (screens.ts): the checks on
// what it asks, its queue and its bounds. The dashboard's page gives it the
// store's transport and the device's storage; the SDK's test harness gives
// it the app's own routes and memory. One implementation, so an app's test
// meets the same refusals, order and retries as a till on a counter.

import {
  SCREEN_CALL_ID,
  SCREEN_LIMITS,
  type ScreenAnswer,
  type ScreenCallOptions,
  type ScreenErrorCode,
  type ScreenNotice,
  type ScreenQueuedCall,
} from "./screens";
import { isAppRouteSubpath } from "./route-path";
import type { PLUGIN_HTTP_METHODS } from "./manifest";
import { PLUGIN_FILE_ID_PATTERN, PLUGIN_FILE_ID_RULE } from "./uploads";

/** A request the screen's promise rejects with; `status` when the store answered. */
export class ScreenHostError extends Error {
  constructor(readonly code: ScreenErrorCode | (string & {}), message: string, readonly status: number | null = null) {
    super(message);
    this.name = "ScreenHostError";
  }
}

/** What a screen keeps on the device, for one app and person. */
export interface ScreenDeviceStore {
  /** A stored value as JSON text, or null. */
  get(key: string): Promise<string | null>;
  set(key: string, json: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** Puts a new call last; resolves once it is safely written. */
  addCall(call: ScreenQueuedCall): Promise<void>;
  /** Writes a waiting call again, in its place; false, and nothing is written, once it was removed. */
  updateCall(call: ScreenQueuedCall): Promise<boolean>;
  /** In the order they were queued. */
  calls(): Promise<ScreenQueuedCall[]>;
  removeCall(id: string): Promise<void>;
}

export interface ScreenHostOptions {
  /** The app's declared admin routes: nothing else is ever requested. */
  routes: ReadonlyArray<{ name: string; methods: readonly string[] }>;
  /** Sends one request as the signed-in person: the app's own answer, or a `ScreenHostError`. */
  request(route: string, options: ScreenCallOptions & { method: (typeof PLUGIN_HTTP_METHODS)[number] }): Promise<ScreenAnswer>;
  store: ScreenDeviceStore;
  print(html: string): Promise<void>;
  scan(): Promise<{ code: string } | null>;
  /** Saves one of the app's files on the device. */
  download(fileId: string): Promise<void>;
  close(): void;
  /** The screen's code runs, or its `setup` failed. */
  state(state: "started" | "failed"): void;
  notify(notice: ScreenNotice): void;
  /** The queue changed. */
  onQueue?(counts: { waiting: number; refused: number }): void;
  /** Runs the task while no other window of this app and person does (`navigator.locks`). */
  exclusive?<T>(task: () => Promise<T>): Promise<T>;
}

/** Times an app may answer a queued call with a 5xx before the call is set aside; also times the store may fail at one before others go past it. */
const MAX_FAILURES = 5;
/** Waits between tries while calls cannot be sent. */
const RETRY_MS = [5_000, 15_000, 60_000] as const;
/** Answers that say "not now": the call waits and nothing is counted against it. */
const NOT_NOW = new Set([401, 408, 425, 429, 503]);

const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

function json(value: unknown, what: string, max: number): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    // A cycle or a bigint: refused below.
  }
  if (text === undefined) throw new ScreenHostError("invalid", `${what} must be JSON.`);
  if (bytesOf(text) > max) throw new ScreenHostError("too_large", `${what} is over ${max} bytes.`);
  return text;
}

/** What the screen was told is kept is on the device: a browser that is full or keeps nothing refuses it here. */
async function kept(write: Promise<void>): Promise<void> {
  try {
    await write;
  } catch {
    throw new ScreenHostError("too_large", "This device could not keep it: its storage is full or turned off.");
  }
}

/** The method of a call that may name none. */
export const screenCallMethod = (options: ScreenCallOptions) => options.method ?? (options.body === undefined ? "GET" : "POST");

export function createScreenHost(options: ScreenHostOptions) {
  const { store } = options;
  const exclusive = options.exclusive ?? (<T>(task: () => Promise<T>) => task());
  let sending: Promise<void> | null = null;
  let again = false;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let printing = false;
  let scanning = false;
  /** Calls the app answered, and the calls the store itself failed at: how often, and how many the app had answered by then. */
  let answered = 0;
  const failedAt = new Map<string, { times: number; answered: number }>();

  /** A declared route and plain options, or a refusal before anything is sent. */
  function checked(route: unknown, given: unknown): { route: string; options: ScreenCallOptions } {
    const call = given === undefined || given === null ? {} : given as ScreenCallOptions;
    const strings = (value: unknown) => value === undefined
      || (typeof value === "object" && value !== null && Object.values(value).every((entry) => typeof entry === "string"));
    if (typeof route !== "string" || typeof call !== "object" || (call.subpath !== undefined && typeof call.subpath !== "string") || !strings(call.query)) {
      throw new ScreenHostError("invalid", "call(route, { method?, subpath?, query?, body?, id? }).");
    }
    if (call.id !== undefined && (typeof call.id !== "string" || !SCREEN_CALL_ID.test(call.id))) {
      throw new ScreenHostError("invalid", "An id is 8 to 100 letters, digits, dots, colons, dashes or underscores.");
    }
    const method = screenCallMethod(call);
    if (!options.routes.some((entry) => entry.name === route && entry.methods.includes(method))) {
      throw new ScreenHostError("not_declared", `The app declares no admin route ${route} with ${method}.`);
    }
    const { subpath, query, body, id } = call;
    if (subpath !== undefined && !isAppRouteSubpath(subpath)) {
      throw new ScreenHostError("invalid", "A subpath is plain parts after the route's name, such as orders/17: letters, digits, dots, dashes, underscores and ~, none starting with a dot.");
    }
    if (body !== undefined) json(body, "A call's body", SCREEN_LIMITS.bodyBytes);
    return { route, options: { method, ...(subpath === undefined ? {} : { subpath }), ...(query === undefined ? {} : { query }), ...(body === undefined ? {} : { body }), ...(id === undefined ? {} : { id }) } };
  }

  async function changed(): Promise<void> {
    if (!options.onQueue) return;
    const calls = await store.calls();
    const refused = calls.filter((call) => call.refused).length;
    options.onQueue({ waiting: calls.length - refused, refused });
  }

  /** What came of sending a queued call: the app's own answer, the platform's failure in its place (`own` false), or null when nothing answered. */
  async function answerTo(call: ScreenQueuedCall): Promise<{ answer: ScreenAnswer; own: boolean } | null> {
    try {
      return { answer: await options.request(call.route, { ...callOptions(call), method: screenCallMethod(call) }), own: true };
    } catch (error) {
      if (!(error instanceof ScreenHostError) || error.status === null) return null;
      return { answer: { status: error.status, ok: false, body: { error: { code: error.code, message: error.message } } }, own: false };
    }
  }

  /** The first call that waits, in order; one the store keeps failing at lets the others past it, the least tried first. */
  function nextOf(calls: readonly ScreenQueuedCall[]): ScreenQueuedCall | undefined {
    const tried = (call: ScreenQueuedCall) => Math.max(MAX_FAILURES - 1, failedAt.get(call.id)?.times ?? 0);
    return calls.filter((call) => !call.refused).reduce<ScreenQueuedCall | undefined>((first, call) => (first && tried(first) <= tried(call) ? first : call), undefined);
  }

  /**
   * The store failed at a call: the app is off or down, or this call breaks
   * it. The call waits, and is to blame only once the app answered another
   * one since the store last failed at it, and it failed often enough.
   */
  function isToBlame(call: ScreenQueuedCall): boolean {
    const before = failedAt.get(call.id);
    failedAt.set(call.id, { times: (before?.times ?? 0) + 1, answered });
    return before !== undefined && before.times >= MAX_FAILURES && answered > before.answered;
  }

  /** Sends what waits, in order; false when the next one has to wait. */
  async function sendWaiting(): Promise<boolean> {
    for (;;) {
      const next = nextOf(await store.calls());
      if (!next || stopped) return true;
      const outcome = await answerTo(next);
      if (!outcome || NOT_NOW.has(outcome.answer.status)) return false;
      const { answer, own } = outcome;
      if (own) answered += 1;
      else if ((answer.status === 404 || answer.status >= 500) && !isToBlame(next)) return false;
      if (answer.ok) {
        await store.removeCall(next.id);
      } else if (own && answer.status >= 500 && next.failures + 1 < MAX_FAILURES) {
        await store.updateCall({ ...next, failures: next.failures + 1 });
        return false;
      } else {
        await store.updateCall({ ...next, failures: 0, refused: answer });
      }
      failedAt.delete(next.id);
      await changed();
      options.notify({ type: "event", event: "answered", data: { id: next.id, route: next.route, answer } });
    }
  }

  /** Lets refused calls wait again: one, or all of them. */
  async function retry(which: (call: ScreenQueuedCall) => boolean): Promise<number> {
    let found = 0;
    for (const call of (await store.calls()).filter((entry) => entry.refused && which(entry))) {
      failedAt.delete(call.id);
      if (await store.updateCall({ ...call, failures: 0, refused: null })) found += 1;
    }
    if (found > 0) {
      await changed();
      void send();
    }
    return found;
  }

  /** Starts sending the queue unless it is being sent; when the device or the store is away, it tries again later. */
  function send(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    if (stopped) return Promise.resolve();
    if (sending) {
      again = true;
      return sending;
    }
    sending = (async () => {
      do {
        again = false;
        const sent = await exclusive(sendWaiting).catch(() => false);
        tries = sent ? 0 : tries + 1;
        if (!sent && !again && !stopped) timer = setTimeout(() => void send(), RETRY_MS[Math.min(tries, RETRY_MS.length) - 1]);
      } while (again);
    })().finally(() => { sending = null; });
    return sending;
  }

  async function queued(id: unknown): Promise<ScreenQueuedCall> {
    const call = (await store.calls()).find((entry) => entry.id === id);
    if (!call) throw new ScreenHostError("invalid", "No queued call has this id.");
    return call;
  }

  const storageKey = (key: unknown): string => {
    if (typeof key !== "string" || key === "" || key.length > SCREEN_LIMITS.storageKeyLength) {
      throw new ScreenHostError("invalid", `A storage key is 1 to ${SCREEN_LIMITS.storageKeyLength} characters.`);
    }
    return key;
  };

  const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    async call(route, given) {
      const call = checked(route, given);
      return options.request(call.route, { ...call.options, method: screenCallMethod(call.options) });
    },
    async "queue.add"(route, given) {
      const call = checked(route, given);
      const id = call.options.id ?? crypto.randomUUID();
      const entry: ScreenQueuedCall = { ...call.options, id, route: call.route, queuedAt: new Date().toISOString(), failures: 0, refused: null };
      json(entry, "A queued call", SCREEN_LIMITS.queuedBytes);
      const calls = await store.calls();
      if (!calls.some((waiting) => waiting.id === id)) {
        if (calls.length >= SCREEN_LIMITS.queued) throw new ScreenHostError("too_large", `${SCREEN_LIMITS.queued} calls are waiting already.`);
        await kept(store.addCall(entry));
        await changed();
      }
      void send();
      return id;
    },
    "queue.list": () => store.calls(),
    async "queue.retry"(id) {
      const { id: known } = await queued(id);
      await retry((call) => call.id === known);
    },
    async "queue.remove"(id) {
      await store.removeCall((await queued(id)).id);
      await changed();
    },
    async "storage.get"(key) {
      const text = await store.get(storageKey(key));
      return text === null ? null : JSON.parse(text) as unknown;
    },
    async "storage.set"(key, value) {
      const name = storageKey(key);
      const text = json(value, "A stored value", SCREEN_LIMITS.storageValueBytes);
      const keys = await store.keys();
      if (keys.length >= SCREEN_LIMITS.storageKeys && !keys.includes(name)) throw new ScreenHostError("too_large", `A screen stores ${SCREEN_LIMITS.storageKeys} keys at most.`);
      await kept(store.set(name, text));
    },
    "storage.remove": (key) => store.remove(storageKey(key)),
    "storage.keys": () => store.keys(),
    async print(html) {
      if (typeof html !== "string" || html.trim() === "") throw new ScreenHostError("invalid", "print(html) takes a page's HTML.");
      if (bytesOf(html) > SCREEN_LIMITS.printBytes) throw new ScreenHostError("too_large", `A printed page is at most ${SCREEN_LIMITS.printBytes} bytes.`);
      if (printing) throw new ScreenHostError("busy", "A page is being printed.");
      printing = true;
      try {
        await options.print(html);
      } finally {
        printing = false;
      }
    },
    async download(fileId) {
      if (typeof fileId !== "string" || !PLUGIN_FILE_ID_PATTERN.test(fileId)) throw new ScreenHostError("invalid", `download(fileId): ${PLUGIN_FILE_ID_RULE}`);
      await options.download(fileId);
    },
    async scan() {
      if (scanning) throw new ScreenHostError("busy", "The scanner is open.");
      scanning = true;
      try {
        return await options.scan();
      } finally {
        scanning = false;
      }
    },
    async close() {
      options.close();
    },
    async started() {
      options.state("started");
    },
    async failed() {
      options.state("failed");
    },
  };

  return {
    /** Does what the screen asked; rejects with a `ScreenHostError`. */
    async handle(method: string, args: readonly unknown[]): Promise<unknown> {
      if (!Object.hasOwn(methods, method)) throw new ScreenHostError("unknown_method", `The dashboard has no ${method}.`);
      try {
        return await methods[method]!(...args);
      } catch (error) {
        if (error instanceof ScreenHostError) throw error;
        throw new ScreenHostError("failed", "The dashboard could not do this. Try again.");
      }
    },
    send,
    /** Sends everything that was set aside again. */
    retryRefused: () => retry(() => true),
    /** Reports the queue as it is: when a screen opens. */
    changed,
    /** The connection came or went: what waits is sent at once. */
    connection(online: boolean): void {
      options.notify({ type: "event", event: "connection", data: online });
      if (online) void send();
    },
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
export type ScreenHost = ReturnType<typeof createScreenHost>;

/** A queued call's own request, without what the queue keeps beside it. */
function callOptions({ route: _route, queuedAt: _queuedAt, failures: _failures, refused: _refused, ...call }: ScreenQueuedCall): ScreenCallOptions {
  return call;
}

/** A device's store in memory: the test harness's. */
export function memoryScreenStore(): ScreenDeviceStore {
  const values = new Map<string, string>();
  const calls = new Map<string, ScreenQueuedCall>();
  return {
    get: async (key) => values.get(key) ?? null,
    set: async (key, text) => void values.set(key, text),
    remove: async (key) => void values.delete(key),
    keys: async () => [...values.keys()],
    addCall: async (call) => void calls.set(call.id, structuredClone(call)),
    async updateCall(call) {
      if (!calls.has(call.id)) return false;
      calls.set(call.id, structuredClone(call));
      return true;
    },
    calls: async () => [...calls.values()].map((call) => structuredClone(call)),
    removeCall: async (id) => void calls.delete(id),
  };
}
