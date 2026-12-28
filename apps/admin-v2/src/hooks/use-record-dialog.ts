import { useState } from "react";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { useRecordDraft } from "~/hooks/use-record-draft";

/**
 * The form of a dialog that edits one record and closes once it is saved:
 * `useRecordDraft`, started from the record as it is at every opening, with
 * the failed save for the dialog to word and the question before edits are lost.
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
    error,
    /** Once the dialog's own checks pass. An untouched record has nothing to save. */
    submit: () => {
      if (saving) return;
      if (record && !dirty) return close();
      setError(null);
      save().then(() => { onSaved(); close(); }, setError);
    },
    ...useDirtyDialogClose({ dirty, busy: saving, onClose: close }),
  };
}
