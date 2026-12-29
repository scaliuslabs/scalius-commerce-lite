// The Custom data card: one input per custom field of
// the owner type, generated from its definitions, checked with the shared
// codec as the merchant types and saved in one all-or-nothing request.
// Inside an editor's save scope it saves with the page's save bar; on a page
// without one (the order page) it shows its own Save and Discard. A plugin's
// fields are shown read-only: only the plugin writes its namespace.
import { InlineError } from "~/components/admin/states/InlineError";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import {
  MERCHANT_CUSTOM_FIELD_WRITER,
  canWriteCustomFieldNamespace,
  isCustomFieldListType,
  customFieldItemType,
  type CustomFieldCodecContext,
  type CustomFieldOwnerType,
} from "@scalius/shared/custom-fields";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { resolvePriceIncrementMinor } from "@scalius/shared/currency-policy";
import { AppOwnerText, useAppTexts } from "~/components/admin/apps/app-owner";
import { localizedCustomField } from "@scalius/shared/plugins/manifest-text";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import {
  SaveConflict,
  SaveErrorBanner,
  SaveNotCompleted,
  SaveScope,
  useSaveBar,
  type SaveScopeState,
  problemsAt,
} from "~/components/admin/shared/SaveBar";
import { Button } from "~/components/ui/button";
import { CardRow } from "~/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { Skeleton } from "~/components/ui/skeleton";
import { usePermissions } from "~/contexts/PermissionContext";
import { useCurrency } from "~/hooks/use-currency";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { hasMessage, useMessages } from "~/i18n";
import { customFieldMessages, type CustomFieldMessageKey } from "~/i18n/custom-fields";
import { saveBarMessages } from "~/i18n/save-bar";
import { AdminApiResponseError, isAdminApiConflictError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import {
  customFieldValuesQueryOptions,
  saveCustomFieldValues,
  type CustomFieldEntry,
} from "~/lib/api-query-options/custom-fields";
import { checkDraft, draftFromValue, sameDraft, valueFromDraft, type CustomFieldDraft, type DraftProblem } from "./custom-field-draft";
import { CustomFieldInput } from "./CustomFieldInput";
import { SavedCustomFieldValue } from "./SavedCustomFieldValue";

type Drafts = Record<string, CustomFieldDraft>;

function draftsOf(fields: readonly CustomFieldEntry[]): Drafts {
  return Object.fromEntries(fields.map((field) => [field.definition.id, draftFromValue(field.definition.type, field.value)]));
}

const writable = (field: CustomFieldEntry) => canWriteCustomFieldNamespace(MERCHANT_CUSTOM_FIELD_WRITER, field.definition.namespace);

/** A codec issue as the merchant reads it, in the dashboard language. */
function useCustomFieldProblemText() {
  const t = useMessages(customFieldMessages);
  return (field: CustomFieldEntry, problem: DraftProblem): string => {
    const typeLabel = t(`type.${customFieldItemType(field.definition.type)}` as CustomFieldMessageKey);
    const code = `issue.${problem.issue.code}` as CustomFieldMessageKey;
    const message = t(hasMessage(customFieldMessages, code) ? code : "issue.invalid", {
      type: typeLabel,
      limit: problem.issue.limit ?? "",
    });
    return problem.issue.index === undefined ? message : t("itemIssue", { index: problem.issue.index + 1, message });
  };
}

interface EditorProps {
  ownerType: CustomFieldOwnerType;
  ownerId: string;
  canEdit: boolean;
}

/**
 * The fields of one owner, registered with the nearest save scope. Without
 * one it renders its own Save and Discard under the fields.
 */
function CustomFieldsEditor({ ownerType, ownerId, canEdit }: EditorProps) {
  const t = useMessages(customFieldMessages);
  const queryClient = useQueryClient();
  const currency = useCurrency();
  const currencyCode = currency.code;
  const priceIncrementMinor = resolvePriceIncrementMinor(currencyCode, currency.priceIncrementMinor);
  // Money values are checked against the store's price increment, as the server does.
  const context = useMemo<CustomFieldCodecContext>(
    () => ({ decimalPlaces: getDecimalPlaces(currencyCode), currencyCode, priceIncrementMinor }),
    [currencyCode, priceIncrementMinor],
  );
  const problemText = useCustomFieldProblemText();
  const { data, isError, refetch } = useQuery(customFieldValuesQueryOptions(ownerType, ownerId));
  // An app's fields read their names in the dashboard's language (its manifest's `translations`).
  const appText = useAppTexts();
  const fields = useMemo(
    () => data?.fields.map((field) => ({ ...field, definition: localizedCustomField(field.definition, appText(field.definition.namespace)) })),
    [data, appText],
  );
  const [serverProblems, setServerProblems] = useState<Record<string, string>>({});
  const [ownSaving, setOwnSaving] = useState(false);
  const [ownError, setOwnError] = useState<string | null>(null);
  const entryOf = (id: string) => fields!.find((field) => field.definition.id === id)!;
  const { draft: drafts, setDraft: setDrafts, base, entry } = useRecordDraft(data ?? null, {
    toDraft: (from): Drafts => draftsOf(from?.fields ?? []),
    latest: () => queryClient.fetchQuery({ ...customFieldValuesQueryOptions(ownerType, ownerId), staleTime: 0 }),
    send: async (_draft, _from, changed) => {
      const values = Object.entries(changed((next) => next) as Drafts)
        .map(([id, draft]) => ({ definitionId: id, value: valueFromDraft(entryOf(id).definition.type, draft, context)?.value ?? null }));
      try {
        queryClient.setQueryData(customFieldValuesQueryOptions(ownerType, ownerId).queryKey, await saveCustomFieldValues(ownerType, ownerId, values));
        setServerProblems({});
      } catch (error) {
        const issues = error instanceof AdminApiResponseError
          ? (error.details as { issues?: Array<{ path?: unknown[]; code?: string; limit?: string | number }> } | undefined)?.issues
          : undefined;
        if (!issues?.length) throw error;
        const found: Record<string, string> = {};
        for (const issue of issues) {
          const id = typeof issue.path?.[1] === "number" ? values[issue.path[1]]?.definitionId : undefined;
          if (!id || !issue.code) continue;
          const index = typeof issue.path?.[3] === "number" ? issue.path[3] : undefined;
          found[id] = problemText(entryOf(id), { issue: { code: issue.code as never, limit: issue.limit, ...(index === undefined ? {} : { index }) } });
        }
        setServerProblems(found);
        throw new SaveNotCompleted(t("cardSaveFailed"), Object.values(found).length ? Object.values(found) : [getServerFnError(error, t("cardSaveFailed"))]).because(error);
      }
    },
    fields: (path) => `custom-field-${path}`,
  });
  const saved = useMemo(() => draftsOf(base?.fields ?? []), [base]);
  const changedIds = (fields ?? [])
    .filter((field) => writable(field) && !sameDraft(drafts[field.definition.id] ?? "", saved[field.definition.id] ?? ""))
    .map((field) => field.definition.id);
  const dirty = canEdit && entry.dirty && changedIds.length > 0;

  const problems = useMemo(() => {
    const found: Record<string, string> = {};
    for (const field of fields ?? []) {
      if (!changedIds.includes(field.definition.id)) continue;
      const problem = checkDraft(field.definition, drafts[field.definition.id] ?? "", context);
      if (problem) found[field.definition.id] = problemText(field, problem);
    }
    return found;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields, drafts, saved, context]);

  const save = () => entry.save().catch((error: unknown) => {
    // Another save of the values was merged already: the fields themselves changed.
    throw isAdminApiConflictError(error) ? new SaveConflict(t("cardConflict")) : error;
  });
  const discard = () => {
    entry.discard();
    setServerProblems({});
    setOwnError(null);
  };

  const inScope = useSaveBar({
    ...entry,
    label: t("cardTitle"),
    dirty,
    save,
    problems: problemsAt(Object.fromEntries(Object.entries(problems).map(([id, message]) => [`custom-field-${id}`, message]))),
    discard,
  });

  if (isError) {
    return (
      <InlineError title={t("loadFailed")} onRetry={() => void refetch()} />
    );
  }
  if (!fields) return <Skeleton className="h-16 w-full" />;
  if (fields.length === 0) {
    return <p className="text-body text-muted-foreground">{t("cardEmpty")}</p>;
  }

  const saveOwn = async () => {
    setOwnSaving(true);
    setOwnError(null);
    try {
      if (Object.keys(problems).length > 0) throw new SaveNotCompleted(t("cardSaveFailed"), Object.values(problems));
      await save();
      toast.success(t("savedToast"));
    } catch (error) {
      setOwnError(error instanceof SaveNotCompleted ? error.message : getServerFnError(error, t("cardSaveFailed")));
    } finally {
      setOwnSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {fields.map((field) => {
        const { definition } = field;
        const id = `custom-field-${definition.id}`;
        const editable = canEdit && writable(field);
        const typeLabel = t(`type.${customFieldItemType(definition.type)}` as CustomFieldMessageKey);
        const label = <>
          {definition.name}
          <span className="sr-only"> ({isCustomFieldListType(definition.type) ? t("listOf", { type: typeLabel }) : typeLabel})</span>
        </>;
        if (!editable) return (
          <SavedCustomFieldValue
            key={definition.id}
            field={field}
            label={label}
            help={definition.namespace !== "custom"
              ? <AppOwnerText namespace={definition.namespace} managedLabel={(name) => t("managedBy", { namespace: name })} />
              : definition.description}
          />
        );
        const problem = serverProblems[definition.id] ?? problems[definition.id];
        const note = problem
          ?? definition.description
          ?? (customFieldItemType(definition.type) === "json" ? t("jsonHelp", { example: "{\"size\": \"M\"}" }) : null)
          ?? (customFieldItemType(definition.type) === "date_time" ? t("dateTimeHelp") : null);
        return (
          <Field
            key={definition.id}
            id={id}
            noteId={`${id}-note`}
            label={label}
            help={problem ? undefined : note}
            error={problem}
          >
            <CustomFieldInput
              id={id}
              type={definition.type}
              validations={definition.validations}
              draft={drafts[definition.id] ?? (isCustomFieldListType(definition.type) ? [] : "")}
              onChange={(draft) => {
                setDrafts((current) => ({ ...current, [definition.id]: draft }));
                setServerProblems((current) => {
                  if (!(definition.id in current)) return current;
                  const { [definition.id]: _cleared, ...rest } = current;
                  return rest;
                });
              }}
              invalid={Boolean(problem)}
              describedBy={note ? `${id}-note` : undefined}
              label={definition.name}
            />
          </Field>
        );
      })}
      {!inScope && dirty ? (
        <div className="space-y-2 border-t pt-4">
          {ownError ? <p role="alert" className="text-body text-destructive">{ownError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={ownSaving} onClick={discard}>{t("discard")}</Button>
            <Button type="button" loading={ownSaving} onClick={() => void saveOwn()}>{t("saveCard")}</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The Custom data card for an editor's side column: one row where no field is defined. */
export function CustomFieldsCard({ ownerType, ownerId, canEdit }: EditorProps) {
  const t = useMessages(customFieldMessages);
  const canManage = usePermissions().hasPermission(PERMISSIONS.SETTINGS_GENERAL_VIEW);
  // Until the fields are read the row stands alone: most stores have none.
  const { data, isError, refetch } = useQuery(customFieldValuesQueryOptions(ownerType, ownerId));
  return (
    <CardRow
      title={t("cardTitle")}
      note={data && data.fields.length === 0 ? t("cardEmpty") : undefined}
      action={canManage ? (
        <Button asChild variant="link" size="sm">
          <Link to="/admin/settings/custom-data">{t("manageFields")}</Link>
        </Button>
      ) : undefined}
    >
      {data?.fields.length
        ? <CustomFieldsEditor key={ownerId} ownerType={ownerType} ownerId={ownerId} canEdit={canEdit} />
        : isError && !data ? <InlineError title={t("loadFailed")} onRetry={() => void refetch()} /> : null}
    </CardRow>
  );
}

/**
 * The Custom data of one saved SKU in a dialog with its own Save, for the
 * product editor's variant rows (whose detail panel unmounts when it closes).
 */
export function VariantCustomFieldsDialog({ variantId, sku, canEdit, open, onOpenChange }: {
  variantId: string | null;
  sku: string;
  canEdit: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(customFieldMessages);
  const bar = useMessages(saveBarMessages);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const close = (state: SaveScopeState) => {
    state.discardAll();
    setConfirmDiscard(false);
    onOpenChange(false);
  };
  const requestClose = (state: SaveScopeState) => {
    if (state.busy) return;
    if (state.dirty) setConfirmDiscard(true);
    else close(state);
  };
  return (
    <SaveScope
      savedMessage={t("savedToast")}
      render={(state) => (
        <>
          <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose(state))}>
            <DialogContent className="sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>{t("variantTitle", { sku })}</DialogTitle>
                <DialogDescription className="sr-only">{t("description")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <SaveErrorBanner />
                {variantId ? <CustomFieldsEditor key={variantId} ownerType="variant" ownerId={variantId} canEdit={canEdit} /> : null}
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={state.busy} onClick={() => requestClose(state)}>{t("cancel")}</Button>
                {canEdit ? <Button
                  type="button"
                  loading={state.busy}
                  disabled={!state.dirty}
                  onClick={() => void (async () => {
                    if (await state.saveAll()) onOpenChange(false);
                  })()}
                >
                  {t("save")}
                </Button> : null}
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <ConfirmDialog
            open={confirmDiscard && state.dirty}
            onOpenChange={setConfirmDiscard}
            title={bar("discardTitle")}
            description={bar("discardDescription")}
            cancelLabel={bar("continueEditing")}
            confirmLabel={bar("discardChanges")}
            onConfirm={() => close(state)}
          />
        </>
      )}
    >
      {null}
    </SaveScope>
  );
}
