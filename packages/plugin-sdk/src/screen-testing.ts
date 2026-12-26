// A screen test harness (`createScreenTestHarness` in `@scalius/plugin-sdk/testing`):
// the dashboard around a full screen, in memory. The screen's calls run the
// app's own admin routes through `createPluginTestHarness`; the queue, the
// device's storage and every refusal are the dashboard's own code
// (@scalius/shared/plugins/screen-host). `offline()` cuts the connection, as
// a shop's line does.
//
//   const app = createPluginTestHarness(plugin, { api });
//   const till = createScreenTestHarness(app, "till", tillScreen, { root });
//   till.offline();
//   root.querySelector("button")!.click();
//   expect(await till.queued()).toHaveLength(1);
//   await till.online();
//   expect(await till.queued()).toEqual([]);

import { ScreenHostError, createScreenHost, memoryScreenStore } from "@scalius/shared/plugins/screen-host";
import type { ScreenAnswer, ScreenApi, ScreenCallOptions, ScreenModule, ScreenNotice, ScreenQueuedCall } from "@scalius/shared/plugins/screens";
import type { PluginFile } from "@scalius/shared/plugins/uploads";
import type { PluginTestHarness } from "./testing";

/** Whether a person with these rights of the app opens its admin route, as the store decides it. */
export function appRouteOpens(manifest: PluginTestHarness["manifest"], name: string, rights: readonly string[]): boolean {
  const asks = manifest.routes.admin.find((route) => route.name === name)?.rights;
  return !asks || asks.some((right) => rights.includes(right));
}

export interface ScreenTestHarnessOptions {
  /** The element the screen draws in: from your DOM test environment (happy-dom, jsdom). */
  root?: HTMLElement;
  person?: { id: string; name: string };
  /** The app's rights the person has, by id (default: every one, as staff who may use every app). A call to a route none of them opens answers 403 `forbidden`. */
  rights?: readonly string[];
  locale?: string;
}

/** One request the screen's calls made of the app, queued ones included. */
export interface ScreenTestCall {
  route: string;
  options: ScreenCallOptions;
  answer: ScreenAnswer;
}

/**
 * Runs one of the app's screens as the dashboard does. `app` is the app's
 * test harness and `screen` the default export of `src/screens/<id>.ts`.
 */
export function createScreenTestHarness(app: PluginTestHarness, id: string, screen: ScreenModule, options: ScreenTestHarnessOptions = {}) {
  if (!app.manifest.admin.screens.some((entry) => entry.id === id)) throw new Error(`The manifest declares no screen ${id}.`);
  if (screen?.abi !== 1 || typeof screen.setup !== "function") throw new Error("The screen module has no defineScreen(...) default export.");
  const person = options.person ?? { id: "staff_test", name: "Test Cashier" };
  const rights: readonly string[] = Object.freeze([...(options.rights ?? (app.manifest.rights ?? []).map((right) => right.id))]);
  const locale = options.locale ?? "en";
  const calls: ScreenTestCall[] = [];
  const prints: string[] = [];
  const downloads: PluginFile[] = [];
  const scans: Array<{ code: string } | null> = [];
  const listeners = new Map<string, Array<(data: never) => void>>();
  let connected = true;
  let closed = false;

  const host = createScreenHost({
    routes: app.manifest.routes.admin,
    store: memoryScreenStore(),
    async request(route, call): Promise<ScreenAnswer> {
      if (!connected) throw new ScreenHostError("offline", "The device is offline.");
      if (!appRouteOpens(app.manifest, route, rights)) {
        calls.push({ route, options: call, answer: { status: 403, ok: false, body: { error: { code: "forbidden" } } } });
        throw new ScreenHostError("forbidden", "You do not have permission to perform this action.", 403);
      }
      const result = await app.route("admin", route, {
        method: call.method,
        subpath: call.subpath ?? "",
        query: { ...call.query },
        body: call.body === undefined ? null : JSON.parse(JSON.stringify(call.body)) as unknown,
        headers: { "accept-language": locale, ...(call.id === undefined ? {} : { "idempotency-key": call.id }) },
        staffId: person.id,
        rights,
      });
      if (!result.ok) {
        const code = result.error?.code ?? "app_failed";
        calls.push({ route, options: call, answer: { status: 502, ok: false, body: { error: { code } } } });
        throw new ScreenHostError(code, result.error?.message ?? "The app could not answer.", 502);
      }
      const response = (result.value ?? {}) as { status?: number; body?: unknown };
      const status = response.status ?? 200;
      const answer: ScreenAnswer = { status, ok: status >= 200 && status < 300, body: response.body ?? null };
      calls.push({ route, options: call, answer });
      return answer;
    },
    print: async (html) => void prints.push(html),
    scan: async () => scans.shift() ?? null,
    async download(fileId) {
      const file = app.files().find((entry) => entry.id === fileId);
      if (!file) throw new ScreenHostError("not_found", "This file is not available any more.", 404);
      downloads.push(file);
    },
    close: () => { closed = true; },
    state: () => undefined,
    notify(notice: ScreenNotice) {
      for (const listener of listeners.get(notice.event) ?? []) listener(notice.data as never);
    },
  });

  // What crosses the frame's port is a copy, and a refusal carries its code.
  const ask = (method: string) => async (...args: unknown[]): Promise<never> => {
    try {
      return structuredClone(await host.handle(method, structuredClone(args))) as never;
    } catch (error) {
      const refusal = error instanceof ScreenHostError ? error : new ScreenHostError("invalid", "Send plain data only.");
      throw Object.assign(new Error(refusal.message), { name: "ScreenError", code: refusal.code, status: refusal.status });
    }
  };
  const api: ScreenApi = Object.freeze({
    root: options.root ?? (globalThis as { document?: Document }).document?.createElement("div") as HTMLElement,
    appId: app.manifest.id,
    screenId: id,
    person: Object.freeze({ ...person }),
    rights,
    locale,
    online: () => connected,
    call: ask("call"),
    queue: Object.freeze({ add: ask("queue.add"), list: ask("queue.list"), retry: ask("queue.retry"), remove: ask("queue.remove") }),
    storage: Object.freeze({ get: ask("storage.get"), set: ask("storage.set"), remove: ask("storage.remove"), keys: ask("storage.keys") }),
    print: ask("print"),
    download: ask("download"),
    scan: ask("scan"),
    close: () => void host.handle("close", []),
    on: (event: string, listener: (data: never) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return () => void listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== listener));
    },
  });

  return {
    /** The screen's `setup`: await it before you look at what it drew. */
    ready: (async () => screen.setup(api))(),
    /** Every request that reached the app, in order. */
    calls,
    /** The pages it printed. */
    prints,
    /** The files the person saved (`screen.download`); `app.fileBytes(id)` has what is in one. */
    downloads,
    /** What the scanner reads next; without one, the person closed it. */
    scan: (code: string): void => void scans.push({ code }),
    /** The connection goes: calls fail with `offline`, queued ones wait. */
    offline(): void {
      connected = false;
      host.connection(false);
    },
    /** The connection comes back; resolves once what waited is sent. */
    async online(): Promise<void> {
      connected = true;
      host.connection(true);
      await host.send();
    },
    /** What waits on the device, refused calls included. */
    queued: async (): Promise<ScreenQueuedCall[]> => await host.handle("queue.list", []) as ScreenQueuedCall[],
    /** Whether the screen closed itself. */
    get closed(): boolean {
      return closed;
    },
    /** Ends the harness: a queue that waits stops trying. */
    stop: () => host.stop(),
  };
}
