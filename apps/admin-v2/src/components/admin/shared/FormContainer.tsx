import type React from "react";
import type { UseFormReturn, FieldValues } from "react-hook-form";
import { Form } from "@/components/ui/form";
import { ErrorBoundary } from "@/components/admin/ErrorBoundary";
import { PageHeader } from "@/components/admin/resource/PageHeader";
import { Page } from "@/components/admin/resource/Page";
import { ReadOnlyNotice } from "@/components/admin/resource/ReadOnlyNotice";
import { SaveBarProvider, SaveErrorBanner, useSaveScope } from "./SaveBar";
import { useFormSaveBar } from "./use-form-save-bar";
import { LazyCreateDraft } from "./LazyCreateDraft";
import { PresenceSlot, announceSave } from "~/lib/realtime/store";
import { changedFieldNames } from "~/lib/realtime/changed-fields";
import type { ChangedBody } from "~/lib/form-values";

interface FormContainerProps<
  TFieldValues extends FieldValues,
  TTransformedValues extends FieldValues = TFieldValues,
> {
  /** Page title: the record's name, or "Add …" for a new one. */
  heading: React.ReactNode;
  /** Status badge next to the title. */
  badge?: React.ReactNode;
  /** Header actions on the right (apps' "More actions"); they never submit the form. */
  actions?: React.ReactNode;
  /** The list this record belongs to, for the back arrow. */
  backUrl: string;
  isSubmitting: boolean;
  /**
   * Fail-closed save capability for direct form URLs. Required so every
   * consumer deliberately maps its create/edit API permission.
   */
  canSave: boolean;
  /** Opt out only when every consumer renders permission-aware saved values and browsing controls. */
  disableFieldsWhenReadOnly?: boolean;
  form: UseFormReturn<TFieldValues, unknown, TTransformedValues>;
  /** Saves valid values; throws when the save failed (after marking any fields). An update sends `changed(toBody)` (`useFormSaveBar`). */
  onSave: (values: TTransformedValues, changed: ChangedBody<TTransformedValues>) => Promise<unknown>;
  /** Fields the server set on save (new id, next revision), from what `onSave` resolved with. */
  savedValues?: (result: unknown) => Partial<TFieldValues>;
  /** The saved record as its query reads it now, as form values: a newer one moves under the edits. */
  record?: TFieldValues;
  /** After a revision conflict: reads the latest saved record, which goes under the merchant's edits. */
  latest?: () => Promise<TFieldValues>;
  children: React.ReactNode;
  formClassName?: string;
  /** Save bar text while creating, e.g. "Unsaved category" (Shopify names the new record). */
  unsavedLabel?: string;
  /** Success toast, e.g. "Category saved". */
  savedMessage?: string;
  /** Replaces the permission notice when the record is read-only for another reason (e.g. it's in Trash). */
  readOnlyNotice?: React.ReactNode;
  /**
   * The saved record's presence key (`presenceKey("category", id)`): shows who
   * else is editing it and announces this editor's saves. Null for a new record.
   */
  presenceKey?: string | null;
}

