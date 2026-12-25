import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "@tanstack/react-router";
import { Page } from "~/components/admin/resource/Page";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";
import { UnsavedChangesGuard } from "~/components/admin/shared/UnsavedChangesGuard";
import { Button } from "~/components/ui/button";
import { Card, CardContent } from "~/components/ui/card";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { toast } from "~/lib/toast";
import type { Command } from "~/lib/use-command";
import { ReceiveLines, readReceipt, type ReceivableLine, type ReceiveQuantities } from "./ReceiveLines";
import { DOCUMENT_KINDS, useDocumentProblem, type DocumentKind, type DocumentRef } from "./stock-document";

/** Book what arrived for a document, by scanning or typing. One operation key per count: a retry replays it. */
export function ReceiveDocument({ kind, document, status, lines, open, receiving, receive, updateCost, notOnDocument, children, onReload }: {
  kind: DocumentKind;
  document: DocumentRef & { displayNumber: string };
  status: ReactNode;
  lines: ReceivableLine[];
  open: boolean;
  /** Where the units arrive. */
  receiving: ReactNode;
  receive: Pick<
    Command<{ id: string; expectedRevision: number; lines: Array<{ lineId: string; quantity: number }>; updateCost?: boolean }, unknown>,
    "mutate" | "isPending" | "notice"
  >;
  /** Purchase orders: move each SKU's cost per item to the average. */
  updateCost?: boolean;
  notOnDocument: (code: string) => string;
  /** Choices for this receipt, below its lines. */
  children?: ReactNode;
  onReload: () => Promise<void>;
}) {
  const t = useMessages(purchasingMessages);
  const navigate = useNavigate();
  const [quantities, setQuantities] = useState<ReceiveQuantities>({});
  // The revision the count began on: a receipt someone books meanwhile is shown (reload), never booked twice.
  const [countedOn, setCountedOn] = useState<number | null>(null);
  const [touched, setTouched] = useState(false);
  const { clear, fail, banner } = useDocumentProblem(kind, onReload);
  const receipt = readReceipt(lines, quantities);
  const valid = receipt.units > 0 && receipt.invalid.size === 0;
  const detail = DOCUMENT_KINDS[kind].detail(document.id);

  const submit = () => {
    setTouched(true);
    if (!open || !valid || receive.isPending) return;
    clear();
    receive.mutate({ id: document.id, expectedRevision: countedOn ?? document.revision, lines: receipt.lines, updateCost }, {
      onSuccess: () => {
        // Rendered before leaving, so the unsaved-count guard lets the page go.
        flushSync(() => setQuantities({}));
        toast.success(t("itemsReceived"));
        void navigate(detail);
      },
      onError: fail,
    });
  };

  return (
    <Page data-presence-root={presenceKey(kind, document.id)} width="detail">
      <UnsavedChangesGuard isDirty={receipt.units > 0} isSubmitting={receive.isPending} />
      <PageHeader
        presence={<PresenceSlot presenceKey={presenceKey(kind, document.id)} revision={document.revision} dirty={receipt.units > 0} />}
        backTo={`${DOCUMENT_KINDS[kind].list}/${document.id}`}
        title={t("receiveTitle", { number: document.displayNumber })}
        status={status}
        actions={open ? (
          <Button type="button" loading={receive.isPending} disabled={receive.isPending} onClick={submit}>
            {receipt.units === 1 ? t("receiveCountOne") : receipt.units > 1 ? t("receiveCount", { count: receipt.units }) : t("receive")}
          </Button>
        ) : null}
      />
      <div className="space-y-4">
        <p className="text-body text-muted-foreground">{receiving}</p>
        <CommandKeyNotice notice={receive.notice({ id: document.id })} target="document" />
        {banner(t("receiveFailed"))}
        {touched && receipt.units === 0 && receipt.invalid.size === 0 && open ? (
          <p role="alert" className="text-body text-destructive">{t("receiveNothing")}</p>
        ) : null}
        {open ? (
          <>
            <ReceiveLines
              lines={lines}
              quantities={quantities}
              onChange={(next) => {
                setQuantities(next);
                setCountedOn((began) => began ?? document.revision);
                clear();
              }}
              notOnDocument={notOnDocument}
              disabled={receive.isPending}
            />
            {children}
          </>
        ) : (
          <Card>
            <CardContent className="space-y-3 pt-4">
              <p className="text-body">{t("nothingToReceive")}</p>
              <Button asChild variant="outline">
                <Link {...detail}>{t(DOCUMENT_KINDS[kind].back, { number: document.displayNumber })}</Link>
              </Button>
            </CardContent>
          </Card>
        )}
      </div>
    </Page>
  );
}
