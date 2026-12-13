import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { formatList } from "@scalius/shared/locale-words";

import { SettingsCard } from "~/components/admin/settings/SettingsPage";
import { formatDateTime, useLocale, useMessages } from "~/i18n";
import { aiAccessMessages } from "~/i18n/settings-ai-access";

import { describeApproval } from "./approval-describe";
import { changeRequesterText } from "./ChangeApprovalDetails";
import type { PendingAgentApproval } from "./types";

// The pending changes' card, worded from the dashboard's approval vocabulary
// (the change rows, never the agent's text): loaded only once a change waits,
// so the integrations page never carries that vocabulary (PendingApprovals.tsx).

export function PendingApprovalsCard({ data }: { data: readonly PendingAgentApproval[] }) {
  const t = useMessages(aiAccessMessages);
  const locale = useLocale();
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
