import { useId, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { NumberTextInput } from "~/components/ui/number-input";
import { Label } from "~/components/ui/label";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { Skeleton } from "~/components/ui/skeleton";
import { Switch } from "~/components/ui/switch";
import { useMessages } from "~/i18n";
import { reviewsMessages } from "~/i18n/reviews";
import { getServerFnError } from "~/lib/api-helpers";
import { reviewSettingsQueryOptions } from "~/lib/api-query-options/reviews";
import {
  isConflict,
  settingsBody,
  settingsForm,
  useSaveReviewSettings,
  type ReviewSettingsError,
  type ReviewSettingsForm,
} from "./reviews-api";
import { Field } from "~/components/ui/field";
import { TagField } from "~/components/ui/tag-field";
import { PHRASE_SEPARATOR } from "~/components/ui/tag-values";
import { REVIEW_LIMITS } from "@scalius/shared/reviews";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { useRecordDialog } from "~/hooks/use-record-dialog";

/** Under the skeleton while the settings load. */
const LOADING: ReviewSettingsForm = { enabled: false, moderation: "auto", requestsEnabled: false, requestDelayDays: "", blockWords: [] };

/** The body of settings the dialog has checked. */
function settingsFields(form: ReviewSettingsForm) {
  const result = settingsBody(form, 0);
  return result.ok ? result.body : {};
}

/**
 * The Reviews page's header "Settings" dialog (Judge.me's settings, in one
 * place): on or off, moderation mode, review requests and blocked words.
 * A newer saved version (a refetch, a conflict) is merged under the edits,
 * and closing with unsaved edits asks first.
 */
export function ReviewSettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useMessages(reviewsMessages);
  const settings = useQuery({ ...reviewSettingsQueryOptions(), enabled: open });
  const queryClient = useQueryClient();
  const [invalid, setInvalid] = useState<ReviewSettingsError | null>(null);
  const save = useSaveReviewSettings();
  // One document for the store: every opening starts from it as saved.
  const record = useMemo(() => (settings.data ? { id: "reviews", ...settings.data } : null), [settings.data]);
  const form = useRecordDialog(record, {
    open,
    onOpenChange,
    toDraft: (from) => (from ? settingsForm(from) : LOADING),
    revisionOf: (from) => from.revision,
    latest: async () => ({ id: "reviews", ...await queryClient.fetchQuery({ ...reviewSettingsQueryOptions(), staleTime: 0 }) }),
    send: (_draft, from, changed) => save.mutateAsync({ ...changed(settingsFields), expectedRevision: from!.revision }),
    onSaved: () => toast.success(t("settingsSaved")),
  });
  const { busy, error } = form;
  const { requestClose, discardDialog } = useDirtyDialogClose(form);
  const draft = record && form.draft;
  const set = <K extends keyof ReviewSettingsForm>(key: K, value: ReviewSettingsForm[K]) => {
    setInvalid(null);
    form.setDraft((current) => ({ ...current, [key]: value }));
  };
  const submit = () => {
    const result = settingsBody(form.draft, 0);
    setInvalid(result.ok ? null : result.error);
    if (result.ok) form.submit();
  };
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("settingsTitle")}</DialogTitle>
          </DialogHeader>
          {error ? (
            <Alert variant="warning">
              <AlertDescription>{isConflict(error) ? t("settingsConflict") : getServerFnError(error, t("saveFailed"))}</AlertDescription>
            </Alert>
          ) : null}
          {draft ? (
            <SettingsForm
              form={draft}
              set={set}
              invalid={invalid}
              saving={busy}
              onSubmit={submit}
              onCancel={requestClose}
            />
          ) : settings.isError ? (
            <div className="flex flex-col items-start gap-2">
              <p className="text-body text-destructive">{t("settingsLoadFailed")}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void settings.refetch()}>{t("retry")}</Button>
            </div>
          ) : (
            <div aria-busy className="flex flex-col gap-4">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...discardDialog} />
    </>
  );
}

