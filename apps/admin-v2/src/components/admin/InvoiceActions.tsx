import { type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { postApiV1AdminOrdersByIdInvoice } from "@scalius/api-client/sdk";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { orderInvoiceMessages as orderDetailMessages } from "~/i18n/order-invoice";
import { apiData, type ApiResult } from "~/lib/api";
import { classifyAdminError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import { useCommand } from "~/lib/use-command";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

export type IssuedInvoiceDocument = ApiResult<typeof postApiV1AdminOrdersByIdInvoice>;

/**
 * Screen-only toolbar above an order's paper: back, issue (a draft invoice
 * gets its number once; retries reuse one key) and print. A missing business
 * name is a reminder here, never text inside the document.
 */
export function InvoiceActions({
  orderId,
  canIssue,
  businessNameMissing,
  expectedOrderVersion,
  onIssued,
  links,
}: {
  orderId: string;
  /** An invoice without a number, for staff who may give it one (a right of its own; printing is not). */
  canIssue: boolean;
  businessNameMissing: boolean;
  expectedOrderVersion: number;
  onIssued: (document: IssuedInvoiceDocument) => void;
  /** To the paper's other copy and kind (`OrderPaperLinks`). */
  links: ReactNode;
}) {
  const t = useMessages(orderDetailMessages);
  // One operation key per issue until it succeeds: a retry never takes a second invoice number.
  const command = useCommand({
    createKey: () => `invoice:${crypto.randomUUID()}`,
    mutationFn: (input: { orderId: string; expectedOrderVersion: number }, operationKey: string) =>
      apiData(postApiV1AdminOrdersByIdInvoice({ path: { id: input.orderId }, body: { operationKey, expectedOrderVersion: input.expectedOrderVersion } })),
  });
  const issuing = command.isPending;
  const error = !command.error ? null : classifyAdminError(command.error) === "network" ? t("error.network") : getServerFnError(command.error);
  const issue = () => command.mutate({ orderId, expectedOrderVersion }, { onSuccess: (document) => onIssued(document) });

  return (
    <div className="sticky top-0 z-10 border-b bg-background print:hidden">
      <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 p-3">
        <Button variant="ghost" asChild>
          <Link to="/admin/orders/$orderId" params={{ orderId }}>{t("invoice.back")}</Link>
        </Button>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {canIssue ? (
            <Button variant="outline" onClick={() => void issue()} loading={issuing}>{t("invoice.issue")}</Button>
          ) : null}
          {links}
          <Button onClick={() => window.print()}>{t("invoice.print")}</Button>
        </div>
        {canIssue ? <p className="w-full text-body text-muted-foreground">{t("invoice.issueHelp")}</p> : null}
        <CommandKeyNotice notice={command.notice({ orderId })} target="order" />
        {error ? <p role="alert" className="w-full text-body text-destructive">{error}</p> : null}
        {businessNameMissing ? (
          <Alert variant="warning">
            <AlertDescription>
              {t("invoice.businessMissing")}{" "}
              <Link to="/admin/settings/store" className="text-link underline">{t("invoice.openSettings")}</Link>
            </AlertDescription>
          </Alert>
        ) : null}
      </div>
    </div>
  );
}
