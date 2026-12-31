// The editor of a draft purchase order or transfer: its unsaved state, saving, the one act
// that ends the draft (Mark as ordered, Ship), and the delete.
import { useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useNavigate } from "@tanstack/react-router";
import { Page } from "~/components/admin/resource/Page";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { UnsavedChangesGuard } from "~/components/admin/shared/UnsavedChangesGuard";
import { LazyCreateDraft } from "~/components/admin/shared/LazyCreateDraft";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { rowsOf, useRecordDraft } from "~/hooks/use-record-draft";
import { PURCHASING_MAX_LINES, type SaveInput } from "~/lib/api-query-options/purchasing";
import { keyAlreadyUsed } from "~/lib/intent-request-key";
import { PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { toast } from "~/lib/toast";
import type { Command } from "~/lib/use-command";
import { type PurchasingLineReveal } from "./PurchasingLines";
import { readPurchasingProblem } from "./purchasing-problem";
import { DOCUMENT_KINDS, DocumentColumns, useDocumentProblem, type DocumentKind, type DocumentRef } from "./stock-document";

interface DraftLine {
  variantId: string;
}

/** A draft with its lines by SKU, so two people's changes to different lines both stay. */
type Keyed<TDraft, TLine> = Omit<TDraft, "lines"> & { lines: Record<string, TLine> };

export interface StockDocumentEditorOptions<TDocument extends DocumentRef, TDraft extends { lines: TLine[] }, TLine extends DraftLine, TBody extends object> {
  kind: DocumentKind;
  /** The draft being edited; null creates one. */
  document: TDocument | null;
  toDraft: (document: TDocument | null) => TDraft;
  /** The draft as it would be sent (a location not chosen yet takes its default). */
  complete?: (draft: TDraft) => TDraft;
  /** Has a new document anything to lose? By default, once it differs from an empty one. */
  started?: (draft: TDraft) => boolean;
  /** Whether it can be sent, and the first line that stops it. */
  validate: (draft: TDraft) => { valid: boolean; line?: string };
  body: (draft: TDraft) => TBody;
  save: (input: SaveInput<TBody>) => Promise<DocumentRef>;
  /** Reads the document again after a refused save; null once it is no draft any more. */
  latest: (id: string) => Promise<TDocument | null>;
  /** What ends the draft (Mark as ordered, Ship): it saves any edits first. */
  act: (input: DocumentRef) => Promise<unknown>;
  text: { acted: string; saveFailed: string; actFailed: string };
  remove: Pick<Command<DocumentRef, unknown>, "mutate" | "isPending" | "guardClose">;
}

/** One draft document being created or edited. */
export function useStockDocumentEditor<TDocument extends DocumentRef, TDraft extends { lines: TLine[] }, TLine extends DraftLine, TBody extends object>({
  kind, document, toDraft, complete = (draft) => draft, started, validate, body, save, latest, act, text, remove,
}: StockDocumentEditorOptions<TDocument, TDraft, TLine, TBody>) {
  const t = useMessages(purchasingMessages);
  const navigate = useNavigate();
  const keyed = (draft: TDraft) => ({ ...draft, lines: Object.fromEntries(draft.lines.map((line) => [line.variantId, line])) }) as Keyed<TDraft, TLine>;
  const listed = (draft: Keyed<TDraft, TLine>) => ({ ...draft, lines: rowsOf(draft.lines) }) as unknown as TDraft;
  /** The last save's answer, and the version it was made on: another one than the page's when it met a colleague's. */
  const saved = useRef<{ result: DocumentRef; from: TDocument | null } | null>(null);
  const form = useRecordDraft<TDocument, Keyed<TDraft, TLine>>(document, {
    toDraft: (from) => keyed(toDraft(from)),
    revisionOf: (from) => from.revision,
    latest: async () => {
      const found = await latest(document!.id);
      // Where both made the same change nothing is sent again: this is what is saved.
      if (found) saved.current = { result: found, from: found };
      return found;
    },
    send: async (draft, from, changed) => {
      const bodyOf = (values: typeof draft) => body(complete(listed(values)));
      const result = await save(from ? { id: from.id, revision: from.revision, body: changed(bodyOf) } : { id: null, body: bodyOf(draft) });
      saved.current = { result, from };
    },
    // A chosen supplier is one choice, with the name it shows.
    coupled: { supplier: ["supplier"] },
    describe: (path, { lines }) => {
      const line = lines[path.split(".")[1] ?? ""] as { productName?: string | null; sku?: string } | undefined;
      return line && (line.productName ?? line.sku);
    },
    show: (path, value) => (path === "supplier" ? (value as { name?: string } | null)?.name : undefined),
  });
  const { setDraft: setKeyed } = form;
  const draft = useMemo(() => listed(form.draft), [form.draft]);
  const setDraft = (next: (current: TDraft) => TDraft) => setKeyed((current) => keyed(next(listed(current))));
  const [showErrors, setShowErrors] = useState(false);
  const [reveal, setReveal] = useState<PurchasingLineReveal | null>(null);
  const [failedAction, setFailedAction] = useState<"save" | "act">("save");
  const [busy, setBusy] = useState<"save" | "act" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Set (and rendered) before leaving a deleted draft, so the unsaved-changes guard lets the page go.
  const [leaving, setLeaving] = useState(false);
  const { setProblem, clear, fail, banner } = useDocumentProblem(kind, document ? form.entry.reload : undefined);

  const effective = complete(draft);
  const dirty = !document && started ? started(draft) : form.entry.dirty;
  // The revision the edits were made on: a newer one elsewhere is a conflict.
  const revision = form.base?.revision ?? null;
  // A new document's lines survive a reload (no save bar here: the page clears it).
  const kept = useRef<{ clear: () => void }>(null);
  const addedIds = useMemo(() => new Set(draft.lines.map((line) => line.variantId)), [draft.lines]);

  const open = (id: string) => navigate({ ...DOCUMENT_KINDS[kind].detail(id), replace: true });

  /** Saves the draft as it is now; the sent copy becomes the saved one. */
  const saveNow = async () => {
    await form.entry.save();
    if (!document) kept.current?.clear();
    return saved.current!;
  };

  /** True when the draft can be sent; else its problems show, from the first line on. */
  const check = () => {
    const { valid, line } = validate(effective);
    if (valid) return true;
    setShowErrors(true);
    if (line) setReveal({ variantId: line, invalid: true });
    return false;
  };

  return {
    kind, document, draft: effective, revision, dirty, busy, showErrors, reveal, addedIds, remove, confirmDelete, setConfirmDelete,
    navigationDirty: dirty && !leaving,
    offer: <LazyCreateDraft handle={kept} enabled={!document} dirty={dirty} read={() => draft} restore={(values: TDraft) => setDraft(() => values)} />,
    problem: banner(failedAction === "act" ? text.actFailed : text.saveFailed),
    update: (patch: Partial<TDraft>) => setDraft((current) => ({ ...current, ...patch })),
    updateLine: (variantId: string, patch: Partial<TLine>) => setDraft((current) => ({
      ...current,
      lines: current.lines.map((line) => (line.variantId === variantId ? { ...line, ...patch } : line)),
    })),
    removeLine: (variantId: string) => setDraft((current) => ({
      ...current,
      lines: current.lines.filter((line) => line.variantId !== variantId),
    })),
    addLine: (line: TLine) => {
      if (addedIds.has(line.variantId) || draft.lines.length >= PURCHASING_MAX_LINES) return;
      setDraft((current) => (
        current.lines.some((entry) => entry.variantId === line.variantId) || current.lines.length >= PURCHASING_MAX_LINES
          ? current
          : { ...current, lines: [...current.lines, line] }
      ));
      setReveal({ variantId: line.variantId, invalid: false });
    },
    /** `check`, for an act: it also needs a line. */
    checkAct: () => {
      if (draft.lines.length > 0) return check();
      setProblem({ kind: "refused", message: t("needLines") });
      return false;
    },
    saveDraft: async () => {
      if (busy || !check()) return;
      setBusy("save");
      clear();
      try {
        const { result } = await saveNow();
        toast.success(t(document ? "draftSaved" : "draftCreated"));
        if (!document) await open(result.id);
      } catch (error) {
        setFailedAction("save");
        fail(error);
      } finally {
        setBusy(null);
      }
    },
    runAct: async () => {
      if (busy) return;
      setBusy("act");
      clear();
      let created: string | null = null;
      try {
        const read = form.base;
        let target: DocumentRef | null = read;
        if (!target || dirty) {
          const { result, from } = await saveNow();
          // The save met a colleague's: the act ends the draft for good, so it waits until this person has seen both.
          if (from !== read) {
            setFailedAction("act");
            return setProblem({ kind: "stale" });
          }
          target = result;
        }
        if (!document) created = target.id;
        await act(target);
        toast.success(text.acted);
        if (!document) await open(target.id);
      } catch (error) {
        // The server says this key's earlier request went through: the notice says so.
        if (keyAlreadyUsed(error)) return;
        const problem = readPurchasingProblem(error);
        if (created) {
          // The draft exists now: open it, and say why the act didn't happen yet.
          toast.error(problem.kind === "refused" ? problem.message : text.actFailed);
          await open(created);
        } else {
          setFailedAction("act");
          setProblem(problem);
        }
      } finally {
        setBusy(null);
      }
    },
    deleteDraft: () => {
      if (!document || revision === null) return;
      remove.mutate({ id: document.id, revision }, {
        onSuccess: () => {
          toast.success(t("draftDeleted"));
          flushSync(() => {
            setConfirmDelete(false);
            setLeaving(true);
          });
          void navigate({ to: DOCUMENT_KINDS[kind].list });
        },
        onError: (error) => {
          setConfirmDelete(false);
          fail(error);
        },
      });
    },
  };
}

type StockDocumentEditor = Omit<
  ReturnType<typeof useStockDocumentEditor<DocumentRef, { lines: DraftLine[] }, DraftLine, object>>,
  "draft" | "update" | "updateLine" | "addLine"
>;

/** The editor's page: Delete draft, Save draft and the act in the header, then what went wrong, then its cards. */
export function StockDocumentEditorPage({ editor, title, displayNumber, status, actLabel, onAct, blocked = false, notice, main, side }: {
  editor: StockDocumentEditor;
  /** A new document's title. */
  title: string;
  displayNumber?: string;
  status: ReactNode;
  actLabel: string;
  onAct: () => void;
  /** Nothing can be saved yet. */
  blocked?: boolean;
  notice?: ReactNode;
  main: ReactNode;
  side: ReactNode;
}) {
  const t = useMessages(purchasingMessages);
  const { kind, document, dirty, busy, remove } = editor;
  const key = document ? presenceKey(kind, document.id) : null;
  return (
    <Page data-presence-root={key ?? undefined} width="form">
      <UnsavedChangesGuard isDirty={editor.navigationDirty} isSubmitting={busy !== null || remove.isPending} />
      <PageHeader
        presence={<PresenceSlot presenceKey={key} revision={editor.revision} dirty={dirty} />}
        backTo={DOCUMENT_KINDS[kind].list}
        title={displayNumber ?? title}
        status={document ? status : null}
        actions={(
          <>
            {document ? (
              <Button type="button" variant="outline" disabled={busy !== null} onClick={() => editor.setConfirmDelete(true)}>
                {t("deleteDraft")}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              loading={busy === "save"}
              disabled={busy !== null || blocked || (document !== null && !dirty)}
              onClick={() => void editor.saveDraft()}
            >
              {t("saveDraft")}
            </Button>
          </>
        )}
        primaryAction={<Button type="button" loading={busy === "act"} disabled={busy !== null || blocked} onClick={onAct}>{actLabel}</Button>}
      />
      <div className="mb-4 empty:hidden">{editor.offer}</div>
      {notice}
      {editor.problem ? <div className="mb-4">{editor.problem}</div> : null}
      <DocumentColumns main={main} side={side} />
      <ConfirmDialog
        open={editor.confirmDelete}
        onOpenChange={remove.guardClose((open) => { if (!open) editor.setConfirmDelete(false); })}
        title={t("deleteTitle", { number: displayNumber ?? "" })}
        description={t("deleteBody")}
        confirmLabel={t("deleteDraft")}
        isLoading={remove.isPending}
        onConfirm={editor.deleteDraft}
      />
    </Page>
  );
}
