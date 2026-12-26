// The browser side of app components (packages/plugin-sdk/docs/storefront.md), loaded
// once on pages that show one. It gives app markup the store's own
// behaviours with no app JavaScript, and mounts declared islands:
//
// - `a[data-card-quick-add]`: adds a simple product in place and opens the
//   cart (the core card's quick add);
// - `[data-cart-open]`: opens the cart drawer (an app's, and the store's tab bar under an app header);
// - `[data-scalius-cart-count]`: the cart's item count, kept current;
// - `<scalius-island data-island data-hydrate data-props>`: loads the app's
//   island module from its release's files when its moment comes (visible,
//   idle, load or first interaction) and mounts it on the element;
// - `<scalius-deferred data-hydrate><template>`: moves the template's
//   content into the page at its moment, where its islands then mount;
// - `[data-scalius-when="signed-in" | "signed-out"]`: `<html
//   data-scalius-signed-in>` follows the sign-in hint, global.css hides the
//   other version.

import type { StorefrontCartSummary, StorefrontIslandContext, StorefrontIslandModule, StorefrontMoney } from "@scalius/shared/plugins/storefront-protocol";
import type { AppLineInputDeclaration } from "@scalius/shared/line-properties";
import { formatMinorMoney, getCurrencyCode } from "@/lib/currency";
import { productContext } from "./product-context";
import { DEFERRED_REVEAL_EVENT } from "./browser-events";
import { initQuickAddCards } from "@/components/cards/scripts/quick-add-card";
import { loadLazyScript } from "@/scripts/lazy-script";
import { formatCount } from "@/lib/store-time-zone";
import { BUYER_EVENT_LIMITS, projectBuyerEvent } from "@scalius/shared/plugins/buyer-events";
import { emitBuyerEvent, onBuyerEvents } from "@/lib/buyer-events/bus";
import { visitorId } from "@/lib/buyer-events/visitor";

/** An amount in integer minor units as protocol money. */
function protocolMoney(amountMinor: number, currency: string): StorefrontMoney {
  const money = { amountMinor, currency };
  return { ...money, formatted: formatMinorMoney(money) };
}

// Each lazy import of the cart store names what it uses, so the bundle keeps
// no namespace object holding every export of the store.
function cartStoreModule() {
  return loadLazyScript(async () => {
    const { cartCurrencyCode, cartStore, cartItemsSubtotalMinor, hydrateCartFromStorage } = await import("@/store/cart");
    return { cartCurrencyCode, cartStore, cartItemsSubtotalMinor, hydrateCartFromStorage };
  });
}

function onCart(listener: (cart: StorefrontCartSummary) => void): () => void {
  let unsubscribe: (() => void) | null = null;
  let stopped = false;
  const stopListening = () => {
    stopped = true;
    const stop = unsubscribe;
    unsubscribe = null;
    stop?.();
  };
  void cartStoreModule().then(({ cartCurrencyCode, cartStore, cartItemsSubtotalMinor, hydrateCartFromStorage }) => {
    if (stopped) return;
    hydrateCartFromStorage();
    const stop = cartStore.subscribe((state) => {
      if (stopped) return;
      // The store's figure is read outside the app's listener: a store fault never unsubscribes the app.
      let summary: StorefrontCartSummary;
      try { summary = { count: state.totalItems, subtotal: protocolMoney(cartItemsSubtotalMinor(state.items), cartCurrencyCode()) }; }
      catch (error) {
        console.warn("The cart's subtotal could not be read for an app", error);
        return;
      }
      try { listener(summary); }
      catch (error) {
        stopListening();
        console.warn("App cart listener failed", error);
      }
    });
    // The first notification can remove the island or fail before subscribe
    // returns its cleanup. Stop it as soon as the handle exists.
    if (stopped) stop();
    else unsubscribe = stop;
  }, (error: unknown) => console.warn("The cart did not load for an app", error));
  return stopListening;
}

function openCart(): void {
  document.dispatchEvent(new CustomEvent("open-cart"));
}

/**
 * A quick add from an island: the core card's flow, through a detached link
 * (a same-store product URL as the card data names it, presence prefix included).
 */
async function quickAdd(productUrl: string): Promise<boolean> {
  const url = new URL(productUrl, location.origin);
  if (url.origin !== location.origin) return false;
  const link = document.createElement("a");
  link.href = url.href;
  link.dataset.cardQuickAdd = "";
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
    return true;
  } finally {
    link.remove();
  }
}

/**
 * The app's line inputs as the host drew them on its component
 * (`data-sx-line-inputs`, AppComponent.astro; app markup cannot carry a
 * `data-sx-*` attribute), or none.
 */
