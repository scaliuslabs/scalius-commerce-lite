import { broadcastAdminSignOut } from "@/components/auth/AdminSessionSync";
import { clearAdminRouteContextCache } from "@/lib/admin-route-context";
import { withDashboardBasePath } from "@/lib/dashboard-base-path";

/** Ends this browser's staff session: its push alerts stop first, then the sign-in. Loads both on use. */
export async function endSession(): Promise<void> {
  // A missing or stalled cleanup chunk must not prevent ordinary sign-out.
  let loadTimer: number | undefined;
  const push = await Promise.race([
    import("@/lib/web-push").catch(() => undefined),
    new Promise<undefined>((resolve) => { loadTimer = window.setTimeout(resolve, 2_500); }),
  ]).finally(() => window.clearTimeout(loadTimer));
  await push?.releaseThisDeviceForSignOut().catch(() => undefined);
  const { authClient } = await import("@/lib/auth-client");
  const result = await authClient.signOut();
  if (result.error) throw new Error(result.error.message);
}

/** Signs out of the dashboard, in its other tabs too, and opens the sign-in page; throws when the session did not end. */
export async function signOutOfDashboard(): Promise<void> {
  clearAdminRouteContextCache();
  await endSession();
  broadcastAdminSignOut();
  window.location.replace(withDashboardBasePath("/auth/login"));
}
