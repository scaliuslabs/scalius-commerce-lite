import { InlineError } from "~/components/admin/states/InlineError";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { CardRow } from "~/components/ui/card";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { catalogLabel, hasMessage, useMessages } from "~/i18n";
import { orderNotificationMessages } from "~/i18n/order-notifications";
import { resourceMessages } from "~/i18n/resource";
import { ORDER_DETAIL_PREFETCH_STALE_MS } from "~/lib/order-detail-prefetch";
import {
  orderNotificationsQueryOptions,
  type OrderNotificationOutboxDto,
} from "~/lib/api-query-options/orders";
import { useResendOrderNotification, useRetryOrderNotification } from "~/lib/api-mutations/orders";
import {
  canSendNotificationAgain,
  isOvertaken,
  notificationChannelLines,
  notificationOutboxIssue,
  notificationTurnedOff,
  summarizeNotificationDelivery,
  type NotificationIssue,
} from "~/lib/order-notification-display";
import { Link } from "@tanstack/react-router";
import { isOrderNotificationType } from "@scalius/core/modules/notifications/browser";
import { formatOrderTimestamp } from "./formatters";
import { statusBadgeVariant } from "./status-badges";
import type { Order } from "./types";
import { notificationEventMessages } from "~/i18n/notification-events";

const RETRYABLE = new Set(["failed", "pending", "dead_lettered"]);

function MessageRow({ orderId, message, canRetry }: {
  orderId: string;
  message: OrderNotificationOutboxDto;
  canRetry: boolean;
}) {
  const t = useMessages(orderNotificationMessages);
  const r = useMessages(resourceMessages);
  const label = (prefix: string, value: string) => catalogLabel(orderNotificationMessages, t, prefix, value);
  const events = useMessages(notificationEventMessages);
  // The order page's own wording where it has one ("Refund sent"), else the event's name every
  // other screen uses: never the raw type made readable, which stays English in Bangla.
  const typeLabel = (type: string) => hasMessage(orderNotificationMessages, `messages.type.${type}`) || !hasMessage(notificationEventMessages, type)
    ? label("messages.type.", type)
    : events(type as keyof typeof notificationEventMessages.en);
  const retryMutation = useRetryOrderNotification();
  const resendMutation = useResendOrderNotification();
  const status = summarizeNotificationDelivery(message);
  const lines = notificationChannelLines(message.receipts);
  const outboxIssue = notificationOutboxIssue(message);
  const statusLabel = label("messages.status.", status);
  // One channel whose outcome is the badge: don't say "Sent" (or "Not sent") twice.
  const repeatsBadge = lines.length === 1 && label("messages.status.", lines[0]!.status) === statusLabel;
  const sendable = canSendNotificationAgain(message);
  const turnedOff = notificationTurnedOff(message);
  const retrying = retryMutation.pending.has(message.id);
  const resending = resendMutation.pending.has(message.id);
  const sentAt = formatOrderTimestamp(message.sentAt ?? message.createdAt);

  return (
    <li className="space-y-1 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium">{typeLabel(message.notificationType)}</span>
          <Badge variant={statusBadgeVariant(status)}>{statusLabel}</Badge>
          {sentAt ? <span className="text-muted-foreground">{sentAt}</span> : null}
        </div>
        {canRetry && sendable && RETRYABLE.has(message.status) ? (
          <Button type="button" size="sm" variant="outline" loading={retrying} onClick={() => retryMutation.mutate({ orderId, outboxId: message.id })}>
            {r("retry")}
          </Button>
        ) : null}
        {turnedOff ? (
          <Button asChild size="sm" variant="link">
            {isOrderNotificationType(message.notificationType) ? (
              <Link to="/admin/settings/notifications/$event" params={{ event: message.notificationType }}>{t("messages.turnOn")}</Link>
            ) : (
              <Link to="/admin/settings/notifications" search={{ part: "customers" }}>{t("messages.turnOn")}</Link>
            )}
          </Button>
        ) : null}
        {canRetry && sendable && message.status === "sent" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={resending}
            onClick={() => resendMutation.mutate({ orderId, outboxId: message.id })}
          >
            {t("messages.sendAgain")}
          </Button>
        ) : null}
      </div>
      {lines.map((line) => (
        <p key={line.key} className={line.issue && !needsNobody(line.issue) ? "text-destructive" : "text-muted-foreground"}>
          {[
            label("messages.channel.", line.channel),
            line.recipient ? line.recipient : line.count > 1 ? t("messages.recipients", { count: line.count }) : null,
            repeatsBadge ? null : label("messages.status.", line.status),
            line.issue ? t(`messages.issue.${line.issue}`) : null,
          ].filter(Boolean).join(" · ")}
        </p>
      ))}
      {outboxIssue ? <p className="text-destructive">{t(`messages.issue.${outboxIssue}`)}</p> : null}
    </li>
  );
}

/** Red is for what staff can mend. A message overtaken by the order, or a buyer who gave no email (most give a phone), is only a fact. */
const needsNobody = (issue: NotificationIssue) => isOvertaken(issue) || issue === "noEmail";

/** Messages sent to the customer about this order, with retry and resend. */
export function OrderNotificationsCard({ order }: { order: Order }) {
  const t = useMessages(orderNotificationMessages);
  const r = useMessages(resourceMessages);
  const canRetry = useOrderActionPermissions().canRetryOrderNotifications;
  const query = useQuery({
    ...orderNotificationsQueryOptions(order.id),
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
  });
  const messages = query.data?.notifications ?? [];

  // Loading and nothing sent are one row.
  const note = query.isLoading ? r("loading") : !query.isError && messages.length === 0 ? t("messages.empty") : undefined;

  return (
    <CardRow title={t("messages.title")} note={note}>
      {query.isError ? (
        <InlineError title={t("messages.loadFailed")} error={query.error} onRetry={() => void query.refetch()} />
      ) : note ? null : (
        <ul className="divide-y">
          {messages.map((message) => (
            <MessageRow key={message.id} orderId={order.id} message={message} canRetry={canRetry} />
          ))}
        </ul>
      )}
    </CardRow>
  );
}