function hostLineInputs(host: HTMLElement): AppLineInputDeclaration[] {
  try {
    const parsed: unknown = JSON.parse(host.dataset.sxLineInputs ?? "[]");
    return Array.isArray(parsed) ? parsed as AppLineInputDeclaration[] : [];
  } catch {
    return [];
  }
}

/** An island's `addLine`: the buyer UI's add-line flow, for this app (its own purchase options and line inputs only). */
function addLineFor(pluginId: string, host: HTMLElement): NonNullable<StorefrontIslandContext["addLine"]> {
  return async (line) => {
    try {
      const inputs = line?.inputs;
      if (inputs !== undefined && (typeof inputs !== "object" || inputs === null || Array.isArray(inputs))) return false;
      const { addVariantLine } = await loadLazyScript(() => import("@/lib/buyer-ui/actions"));
      const addedLineKey = await addVariantLine({
        variantId: typeof line?.variantId === "string" ? line.variantId : "",
        quantity: line?.quantity ?? 1,
        ...(typeof line?.purchaseOption === "string" ? { purchaseOption: line.purchaseOption } : {}),
        ...(inputs ? { inputs: { ...inputs } } : {}),
      }, pluginId, hostLineInputs(host));
      document.dispatchEvent(new CustomEvent("open-cart", { detail: { addedLineKey } }));
      return true;
    } catch {
      return false;
    }
  };
}

const NOTHING_PROTECTED = new Set<never>();

/** An island's view of the buyer event bus: no contact fields, and only its own app's events. */
function eventsFor(pluginId: string): NonNullable<StorefrontIslandContext["events"]> {
  return {
    on: (name, listener, options) => onBuyerEvents((event) => {
      if (event.name !== name || (event.name === "app_event" && event.data.app !== pluginId)) return;
      listener(projectBuyerEvent(event, NOTHING_PROTECTED) as Parameters<typeof listener>[0]);
    }, { replay: options?.replay === true }),
    publish: (name, payload = null) => {
      if (typeof name !== "string" || !BUYER_EVENT_LIMITS.appEventName.test(name)) return false;
      let json: string | undefined;
      try {
        json = JSON.stringify(payload);
      } catch {
        return false;
      }
      if (json === undefined || new TextEncoder().encode(json).length > BUYER_EVENT_LIMITS.appEventBytes) return false;
      return emitBuyerEvent("app_event", { app: pluginId, name, payload: JSON.parse(json) }) !== null;
    },
  };
}

function contextFor(element: Element): StorefrontIslandContext | null {
  const host = element.closest<HTMLElement>("[data-sx-app][data-sx-base]");
  const pluginId = host?.dataset.sxApp;
  const assets = host?.dataset.sxBase;
  if (!pluginId || !assets || !/^\/_x\//.test(assets)) return null;
  const product = productContext();
  return {
    pluginId,
    assets,
    language: document.documentElement.lang || "en",
    currency: getCurrencyCode(),
    // The store's buyer format (the page's symbol for the page's currency).
    formatMoney: (money) => formatMinorMoney(money),
    openCart,
    quickAdd,
    addLine: addLineFor(pluginId, host!),
    onCart,
    // The cart's lines and this app's line inputs on them, through the store's check (loaded on the first call).
    cart: {
      lines: async () => (await loadLazyScript(() => import("@/lib/cart/island-cart"))).islandCartLines(pluginId),
      setLineInput: async (change) => (await loadLazyScript(() => import("@/lib/cart/island-cart"))).setAppLineInput(pluginId, change),
      decide: async () => (await loadLazyScript(() => import("@/lib/cart/island-cart"))).islandDecide(pluginId),
    },
    fetchApp: (path, init) => fetch(`/apps/${pluginId}/${path.replace(/^\/+/, "")}`, { credentials: "same-origin", ...init }),
    signedIn: signedInHint,
    // The store's search, as its palette asks it (lib/predictive-search.ts), loaded on the first call.
    searchSuggestions: async (query, options) => (await loadLazyScript(() => import("@/lib/predictive-search"))).searchSuggestions(query, options),
    events: eventsFor(pluginId),
    visitorId,
    ...(product ? { product } : {}),
  };
}

/**
 * Calls `start` once at the element's moment (`load`: now; `idle`; the first
 * `interaction` within `interactive`; otherwise when it comes within `margin`
 * of the viewport) and returns what cancels it before then.
 */
function atMoment(element: HTMLElement, hydrate: string, margin: string, start: () => void, interactive: HTMLElement = element): (() => void) | undefined {
  if (hydrate === "load") {
    start();
    return undefined;
  }
  if (hydrate === "idle") {
    if (window.requestIdleCallback) {
      const id = window.requestIdleCallback(start, { timeout: 2000 });
      return () => window.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(start, 200);
    return () => window.clearTimeout(id);
  }
  if (hydrate === "interaction") {
    const events = ["pointerenter", "focusin", "touchstart"] as const;
    for (const name of events) interactive.addEventListener(name, start, { once: true, passive: true });
    return () => {
      for (const name of events) interactive.removeEventListener(name, start);
    };
  }
  if (typeof IntersectionObserver === "undefined") {
    start();
    return undefined;
  }
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) start();
  }, { rootMargin: margin });
  observer.observe(element);
  return () => observer.disconnect();
}

