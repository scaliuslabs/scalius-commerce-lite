// The seller's phone: the part of the app's own phone app that speaks to the
// store, for selling away from the counter. A card reader or a label printer
// would hold the same few calls. It is no part of the app a store runs (`pack`
// leaves it out): it goes into the program you ship for the device.
//
// - It signs in once, by a code: the phone shows it, a staff member types it
//   on their dashboard and allows the phone. No password is typed here, and
//   the token opens only this app's routes marked `external`, as that person.
// - A sale goes under its own id, so a call whose answer was lost is made
//   again and sells once.
// - 401 means the sign-in is over (signed out on the dashboard, a changed
//   password, the person gone): the phone forgets its token and says so.

import type { SaleInput, TillItem } from "../index";

/** What the phone gives this code. */
export interface PhoneShell {
  /** The store's API address. */
  store: string;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response>;
  /** Where the phone keeps its secrets. */
  secret: { read(): Promise<string | null>; write(token: string | null): Promise<void> };
  /** Draws the code and the dashboard page it is typed on; null takes it away. */
  show(code: { userCode: string; page: string } | null): void;
  wait(seconds: number): Promise<void>;
}

/** The phone holds no sign-in, or it is over: show the way to sign in. */
export class SignedOut extends Error {
  override name = "SignedOut";
}

type Answer<T> = { status: number; body: T };

export function createPhone({ store, fetch, secret, show, wait }: PhoneShell) {
  const send = (path: string, body: object, token?: string) => fetch(`${store}/api/v1/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  /** Shows a code and asks until a staff member allowed this phone (true), refused it or let it run out (false). */
  async function signIn(deviceName: string): Promise<boolean> {
    const start = await send("app-sign-in/start", { appId: "acme.pos", deviceName });
    if (!start.ok) throw new Error(`The store gave no code (${start.status}).`);
    const { deviceCode, userCode, verificationUri, intervalSeconds, expiresInSeconds } = await start.json() as {
      deviceCode: string; userCode: string; verificationUri: string; intervalSeconds: number; expiresInSeconds: number;
    };
    show({ userCode, page: verificationUri });
    try {
      for (let left = expiresInSeconds; left > 0; left -= intervalSeconds) {
        await wait(intervalSeconds);
        // No connection, or a busy store: the code still stands, so ask again.
        const answer = await send("app-sign-in/token", { deviceCode }).catch(() => null);
        if (answer?.status === 410) return false;
        if (answer?.status !== 200) continue;
        await secret.write((await answer.json() as { token: string }).token);
        return true;
      }
      return false;
    } finally {
      show(null);
    }
  }

  /** One call of this app's own route, as the person who allowed the phone. */
  async function call<T>(method: "GET" | "POST", path: string, body?: object): Promise<Answer<T>> {
    const token = await secret.read();
    const answer = token && await fetch(`${store}/api/v1/plugins/acme.pos/admin/${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!answer || answer.status === 401) {
      await secret.write(null);
      throw new SignedOut("Sign this phone in again.");
    }
    return { status: answer.status, body: await answer.json() as T };
  }

  return {
    signIn,
    counters: async () => (await call<{ counters: Array<{ id: string; name: string }> }>("GET", "counters")).body.counters,
    find: async (code: string) => (await call<{ item: TillItem | null }>("GET", `item?code=${encodeURIComponent(code)}`)).body.item,
    /** Rings up a sale; `saleId` is made once per sale and kept while it is tried again. */
    async sell(sale: SaleInput): Promise<Answer<{ error: unknown; receipt?: { orderNumber: number | null } | null }>> {
      for (let tries = 1; ; tries += 1) {
        try {
          const answer = await call<{ error: unknown; receipt?: { orderNumber: number | null } | null }>("POST", "sell", sale);
          if ((answer.status !== 429 && answer.status < 500) || tries === 5) return answer;
        } catch (error) {
          if (error instanceof SignedOut || tries === 5) throw error;
        }
        await wait(2 ** tries);
      }
    },
    /** The phone's own "Sign out". */
    async signOut(): Promise<void> {
      const token = await secret.read();
      if (token) await send("app-sign-in/end", {}, token);
      await secret.write(null);
    },
  };
}
