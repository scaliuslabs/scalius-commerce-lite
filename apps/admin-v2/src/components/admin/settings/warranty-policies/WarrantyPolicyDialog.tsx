// Add or edit one warranty policy. An edit that changes any buyer-facing field
// makes the next revision (the API does it in one batch, guarded by the
// version this dialog opened with); orders keep the revision they bought.
import { useEffect, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  WARRANTY_DURATION_KINDS,
  WARRANTY_LIMITS,
  isWarrantyDurationValue,
  isWarrantyReplacementDays,
  type WarrantyDurationKind,
  type WarrantyProvider,
} from "@scalius/shared/warranty";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { useRecordDialog } from "~/hooks/use-record-dialog";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { NumberInput } from "~/components/ui/number-input";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { warrantyMessages, type WarrantyMessageKey } from "~/i18n/warranty";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import { useSaveWarrantyPolicy, warrantyPoliciesQueryOptions, type WarrantyPolicy, type WarrantyPolicyBody } from "../../warranty/warranty-api";
import { warrantySummary } from "../../warranty/warranty-format";
import { Field } from "~/components/ui/field";
import { formMessages } from "~/i18n/forms";

interface Draft {
  name: string;
  provider: WarrantyProvider;
  /** Kept while Lifetime is chosen, so switching back restores it; sent as null for Lifetime. */
  durationValue: number | null;
  durationUnit: WarrantyDurationKind;
  replacementDays: number | null;
  terms: string;
}

type Errors = Partial<Record<"name" | "durationValue" | "replacementDays" | "terms", WarrantyMessageKey>>;

const EMPTY: Draft = { name: "", provider: "brand", durationValue: 1, durationUnit: "years", replacementDays: null, terms: "" };

export function draftOf(policy: WarrantyPolicy | null): Draft {
  if (!policy) return EMPTY;
  return {
    name: policy.name,
    provider: policy.provider,
    durationValue: policy.durationUnit === "lifetime" ? null : policy.durationValue,
    durationUnit: policy.durationUnit,
    replacementDays: policy.replacementDays,
    terms: policy.terms ?? "",
  };
}

const codePoints = (value: string) => [...value].length;

/** The request body, or the first problems to show at their fields. */
export function policyBody(draft: Draft): { body: WarrantyPolicyBody } | { errors: Errors } {
  const errors: Errors = {};
  const name = draft.name.trim();
  if (!name) errors.name = "nameRequired";
  else if (codePoints(name) > WARRANTY_LIMITS.nameLength) errors.name = "nameTooLong";
  if (draft.durationUnit !== "lifetime" && !isWarrantyDurationValue(draft.durationValue)) errors.durationValue = "durationInvalid";
  if (draft.replacementDays !== null && !isWarrantyReplacementDays(draft.replacementDays)) errors.replacementDays = "replacementInvalid";
  if (codePoints(draft.terms.trim()) > WARRANTY_LIMITS.termsLength) errors.terms = "termsTooLong";
  return Object.keys(errors).length > 0 ? { errors } : { body: policyFields(draft) };
}

const policyFields = (draft: Draft): WarrantyPolicyBody => ({
  name: draft.name.trim(),
  provider: draft.provider,
  durationValue: draft.durationUnit === "lifetime" ? null : draft.durationValue!,
  durationUnit: draft.durationUnit,
  replacementDays: draft.replacementDays,
  terms: draft.terms.trim() || null,
});

