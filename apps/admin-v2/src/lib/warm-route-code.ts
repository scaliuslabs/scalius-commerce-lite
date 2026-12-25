interface CodeEntry {
  path: string;
  ids: readonly string[];
  /** Code the route loads itself after its own chunk (a lazily imported page). */
  chunks?: ReadonlyArray<() => Promise<unknown>>;
}

/**
 * Every screen in the dashboard sidebar, by the path that guards it and the
 * route ids whose code it needs (layout first). Their code is not in the
 * first download; it is fetched once the first page has settled (this list
 * too: `use-warm-route-code.ts` loads it then), so the first visit to each
 * after a release waits for no download. Only code: no data is read.
 * A sidebar item missing here fails warm-route-code.test.ts.
 */
export const EVERYDAY_ROUTES: ReadonlyArray<CodeEntry> = [
  // First: the screen opened most, ready ahead on every open.
  { path: "/admin/orders", ids: ["/admin/orders/_list", "/admin/orders/_list/", "/admin/orders/$orderId/"] },
  { path: "/admin/inbox", ids: ["/admin/inbox/"] },
  { path: "/admin/products", ids: ["/admin/products/", "/admin/products/$productId/edit"] },
  { path: "/admin/collections", ids: ["/admin/collections/"] },
  { path: "/admin/categories", ids: ["/admin/categories/"] },
  { path: "/admin/brands", ids: ["/admin/brands/"] },
  { path: "/admin/price-lists", ids: ["/admin/price-lists/"] },
  { path: "/admin/inventory", ids: ["/admin/inventory/"] },
  { path: "/admin/inventory/purchase-orders", ids: ["/admin/inventory/purchase-orders/"] },
  { path: "/admin/inventory/transfers", ids: ["/admin/inventory/transfers/"] },
  // The full-screen scanner, outside /admin: a scanner role opens it every day.
  { path: "/scanner", ids: ["/scanner"] },
  { path: "/admin/attributes", ids: ["/admin/attributes"] },
  { path: "/admin/reviews", ids: ["/admin/reviews/"] },
  { path: "/admin/gift-cards", ids: ["/admin/gift-cards/"] },
  { path: "/admin/customers", ids: ["/admin/customers/"] },
  { path: "/admin/customers/segments", ids: ["/admin/customers/segments/"] },
  { path: "/admin/discounts", ids: ["/admin/discounts/"] },
  { path: "/admin/pages", ids: ["/admin/pages/"] },
  { path: "/admin/articles", ids: ["/admin/articles/"] },
  {
    path: "/admin/media",
    ids: ["/admin/media"],
    // The route lazy-loads its page: without this, the first click fetches the
    // route's code, then the page's, one after the other.
    chunks: [() => import("~/components/admin/media-manager/MediaManagerPage")],
  },
  { path: "/admin/objects", ids: ["/admin/objects/"] },
  { path: "/admin/translations", ids: ["/admin/translations/"] },
  { path: "/admin/analytics", ids: ["/admin/analytics/"] },
  { path: "/admin/analytics/reports", ids: ["/admin/analytics/reports/"] },
  { path: "/admin/apps", ids: ["/admin/apps/"] },
  { path: "/admin/online-store/theme", ids: ["/admin/online-store/theme"] },
  { path: "/admin/online-store/navigation", ids: ["/admin/online-store/navigation/"] },
  { path: "/admin/online-store/preferences", ids: ["/admin/online-store/preferences"] },
  { path: "/admin/settings", ids: ["/admin/settings", "/admin/settings/"] },
];

interface RouteChunkLoader {
  routesById: object;
  loadRouteChunk: (route: never) => Promise<void> | undefined;
  state: { isLoading: boolean };
}

/** Resolves once the browser has nothing to do and no page is on its way (Safari cannot say when it is idle: a moment then). */
async function quiet(router: RouteChunkLoader): Promise<void> {
  do {
    await new Promise<void>((resolve) => {
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve());
      else window.setTimeout(resolve, 100);
    });
  } while (router.state.isLoading);
}

/** The build whose code this browser has fetched already: its entry file, whose name changes with any file it leads to. */
const FETCHED_BUILD = "scalius.dashboard.code";
const build = () => document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src ?? "";
function isFetched(): boolean {
  try {
    return localStorage.getItem(FETCHED_BUILD) === build();
  } catch {
    return false;
  }
}
function noteFetched(): void {
  try {
    localStorage.setItem(FETCHED_BUILD, build());
  } catch {
    // Storage blocked: every open fetches ahead again, in its quiet moments.
  }
}

/**
 * One screen's code after another, each in a quiet moment. All at once they
 * filled a slow line for three seconds and a cheap phone's processor for two,
 * on every open, just when the person taps their first link. Loading a file
 * also runs it, and that is the lasting cost: once a build's files are in the
 * browser's cache, only the screen opened most is made ready ahead.
 */
export async function warmEverydayRouteCode(
  router: RouteChunkLoader,
  canOpen: (path: string) => boolean,
  routes: ReadonlyArray<CodeEntry> = EVERYDAY_ROUTES,
  stopped: () => boolean = () => false,
): Promise<void> {
  let failed = false;
  for (const { path, ids, chunks = [] } of isFetched() ? routes.slice(0, 1) : routes) {
    if (!canOpen(path)) continue;
    const loads = [
      ...ids.map((id) => () => {
        const route = (router.routesById as Record<string, unknown>)[id];
        return route ? router.loadRouteChunk(route as never) : undefined;
      }),
      ...chunks,
    ];
    for (const load of loads) {
      await quiet(router);
      if (stopped()) return;
      // A failed fetch here only means the page loads its code when opened, as before.
      await Promise.resolve(load()).catch(() => { failed = true; });
    }
  }
  if (!failed) noteFetched();
}
