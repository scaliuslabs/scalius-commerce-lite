import { InlineError } from "~/components/admin/states/InlineError";
import { useActorText } from "~/components/admin/shared/ActorName";
import { Fragment, type ReactNode } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { formatPhone } from "~/lib/phone-display";
import { formatOrderNumber } from "~/lib/order-number";
import { unixToDate } from "@scalius/shared/timestamps";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Badge } from "~/components/ui/badge";
import { statusBadgeVariant } from "~/components/admin/orderview/status-badges";
import { orderMessages, orderStatusLabel } from "~/i18n/orders";
import { fetchCustomerHistory } from "~/lib/api-query-options/customers";
import { queryKeys } from "~/lib/query-keys";
import { useCurrency } from "~/hooks/use-currency";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { formatDateTime, useMessages } from "~/i18n";
import { customerPageMessages } from "~/i18n/customer-page";
import { customerChangeAuthor, type Actor } from "~/lib/actor";
import { customerTitle, type CustomerTitleInput } from "~/lib/customer-title";
import { shownText } from "~/lib/erased-text";

const PAGE = { orders: 10, history: 10 } as const;

const day = (value: string | number | null | undefined) => {
  const date = unixToDate(value);
  return date ? formatDateTime(date, { dateStyle: "medium" }) : "";
};

/** Change-log entries carry the time too: several can land on one day. */
const when = (value: string | number | null | undefined) => {
  const date = unixToDate(value);
  return date ? formatDateTime(date, { dateStyle: "medium", timeStyle: "short" }) : "";
};

/** What a change-log entry records: the contact (addresses are in the address book). */
type Snapshot = Record<"name" | "phone" | "email", string>;
const FIELD_LABEL = {
  name: "fieldName",
  phone: "fieldPhone",
  email: "fieldEmail",
} as const;

/** `erased`: how an erased name reads ("Erased"). */
function snapshot(change: { name: string | null; phone: string | null; email: string | null }, erased: string): Snapshot {
  return {
    name: shownText(change.name, erased) ?? "",
    phone: change.phone ? formatPhone(change.phone) : "",
    email: change.email ?? "",
  };
}

type HistoryPage = Awaited<ReturnType<typeof fetchCustomerHistory>>;
type HistoryEntry = HistoryPage["history"][number];
type CustomerFacts = HistoryPage["customer"];
type CustomerMessage = keyof (typeof customerPageMessages)["en"];

const CHANGE_LABEL: Partial<Record<string, CustomerMessage>> = {
  created: "changeCreated",
  updated: "changeUpdated",
  deleted: "changeDeleted",
  restored: "changeRestored",
};

/** Who made a change, unless it was the buyer (their changes are worded apart) or nobody recorded. */
function changeActor(author: HistoryEntry["author"]): Actor | null {
  const actor = author ? customerChangeAuthor(author) : null;
  return actor === "buyer" ? null : actor;
}

/** A Super Admin erased the customer's personal data: one line with who did it. */
function ErasedEvent({ entry }: { entry: HistoryEntry }) {
  const t = useMessages(customerPageMessages);
  const actor = changeActor(entry.author);
  const actorText = useActorText(actor);
  return (
    <li className="text-body">
      <p>
        <span className="font-medium">{actor ? t("changeErasedBy", { name: actorText(actor) }) : t("changeErased")}</span>
        <span className="text-muted-foreground"> · {when(entry.createdAt)}</span>
      </p>
    </li>
  );
}

/** Staff (or an approved agent) reset how the account signs in, to a recovery contact of this kind. */
function SignInResetEvent({ entry }: { entry: HistoryEntry }) {
  const t = useMessages(customerPageMessages);
  const contact = entry.verifiedContact === "email" ? entry.email : entry.phone ? formatPhone(entry.phone) : null;
  return (
    <li className="text-body">
      <p>
        <span className="font-medium">{t(entry.verifiedContact === "email" ? "signInResetEmail" : "signInResetPhone")}</span>
        <span className="text-muted-foreground"> · {when(entry.createdAt)}<Author author={entry.author} /></span>
      </p>
      {contact ? <p className="break-words text-muted-foreground">{contact}</p> : null}
    </li>
  );
}

/** Order events: filed to an account at checkout, or moved between a guest record and an account. */
const isOrderEvent = (entry: HistoryEntry) =>
  entry.changeType === "order_linked" || entry.changeType === "order_moved_in" || entry.changeType === "order_moved_out";

/** The next older entry whose contact snapshot an update is compared with (order events and erasure aren't edits). */
function olderSnapshot(entries: HistoryEntry[], index: number): HistoryEntry | undefined {
  return entries.slice(index + 1).find((entry) => !isOrderEvent(entry) && entry.changeType !== "erased");
}

