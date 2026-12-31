// What the pages of a purchase order and of a transfer share: where they live, the reload
// after a conflict, the banner of a write that failed, and the lines as a table or a list.
// The editor of a draft is stock-document-editor.tsx; receiving is ReceiveDocument.tsx.
import { useState, type ReactNode } from "react";
import { useSuspenseQuery, type UseSuspenseQueryOptions } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardRow, CardTitle } from "~/components/ui/card";
import { LineTable, type LineColumn } from "~/components/admin/shared/LineTable";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { PurchasingLines, type PurchasingLine, type PurchasingLineReveal } from "./PurchasingLines";
import { PurchasingProblemBanner, readPurchasingProblem, type PurchasingProblem } from "./purchasing-problem";

export type DocumentKind = "purchase-order" | "transfer";
export type DocumentRef = { id: string; revision: number };

export const DOCUMENT_KINDS = {
  "purchase-order": {
    list: "/admin/inventory/purchase-orders",
    detail: (id: string) => ({ to: "/admin/inventory/purchase-orders/$purchaseOrderId", params: { purchaseOrderId: id } }) as const,
    changed: "purchaseOrderChanged",
    back: "backToPurchaseOrder",
  },
  transfer: {
    list: "/admin/inventory/transfers",
    detail: (id: string) => ({ to: "/admin/inventory/transfers/$transferId", params: { transferId: id } }) as const,
    changed: "transferChanged",
    back: "backToTransfer",
  },
} as const;

/** A document page's data; `reload` reads the latest copy and, through `key`, starts the page again from it. */
export function useDocumentSession<TData extends { id: string }>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each document query has its own key type
  options: UseSuspenseQueryOptions<TData, Error, TData, any>,
) {
  const query = useSuspenseQuery(options);
  const [session, setSession] = useState(0);
  const reload = async () => {
    await query.refetch();
    setSession((current) => current + 1);
  };
  return { data: query.data, key: `${query.data.id}:${session}`, reload };
}

/** The write that didn't go through, and the banner that says why and offers a reload. */
export function useDocumentProblem(kind: DocumentKind, onReload?: () => Promise<void>) {
  const t = useMessages(purchasingMessages);
  const [problem, setProblem] = useState<PurchasingProblem | null>(null);
  const [reloading, setReloading] = useState(false);
  const reload = async () => {
    setReloading(true);
    try {
      await onReload?.();
      setProblem(null);
    } finally {
      setReloading(false);
    }
  };
  return {
    setProblem,
    clear: () => setProblem(null),
    fail: (error: unknown) => setProblem(readPurchasingProblem(error)),
    banner: (failedText: string) => problem && (
      <PurchasingProblemBanner
        problem={problem}
        staleText={t(DOCUMENT_KINDS[kind].changed)}
        failedText={failedText}
        onReload={onReload ? () => void reload() : undefined}
        reloading={reloading}
      />
    ),
  };
}

/** The document's lines and activity beside its facts. */
export function DocumentColumns({ main, side }: { main: ReactNode; side: ReactNode }) {
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="min-w-0 space-y-4 lg:col-span-2">{main}</div>
      <div className="min-w-0 space-y-4">{side}</div>
    </div>
  );
}

export function NotesCard({ notes }: { notes: string | null }) {
  const t = useMessages(purchasingMessages);
  if (!notes) return <CardRow title={t("notes")} note={t("none")} />;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("notes")}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="whitespace-pre-wrap break-words text-body">{notes}</p>
      </CardContent>
    </Card>
  );
}

/** A document's lines, 50 at a time, as one `LineTable`. */
export function DocumentLines<T extends PurchasingLine>({ lines, columns, stacked, ...paging }: {
  lines: readonly T[];
  columns: ReadonlyArray<LineColumn<T> | null>;
  stacked: (line: T) => ReactNode;
  invalidIds?: ReadonlySet<string>;
  reveal?: PurchasingLineReveal | null;
}) {
  return (
    <PurchasingLines lines={lines} {...paging}>{(pageLines) => (
      <div className="border-t">
        <LineTable
          lines={pageLines}
          columns={columns}
          stacked={stacked}
          rowKey={(line) => line.variantId}
          rowProps={(line) => ({ "data-purchasing-line": line.variantId })}
        />
      </div>
    )}</PurchasingLines>
  );
}
