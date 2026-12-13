import { createFileRoute } from "@tanstack/react-router";
import { isTemplatedNotificationType } from "@scalius/core/modules/notifications/browser";
import { NotificationTemplateEditor } from "~/components/admin/settings/NotificationTemplateEditor";
import { SettingsPage } from "~/components/admin/settings/SettingsPage";
import { useHasPermission } from "~/contexts/PermissionContext";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { customerRulesQuery, templatesInLanguageQuery } from "~/lib/api-query-options/settings-screens";
import { RouteErrorComponent } from "~/lib/route-error";
import { translate, useMessages } from "~/i18n";
import { settingsNavMessages } from "~/i18n/settings";
import { notificationEventMessages } from "~/i18n/notification-events";
import { titleHead } from "~/i18n/page-titles";
import { notificationTemplateMessages } from "~/i18n/settings-notifications";

// One customer message (e.g. "Order shipped", "Gift card received"), opened from Settings → Notifications.
export const Route = createFileRoute("/admin/settings/notifications_/$event")({
  // `?locale=bn`: that store language's version of the message.
  validateSearch: (search: Record<string, unknown>): { locale?: string } =>
    typeof search.locale === "string" && /^[a-z]{2}$/.test(search.locale) ? { locale: search.locale } : {},
  loaderDeps: ({ search }) => ({ locale: search.locale }),
  // The tab title is the event's name, read in the (lazy) loader so the
  // always-loaded route tree does not carry every event's name.
  loader: async ({ context: { queryClient }, params, deps }) => {
    await Promise.allSettled([
      queryClient.ensureQueryData(templatesInLanguageQuery(deps.locale)),
      queryClient.ensureQueryData(customerRulesQuery),
    ]);
    return { title: isTemplatedNotificationType(params.event) ? translate(notificationEventMessages, params.event) : null };
  },
  head: ({ loaderData }) => titleHead(loaderData?.title ?? translate(settingsNavMessages, "notifications")),
  errorComponent: RouteErrorComponent,
  component: NotificationMessagePage,
});

function NotificationMessagePage() {
  const { event } = Route.useParams();
  const { locale } = Route.useSearch();
  const nav = useMessages(settingsNavMessages);
  const events = useMessages(notificationEventMessages);
  const t = useMessages(notificationTemplateMessages);
  // The whole notification setup, or the wording of customer messages alone.
  const canEditSetup = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT) || canEditSetup;
  const known = isTemplatedNotificationType(event);
  return (
    <SettingsPage
      page="notifications"
      title={known ? events(event) : nav("notifications")}
      back={{ to: "/admin/settings/notifications", label: nav("notifications") }}
      readOnly={known && !canEdit}
    >
      {known ? (
        <NotificationTemplateEditor event={event} locale={locale} />
      ) : (
        <p className="text-body text-muted-foreground">{t("notFound")}</p>
      )}
    </SettingsPage>
  );
}
