import { holdBusy } from "@/lib/busy";
import type { AddToCartEventDetail, OpenCartEventDetail } from "@/components/CartFlyout";
import type { AuthModalOpenDetail } from "@/components/AuthModal";
import { installRailFocus } from "@/scripts/rail-focus";
import { loadLazyScript, type LazyScriptOptions } from "@/scripts/lazy-script";
import { pagePath } from "@/lib/presence-url";

function hasCustomerAuthMirrorCookie(): boolean {
  return document.cookie
    .split(";")
    .some((cookie) => cookie.trim() === "cs_auth=1");
}

/**
 * The two parts every page loads on first use (sign-in and the cart flyout), and the cart itself, which adds a queued line when the
 * flyout cannot load.
 */
export interface LazyGlobalUiLoaders {
  auth: () => Promise<{ mountAuthModal: () => unknown }>;
  cart: () => Promise<{ mountCartFlyout: () => unknown }>;
  cartStore: () => Promise<{ addToCart: (line: AddToCartEventDetail) => Promise<boolean> }>;
}

const LOADERS: LazyGlobalUiLoaders = {
  auth: () => import("@/components/client/mount-auth-modal"),
  cart: () => import("@/components/client/mount-cart-flyout"),
  cartStore: async () => {
    const { addToCart } = await import("@/store/cart");
    return { addToCart };
  },
};

/**
 * Sign-in and the cart flyout load the first time a buyer reaches
 * for them. Each loads through `loadLazyScript`: a failed download is tried
 * once more, or the page reloads when the store serves a newer build and
 * nothing typed would be lost. When it still fails, the attempt is
 * forgotten (its pending open dropped), so the next reach tries again: the
 * part is never dead for the rest of the visit. A queued add is never
 * dropped: the flyout performs it once it loads, and when the flyout cannot
 * load the cart adds it without the flyout (it stays queued if the cart
 * cannot load either, for the next attempt).
 */
export function installLazyGlobalUi(loaders: LazyGlobalUiLoaders = LOADERS, options: LazyScriptOptions = {}): void {
  if (window.__scaliusLazyGlobalUiInstalled) return;
  window.__scaliusLazyGlobalUiInstalled = true;
  installRailFocus();

  // What opens on the first press loads its code then. The control that was pressed says at once that it works (its own
  // ring, `aria-busy`), however long that takes on a slow line, and a second press on it does nothing.
  let pressed: Element | null = null;
  document.addEventListener("click", (event) => {
    pressed = event.target instanceof Element ? event.target.closest("button, a, summary") : null;
    if (pressed?.getAttribute("aria-busy") === "true") {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true });
  const working = (load: Promise<unknown>) => {
    const control = pressed;
    if (!control?.isConnected) return;
    void load.finally(holdBusy(control));
  };

  let authLoading: Promise<unknown> | null = null;
  const loadAuth = (openModal: boolean, detail?: AuthModalOpenDetail) => {
    if (openModal) {
      window.__scaliusAuthModalOpenPending = true;
      if (detail) window.__scaliusAuthModalDetailPending = detail;
    }
    authLoading ??= loadLazyScript(loaders.auth, options).then(
      ({ mountAuthModal }) => mountAuthModal(),
      () => {
        authLoading = null;
        delete window.__scaliusAuthModalOpenPending;
        delete window.__scaliusAuthModalDetailPending;
      },
    );
    if (openModal) working(authLoading);
    return authLoading;
  };
  window.addEventListener("open-auth-modal", (event) => {
    void loadAuth(true, (event as CustomEvent<AuthModalOpenDetail | undefined>).detail);
  });

  if (hasCustomerAuthMirrorCookie()) {
    const resumeAuth = () => void loadAuth(false);
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(resumeAuth, { timeout: 2500 });
    } else {
      window.setTimeout(resumeAuth, 1);
    }
  }

  let cartLoading: Promise<void> | null = null;
  let cartReady = false;
  const loadCart = () => {
    cartLoading ??= loadLazyScript(loaders.cart, options).then(
      async ({ mountCartFlyout }) => {
        await mountCartFlyout();
        cartReady = true;
      },
      () => {
        // The flyout opens on the next reach; its queued adds are made now, without it.
        cartLoading = null;
        void addQueuedLines();
      },
    );
  };
  const addQueuedLines = async () => {
    const queued = window.__scaliusCartPendingEvents ?? [];
    // An open needs the flyout; an add never waits for it.
    window.__scaliusCartPendingEvents = queued.filter((pending) => pending.type === "add");
    if (window.__scaliusCartPendingEvents.length === 0) return;
    let store: Awaited<ReturnType<LazyGlobalUiLoaders["cartStore"]>>;
    try {
      store = await loadLazyScript(loaders.cartStore, options);
    } catch {
      return; // Still queued: the next attempt adds them.
    }
    const adds = (window.__scaliusCartPendingEvents ?? []).splice(0);
    for (const pending of adds) {
      if (pending.type !== "add") continue;
      if (await store.addToCart(pending.detail).catch(() => false) && pending.detail.redirectToCart) {
        window.location.href = pagePath("/cart");
      }
    }
  };
  const queueCartEvent = (
    event: Event,
    pending:
      | { type: "open"; detail?: OpenCartEventDetail }
      | { type: "add"; detail: AddToCartEventDetail },
  ) => {
    if (cartReady) return;
    event.stopImmediatePropagation();
    (window.__scaliusCartPendingEvents ??= []).push(pending);
    loadCart();
    if (cartLoading) working(cartLoading);
  };
  // Start loading the drawer when a buyer reaches for an add button, and the
  // sign-in when he reaches for its button, so each is ready the moment it is
  // asked for and opens without a visible gap.
  const warm = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (!cartReady && !cartLoading && target.closest('[data-action="add-to-cart"], a[data-card-quick-add]')) loadCart();
    if (!authLoading && target.closest("[data-open-auth]")) void loadAuth(false);
  };
  for (const near of ["pointerover", "pointerdown", "focusin"]) document.addEventListener(near, warm, { passive: true });
  document.addEventListener("open-cart", (event) => {
    queueCartEvent(event, {
      type: "open",
      detail: (event as CustomEvent<OpenCartEventDetail | undefined>).detail,
    });
  });
  document.addEventListener("add-to-cart", (event) => {
    const detail = (event as CustomEvent<AddToCartEventDetail>).detail;
    if (detail) queueCartEvent(event, { type: "add", detail });
  });
}
