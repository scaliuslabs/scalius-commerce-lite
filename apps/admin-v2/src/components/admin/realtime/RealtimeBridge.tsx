/**
 * Connects this tab to the store's realtime hub and turns its notices into
 * precise query invalidations. Loaded lazily by the admin frame, so the first
 * page never waits for it. A role or permission change re-reads the route
 * context (what this staff member may see); its new permissions reconnect the
 * bridge with their topics. It also hosts the one merge-choice dialog editors
 * ask through `requestMergeChoice`.
 */
import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { realtimeTopicsFor } from "@scalius/shared/realtime";
import { acquireRealtimeConnection, createTabRealtime } from "~/lib/realtime/connection";
import { attachRealtime } from "~/lib/realtime/store";
import { createInvalidator, keysForChanges, resyncKeys } from "~/lib/realtime/invalidate";
import { refreshAdminRouteContext } from "~/lib/admin-route-context";
import { MergeChoiceHost } from "./MergeChoiceDialog";

export default function RealtimeBridge({ userId, permissions }: { userId: string; permissions: readonly string[] }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const permissionKey = permissions.join(",");
  useEffect(() => {
    const topics = realtimeTopicsFor(permissionKey.split(","));
    // One socket per browser (shared by its tabs), whatever remounts this bridge.
    const key = `${userId}\u0000${permissionKey}`;
    const { connection, release } = acquireRealtimeConnection(key, () => createTabRealtime(key, userId));
    const invalidator = createInvalidator(queryClient);
    const unsubscribe = connection.subscribe({
      changes: (items) => {
        invalidator.add(keysForChanges(items));
        // List screens hear notices as a window event, so they load no realtime module
        // (use-live-order-list.ts listens for the same names).
        window.dispatchEvent(new CustomEvent("scalius:realtime-changes", { detail: items }));
      },
      // Every open, the first included: what the screen read before `staleBefore` may be stale.
      resync: (staleBefore) => {
        invalidator.add(resyncKeys(topics, staleBefore));
        // Lists that load rows themselves refresh only when the screen holds data that old.
        const stale = queryClient.getQueryCache().findAll({ type: "active" }).some((query) => query.state.dataUpdatedAt < staleBefore);
        if (stale) window.dispatchEvent(new Event("scalius:realtime-resync"));
      },
      access: () => void refreshAdminRouteContext(router),
    });
    attachRealtime(connection, userId);
    return () => {
      unsubscribe();
      attachRealtime(null);
      release();
      invalidator.dispose();
    };
  }, [queryClient, router, userId, permissionKey]);
  return <MergeChoiceHost />;
}
