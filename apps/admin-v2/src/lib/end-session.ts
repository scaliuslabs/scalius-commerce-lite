import { broadcastAdminSignOut } from "@/components/auth/AdminSessionSync";
import { clearAdminRouteContextCache, getAdminRouteContext } from "@/lib/admin-route-context";
import { withDashboardBasePath } from "@/lib/dashboard-base-path";

/** Ends this browser's staff session: its push alerts stop first, then the sign-in. Loads both on use. */
async function endSession(): Promise<void> {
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

/**
 * The dashboard's one way to sign out, in its other tabs too; then it opens
 * the sign-in page. Throws when the session did not end. With work an app's
 * full screen has not sent yet it asks first, and does nothing (false) when
 * the person stays: that work can be sent only by them, from this device.
 */
export async function signOutOfDashboard(): Promise<boolean> {
  // Neither a session that is already over nor a chunk that does not load prevents signing out.
  const [person, screens] = await Promise.all([
    getAdminRouteContext().then(({ user }) => user.id, () => null),
    import("@/lib/app-screen-store").catch(() => null),
  ]);
  const unsent = person && screens ? await screens.unsentScreenCalls(person) : 0;
  if (unsent > 0) {
    const { askToLeaveUnsentWork } = await import("@/components/auth/UnsentWorkDialog");
    if (!await askToLeaveUnsentWork(unsent)) return false;
  }
  clearAdminRouteContextCache();
  await endSession();
  if (person) await screens?.forgetScreenValues(person);
  broadcastAdminSignOut();
  window.location.replace(withDashboardBasePath("/auth/login"));
  return true;
}