export function WarrantyPolicyDialog({ policy, open, onOpenChange }: {
  /** null adds a policy. */
  policy: WarrantyPolicy | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(warrantyMessages);
  const forms = useMessages(formMessages);
  const [errors, setErrors] = useState<Errors>({});
  const queryClient = useQueryClient();
  const save = useSaveWarrantyPolicy();
  const form = useRecordDialog(policy, {
    open,
    onOpenChange,
    toDraft: draftOf,
    revisionOf: (from) => from.version,
    latest: async () => (await queryClient.fetchQuery({ ...warrantyPoliciesQueryOptions(true), staleTime: 0 })).find(({ id }) => id === policy!.id),
    // The API takes a policy whole, under its version.
    send: (draft, from) => save.mutateAsync({ id: from?.id ?? null, version: from?.version ?? null, body: policyFields(draft) }),
    coupled: { duration: ["durationValue", "durationUnit"] },
    fields: (path) => `warranty-policy-${path}`,
    onSaved: () => toast.success(t(policy ? "saved" : "created")),
  });
  const { draft, setDraft, busy, error: saveError } = form;
  const { requestClose, discardDialog } = useDirtyDialogClose(form);

  useEffect(() => { if (open) setErrors({}); }, [open]);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    if (key in errors) setErrors((current) => ({ ...current, [key]: undefined }));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = policyBody(draft);
    if (!("errors" in result)) return form.submit();
    setErrors(result.errors);
    const first = (["name", "durationValue", "replacementDays", "terms"] as const).find((field) => result.errors[field]);
    if (first) document.getElementById(`warranty-policy-${first}`)?.focus();
  };

  const serverError = saveError
    ? isAdminApiConflictError(saveError) ? t("conflict") : getServerFnError(saveError, t("saveFailed"))
    : null;
  const lifetime = draft.durationUnit === "lifetime";
  const preview = lifetime || isWarrantyDurationValue(draft.durationValue)
    ? warrantySummary(t, { ...draft, durationValue: lifetime ? null : draft.durationValue })
    : null;

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <DialogContent className="sm:max-w-160">
          <DialogHeader>
            <DialogTitle>{t(policy ? "editTitle" : "addTitle")}</DialogTitle>
            {policy ? <DialogDescription>{t("editHelp")}</DialogDescription> : null}
          </DialogHeader>
          <form id="warranty-policy-form" method="post" noValidate className="space-y-4" onSubmit={submit}>
            {serverError ? <Alert variant="destructive"><AlertDescription>{serverError}</AlertDescription></Alert> : null}
            <Field id="warranty-policy-name" label={t("name")} help={t("nameHelp")} error={errors.name ? t(errors.name) : undefined}>
              <Input
                id="warranty-policy-name"
                value={draft.name}
                maxLength={WARRANTY_LIMITS.nameLength * 2}
                onChange={(event) => set("name", event.target.value)}
              />
            </Field>
            <fieldset className="space-y-2">
              <legend className="text-body font-medium">{t("provider")}</legend>
              <RadioGroup value={draft.provider} onValueChange={(value) => set("provider", value as WarrantyProvider)}>
                {(["brand", "store"] as const).map((provider) => (
                  <div key={provider} className="flex items-center gap-2">
                    <RadioGroupItem id={`warranty-policy-provider-${provider}`} value={provider} />
                    <Label htmlFor={`warranty-policy-provider-${provider}`}>{t(`provider.${provider}`)}</Label>
                  </div>
                ))}
              </RadioGroup>
            </fieldset>
            <Field
              id={lifetime ? "warranty-policy-durationUnit" : "warranty-policy-durationValue"}
              label={t("duration")}
              help={lifetime ? t("lifetimeHelp") : undefined}
              error={errors.durationValue ? t(errors.durationValue) : undefined}
            >
              <div className="flex gap-2">
                {lifetime ? null : (
                  <NumberInput
                    id="warranty-policy-durationValue"
                    integer
                    className="w-24"
                    value={draft.durationValue}
                    onValueChange={(value) => set("durationValue", value)}
                  />
                )}
                <SearchableSelect
                  id="warranty-policy-durationUnit"
                  ariaLabel={t("duration")}
                  triggerClassName="w-36"
                  value={draft.durationUnit}
                  onValueChange={(value) => set("durationUnit", value as WarrantyDurationKind)}
                  options={WARRANTY_DURATION_KINDS.map((unit) => ({ value: unit, label: t(`unit.${unit}`) }))}
                />
              </div>
            </Field>
            <Field id="warranty-policy-replacementDays" label={t("replacement")} help={t("replacementHelp")} error={errors.replacementDays ? t(errors.replacementDays) : undefined}>
              <NumberInput
                id="warranty-policy-replacementDays"
                integer
                className="w-32"
                suffix={forms("daysUnit")}
                value={draft.replacementDays}
                onValueChange={(value) => set("replacementDays", value)}
              />
            </Field>
            <Field id="warranty-policy-terms" label={t("terms")} help={t("termsHelp")} error={errors.terms ? t(errors.terms) : undefined}>
              <Textarea
                id="warranty-policy-terms"
                rows={5}
                value={draft.terms}
                onChange={(event) => set("terms", event.target.value)}
              />
            </Field>
            {preview ? <p className="rounded-lg bg-muted px-3 py-2 text-body">{preview}</p> : null}
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>{t("cancel")}</Button>
            <Button type="submit" form="warranty-policy-form" loading={busy}>{t(policy ? "save" : "create")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...discardDialog} />
    </>
  );
}
