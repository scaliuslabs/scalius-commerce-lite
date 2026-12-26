// What a role or a person may hold of each app, in the permission checklist:
// "Use Point of Sale" and the app's own rights, under their names. What a
// right lends is said beside it in the platform's words, never the app's: an
// app names its rights as it likes, and the merchant ticks what they do.
import { useMessages } from "~/i18n";
import { appPermissionMessages } from "~/i18n/app-permissions";
import type { AppPermissions } from "~/lib/api-query-options/app-permissions";
import type { Badge as BadgeType } from "~/components/ui/badge";
import type { PermissionBoxes, PermissionSection as SectionType } from "./UsersSettings";

/**
 * What it draws with comes from the page, which has it. Shared code is put in
 * files by who loads it (scripts/admin-chunk-plan.mjs), so importing it here
 * too would split files that every other page loads.
 */
export default function AppPermissionSections({ id, apps, denied = [], PermissionSection, Badge, ...boxes }: PermissionBoxes & {
  id: string;
  apps: readonly AppPermissions[];
  /** What was turned off for this one person, whatever their roles bring. */
  denied?: readonly string[] | undefined;
  PermissionSection: typeof SectionType;
  Badge: typeof BadgeType;
}) {
  const t = useMessages(appPermissionMessages);
  return apps.map((entry) => {
    const app = entry.name;
    const help = "block text-muted-foreground";
    /** Why a box is unticked, or cannot be ticked, where that is not plain from the page. */
    const reasons = (right: { permission: string; mayGive: boolean }, waits: boolean) => (
      <>
        {denied.includes(right.permission) ? <span className={help}>{t("denied")}</span> : null}
        {right.mayGive || boxes.disabled ? null : <span className={help}>{t(waits ? "cannotGiveWaiting" : "cannotGive")}</span>}
      </>
    );
    return (
      <PermissionSection
        key={entry.id}
        id={`${id}-app-${entry.id}`}
        title={app}
        {...boxes}
        permissions={[
          { name: entry.use.permission, content: <span className="min-w-0">{t("use", { app })}<span className={help}>{t("useHelp", { app })}</span>{reasons(entry.use, false)}</span> },
          ...entry.rights.map((right) => ({
            name: right.permission,
            content: (
              <span className="min-w-0">
                {right.name}
                {right.description ? <span className={help}>{right.description}</span> : null}
                {right.lends.length > 0 ? (
                  <>
                    <span className={help}>{t("lends", { app })}</span>
                    <span role="list" className="block py-1">
                      {right.lends.map((scope) => (
                        <span key={scope.name} role="listitem" className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          {scope.label}
                          {scope.waits ? <Badge variant="outline">{t("waits")}</Badge> : null}
                          {scope.sensitive ? <Badge variant="attention">{t("sensitive")}</Badge> : null}
                        </span>
                      ))}
                    </span>
                    <span className={help}>{t("lendsOnly", { app })}</span>
                  </>
                ) : null}
                {reasons(right, right.mayTake && right.lends.some((scope) => scope.waits))}
              </span>
            ),
          })),
        ]}
      />
    );
  });
}
