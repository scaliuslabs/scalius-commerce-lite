import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { formatList } from "@scalius/shared/locale-words";

import { SettingsCard } from "~/components/admin/settings/SettingsPage";
import { formatDateTime, useLocale, useMessages } from "~/i18n";
import { aiAccessMessages } from "~/i18n/settings-ai-access";

import { listPendingAgentApprovals } from "./api";
import { describeApproval } from "./approval-describe";
import { changeRequesterText } from "./ChangeApprovalDetails";

// The changes agents wait for this owner to approve, listed where agent access
// is managed, so an approval does not depend on the link the agent sent. Each
// is worded from the dashboard's vocabulary (its change rows), never from the
// agent's text, and opens the approval page, where it is approved or declined.

/** Re-read while the card is open: a request waits for its owner for minutes, not hours. */
const PENDING_REFRESH_MS = 30_000;

export const pendingApprovalsQuery = {
  queryKey: ["agent-access", "approvals", "pending"] as const,
  queryFn: listPendingAgentApprovals,
};

export function PendingApprovals() {
  const t = useMessages(aiAccessMessages);
  const locale = useLocale();
  // Only a 2FA-verified owner's session may read them; any other answer shows nothing.
  const { data } = useQuery({ ...pendingApprovalsQuery, refetchInterval: PENDING_REFRESH_MS, retry: false });
  if (!data || data.length === 0) return null;
  return (
    <SettingsCard
      id="aiApprovals"
      title={t("pendingTitle", { count: data.length })}
      description={t("pendingDescription")}
      rows={data.map((approval) => {
        const actions = formatList(describeApproval(approval.rows, locale, []).actions, locale);
        const requester = changeRequesterText(t, approval.requester);
        return (
          <Link
            key={approval.approvalId}
            to="/admin/settings/agent-access/approve/$approvalId"
            params={{ approvalId: approval.approvalId }}
            className="flex min-h-14 w-full items-center gap-3 border-t border-border px-4 py-3 text-start outline-none first:border-t-0 hover:bg-muted focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-body font-medium">
                {actions
                  ? requester ? t("changeWants", { requester, actions }) : t("changeWantsUnnamed", { actions })
                  : t("changeDescription")}
              </span>
              <span className="block truncate text-body text-muted-foreground">
                {t("pendingExpires", { time: formatDateTime(new Date(approval.expiresAt)) })}
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Link>
        );
      })}
    />
  );
}
