// Add or edit one inventory location. An edit is guarded by the version the
// dialog opened with; a stale save says so instead of overwriting.
import { seededName, savedSeededName } from "~/lib/seeded-names";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { addressCountriesQueryOptions } from "~/lib/api-query-options/address-rules";
import { countryName } from "~/lib/country-name";
import { getStoreRegion } from "~/lib/store-time-zone";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { useRecordDialog } from "~/hooks/use-record-dialog";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { settingsLocationsMessages, type SettingsLocationsMessageKey } from "~/i18n/settings-locations";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import {
  inventoryLocationsQueryOptions,
  useSaveInventoryLocation,
  type InventoryLocation,
  type InventoryLocationBody,
} from "~/lib/api-query-options/inventory-locations";
import { Field } from "~/components/ui/field";

const KINDS = ["warehouse", "store", "other"] as const;
type Kind = (typeof KINDS)[number];
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

interface Draft {
  name: string;
  code: string;
  kind: Kind;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postalCode: string;
  /**
   * Where the location is: authoritative (an order without an address is
   * taxed in the default location's country). A saved location shows its own,
   * including one the server inferred from the store; a new one starts at the
   * store's country.
   */
  countryCode: string;
  phone: string;
}

type Errors = Partial<Record<"name" | "code" | "countryCode", SettingsLocationsMessageKey>>;
const CHECKED_FIELDS = ["name", "code", "countryCode"] as const;

export function draftOf(location: InventoryLocation | null, storeCountry = getStoreRegion()): Draft {
  return {
    name: location ? seededName(location) : "",
    code: location?.code ?? "",
    kind: location?.kind ?? "warehouse",
    addressLine1: location?.addressLine1 ?? "",
    addressLine2: location?.addressLine2 ?? "",
    city: location?.city ?? "",
    postalCode: location?.postalCode ?? "",
    countryCode: location?.countryCode ?? storeCountry,
    phone: location?.phone ?? "",
  };
}

/** The request body, or the problems to show at their fields. */
export function locationBody(draft: Draft): { body: InventoryLocationBody } | { errors: Errors } {
  const errors: Errors = {};
  const code = draft.code.trim();
  if (!draft.name.trim()) errors.name = "nameRequired";
  if (!code) errors.code = "codeRequired";
  else if (!CODE_PATTERN.test(code) || code.length > 24) errors.code = "codeInvalid";
  if (!/^[A-Z]{2}$/.test(draft.countryCode)) errors.countryCode = "countryRequired";
  return Object.keys(errors).length > 0 ? { errors } : { body: locationFields(draft) };
}

function locationFields(draft: Draft): InventoryLocationBody {
  const optional = (value: string) => value.trim() || null;
  return {
    name: draft.name.trim(),
    code: draft.code.trim(),
    kind: draft.kind,
    addressLine1: optional(draft.addressLine1),
    addressLine2: optional(draft.addressLine2),
    city: optional(draft.city),
    postalCode: optional(draft.postalCode),
    countryCode: draft.countryCode,
    phone: optional(draft.phone),
  };
}

