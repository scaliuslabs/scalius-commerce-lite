// The address of an app's own dashboard route: `/api/v1/plugins/<app id>/admin/<route>[/<parts>]`.
// The dashboard builds it here for an app's pages and full screens, whose code
// may name the parts, and the API judges it by the same rule. A full screen's
// call also names its app, and the API refuses it anywhere outside that app's
// routes: a browser resolves `..` before it sends, so the path alone could not
// tell such a request from the person's own.
import { PLUGIN_ID_PATTERN, PLUGIN_URL_NAME_PATTERN } from "./ids";

/** Plain parts after a route's name (`orders/17`): letters, digits, `.`, `_`, `~` and `-`, none starting with a dot. So no `..`, nothing encoded, no query and no other address. */
export const APP_ROUTE_SUBPATH_PATTERN = /^(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*)(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
export const APP_ROUTE_SUBPATH_MAX = 256;

/** Whether text is plain parts after a route's name, or none. */
export function isAppRouteSubpath(subpath: string): boolean {
  return subpath === "" || (subpath.length <= APP_ROUTE_SUBPATH_MAX && APP_ROUTE_SUBPATH_PATTERN.test(subpath));
}

const adminPrefix = (appId: string) => `/api/v1/plugins/${appId}/admin/`;

/** The address of one of the app's admin routes, or null for anything that is not one. */
export function appRoutePath(appId: string, route: string, subpath = ""): string | null {
  if (!PLUGIN_ID_PATTERN.test(appId) || !PLUGIN_URL_NAME_PATTERN.test(route) || !isAppRouteSubpath(subpath)) return null;
  const path = adminPrefix(appId) + (subpath === "" ? route : `${route}/${subpath}`);
  // What a browser would ask for must be this very path.
  return new URL(path, "https://store.invalid").pathname === path ? path : null;
}

/** On every call of a full screen: `<app id> <person id>`. The API refuses it outside that app's routes, and once another person is signed in (401 `other_person`). */
export const APP_SCREEN_HEADER = "x-scalius-app-screen";

export const appScreenHeader = (appId: string, personId: string) => `${appId} ${personId}`;

export function readAppScreenHeader(value: string): { appId: string; personId: string } | null {
  const [appId = "", personId = "", ...rest] = value.split(" ");
  return PLUGIN_ID_PATTERN.test(appId) && personId !== "" && rest.length === 0 ? { appId, personId } : null;
}

/** Whether a request that says it is a full screen's stays among that app's routes; true for every other request. */
export function appScreenCallStays(header: string | null, pathname: string): boolean {
  if (header === null) return true;
  const screen = readAppScreenHeader(header);
  return screen !== null && pathname.startsWith(adminPrefix(screen.appId));
}
