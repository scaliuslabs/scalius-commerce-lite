import { Suspense } from "react";
import { useQuery } from "@tanstack/react-query";

import { listPendingAgentApprovals } from "./api";
import { lazy } from "~/lib/lazy";

// The changes agents wait for this owner to approve, listed where agent access
// is managed, so an approval does not depend on the link the agent sent. Each
// opens the approval page, where it is approved or declined. The card that
// words them (the approval vocabulary) loads only once a change waits: the
// integrations page itself never carries it.
const PendingApprovalsCard = lazy(() => import("./PendingApprovalsCard").then((module) => ({ default: module.PendingApprovalsCard })));

/** Re-read while the card is open: a request waits for its owner for minutes, not hours. */
const PENDING_REFRESH_MS = 30_000;

const pendingApprovalsQuery = {
  queryKey: ["agent-access", "approvals", "pending"] as const,
  queryFn: listPendingAgentApprovals,
};

export function PendingApprovals() {
  // Only a 2FA-verified owner's session may read them; any other answer shows nothing.
  const { data } = useQuery({ ...pendingApprovalsQuery, refetchInterval: PENDING_REFRESH_MS, retry: false });
  if (!data || data.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <PendingApprovalsCard data={data} />
    </Suspense>
  );
}
