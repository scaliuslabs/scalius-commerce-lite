import React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  getApiV1AdminDigitalAssetsByIdLicenceKeys,
  postApiV1AdminDigitalAssetsByIdLicenceKeys,
  postApiV1AdminDigitalAssetsByIdLicenceKeysRevoke,
  postApiV1AdminProductsByIdDigitalAssets,
} from "@scalius/api-client/sdk";
import {
  maskLicenceKey,
  normalizeLicenceKeyImport,
  type LicenceKeyRejectReason,
} from "@scalius/shared/digital";
import { parseCsv } from "@scalius/shared/store-transfer/csv";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { apiData } from "@/lib/api";
import { getServerFnError } from "@/lib/api-helpers";
import { queryKeys } from "@/lib/query-keys";
import { useMessages } from "~/i18n";
import { digitalMessages } from "~/i18n/digital";
import { resourceMessages } from "~/i18n/resource";
import { Field } from "~/components/ui/field";
import { useCommand } from "~/lib/use-command";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

const REJECT_TEXT: Record<LicenceKeyRejectReason, "rejectTooLong" | "rejectInvalid" | "rejectDuplicate"> = {
  too_long: "rejectTooLong",
  invalid_characters: "rejectInvalid",
  duplicate: "rejectDuplicate",
};
/** Skipped lines listed before "and N more". */
const SHOWN_REJECTS = 10;
/**
 * A chosen file as text to check, one key per line. A CSV file's keys are its
 * first column; `columns` says how many it has, so a key a stray comma cut is
 * noticed. Any other file, and a CSV that can't be read, stays as written.
 */
async function keysOfFile(file: File): Promise<KeyFile> {
  const text = await file.text();
  try {
    if (/\.csv$/i.test(file.name)) {
      const { records } = parseCsv(text);
      return withoutHeading(
        records.map(({ fields }) => fields[0]!.replace(/\s*[\r\n]\s*/g, " ").trim()),
        records.reduce((most, { fields }) => Math.max(most, fields.length), 1),
      );
    }
  } catch {
    // Not a CSV after all: its lines.
  }
  return withoutHeading(text.split(/\r?\n/), 1);
}

interface KeyFile { text: string; columns: number; heading: string | null }

/** "key", "Licence key", "Serial number", "code": a column's name, which a buyer must never be sold. */
const KEY_HEADING = /^(?:(?:licen[cs]e|activation|product|serial|gift|voucher|steam|cd)[\s_-]*)?(?:keys?|codes?|serials?|numbers?|no\.?|pins?|licen[cs]es?|vouchers?|কী|কোড)$/i;

/** The lines without the first one when that names the column; the heading is said, never dropped in silence. */
export function withoutHeading(lines: string[], columns: number): KeyFile {
  const first = lines.findIndex((line) => line.trim() !== "");
  const heading = first >= 0 && lines.length > first + 1 && KEY_HEADING.test(lines[first]!.trim()) ? lines[first]!.trim() : null;
  return { text: (heading === null ? lines : lines.slice(first + 1)).join("\n"), columns, heading };
}

/** Keys one revoke request takes (the API's bound-parameter chunk). */
export const REVOKE_BATCH = 90;

/**
 * Import keys into a variant's pool (made on the first import): paste or a
 * CSV/TXT file, checked here first (≤ 500 keys, no repeats). The keys never
 * outlive the dialog: the text is cleared when it closes.
 */
