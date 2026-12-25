import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { SettingsCard } from "~/components/admin/settings/SettingsPage";
import { Button } from "~/components/ui/button";
import { formatDateTime, useMessages } from "~/i18n";
import { aiAccessMessages } from "~/i18n/settings-ai-access";
import { toast } from "~/lib/toast";

import { listAllowedAgentHosts, removeAllowedAgentHost } from "./api";

const allowedHostsQuery = {
  queryKey: ["agent-access", "allowed-hosts"] as const,
  queryFn: listAllowedAgentHosts,
};

/**
 * The sites outside the shop assistants may use without asking, each allowed
 * by approving a change that named it, and taken back here. A shop that never
 * allowed one sees nothing.
 */
export function OutsideHostsCard() {
  const t = useMessages(aiAccessMessages);
  const queryClient = useQueryClient();
  const { data, isError } = useQuery(allowedHostsQuery);
  const remove = useMutation({
    mutationFn: removeAllowedAgentHost,
    onSuccess: async (_result, host) => {
      await queryClient.invalidateQueries({ queryKey: allowedHostsQuery.queryKey });
      toast.success(t("outsideHostRemoved", { host }));
    },
    onError: (_error, host) => toast.error(t("outsideHostRemoveFailed", { host })),
  });
  if (isError) return <SettingsCard id="allowedHosts" title={t("outsideHostsTitle")}><p role="alert" className="text-body text-destructive">{t("outsideHostsFailed")}</p></SettingsCard>;
  if (!data || data.length === 0) return null;
  return (
    <SettingsCard
      id="allowedHosts"
      title={t("outsideHostsTitle")}
      description={t("outsideHostsHint")}
      rows={data.map(({ host, allowedAt }) => (
        <div key={host} className="flex min-h-14 w-full flex-wrap items-center gap-3 border-t border-border px-4 py-3 first:border-t-0">
          <span className="min-w-0 flex-1">
            <span className="block text-body font-medium break-all">{host}</span>
            <span className="block text-body text-muted-foreground">{t("outsideHostAllowed", { date: formatDateTime(new Date(allowedAt), { dateStyle: "medium" }) })}</span>
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={t("outsideHostRemoveLabel", { host })}
            disabled={remove.isPending}
            onClick={() => remove.mutate(host)}
          >
            {t("outsideHostRemove")}
          </Button>
        </div>
      ))}
    />
  );
}
