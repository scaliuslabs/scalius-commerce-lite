import { useState } from "react";
import { useRecordDraft } from "~/hooks/use-record-draft";

/**
 * The form of a dialog that edits one record and closes once it is saved:
 * `useRecordDraft`, started from the record as it is at every opening, and
 * the failed save for the dialog to word. A dialog that asks before edits are
 * lost gives it to `useDirtyDialogClose`.
 */
export function useRecordDialog<Item extends { id: string }, T extends object>(
  record: Item | null,
  { open, onOpenChange, onSaved, ...draft }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** After the save, before the dialog closes. */
    onSaved: () => void;
  } & Omit<Parameters<typeof useRecordDraft<Item, T>>[1], "session">,
) {
  const [error, setError] = useState<unknown>(null);
  const form = useRecordDraft<Item, T>(record, { ...draft, session: open ? record?.id ?? "new" : null });
  const { dirty, saving, save } = form.entry;
  const close = () => {
    setError(null);
    onOpenChange(false);
  };
  return {
    ...form,
    dirty,
    busy: saving,
    onClose: close,
    error,
    /** Once the dialog's own checks pass. An untouched record has nothing to save. */
    submit: () => {
      if (saving) return;
      if (record && !dirty) return close();
      setError(null);
      save().then(() => { onSaved(); close(); }, setError);
    },
  };
}