const ISLAND_NAME = /^[a-z][a-z0-9_-]{0,47}$/;

type IslandModule = { default?: StorefrontIslandModule };
type IslandConnection = {
  started: boolean;
  cancelStart?: () => void;
  cleanups: Set<() => void>;
};

/** A fresh element class also lets lifecycle tests control an in-flight import. */
export function createIslandElement(
  loadModule: (url: string) => Promise<IslandModule> = (url) => import(/* @vite-ignore */ url),
): CustomElementConstructor {
  return class ScaliusIsland extends HTMLElement {
    #connection: IslandConnection | null = null;

    connectedCallback(): void {
      if (this.#connection) return;
      const connection: IslandConnection = { started: false, cleanups: new Set() };
      this.#connection = connection;
      // A closed dialog is never seen nor reached, and its island is what opens it.
      const hydrate = this.dataset.hydrate ?? "visible";
      connection.cancelStart = atMoment(this, hydrate !== "load" && this.closest('[data-app-float="float.dialog"]') ? "idle" : hydrate, "200px", () => void this.#mount(connection));
    }

    disconnectedCallback(): void {
      const connection = this.#connection;
      this.#connection = null;
      delete this.dataset.mounted;
      if (connection) this.#dispose(connection);
    }

    #current(connection: IslandConnection): boolean {
      return this.isConnected && this.#connection === connection;
    }

    #dispose(connection: IslandConnection): void {
      connection.cancelStart?.();
      connection.cancelStart = undefined;
      for (const cleanup of connection.cleanups) {
        connection.cleanups.delete(cleanup);
        try { cleanup(); } catch (error) { console.warn("Island cleanup failed", error); }
      }
    }

    async #mount(connection: IslandConnection): Promise<void> {
      if (!this.#current(connection) || connection.started) return;
      connection.started = true;
      connection.cancelStart?.();
      connection.cancelStart = undefined;
      const name = this.dataset.island ?? "";
      const context = contextFor(this);
      if (!ISLAND_NAME.test(name) || !context) return;
      // In a box over the page (components/apps/AppFloat.astro, whose script holds the module already).
      const box = this.closest<HTMLElement>("[data-app-float]");
      const float = box && (await loadLazyScript(() => import("./app-float")).catch(() => null))?.floatBox(box);
      if (!this.#current(connection)) return;
      if (float) {
        context.float = {
          open: () => this.#current(connection) && float.open(),
          close: () => { if (this.#current(connection)) float.close(); },
          onChange: (listener) => {
            if (!this.#current(connection)) return () => {};
            const stop = float.onChange((open) => { if (this.#current(connection)) listener(open); });
            connection.cleanups.add(stop);
            return () => { if (connection.cleanups.delete(stop)) stop(); };
          },
        };
      }
      // Host-owned subscriptions end even when an island omits its cleanup or
      // throws partway through mounting. A late callback cannot revive them.
      context.onCart = (listener) => {
        if (!this.#current(connection)) return () => {};
        const stop = onCart((cart) => { if (this.#current(connection)) listener(cart); });
        connection.cleanups.add(stop);
        return () => { if (connection.cleanups.delete(stop)) stop(); };
      };
      const events = context.events;
      if (events) {
        context.events = {
          publish: (name, payload) => this.#current(connection) && events.publish(name, payload),
          on: (name, listener, options) => {
            if (!this.#current(connection)) return () => {};
            const stop = events.on(name, (event) => { if (this.#current(connection)) listener(event); }, options);
            connection.cleanups.add(stop);
            return () => { if (connection.cleanups.delete(stop)) stop(); };
          },
        };
      }
      const product = context.product;
      if (product) {
        context.product = {
          state: product.state,
          onChange: (listener) => {
            if (!this.#current(connection)) return () => {};
            const stop = product.onChange((state) => { if (this.#current(connection)) listener(state); });
            connection.cleanups.add(stop);
            return () => { if (connection.cleanups.delete(stop)) stop(); };
          },
        };
      }
      let props: unknown;
      try { props = this.dataset.props ? JSON.parse(this.dataset.props) : undefined; }
      catch { props = undefined; }
      try {
        const module = await loadModule(`${context.assets}islands/${name}.js`);
        if (!this.#current(connection)) return;
        const island = module.default;
        if (!island || island.abi !== 1 || typeof island.mount !== "function") return;
        const cleanup = island.mount(this, props, context);
        if (!this.#current(connection)) {
          if (typeof cleanup === "function") cleanup();
          return;
        }
        if (typeof cleanup === "function") connection.cleanups.add(cleanup);
        this.dataset.mounted = "";
      } catch (error) {
        if (this.#connection === connection) this.#connection = null;
        this.#dispose(connection);
        console.warn(`[${context.pluginId}] island ${name} failed to mount`, error);
      }
    }
  };
}

/**
 * `<scalius-deferred data-hydrate><template>…</template></scalius-deferred>`:
 * at its moment the template's content replaces the template, moved (never
 * reparsed), so islands and deferred markup inside connect and schedule
 * themselves like any other; no observer watches the document.
 */
export function createDeferredElement(): CustomElementConstructor {
  return class ScaliusDeferred extends HTMLElement {
    #cancel: (() => void) | undefined;
    #waiting = false;

    connectedCallback(): void {
      if (this.#waiting || !this.#template()) return;
      this.#waiting = true;
      // Its own box holds nothing to focus: `interaction` is the first hover,
      // focus or tap in the element that holds it.
      this.#cancel = atMoment(this, this.dataset.hydrate ?? "visible", "600px", () => this.#reveal(), this.parentElement ?? this);
    }

    disconnectedCallback(): void {
      this.#stop();
    }

    #template(): HTMLTemplateElement | null {
      const first = this.firstElementChild;
      return first instanceof HTMLTemplateElement ? first : null;
    }

    #stop(): void {
      this.#waiting = false;
      const cancel = this.#cancel;
      this.#cancel = undefined;
      cancel?.();
    }

    #reveal(): void {
      if (!this.#waiting || !this.isConnected) return;
      this.#stop();
      const template = this.#template();
      if (!template) return;
      template.replaceWith(template.content);
      this.dataset.revealed = "";
      // The store's own scripts bring what entered up to date (a skin's SKU controls).
      this.dispatchEvent(new CustomEvent(DEFERRED_REVEAL_EVENT, { bubbles: true }));
    }
  };
}

/** The readable sign-in hint the store sets beside its httpOnly session cookie (a UI hint, never authority). */
function signedInHint(): boolean {
  try {
    return document.cookie.split(";").some((cookie) => cookie.trim() === "cs_auth=1");
  } catch {
    return false;
  }
}

/**
 * `<html data-scalius-signed-in>` while the hint says the buyer is signed in:
 * global.css then shows `[data-scalius-when="signed-in"]` parts instead of
 * `"signed-out"` ones. Kept current on sign-in, sign-out and back/forward.
 */
function syncSignedInState(): void {
  document.documentElement.toggleAttribute("data-scalius-signed-in", signedInHint());
}

function installSignedInState(): void {
  syncSignedInState();
  for (const name of ["customer-login", "customer-logout", "pageshow"]) window.addEventListener(name, syncSignedInState);
}

function installCartCount(): void {
  const counts = () => document.querySelectorAll<HTMLElement>("[data-scalius-cart-count]");
  if (counts().length === 0) return;
  onCart(({ count }) => {
    for (const element of counts()) {
      element.textContent = count > 0 ? formatCount(count) : "";
      element.toggleAttribute("data-empty", count === 0);
    }
  });
}

function installCartOpeners(): void {
  document.addEventListener("click", (event) => {
    // An app's own opener, and the store's tab bar under an app header (CoreHeader binds it otherwise).
    const opener = event.target instanceof Element ? event.target.closest("[data-sx-app] [data-cart-open], #mobile-tab-bar[data-tab-menu=\"app\"] [data-cart-open]") : null;
    if (!opener || event.defaultPrevented || (event as MouseEvent).button !== 0) return;
    event.preventDefault();
    openCart();
  });
}

let installed = false;

export function installAppComponents(): void {
  if (installed) return;
  installed = true;
  initQuickAddCards();
  installCartOpeners();
  installCartCount();
  installSignedInState();
  if (!customElements.get("scalius-island")) customElements.define("scalius-island", createIslandElement());
  // STOREFRONT_DEFERRED_TAG, spelled out so the page bundle imports no protocol values.
  if (!customElements.get("scalius-deferred")) customElements.define("scalius-deferred", createDeferredElement());
}