export function LocationDialog({ location, open, onOpenChange }: {
  /** null adds a location. */
  location: InventoryLocation | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(settingsLocationsMessages);
  const [errors, setErrors] = useState<Errors>({});
  const queryClient = useQueryClient();
  const save = useSaveInventoryLocation();
  const form = useRecordDialog(location, {
    open,
    onOpenChange,
    toDraft: draftOf,
    revisionOf: (from) => from.version,
    latest: async () => (await queryClient.fetchQuery({ ...inventoryLocationsQueryOptions(true), staleTime: 0 }))
      .find(({ id }) => id === location!.id),
    send: (draft, from, changed) => {
      const body = locationFields(draft);
      // The API always takes the name and code; a seeded name shown in this language, untouched, stays stored as it was.
      return save.mutateAsync(from
        ? { id: from.id, version: from.version, body: { ...changed(locationFields), name: savedSeededName(from, body.name), code: body.code } }
        : { id: null, body });
    },
    fields: (path) => `inventory-location-${path}`,
    onSaved: () => toast.success(t(location ? "saved" : "created")),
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
    const result = locationBody(draft);
    if (!("errors" in result)) return form.submit();
    setErrors(result.errors);
    const first = CHECKED_FIELDS.find((field) => result.errors[field]);
    if (first) document.getElementById(`inventory-location-${first}`)?.focus();
  };

  // A 409 is either a code another location uses (shown at the field) or a stale version.
  const conflict = isAdminApiConflictError(saveError);
  const codeTaken = conflict && saveError instanceof Error && /code/i.test(saveError.message);
  const serverError = saveError && !codeTaken
    ? conflict ? t("conflict") : getServerFnError(saveError, t("saveFailed"))
    : null;
  const countries = useQuery(addressCountriesQueryOptions());
  // Every country an address can be in, plus the saved one while the list loads.
  const countryOptions = useMemo(
    () => [...new Set([...(countries.data ?? []), ...(draft.countryCode ? [draft.countryCode] : [])])]
      .map((code) => ({ value: code, label: countryName(code), keywords: [code] }))
      .sort((left, right) => left.label.localeCompare(right.label)),
    [countries.data, draft.countryCode],
  );
  const text = (field: Exclude<keyof Draft, "kind" | "countryCode">, label: SettingsLocationsMessageKey, options: { help?: string; maxLength: number; type?: string }) => {
    const error = field === "name"
      ? errors.name
      : field === "code" ? errors.code ?? (codeTaken && draft.code.trim() ? "codeTaken" : undefined) : undefined;
    const id = `inventory-location-${field}`;
    return (
      <Field id={id} label={t(label)}>
        <Input
          id={id}
          type={options.type ?? "text"}
          value={draft[field]}
          maxLength={options.maxLength}
          aria-invalid={error ? true : undefined}
          aria-describedby={error || options.help ? `${id}-note` : undefined}
          onChange={(event) => set(field, event.target.value)}
        />
        {error ? (
          <p id={`${id}-note`} className="text-body text-destructive">{t(error)}</p>
        ) : options.help ? (
          <p id={`${id}-note`} className="text-body text-muted-foreground">{options.help}</p>
        ) : null}
      </Field>
    );
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <DialogContent className="sm:max-w-160">
          <DialogHeader>
            <DialogTitle>{t(location ? "editTitle" : "addTitle")}</DialogTitle>
          </DialogHeader>
          <form id="inventory-location-form" method="post" noValidate className="space-y-4" onSubmit={submit}>
            {serverError ? <Alert variant="destructive"><AlertDescription>{serverError}</AlertDescription></Alert> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              {text("name", "name", { maxLength: 80 })}
              {text("code", "code", { maxLength: 24, help: t("codeHelp") })}
            </div>
            <Field id="inventory-location-kind" label={t("kind")}>
              <SearchableSelect
                id="inventory-location-kind"
                triggerClassName="w-full"
                value={draft.kind}
                onValueChange={(value) => {
                  if (KINDS.includes(value as Kind)) set("kind", value as Kind);
                }}
                options={KINDS.map((kind) => ({ value: kind, label: t(`kind.${kind}`) }))}
              />
            </Field>
            <Field
              id="inventory-location-countryCode"
              label={t("country")}
              help={t("countryHelp")}
              error={errors.countryCode ? t(errors.countryCode) : undefined}
            >
              <SearchableSelect
                id="inventory-location-countryCode"
                triggerClassName="w-full"
                value={draft.countryCode}
                onValueChange={(value) => set("countryCode", value)}
                options={countryOptions}
                placeholder={t("chooseCountry")}
                searchPlaceholder={t("searchCountry")}
                emptyMessage={t("noCountry")}
              />
            </Field>
            {text("addressLine1", "addressLine1", { maxLength: 200 })}
            {text("addressLine2", "addressLine2", { maxLength: 200 })}
            <div className="grid gap-4 sm:grid-cols-2">
              {text("city", "city", { maxLength: 80 })}
              {text("postalCode", "postalCode", { maxLength: 20 })}
            </div>
            {text("phone", "phone", { maxLength: 32, type: "tel" })}
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>{t("cancel")}</Button>
            <Button type="submit" form="inventory-location-form" loading={busy}>{t(location ? "save" : "create")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...discardDialog} />
    </>
  );
}
