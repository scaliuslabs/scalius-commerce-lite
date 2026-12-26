// An app's full screens (`admin.screens`): the app's own browser code, drawn
// over the whole window at an address of its own (a till, a label station, a
// floor plan). `src/screens/<id>.ts` and its optional `<id>.css`, built to
// `screens/<id>.js` and `screens/<id>.css`.
//
// A screen runs in a sealed frame (app-frame.ts): no cookies, no storage, no
// network, no access to the dashboard around it. All it has is the
// `ScreenApi` below. Behind it, one port reaches the dashboard page, which
// makes the calls as the signed-in person and only to the app's own declared
// admin routes, keeps what the screen saves on this device, prints, and
// opens the camera. The messages on that port are between the two halves of
// one deployment and may change; `ScreenApi` is the contract.

import { appFrameDocument } from "./app-frame";
import type { PLUGIN_HTTP_METHODS } from "./manifest";

/** Bounds of screens and of what one keeps on a device, per app and person. */
export const SCREEN_LIMITS = {
  /** One screen's built script and its stylesheet. */
  scriptBytes: 1024 * 1024,
  styleBytes: 256 * 1024,
  /** One call's body as JSON: an admin route's own bound. */
  bodyBytes: 1024 * 1024,
  /** `storage`: its keys, a key's length and one value as JSON. */
  storageKeys: 100,
  storageKeyLength: 200,
  storageValueBytes: 1024 * 1024,
  /** Calls waiting in `queue`, and one of them as JSON. */
  queued: 1_000,
  queuedBytes: 64 * 1024,
  /** A page handed to `print`. */
  printBytes: 5 * 1024 * 1024,
} as const;

/** `ScreenCallOptions.id`. */
export const SCREEN_CALL_ID = /^[A-Za-z0-9._:-]{8,100}$/;

/** The package files of a screen. */
export const screenScriptFile = (id: string) => `screens/${id}.js`;
export const screenStyleFile = (id: string) => `screens/${id}.css`;

/** What a call sends: the same choices as a request to the route. */
export interface ScreenCallOptions {
  /** Default: `POST` with a `body`, else `GET`. */
  method?: (typeof PLUGIN_HTTP_METHODS)[number];
  /** Plain parts after the route's name (`orders/17`): letters, digits, `.`, `_`, `~` and `-`, none starting with a dot; anything else is refused as `invalid`. */
  subpath?: string;
  query?: Readonly<Record<string, string>>;
  /** Sent as JSON. */
  body?: unknown;
  /**
   * The work's own id (`SCREEN_CALL_ID`: 8 to 100 letters, digits, `.`, `_`, `:` or `-`): the route gets it as the
   * `idempotency-key` request header, the same on every try, so it can do
   * the work once. A queued call always has one.
   */
  id?: string;
}

/** The app's own answer, whatever its status. */
export interface ScreenAnswer<Body = unknown> {
  status: number;
  /** The status is 2xx. */
  ok: boolean;
  body: Body;
}

/** A call waiting in the queue. */
export interface ScreenQueuedCall extends ScreenCallOptions {
  id: string;
  route: string;
  /** ISO time it was queued. */
  queuedAt: string;
  /** Times the app answered it with a 5xx. */
  failures: number;
  /** The refusal that ended it: it is not sent again until `retry`. */
  refused: ScreenAnswer | null;
}

/** Codes a screen's rejected promise carries in `error.code`, beside the platform's own for a failed call. */
export const SCREEN_ERROR_CODES = [
  /** The device is offline, or the store did not answer. */
  "offline",
  /** The route or method is not in the app's manifest. */
  "not_declared",
  /** An argument is not what the method takes. */
  "invalid",
  /** A bound of `SCREEN_LIMITS`, or the device has no room left. */
  "too_large",
  /** The dashboard has no such method. */
  "unknown_method",
  /** Printing or scanning is already open. */
  "busy",
  /** The dashboard could not do it. */
  "failed",
] as const;
export type ScreenErrorCode = (typeof SCREEN_ERROR_CODES)[number];

