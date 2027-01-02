// Where sign-in returns a person whose session ended: the dashboard page they
// were on, carried as `?next=` through the sign-in page and the two-step code
// step, and followed only by `signInReturnPath`'s check.
import { isCameraDocumentPath } from "@scalius/shared/scanner-auth";
import { signInReturnPath } from "@scalius/shared/sign-in-return";
import { getDashboardBasePath, stripDashboardBasePath, withDashboardBasePath } from "./dashboard-base-path";

/** The page this tab shows now, as a return path (without the dashboard's base path), or null. */
export function currentSignInReturn(): string | null {
  if (typeof window === "undefined") return null;
  const { pathname, search, hash } = window.location;
  const path = stripDashboardBasePath(pathname ?? "", getDashboardBasePath());
  return path === null ? null : signInReturnPath(`${path}${search ?? ""}${hash ?? ""}`);
}

/** The sign-in page's address (with the base path), returning to `next` when it is a dashboard page. */
export function signInHref(next: string | null = currentSignInReturn()): string {
  const path = signInReturnPath(next);
  return withDashboardBasePath(path ? `/auth/login?next=${encodeURIComponent(path)}` : "/auth/login");
}

/** Where signing in by the store's service begins, with the page to come back to. */
export function signInServiceHref(signInUrl: string, next?: string | null): string {
  const url = new URL(signInUrl);
  const path = signInReturnPath(next);
  if (path) url.searchParams.set("return", path);
  return url.href;
}

/** The search a sign-in route keeps: `next` only when it is a dashboard page. */
export function signInReturnSearch(search: Record<string, unknown>): { next?: string } {
  const next = signInReturnPath(search.next);
  return next ? { next } : {};
}

/**
 * Where a finished sign-in goes: the page it returns to, else Home. `href`
 * carries the base path (a router `href` bypasses it); the scanner loads as
 * its own document, the one allowed the camera.
 */
export function afterSignIn(next: string | null | undefined): { href: string; replace: true; reloadDocument?: true } {
  const path = signInReturnPath(next) ?? "/admin";
  return { href: withDashboardBasePath(path), replace: true, ...(isCameraDocumentPath(path) ? { reloadDocument: true as const } : {}) };
}