/** The sentence for a linking event, worded by the contact that proved it (or the plain wording without one). */
function linkSentence(entry: HistoryEntry): CustomerMessage {
  const base = ({
    signed_up: "signedUp",
    order_linked: "orderLinked",
    order_moved_in: "orderMovedIn",
    order_moved_out: "orderMovedOut",
  } as const)[entry.changeType as "signed_up" | "order_linked" | "order_moved_in" | "order_moved_out"];
  if (entry.verifiedContact === "email") return `${base}Email`;
  if (entry.verifiedContact === "phone") return `${base}Phone`;
  return base;
}

/** Fills the `{token}` placeholders of a translated sentence with links. */
function withLinks(sentence: string, links: Record<string, ReactNode>): ReactNode {
  return sentence.split(/(\{\w+\})/).map((part, index) => {
    const token = /^\{(\w+)\}$/.exec(part)?.[1];
    return <Fragment key={index}>{token && token in links ? links[token] : part}</Fragment>;
  });
}

const linkClass = "text-link hover:underline";

/** A link to another customer record, titled the same way as everywhere else. */
function CustomerLink({ customer }: { customer: CustomerTitleInput & { id: string } }) {
  const t = useMessages(customerPageMessages);
  return (
    <Link to="/admin/customers/$customerId/edit" params={{ customerId: customer.id }} className={linkClass}>
      {customerTitle(customer, t).title}
    </Link>
  );
}

/**
 * Other active customers with the same phone (family, a typo): links only,
 * never a merge or claim.
 */
function SamePhone({ customer }: { customer: CustomerFacts }) {
  const t = useMessages(customerPageMessages);
  if (customer.samePhone.length === 0) return null;
  const names = customer.samePhone.map((other, index) => (
    <Fragment key={other.id}>
      {index > 0 ? ", " : null}
      <CustomerLink customer={other} />
    </Fragment>
  ));
  return <p className="text-body text-muted-foreground">{withLinks(t("samePhoneAs"), { names })}</p>;
}

/** " · by Nasrin", " · by Packing Slips", " · by the buyer", " · by System"; nothing for older entries without an author. */
function Author({ author }: { author: HistoryEntry["author"] }) {
  const t = useMessages(customerPageMessages);
  const actor = changeActor(author);
  const actorText = useActorText(actor);
  if (!author) return null;
  return <> · {actor ? t("byActor", { name: actorText(actor) }) : t("byBuyer")}</>;
}

/** One line for a sign-up, or an order linked to, moved into or moved out of this record. */
function LinkEvent({ entry }: { entry: HistoryEntry }) {
  const t = useMessages(customerPageMessages);
  const order = entry.order ? (
    <Link to="/admin/orders/$orderId" params={{ orderId: entry.order.id }} className={linkClass}>
      {formatOrderNumber(entry.order.orderNumber, entry.order.id)}
    </Link>
  ) : "—";
  const name = entry.relatedCustomer ? <CustomerLink customer={entry.relatedCustomer} /> : "—";
  const sentence = linkSentence(entry);
  // The worded sentences carry their own date; the plain move wording keeps it after a dot.
  const dated = sentence !== "orderMovedIn" && sentence !== "orderMovedOut";
  return (
    <li className="text-body">
      <p>
        {withLinks(t(sentence), { order, name, date: when(entry.createdAt) })}
        <span className="text-muted-foreground">
          {dated ? null : ` · ${when(entry.createdAt)}`}
          <Author author={entry.author} />
        </span>
      </p>
    </li>
  );
}

/** What an entry changed against the one before it (the next, older entry). */
function changedFields(current: Snapshot, previous: Snapshot | undefined) {
  return (Object.keys(FIELD_LABEL) as Array<keyof Snapshot>)
    .filter((field) => !previous || current[field] !== previous[field])
    .filter((field) => previous || current[field])
    .map((field) => ({ field, from: previous?.[field] ?? "", to: current[field] }));
}

