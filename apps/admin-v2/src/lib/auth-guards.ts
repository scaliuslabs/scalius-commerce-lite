/**
 * Route guards for the static dashboard.
 *
 * Every decision comes from one read of the API Worker's
 * `GET <dashboard>/api/auth/dashboard-session` (apps/api/src/dashboard/auth.ts):
 * whether an administrator exists, the signed-in user and their 2FA state,
 * and — only once every sign-in gate has passed — their RBAC permissions.
 * The guards redirect; the admin API enforces the same gates on every call.
 */
import { redirect } from "@tanstack/react-router";
import { pendingAdminAuthStep } from "@scalius/shared/admin-auth-step";
import { ADMIN_API_READ_TIMEOUT_MS, AdminApiReadTimeoutError } from "./admin-api-timeout";
import { AdminApiResponseError } from "./admin-api-error";
import { withDashboardBasePath } from "./dashboard-base-path";
import { setStoreFormatting } from "./store-time-zone";
import { afterSignIn, currentSignInReturn, signInReturnPath } from "./sign-in-return";

export interface DashboardSessionState {
  adminExists: boolean;
  signIn: { localLoginDisabled: boolean; identityHandoffEnabled: boolean };
  session: null | {
    user: {
      id: string;
      name: string;
      email: string;
      image: string | null;
      role: string | null;
      twoFactorEnabled: boolean;
      mustChangePassword: boolean;
      mustEnrollTwoFactor: boolean;
      isSuperAdmin: boolean;
    };
    twoFactorVerified: boolean;
    permissions: string[] | null;
  };
  /** The store's time zone and country, with a session: every date and number of the page follows them. */
  store?: { timeZone: string; countryCode: string | null };
  /** Why this browser's signed cookie no longer opens a session: it ended or ran out, or its person is suspended. */
  signedOut?: DashboardSignedOut;
}

export type DashboardSignedOut = "session_ended" | "suspended";

export type AdminRouteContext = {
  user: NonNullable<DashboardSessionState["session"]>["user"];
  permissions: string[];
  isSuperAdmin: boolean;
  hasAdminAccess: boolean;
};

/** The next sign-in step is the same one the API permits for this session. */
export function dashboardSignInDestination(session: NonNullable<DashboardSessionState["session"]>) {
  switch (pendingAdminAuthStep(session.user, session)) {
    case "verify-two-factor": return "/auth/two-factor";
    case "set-password": return "/auth/forgot-password";
    case "enroll-two-factor": return "/auth/setup-2fa";
    default: return "/admin";
  }
}

declare global {
  interface Window {
    /** The session read index.html starts before the app has downloaded. */
    __scaliusSession?: Promise<Response>;
  }
}

async function parseDashboardSession(pending: Promise<Response>): Promise<DashboardSessionState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The early index.html read bypasses the SDK: bound its headers and body
    // too, so a stalled session can reach the existing Retry screen.
    return await Promise.race([
      pending.then(async (response) => {
        if (!response.ok) throw new AdminApiResponseError("Dashboard session is unavailable", response.status);
        const state = await response.json() as DashboardSessionState;
        setStoreFormatting(state.store);
        return state;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AdminApiReadTimeoutError()), ADMIN_API_READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fetchDashboardSession(): Promise<Response> {
  return fetch(withDashboardBasePath("/api/auth/dashboard-session"), {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
}

let booting = false;
let bootSession: Promise<DashboardSessionState> | null = null;

/**
 * The first page load answers every guard, including a redirect to sign-in,
 * from one session read: the one index.html started while the app was still
 * downloading. Every later navigation reads the session afresh.
 */
export function beginBootSessionRead(): void {
  booting = true;
}

export function endBootSessionRead(): void {
  booting = false;
  bootSession = null;
  if (typeof window !== "undefined") delete window.__scaliusSession;
}

export function readDashboardSession(): Promise<DashboardSessionState> {
  if (!booting) return parseDashboardSession(fetchDashboardSession());
  if (!bootSession) {
    const early = typeof window === "undefined" ? undefined : window.__scaliusSession;
    if (typeof window !== "undefined") delete window.__scaliusSession;
    const pending = parseDashboardSession(early ?? fetchDashboardSession());
    bootSession = pending;
    void pending.catch(() => {
      // Retry must make a fresh read even before the router first resolves.
      if (bootSession === pending) bootSession = null;
    });
  }
  return bootSession;
}

/** Signed in, password set, 2FA enrolled when required and verified. */
export async function adminRouteGuard(): Promise<AdminRouteContext> {
  const { session } = await readDashboardSession();
  // Sign-in returns to the page this tab was on.
  if (!session) {
    const next = currentSignInReturn();
    throw redirect({ to: "/auth/login", search: next ? { next } : {} });
  }
  const { user } = session;
  const destination = dashboardSignInDestination(session);
  if (destination !== "/admin") throw redirect({ to: destination });

  const permissions = session.permissions ?? [];
  return {
    user,
    permissions,
    isSuperAdmin: user.isSuperAdmin,
    hasAdminAccess: user.isSuperAdmin || permissions.length > 0,
  };
}

/**
 * The sign-in page: setup first, then send signed-in users onward. When the
 * server says someone else ended this browser's session, the page says why
 * (the reason comes from the session read, never from the URL).
 */
export async function loginPageGuard(next?: string) {
  const { adminExists, signIn, session, signedOut } = await readDashboardSession();
  if (!adminExists) throw redirect({ to: "/auth/setup" });
  if (session) throw signedInRedirect(session, next);
  return { signIn, signedOut };
}

/**
 * A signed-in person on a sign-in page goes to their next step, carrying the
 * page sign-in returns to; with every step done, to that page (else Home).
 */
export function signedInRedirect(session: NonNullable<DashboardSessionState["session"]>, next?: string) {
  const destination = dashboardSignInDestination(session);
  const returnTo = signInReturnPath(next);
  if (destination === "/admin") return redirect(afterSignIn(returnTo));
  if (destination === "/auth/two-factor") return redirect({ to: destination, search: returnTo ? { next: returnTo } : {} });
  return redirect({ to: destination });
}