function SettingsForm({
  form,
  set,
  invalid,
  saving,
  onSubmit,
  onCancel,
}: {
  form: ReviewSettingsForm;
  set: <K extends keyof ReviewSettingsForm>(key: K, value: ReviewSettingsForm[K]) => void;
  invalid: ReviewSettingsError | null;
  saving: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const t = useMessages(reviewsMessages);
  const formId = useId();
  const ids = { enabled: `${formId}-enabled`, requests: `${formId}-requests`, delay: `${formId}-delay`, words: `${formId}-words` };

  return (
    <>
      <form method="post"
        id={formId}
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving) onSubmit();
        }}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Label htmlFor={ids.enabled}>{t("enabled")}</Label>
            <p className="text-body text-muted-foreground">{t("enabledHelp")}</p>
          </div>
          <Switch id={ids.enabled} disabled={saving} checked={form.enabled} onCheckedChange={(checked) => set("enabled", checked)} />
        </div>

        <fieldset className="flex flex-col gap-2 border-t pt-4">
          <legend className="text-heading-sm">{t("moderation")}</legend>
          <RadioGroup disabled={saving} value={form.moderation} onValueChange={(value) => set("moderation", value === "hold" ? "hold" : "auto")}>
            {(["auto", "hold"] as const).map((mode) => (
              <div key={mode} className="flex items-start gap-2">
                <span className="flex h-lh items-center">
                  <RadioGroupItem id={`${formId}-${mode}`} value={mode} aria-describedby={`${formId}-${mode}-help`} />
                </span>
                <div className="flex min-w-0 flex-col gap-1">
                  <Label htmlFor={`${formId}-${mode}`}>{t(`moderation.${mode}`)}</Label>
                  <p id={`${formId}-${mode}-help`} className="text-body text-muted-foreground">{t(`moderation.${mode}Help`)}</p>
                </div>
              </div>
            ))}
          </RadioGroup>
          <p className="text-body text-muted-foreground">{t("ratingNeverChecked")}</p>
        </fieldset>

        <fieldset className="flex flex-col gap-3 border-t pt-4">
          <legend className="text-heading-sm">{t("requests")}</legend>
          <div className="flex items-start justify-between gap-4">
            <Label htmlFor={ids.requests}>{t("requestsEnabled")}</Label>
            <Switch id={ids.requests} disabled={saving} checked={form.requestsEnabled} onCheckedChange={(checked) => set("requestsEnabled", checked)} />
          </div>
          <Field id={ids.delay} label={t("requestDelay")}>
            <NumberTextInput
              id={ids.delay}
              integer
              value={form.requestDelayDays}
              disabled={saving || !form.requestsEnabled}
              aria-invalid={invalid === "delayInvalid" || undefined}
              aria-describedby={`${ids.delay}-help`}
              onValueChange={(days) => set("requestDelayDays", days)}
              className="w-24"
            />
            <p id={`${ids.delay}-help`} className={invalid === "delayInvalid" ? "text-body text-destructive" : "text-body text-muted-foreground"}>
              {invalid === "delayInvalid" ? t("delayInvalid") : t("requestDelayHelp")}
            </p>
          </Field>
          <p className="text-body text-muted-foreground">
            {t("requestChannels")}{" "}
            <Link to="/admin/settings/notifications" search={{ part: "customers" }} className="text-link hover:underline">{t("notificationsLink")}</Link>
          </p>
        </fieldset>

        <div className="border-t pt-4">
          <Field id={ids.words} label={t("blockWords")} help={t("blockWordsHelp")}>
            <TagField
              label={t("blockWords")}
              placeholder={t("blockWordPlaceholder")}
              disabled={saving}
              value={form.blockWords}
              max={REVIEW_LIMITS.blockWords}
              rules={{
                separator: PHRASE_SEPARATOR,
                read: (entry) => {
                  const word = entry.replace(/\s+/g, " ");
                  return Array.from(word).length <= REVIEW_LIMITS.blockWordLength ? { value: word } : { problem: t("blockWordTooLong") };
                },
              }}
              onChange={(blockWords) => set("blockWords", blockWords)}
            />
          </Field>
        </div>
      </form>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" form={formId} loading={saving}>{t("save")}</Button>
      </DialogFooter>
    </>
  );
}