/** What a screen's rejected promise is: an `Error` with a `code`, as the app's own server code sees one. */
export interface ScreenError extends Error {
  name: "ScreenError";
  code: ScreenErrorCode | (string & {});
  /** The HTTP status, when the store answered. */
  status: number | null;
}

/** What `setup` is given. */
export interface ScreenApi {
  /** The element to draw in; it fills the window under the dashboard's bar. */
  readonly root: HTMLElement;
  readonly appId: string;
  readonly screenId: string;
  /** The person signed in: every call acts as them, within their permissions. */
  readonly person: { readonly id: string; readonly name: string };
  /** The app's rights this person has (`rights` in the manifest), by id: what to show them. The routes a call reaches decide again. */
  readonly rights: readonly string[];
  /** The dashboard's language (`en`, `bn`). */
  readonly locale: string;
  /** Whether the device has a connection. */
  readonly online: () => boolean;
  /**
   * Calls one of the app's own admin routes as the signed-in person. Resolves
   * with the app's answer whatever its status; rejects with a `ScreenError`
   * when the app did not answer.
   */
  call<Body = unknown>(route: string, options?: ScreenCallOptions): Promise<ScreenAnswer<Body>>;
  /**
   * Calls that must not be lost: a sale rung up without a connection. Each is
   * written to the device before `add` resolves, survives a closed browser,
   * and is sent in order while a screen of this app is open, again under the
   * same id until the app answers. A 2xx answer takes it out. A 4xx answer,
   * or the app's fifth 5xx, keeps it as `refused` and the next goes on. While
   * the app is off, crashes or the store has a fault it waits; one call that
   * keeps crashing the app while others get through is `refused` too. It
   * belongs to the person who queued it: only they send it.
   */
  readonly queue: {
    /** Resolves with the call's id once it is safe on the device. */
    add(route: string, options?: ScreenCallOptions): Promise<string>;
    list(): Promise<ScreenQueuedCall[]>;
    /** Sends a refused call again. */
    retry(id: string): Promise<void>;
    /** Takes a call out: it is never sent again. One on its way may still reach the app, and `answered` still says what came of it. */
    remove(id: string): Promise<void>;
  };
  /** Values kept on this device for this app and person until they sign out. */
  readonly storage: {
    get<Value = unknown>(key: string): Promise<Value | null>;
    set(key: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
    keys(): Promise<string[]>;
  };
  /** Opens the browser's print dialog on a page of its own. No script in it runs; its pictures are `data:`, the store's media or the app's approved hosts. */
  print(html: string): Promise<void>;
  /** Saves one of the app's files (`ctx.files`, by the id a route answered) on the device. The person sees it as any file they download. */
  download(fileId: string): Promise<void>;
  /** Opens the dashboard's camera scanner; null when the person closes it. */
  scan(): Promise<{ code: string } | null>;
  /** Leaves the screen. */
  close(): void;
  /** `connection`: the device went online or offline. `answered`: the app answered a queued call. Returns the way to stop. */
  on(event: "connection", listener: (online: boolean) => void): () => void;
  on(event: "answered", listener: (call: { id: string; route: string; answer: ScreenAnswer }) => void): () => void;
}

/** A screen's module: `setup` runs once, when the frame opens. */
export interface ScreenModule {
  abi: 1;
  setup: (screen: ScreenApi) => void | Promise<void>;
}

// ── The port (between the dashboard page and the frame of one deployment) ──

/** The dashboard's one window message to the frame; it transfers the port. */
export const SCREEN_CONNECT_MESSAGE = "scalius:screen-connect";

/** The page's first message on the port. */
export interface ScreenInit {
  type: "init";
  appId: string;
  screenId: string;
  person: { id: string; name: string };
  rights: string[];
  locale: string;
  online: boolean;
}

/** What the frame asks for: `method` is a path in `ScreenApi` (`queue.add`). */
export interface ScreenRequest {
  type: "request";
  id: number;
  method: string;
  args: unknown[];
}

export type ScreenReply =
  | { type: "reply"; id: number; ok: true; value: unknown }
  | { type: "reply"; id: number; ok: false; error: { code: string; message: string; status: number | null } };

export type ScreenNotice =
  | { type: "event"; event: "connection"; data: boolean }
  | { type: "event"; event: "answered"; data: { id: string; route: string; answer: ScreenAnswer } };

const ROOT_ID = "app";

/**
 * The frame's runtime: it waits for the page's one connect message, takes the
 * port, and gives the app's `setup` a `ScreenApi` whose methods are requests
 * on it. Plain JavaScript without dependencies: it is inlined beside the
 * app's code (`var __scaliusScreen = …`, the package build's IIFE).
 */
export const SCREEN_FRAME_RUNTIME = `(function (w) {
  var port = null, started = false, connected = true, next = 0, waiting = {}, listeners = {};
  function failure(error) {
    var e = new Error(error.message);
    e.name = "ScreenError"; e.code = error.code; e.status = error.status;
    return e;
  }
  function ask(method, args) {
    return new Promise(function (resolve, reject) {
      var id = ++next;
      waiting[id] = { resolve: resolve, reject: reject };
      try { port.postMessage({ type: "request", id: id, method: method, args: args }); }
      catch (x) { delete waiting[id]; reject(failure({ code: "invalid", message: "Send plain data only.", status: null })); }
    });
  }
  function method(name) { return function () { return ask(name, Array.prototype.slice.call(arguments)); }; }
  function tell(event, data) {
    (listeners[event] || []).slice().forEach(function (listener) { try { listener(data); } catch (x) { console.error(x); } });
  }
  function start(init) {
    var module = w.__scaliusScreen && w.__scaliusScreen.default;
    connected = init.online;
    if (!module || typeof module.setup !== "function") return failed(new Error("The screen has no default export (export default defineScreen(...))."));
    var api = Object.freeze({
      root: document.getElementById("${ROOT_ID}"), appId: init.appId, screenId: init.screenId,
      person: Object.freeze(init.person), rights: Object.freeze(init.rights), locale: init.locale,
      online: function () { return connected; },
      call: method("call"),
      queue: Object.freeze({ add: method("queue.add"), list: method("queue.list"), retry: method("queue.retry"), remove: method("queue.remove") }),
      storage: Object.freeze({ get: method("storage.get"), set: method("storage.set"), remove: method("storage.remove"), keys: method("storage.keys") }),
      print: method("print"), download: method("download"), scan: method("scan"),
      close: function () { ask("close", []).catch(function () {}); },
      on: function (event, listener) {
        var list = listeners[event] = listeners[event] || [];
        list.push(listener);
        return function () { var at = list.indexOf(listener); if (at >= 0) list.splice(at, 1); };
      }
    });
    ask("started", []).catch(function () {});
    try { Promise.resolve(module.setup(api)).catch(failed); } catch (x) { failed(x); }
  }
  function failed(x) { console.error(x); ask("failed", []).catch(function () {}); }
  // A form here is the screen's own to read: the browser would try to send it and end the page.
  w.addEventListener("submit", function (e) { e.preventDefault(); });
  w.addEventListener("message", function (e) {
    if (port || e.source !== w.parent || !e.data || e.data.type !== "${SCREEN_CONNECT_MESSAGE}" || !e.ports || !e.ports[0]) return;
    port = e.ports[0];
    port.onmessage = function (m) {
      var d = m.data;
      if (d.type === "init" && !started) { started = true; start(d); }
      else if (d.type === "event") { if (d.event === "connection") connected = d.data; tell(d.event, d.data); }
      else if (d.type === "reply" && waiting[d.id]) {
        var one = waiting[d.id]; delete waiting[d.id];
        if (d.ok) one.resolve(d.value); else one.reject(failure(d.error));
      }
    };
  });
})(self);`;

/** A screen's document and the policy it is served with: pictures only from the store's media (`mediaOrigin`) and the screen itself. */
export function screenFrameDocument(screen: { title: string; code: string; css: string; mediaOrigin: string | null }): Promise<{ html: string; policy: string }> {
  return appFrameDocument({
    title: screen.title,
    code: screen.code,
    runtime: SCREEN_FRAME_RUNTIME,
    connect: [],
    images: ["data:", "blob:", ...(screen.mediaOrigin ? [screen.mediaOrigin] : [])],
    page: { css: screen.css, rootId: ROOT_ID },
  });
}
