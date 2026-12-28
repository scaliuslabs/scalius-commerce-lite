import { isEmailAddress } from "@scalius/shared/text-scan";
import { PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useRecordDialog } from "~/hooks/use-record-dialog";
import { toast } from "~/lib/toast";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { resourceMessages } from "~/i18n/resource";
import { supplierQueryOptions, useSaveSupplier, type Supplier, type SupplierBody } from "~/lib/api-query-options/purchasing";
import { PurchasingProblemBanner, readPurchasingProblem } from "./purchasing-problem";
import { Field, FieldRow } from "~/components/ui/field";

interface SupplierFields {
  name: string;
  contactName: string;
  phone: string;
  email: string;
  notes: string;
}

export function fieldsOf(supplier: Supplier | null): SupplierFields {
  return {
    name: supplier?.name ?? "",
    contactName: supplier?.contactName ?? "",
    phone: supplier?.phone ?? "",
    email: supplier?.email ?? "",
    notes: supplier?.notes ?? "",
  };
}

const FIELD_IDS: Record<keyof SupplierFields, string> = {
  name: "supplier-name", contactName: "supplier-contact", phone: "supplier-phone", email: "supplier-email", notes: "supplier-notes",
};

function supplierBody(fields: SupplierFields): SupplierBody {
  const blank = (value: string) => value.trim() || null;
  return {
    name: fields.name.trim(),
    contactName: blank(fields.contactName),
    phone: blank(fields.phone),
    email: blank(fields.email),
    notes: blank(fields.notes),
  };
}

/**
 * Add or edit a supplier. Always mounted; the parent re-keys it per opening
 * so each opening starts from the supplier as it is.
 */
export function SupplierDialog({
  supplier,
  open,
  onOpenChange,
  onSaved,
  initialName = "",
}: {
  /** The supplier being edited; null adds one. */
  supplier: Supplier | null;
  /** A new supplier's name typed into a search that found nobody. */
  initialName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (supplier: Supplier) => void;
}) {
  const t = useMessages(purchasingMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const command = useSaveSupplier();
  const form = useRecordDialog(supplier, {
    open,
    onOpenChange,
    toDraft: (from) => ({ ...fieldsOf(from), ...(from ? {} : { name: initialName }) }),
    revisionOf: (from) => from.revision,
    latest: () => queryClient.fetchQuery({ ...supplierQueryOptions(supplier!.id), staleTime: 0 }),
    send: async (fields, from, changed) => {
      const saved = await command.mutateAsync(from
        ? { id: from.id, revision: from.revision, body: changed(supplierBody) }
        : { id: null, body: supplierBody(fields) });
      onSaved?.(saved);
    },
    fields: (path) => FIELD_IDS[path as keyof SupplierFields],
    onSaved: () => toast.success(t(supplier ? "supplierSaved" : "supplierAdded")),
  });
  const { draft: fields, dirty, busy, requestClose } = form;
  const [touched, setTouched] = useState(false);
  const set = (key: keyof SupplierFields) => (value: string) => form.setDraft((current) => ({ ...current, [key]: value }));

  const key = open && supplier ? presenceKey("supplier", supplier.id) : null;

  const errors = {
    name: touched && !fields.name.trim() ? t("nameRequired") : null,
    email: touched && fields.email.trim() && !isEmailAddress(fields.email.trim()) ? t("emailInvalid") : null,
  };

  const submit = () => {
    setTouched(true);
    if (!fields.name.trim() || (fields.email.trim() && !isEmailAddress(fields.email.trim()))) return;
    form.submit();
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
      <DialogContent data-presence-root={key ?? undefined}>
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2"><DialogTitle className="min-w-0 flex-1">{t(supplier ? "editSupplier" : "addSupplier")}</DialogTitle><PresenceSlot presenceKey={key} revision={supplier?.revision} dirty={dirty} /></div>
          {supplier ? <DialogDescription>{supplier.name}</DialogDescription> : null}
        </DialogHeader>
        <form
          id="supplier-form"
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <PurchasingProblemBanner problem={form.error ? readPurchasingProblem(form.error) : null} staleText={t("supplierChanged")} failedText={t("supplierSaveFailed")} />
          <Field id="supplier-name" label={t("supplierName")} error={errors.name}>
            <Input
              id="supplier-name"
              maxLength={120}
              autoComplete="organization"
              value={fields.name}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? "supplier-name-error" : undefined}
              onChange={(event) => set("name")(event.target.value)}
            />
          </Field>
          <FieldRow>
            <Field id="supplier-contact" label={t("contactName")}>
              <Input
                id="supplier-contact"
                maxLength={120}
                autoComplete="off"
                value={fields.contactName}
                onChange={(event) => set("contactName")(event.target.value)}
              />
            </Field>
            <Field id="supplier-phone" label={t("phone")}>
              <Input
                id="supplier-phone"
                type="tel"
                inputMode="tel"
                maxLength={32}
                autoComplete="off"
                value={fields.phone}
                onChange={(event) => set("phone")(event.target.value)}
              />
            </Field>
          </FieldRow>
          <Field id="supplier-email" label={t("email")} error={errors.email}>
            <Input
              id="supplier-email"
              type="email"
              maxLength={254}
              autoComplete="off"
              value={fields.email}
              aria-invalid={errors.email ? true : undefined}
              aria-describedby={errors.email ? "supplier-email-error" : undefined}
              onChange={(event) => set("email")(event.target.value)}
            />
          </Field>
          <Field id="supplier-notes" label={t("notes")}>
            <Textarea
              id="supplier-notes"
              maxLength={2000}
              rows={3}
              value={fields.notes}
              onChange={(event) => set("notes")(event.target.value)}
            />
          </Field>
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>{r("cancel")}</Button>
          <Button type="submit" form="supplier-form" loading={busy}>{supplier ? r("save") : t("addSupplier")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ConfirmDialog {...form.discardDialog} />
    </>
  );
}