/** Orders and the change log for one customer (Shopify's customer timeline). */
export function CustomerActivity({ customerId }: { customerId: string }) {
  const t = useMessages(customerPageMessages);
  const to = useMessages(orderMessages);
  const { fmt } = useCurrency();
  const { fmtIn } = useOrderCurrency();
  const orders = useInfiniteQuery({
    queryKey: queryKeys.customers.history(customerId, { part: "orders" }),
    queryFn: ({ pageParam }) => fetchCustomerHistory(customerId, { ordersPage: pageParam, ordersLimit: PAGE.orders, historyPage: 1, historyLimit: PAGE.history }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.pagination.orders.hasNextPage ? last.pagination.orders.page + 1 : undefined),
  });
  // The first read above brings the newest changes too; this reads the older ones when asked.
  const history = useInfiniteQuery({
    queryKey: queryKeys.customers.history(customerId, { part: "history" }),
    queryFn: ({ pageParam }) => fetchCustomerHistory(customerId, { historyPage: pageParam, historyLimit: PAGE.history, ordersPage: 1, ordersLimit: 1 }),
    initialPageParam: 2,
    getNextPageParam: (last) => (last.pagination.history.hasNextPage ? last.pagination.history.page + 1 : undefined),
    enabled: ({ state }) => state.data !== undefined,
  });

  if (orders.isError) {
    return (
      <Card>
        <CardContent className="pt-4">
          <InlineError title={t("loadFailed")} error={orders.error} onRetry={() => void orders.refetch()} />
        </CardContent>
      </Card>
    );
  }

  const first = orders.data?.pages[0];
  const orderRows = orders.data?.pages.flatMap((page) => page.orders) ?? [];
  const changes = [...(first?.history ?? []), ...(history.data?.pages.flatMap((page) => page.history) ?? [])];
  const hasOlderChanges = history.data ? history.hasNextPage : first?.pagination.history.hasNextPage;

  return (
    <>
      {first ? <SamePhone customer={first.customer} /> : null}
      <Card>
        <CardHeader>
          <CardTitle>{t("recentOrders")}</CardTitle>
          {first ? (
            <p className="text-body text-muted-foreground">
              {first.customer.totalOrders === 1 ? t("orderCountOne") : t("orderCount", { count: first.customer.totalOrders })}
              {" · "}
              {t("spent")}: {fmt(first.customer.totalSpent)}
            </p>
          ) : null}
        </CardHeader>
        <CardContent className="p-0">
          {orders.isPending ? null : orderRows.length === 0 ? (
            <p className="px-4 pb-4 text-body text-muted-foreground">{t("noOrders")}</p>
          ) : (
            <ul className="divide-y border-t">
              {orderRows.map((order) => (
                <li key={order.id}>
                  <Link
                    to="/admin/orders/$orderId"
                    params={{ orderId: order.id }}
                    className="flex min-h-11 items-center gap-3 px-4 py-2 text-body hover:bg-muted md:pointer-fine:min-h-10"
                  >
                    <span className="min-w-0 flex-1">
                      {/* Each order keeps the name it was placed with: a guest record can hold orders from different people. */}
                      <span title={`${formatOrderNumber(order.orderNumber, order.id)} · ${shownText(order.customerName, t("erasedCustomer"))}`} className="block truncate font-medium">
                        {formatOrderNumber(order.orderNumber, order.id)} · {shownText(order.customerName, t("erasedCustomer"))}
                      </span>
                      <span className="block text-muted-foreground">{day(order.createdAt)}</span>
                    </span>
                    <Badge variant={statusBadgeVariant(order.status, "order")}>{orderStatusLabel(to, order.status)}</Badge>
                    <span className="tabular-nums">{fmtIn(order.totalAmount, order.currencyCode)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {orders.hasNextPage ? (
            <div className="border-t p-3 text-center">
              <Button variant="ghost" size="sm" disabled={orders.isFetchingNextPage} onClick={() => void orders.fetchNextPage()}>
                {t("loadMore")}
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("history")}</CardTitle>
        </CardHeader>
        <CardContent>
          {first && changes.length === 0 ? <p className="text-body text-muted-foreground">{t("noHistory")}</p> : null}
          <ol className="space-y-3">
            {changes.map((change, index) => {
              if (change.changeType === "erased") return <ErasedEvent key={change.id} entry={change} />;
              if (change.changeType === "sign_in_reset") return <SignInResetEvent key={change.id} entry={change} />;
              if (change.changeType === "signed_up" || isOrderEvent(change)) return <LinkEvent key={change.id} entry={change} />;
              // Newest first: an update is shown as what it changed against the snapshot below it.
              const older = olderSnapshot(changes, index);
              const fields = change.changeType === "updated" && older
                ? changedFields(snapshot(change, t("erasedValue")), snapshot(older, t("erasedValue")))
                : changedFields(snapshot(change, t("erasedValue")), undefined);
              if (change.changeType === "updated" && older && fields.length === 0) return null;
              const lifecycle = change.changeType === "deleted" || change.changeType === "restored";
              return (
                <li key={change.id} className="text-body">
                  <p>
                    <span className="font-medium">{t(CHANGE_LABEL[change.changeType] ?? "changeUpdated")}</span>
                    <span className="text-muted-foreground"> · {when(change.createdAt)}<Author author={change.author} /></span>
                  </p>
                  {lifecycle ? null : (
                    <ul className="text-muted-foreground">
                      {fields.map(({ field, from, to }) => (
                        <li key={field} className="break-words">
                          {t(FIELD_LABEL[field])}: {change.changeType === "updated" && older ? `${from || "—"} → ${to || t("removed")}` : to}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ol>
          {hasOlderChanges ? (
            <Button variant="ghost" size="sm" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
              {t("loadMore")}
            </Button>
          ) : null}
        </CardContent>
      </Card>
    </>
  );
}
