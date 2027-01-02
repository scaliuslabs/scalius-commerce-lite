import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  CustomerNotificationsCard,
  SendingCard,
  SmsOffer,
  StaffNotificationsCard,
  WebPushAddressNotice,
} from "~/components/admin/settings/NotificationSettings";
import { EmailSenders, loadEmailSenders } from "~/components/admin/settings/LateEmailSenders";
import { AppKindCard } from "~/components/admin/settings/AppKindCard";
import { emailStateOf, emailStateWord } from "~/components/admin/settings/email-state";
import { BrowserNotificationsCard } from "~/components/admin/settings/BrowserNotificationsCard";
import { notificationsSummary } from "~/components/admin/settings/notification-channel-policy";
import { SettingsPage, SettingsSubPages } from "~/components/admin/settings/SettingsPage";
import { settingsHead, settingsPartSearch } from "~/components/admin/settings/settings-nav";
import { settingsPartOf } from "~/components/admin/settings/settings-cards";
import { useHasPermission } from "~/contexts/PermissionContext";
import { translate, useMessages } from "~/i18n";
import { titleHead } from "~/i18n/page-titles";
import { emailStateMessages } from "~/i18n/email-state";
import { notificationsMessages } from "~/i18n/settings-notifications";
import { settingsSubPageMessages, settingsSubPageSummaryMessages } from "~/i18n/settings-sub-pages";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { appProvidersQuery } from "~/lib/api-query-options/app-providers";
import { customerRulesQuery, emailQuery, smsQuery } from "~/lib/api-query-options/settings-screens";
import { RouteErrorComponent } from "~/lib/route-error";
import { viewerHolds } from "~/lib/route-query-warming";
import { webPushQuery } from "~/lib/web-push";

// Notifications: messages to customers, alerts to staff, and the senders both
// use, each its own page at `?part=` as in Shopify.
// Without a part, the page lists
// them with their state.
export const Route = createFileRoute("/admin/settings/notifications")({
  validateSearch: settingsPartSearch,
  loaderDeps: ({ search }) => ({ part: search.part }),
  loader: async ({ context: { queryClient, ...viewer }, deps }) => {
    const part = settingsPartOf("notifications", deps.part)?.key;
    await Promise.allSettled([
      queryClient.ensureQueryData(customerRulesQuery),
      ...(!part && viewerHolds(viewer, ADMIN_PERMISSIONS.SETTINGS_GENERAL_VIEW) ? [queryClient.ensureQueryData(emailQuery)] : []),
      ...(part === "customerMessages" ? [queryClient.ensureQueryData(appProvidersQuery("push"))] : []),
      // "Notifications on this device": this staff member's devices.
      ...(part === "staffAlerts" ? [queryClient.ensureQueryData(webPushQuery)] : []),
      ...(part === "emailSenders" ? [loadEmailSenders(), queryClient.ensureQueryData(emailQuery)] : []),
      ...(part === "sending"
        ? [queryClient.ensureQueryData(smsQuery), ...(["sms", "messaging"] as const).map((kind) => queryClient.ensureQueryData(appProvidersQuery(kind)))]
        : []),
    ]);
    return { title: part ? translate(settingsSubPageMessages, part) : null };
  },
  head: ({ loaderData }) => (loaderData?.title ? titleHead(loaderData.title) : settingsHead("notifications")),
  errorComponent: RouteErrorComponent,
  component: NotificationsPage,
});

function NotificationsPage() {
  const { part } = Route.useSearch();
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT);
  const key = settingsPartOf("notifications", part)?.key;
  if (key === "customerMessages") {
    return (
      <SettingsPage page="notifications" subPage="customerMessages" readOnly={!canEdit}>
        <WebPushAddressNotice />
        <SmsOffer />
        <CustomerNotificationsCard />
        <BrowserNotificationsCard />
      </SettingsPage>
    );
  }
  if (key === "staffAlerts") {
    return (
      <SettingsPage page="notifications" subPage="staffAlerts" readOnly={!canEdit}>
        <WebPushAddressNotice />
        <StaffNotificationsCard />
      </SettingsPage>
    );
  }
  if (key === "emailSenders") {
    return (
      <SettingsPage page="notifications" subPage="emailSenders">
        <EmailSenders />
      </SettingsPage>
    );
  }
  if (key === "sending") {
    return (
      <SettingsPage page="notifications" subPage="sending" readOnly={!canEdit}>
        <SmsOffer />
        <SendingCard />
        <AppKindCard kind="messaging" />
      </SettingsPage>
    );
  }
  return <NotificationsList />;
}

/** The parts, each with its state in one line. */
function NotificationsList() {
  const t = useMessages(settingsSubPageSummaryMessages);
  const n = useMessages(notificationsMessages);
  const e = useMessages(emailStateMessages);
  const rules = useQuery(customerRulesQuery).data;
  // As the Email page says it: a sender nobody tried is not "Ready".
  const email = useQuery({ ...emailQuery, enabled: useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_VIEW) }).data;
  const summary = rules ? notificationsSummary(rules) : null;
  const sender = (channel: "sms" | "whatsapp") =>
    t("channel", { channel: n(channel), state: n(summary!.senders[channel] ? "ready" : "notSetUp") });
  return (
    <SettingsPage page="notifications">
      <WebPushAddressNotice />
      <SmsOffer />
      <SettingsSubPages
        page="notifications"
        states={summary ? {
          customerMessages: t("customerMessages", { on: summary.customerOn, total: summary.customerTotal }),
          staffAlerts: `${t("staffAlerts", { on: summary.staffOn, total: summary.staffTotal })} · ${t("orderEmails", { count: summary.orderEmails })}`,
          ...(email ? { emailSenders: e(emailStateWord("store", emailStateOf(email.rows.store))) } : {}),
          sending: [sender("sms"), sender("whatsapp")].join(" · "),
        } : {}}
      />
    </SettingsPage>
  );
}
