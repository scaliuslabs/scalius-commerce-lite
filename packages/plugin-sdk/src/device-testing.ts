// A device test harness (`createDeviceTestHarness` in `@scalius/plugin-sdk/testing`):
// the store as the app's own device outside the dashboard (its phone app, a
// card reader) speaks to it, in memory. `fetch` answers the sign-in calls and
// the app's `external` admin routes with the store's own statuses; the routes
// run through `createPluginTestHarness`.
//
//   const store = createDeviceTestHarness(createPluginTestHarness(plugin, { api }));
//   const phone = createPhone({ store: store.address, fetch: store.fetch, ... });
//   store.allow(shownCode);
//   store.endSignIns(); // the next call answers 401

import { isAppRouteSubpath } from "@scalius/shared/plugins/route-path";
import { APP_DEVICE_SIGN_IN } from "@scalius/shared/plugins/device-sign-in";
import { appRouteOpens } from "./screen-testing";
import type { PluginTestHarness } from "./testing";

/** One call a signed-in device made of the app. */
export interface DeviceTestCall {
  route: string;
  method: string;
  body: unknown;
  /** Who the device acts as. */
  staffId: string;
  status: number;
}

const ADDRESS = "https://store.test";
const INTERVAL_SECONDS = 5;
const EXPIRES_SECONDS = 600;

const json = (status: number, body: unknown): Response => Response.json(body, { status });
const refused = (status: number, code: string, message: string): Response => json(status, { success: false, error: { code, message } });

/** Whether a sign-in call's body has exactly the fields the contract names, as text. */
const sends = (body: unknown, fields: readonly string[]): body is Record<string, string> =>
  typeof body === "object" && body !== null
  && Object.keys(body).sort().join() === [...fields].sort().join()
  && Object.values(body).every((value) => typeof value === "string" && value !== "");

/** The store an app's own device outside the dashboard signs in to. `app` is the app's test harness. */
export function createDeviceTestHarness(app: PluginTestHarness) {
  const { start, token, end, call } = APP_DEVICE_SIGN_IN;
  const { id: appId, routes } = app.manifest;
  const codes = new Map<string, { userCode: string; state: "waiting" | "over" | { token: string } }>();
  const signedIn = new Map<string, { id: string; rights: readonly string[] }>();
  const calls: DeviceTestCall[] = [];
  let connected = true;
  let made = 0;

  /** The code a staff member typed; a wrong, used or refused one is no code. */
  function typed(userCode: string) {
    const code = [...codes.values()].find((entry) => entry.userCode === userCode);
    if (code?.state !== "waiting") throw new Error(`No device waits with the code ${userCode}.`);
    return code;
  }

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== ADDRESS) return refused(404, "not_found", `This harness answers at ${ADDRESS}.`);
    const raw = await request.text();
    let body: unknown = null;
    let malformed = false;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      malformed = true;
    }
    const bearer = /^Bearer (\S+)$/.exec(request.headers.get(call.header) ?? "")?.[1] ?? "";

    if (request.method === "POST" && url.pathname === start.path) {
      if (!sends(body, start.sends)) return refused(400, malformed ? "invalid_request" : "validation_error", `Send ${start.sends.join(" and ")}.`);
      if (body.appId !== appId || !routes.admin.some((route) => route.external)) return refused(404, "not_found", "This store has no app with this id that takes devices.");
      made += 1;
      const deviceCode = `device-code-${made}`;
      const userCode = `CODE-${String(made).padStart(4, "0")}`;
      codes.set(deviceCode, { userCode, state: "waiting" });
      return json(200, { deviceCode, userCode, verificationUri: `${ADDRESS}/device`, intervalSeconds: INTERVAL_SECONDS, expiresInSeconds: EXPIRES_SECONDS });
    }
    if (request.method === "POST" && url.pathname === token.path) {
      if (!sends(body, token.sends)) return refused(400, malformed ? "invalid_request" : "validation_error", `Send ${token.sends.join(" and ")}.`);
      const state = codes.get(body.deviceCode!)?.state ?? "over";
      if (state === "waiting") return json(202, { status: token.status[202], intervalSeconds: INTERVAL_SECONDS });
      if (state === "over") return refused(token.over.status, token.over.code, "This code is over. Ask for a new one.");
      return json(200, { status: token.status[200], token: state.token });
    }
    if (request.method === "POST" && url.pathname === end.path) {
      if (!bearer) return refused(401, "unauthorized", "Send the device's own token.");
      signedIn.delete(bearer);
      return json(200, { status: end.status[200] });
    }

    const [, calledApp, name, subpath = ""] = /^\/api\/v1\/plugins\/([^/]+)\/admin\/([^/]+)(?:\/(.*))?$/.exec(url.pathname) ?? [];
    if (!name) return refused(404, "not_found", "Not found.");
    const person = calledApp === appId ? signedIn.get(bearer) : undefined;
    if (!person) return refused(call.signedOut, "unauthorized", "This device is not signed in to this app. Sign it in again.");
    const route = routes.admin.find((entry) => entry.name === name);
    if (!route || !isAppRouteSubpath(subpath)) return refused(404, "not_found", "Not found.");
    const methods: readonly string[] = route.methods;
    if (!methods.includes(request.method)) return refused(405, "method_not_allowed", `Use ${methods.join(", ")}.`);
    if (!route.external) return refused(403, "forbidden", "This route answers only in the dashboard.");
    if (!appRouteOpens(app.manifest, name, person.rights)) return refused(403, "forbidden", "You do not have permission to perform this action.");
    if (malformed) return refused(400, "invalid_json", "The request body is not valid JSON.");
    const { id: staffId, rights } = person;
    const headers = Object.fromEntries([...request.headers].filter(([header]) => header !== "authorization"));
    const run = await app.route("admin", name, { method: request.method, subpath, query: Object.fromEntries(url.searchParams), headers, body, staffId, rights });
    const value = (run.value ?? {}) as { status?: number; body?: unknown };
    const response = run.ok
      ? json(value.status ?? 200, value.body ?? null)
      : refused(502, run.error?.code ?? "app_failed", run.error?.message ?? "The app could not answer.");
    calls.push({ route: name, method: request.method, body, staffId, status: response.status });
    return response;
  }

  return {
    /** The store's API address. */
    address: ADDRESS,
    /** What the device sends its requests with. */
    fetch: async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (!connected) throw new TypeError("fetch failed");
      return answer(new Request(input, init));
    },
    /** A staff member types the code on their dashboard and allows the device. `rights`: the app's rights they have (default: every one). */
    allow(userCode: string, person: { id: string; rights?: readonly string[] } = { id: "staff_test" }): void {
      const code = typed(userCode);
      const issued = `device-token-${code.userCode}`;
      code.state = { token: issued };
      signedIn.set(issued, { id: person.id, rights: person.rights ?? (app.manifest.rights ?? []).map((right) => right.id) });
    },
    /** They refuse it, or its ten minutes are over. */
    refuse(userCode: string): void {
      typed(userCode).state = "over";
    },
    /** Every device is signed out: by the dashboard, a changed password, or with its person. */
    endSignIns: (): void => signedIn.clear(),
    /** The connection goes: requests reject, as `fetch` does. */
    offline(): void {
      connected = false;
    },
    online(): void {
      connected = true;
    },
    /** What reached the app, in order. */
    calls,
  };
}