function EditorForm<TFieldValues extends FieldValues, TTransformedValues extends FieldValues>({
  form,
  saving,
  canSave,
  disableFieldsWhenReadOnly = true,
  save,
  savedValues,
  record,
  latest,
  className,
  header,
  readOnlyNotice,
  presenceKey = null,
  creating,
  children,
}: {
  presenceKey?: string | null;
  /** A new record: its unsaved values are kept as a draft (`useCreateDraft`). */
  creating: boolean;
  form: UseFormReturn<TFieldValues, unknown, TTransformedValues>;
  saving: boolean;
  canSave: boolean;
  disableFieldsWhenReadOnly?: boolean;
  save: (values: TTransformedValues, changed: ChangedBody<TTransformedValues>) => Promise<unknown>;
  savedValues?: (result: unknown) => Partial<TFieldValues>;
  record?: TFieldValues;
  latest?: () => Promise<TFieldValues>;
  className: string;
  /** The page header, given the presence avatars for its `presence` slot. */
  header: (presence: React.ReactNode) => React.ReactNode;
  readOnlyNotice?: React.ReactNode;
  children: React.ReactNode;
}) {
  // A save tells the other editors on this record at once (realtime presence).
  const announcingSave = async (values: TTransformedValues, body: ChangedBody<TTransformedValues>) => {
    const changed = changedFieldNames(form.formState.dirtyFields);
    const result = await save(values, body);
    if (presenceKey) {
      const revision = (savedValues?.(result) as { revision?: unknown } | undefined)?.revision;
      announceSave(presenceKey, typeof revision === "number" ? revision : null, changed);
    }
    return result;
  };
  const reload = latest && (async () => {
    const [newer, { takeNewerRecord }] = await Promise.all([latest(), import("./take-newer-record")]);
    takeNewerRecord(form, newer, true);
  });
  useFormSaveBar({ form, saving, locked: !canSave, save: announcingSave, savedValues, record, reload });
  const scope = useSaveScope();
  // Read while rendering, so react-hook-form keeps the tree current for the presence calls.
  void form.formState.dirtyFields;
  const loadedRevision = (form.formState.defaultValues as { revision?: unknown } | undefined)?.revision;
  const presence = (
    <PresenceSlot
      presenceKey={presenceKey}
      revision={typeof loadedRevision === "number" ? loadedRevision : null}
      dirty={Boolean(scope?.dirty)}
      readOnly={!canSave}
      changedFields={() => changedFieldNames(form.formState.dirtyFields)}
      onLoadLatest={reload && (() => void reload())}
    />
  );
  return (
    <form
      method="post"
      noValidate
      className={className}
      data-presence-root={presenceKey ?? undefined}
      onSubmit={(event) => {
        event.preventDefault();
        // React bubbles submits from forms in portalled dialogs; only this form saves the page.
        if (event.target === event.currentTarget && scope?.dirty && !scope.busy) void scope.saveAll();
      }}
    >
      {header(presence)}
      {/* A flex gap, so the banner's hidden placeholder adds no space. */}
      <div className="flex flex-col gap-4">
        <SaveErrorBanner />
        <LazyCreateDraft
          enabled={creating && canSave}
          read={() => form.getValues()}
          // Restored values are unsaved changes against the empty form.
          restore={(values) => form.reset(values, { keepDefaultValues: true })}
        />
        {canSave ? null : readOnlyNotice ?? <ReadOnlyNotice />}
        {/* Without the save permission the record opens read-only. */}
        <fieldset disabled={!canSave && disableFieldsWhenReadOnly} className="min-w-0">
          {children}
        </fieldset>
      </div>
    </form>
  );
}

/**
 * A record editor page: title with a back arrow, then the cards. Save lives
 * only in the contextual save bar (and Cmd/Ctrl+S, P4), which saves, discards
 * and guards leaving the page; a failed save is explained in a banner under the title.
 */
export function FormContainer<
  TFieldValues extends FieldValues,
  TTransformedValues extends FieldValues = TFieldValues,
>({
  heading,
  badge,
  actions,
  backUrl,
  isSubmitting,
  canSave,
  disableFieldsWhenReadOnly = true,
  form,
  onSave,
  savedValues,
  record,
  latest,
  children,
  formClassName = "pb-6",
  unsavedLabel,
  savedMessage,
  readOnlyNotice,
  presenceKey,
}: FormContainerProps<TFieldValues, TTransformedValues>) {
  return (
    <ErrorBoundary>
      <SaveBarProvider unsavedLabel={unsavedLabel} savedMessage={savedMessage}>
        <Form {...form}>
          <Page width="form">
          <EditorForm
            form={form}
            saving={isSubmitting}
            canSave={canSave}
            disableFieldsWhenReadOnly={disableFieldsWhenReadOnly}
            save={onSave}
            savedValues={savedValues}
            record={record}
            latest={latest}
            className={formClassName}
            header={(presence) => <PageHeader backTo={backUrl} status={badge} presence={presence} title={heading} actions={actions} />}
            readOnlyNotice={readOnlyNotice}
            presenceKey={presenceKey}
            creating={unsavedLabel !== undefined}
          >
            {children}
          </EditorForm>
          </Page>
        </Form>
      </SaveBarProvider>
    </ErrorBoundary>
  );
}
