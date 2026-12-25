// What a role or a person may hold of each app, in the permission checklist:
// "Use Point of Sale" and the app's own rights, under their names. What a
// right lends is said beside it in the platform's words, never the app's: an
// app names its rights as it likes, and the merchant ticks what they do.
import { Badge } from "~/components/ui/badge";
import { useLocale, useMessages } from "~/i18n";
import { appPermissionMessages } from "~/i18n/app-permissions";
import { appScopeMessages } from "~/i18n/app-scopes";
import { installedAppsMessages } from "~/i18n/apps";
import type { AppPermissions } from "~/lib/api-query-options/app-permissions";
import { translationFor } from "../apps/app-text";
import type { PermissionBoxes, PermissionSection as Section } from "./UsersSettings";

/** `PermissionSection` comes from the page, which has it: importing it here would tie the page's file to this one. */
export default function AppPermissionSections({ id, apps, PermissionSection, ...boxes }: PermissionBoxes & {
  id: string;
  apps: readonly AppPermissions[];
  PermissionSection: typeof Section;
}) {
  const t = useMessages(appPermissionMessages);
  const scopeText = useMessages(appScopeMessages);
  const consent = useMessages(installedAppsMessages);
  const locale = useLocale();
  return apps.map((entry) => {
    const words = translationFor(entry.translations, locale);
    const app = words?.name ?? entry.name;
    const help = "block text-muted-foreground";
    return (
      <PermissionSection
        key={entry.id}
        id={`${id}-app-${entry.id}`}
        title={app}
        {...boxes}
        permissions={[
          { name: entry.use.permission, content: <span className="min-w-0">{t("use", { app })}<span className={help}>{t("useHelp", { app })}</span></span> },
          ...entry.rights.map((right) => {
            const description = words?.rights?.[right.id]?.description ?? right.description;
            return {
              name: right.permission,
              content: (
                <span className="min-w-0">
                  {words?.rights?.[right.id]?.name ?? right.name}
                  {description ? <span className={help}>{description}</span> : null}
                  {right.lends.length > 0 ? (
                    <>
                      <span className={help}>{t("lends", { app })}</span>
                      <span role="list" className="block py-1">
                        {right.lends.map((scope) => (
                          <span key={scope.name} role="listitem" className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            {scopeText(`scope_${scope.name}`)}
                            {scope.sensitive ? <Badge variant="attention">{consent("sensitive")}</Badge> : null}
                          </span>
                        ))}
                      </span>
                      <span className={help}>{t("lendsOnly", { app })}</span>
                    </>
                  ) : null}
                </span>
              ),
            };
          }),
        ]}
      />
    );
  });
}