export function KeyImportDialog({ productId, target, onOpenChange, onChanged }: {
  productId: string;
  /** The variant whose stock the keys become; null while closed. */
  target: { variantId: string; label: string | null; poolId: string | null } | null;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const t = useMessages(digitalMessages);
  const r = useMessages(resourceMessages);
  const open = target !== null;
  const [text, setText] = React.useState("");
  const [fileColumns, setFileColumns] = React.useState(1);
  const [heading, setHeading] = React.useState<string | null>(null);
  const parsed = React.useMemo(() => normalizeLicenceKeyImport(text), [text]);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const createdPool = React.useRef<string | null>(null);
  // One key per content: repeating the same import replays it, never doubles the stock. The
  // keys (the input) live only in this dialog's state and are dropped when it closes.
  const importKeys = useCommand({
    name: "digital.licence-keys.import",
    subject: ({ variantId }) => variantId,
    mutationFn: async ({ poolId: known, variantId, keys }: { poolId: string | null; variantId: string; keys: string[] }, requestKey: string) => {
      let poolId = known ?? createdPool.current;
      if (!poolId) {
        const { asset } = await apiData(postApiV1AdminProductsByIdDigitalAssets({
          path: { id: productId },
          body: { kind: "licence_keys", variantId },
        }));
        poolId = createdPool.current = asset.id;
      }
      return apiData(postApiV1AdminDigitalAssetsByIdLicenceKeys({ path: { id: poolId }, body: { requestKey, keys } }));
    },
    onSettled: () => onChanged(),
  });
  const pending = importKeys.isPending;
  const error = importKeys.error ? getServerFnError(importKeys.error) : null;
  const submit = () => {
    if (!target) return;
    importKeys.mutate({ poolId: target.poolId ?? null, variantId: target.variantId, keys: parsed.keys }, {
      onSuccess: (result) => {
        toast.success(t("keysImported", { count: result.imported }), {
          description: result.alreadyInPool > 0 ? t("alreadyInPool", { count: result.alreadyInPool }) : undefined,
        });
        onOpenChange(false);
      },
    });
  };
  const resetImport = importKeys.reset;
  React.useEffect(() => {
    if (open) return;
    setText("");
    setFileColumns(1);
    setHeading(null);
    resetImport();
    createdPool.current = null;
  }, [open, resetImport]);

  const blocked = parsed.keys.length === 0 || parsed.exceedsLimit;
  return (
    <Dialog open={open} onOpenChange={importKeys.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{target?.label ? t("importTitleFor", { variant: target.label }) : t("importTitle")}</DialogTitle>
          <DialogDescription>{t("importHelp")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Field id="licence-keys-text" label={t("keysField")}>
            <Textarea
              id="licence-keys-text"
              rows={8}
              value={text}
              spellCheck={false}
              autoComplete="off"
              aria-describedby="licence-keys-summary"
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p id="licence-keys-summary" className="text-body text-muted-foreground tabular-nums">
              {t("willImport", { count: parsed.keys.length })}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>{t("chooseFile")}</Button>
            <input
              ref={fileRef}
              type="file"
              hidden
              accept=".csv,.txt,text/csv,text/plain"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void keysOfFile(file).then((read) => { setText(read.text); setFileColumns(read.columns); setHeading(read.heading); });
              }}
            />
          </div>
          {heading !== null ? <p role="status" className="text-body">{t("headingSkipped", { heading })}</p> : null}
          {fileColumns > 1 ? <p role="status" className="text-body">{t("firstColumnRead", { count: fileColumns })}</p> : null}
          {parsed.exceedsLimit ? (
            <p role="alert" className="text-body text-destructive">{t("tooMany")}</p>
          ) : null}
          {parsed.rejects.length > 0 ? (
            <div className="space-y-1 text-body">
              <p className="font-medium">{t("skippedLines")}</p>
              <ul className="text-muted-foreground">
                {parsed.rejects.slice(0, SHOWN_REJECTS).map((reject) => (
                  <li key={reject.line}>{t(REJECT_TEXT[reject.reason], { line: reject.line })}</li>
                ))}
                {parsed.rejects.length > SHOWN_REJECTS ? (
                  <li>{t("andMore", { count: parsed.rejects.length - SHOWN_REJECTS })}</li>
                ) : null}
              </ul>
            </div>
          ) : null}
          {target ? <CommandKeyNotice notice={importKeys.notice({ variantId: target.variantId })} target="keys" /> : null}
          {error ? <p role="alert" className="text-body text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>{r("cancel")}</Button>
          <Button type="button" loading={pending} disabled={blocked} onClick={() => void submit()}>{t("importSubmit")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "Revoke unused": pick unused keys (shown by their last 4) and take them out of stock. */
export function KeyRevokeDialog({ productId, poolId, onOpenChange, onChanged }: {
  productId: string;
  /** The pool; null while closed. */
  poolId: string | null;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const t = useMessages(digitalMessages);
  const r = useMessages(resourceMessages);
  const open = poolId !== null;
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(new Set());
  const keys = useInfiniteQuery({
    queryKey: [...queryKeys.products.detail(productId), "licence-keys", poolId],
    queryFn: ({ pageParam }) => apiData(getApiV1AdminDigitalAssetsByIdLicenceKeys({
      path: { id: poolId! },
      query: { status: "available", cursor: pageParam, limit: 100 },
    })),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: open,
    staleTime: 0,
  });
  const items = keys.data?.pages.flatMap((page) => page.items) ?? [];
  // One key per selection: repeating the same revoke replays it.
  const run = useCommand({
    subject: () => poolId ?? "",
    mutationFn: (keyIds: string[], requestKey: string) => apiData(postApiV1AdminDigitalAssetsByIdLicenceKeysRevoke({
      path: { id: poolId! },
      body: { requestKey, keyIds },
    })),
    onSuccess: (result) => {
      toast.success(t("keysRevoked", { count: result.revoked }));
      onOpenChange(false);
    },
    onSettled: () => {
      onChanged();
      void keys.refetch();
    },
  });
  React.useEffect(() => {
    if (open) return;
    setSelected(new Set());
    run.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on && next.size < REVOKE_BATCH) next.add(id);
    else next.delete(id);
    setSelected(next);
  };
  const firstCount = Math.min(items.length, REVOKE_BATCH);
  return (
    <AlertDialog open={open} onOpenChange={run.guardClose(onOpenChange)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("revokeTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("revokeHelp")}</AlertDialogDescription>
        </AlertDialogHeader>
        {keys.isPending ? (
          <p className="text-body text-muted-foreground">{r("loading")}</p>
        ) : keys.isError ? (
          <p role="alert" className="text-body text-destructive">{getServerFnError(keys.error)}</p>
        ) : items.length === 0 ? (
          <p className="text-body text-muted-foreground">{t("noUnused")}</p>
        ) : (
          <div className="space-y-2">
            <Button type="button" variant="link" onClick={() => setSelected(new Set(items.slice(0, REVOKE_BATCH).map((item) => item.id)))}>
              {t("selectFirst", { count: firstCount })}
            </Button>
            <ul className="max-h-72 overflow-y-auto">
              {items.map((item) => {
                const masked = maskLicenceKey(item.last4);
                return (
                  <li key={item.id}>
                    <label className="flex items-center gap-2 py-1 text-body">
                      <Checkbox
                        checked={selected.has(item.id)}
                        disabled={!selected.has(item.id) && selected.size >= REVOKE_BATCH}
                        aria-label={t("selectKey", { key: masked })}
                        onCheckedChange={(checked) => toggle(item.id, checked === true)}
                      />
                      <code>{masked}</code>
                    </label>
                  </li>
                );
              })}
            </ul>
            {keys.hasNextPage ? (
              <Button type="button" variant="outline" size="sm" loading={keys.isFetchingNextPage} onClick={() => void keys.fetchNextPage()}>
                {t("showMore")}
              </Button>
            ) : null}
          </div>
        )}
        <CommandKeyNotice notice={run.notice([])} target="keys" />
        {run.isError ? <p role="alert" className="text-body text-destructive">{getServerFnError(run.error)}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={run.isPending}>{r("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={selected.size === 0 || run.isPending}
            onClick={(event) => {
              event.preventDefault();
              run.mutate([...selected]);
            }}
          >
            {t("revokeSubmit", { count: selected.size })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
