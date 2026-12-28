import { useState } from "react";
import { PresenceSlot, announceSave, presenceKey } from "~/lib/realtime/store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { toast } from "~/lib/toast";
import { getApiV1AdminAttributes, patchApiV1AdminResourcesAttributesById, postApiV1AdminResourcesAttributes } from "@scalius/api-client/sdk";
import { Button } from "~/components/ui/button";
import { Badge } from "~/components/ui/badge";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Switch } from "~/components/ui/switch";
import { SearchableSelect } from "~/components/ui/searchable-select";
import {
  ATTRIBUTE_FACET_DISPLAYS,
  ATTRIBUTE_UNIT_MAX_LENGTH,
  ATTRIBUTE_VALUE_TYPES,
  defaultAttributeFacetDisplay,
  isAttributeFacetDisplayAllowed,
  type AttributeFacetDisplay,
  type AttributeValueType,
} from "@scalius/shared/attribute-types";
import { ConvertTypeDialog } from "./ConvertTypeDialog";
import { useAutoHandle } from "~/lib/handle-spelling";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { apiData } from "~/lib/api";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { queryKeys } from "~/lib/query-keys";
import { attributeGroupsQueryOptions, type AttributeDto } from "~/lib/api-query-options/attributes";
import { useMessages } from "~/i18n";
import { catalogMessages } from "~/i18n/catalog";
import { attributeTypeMessages } from "~/i18n/attribute-types";
import { Field, FieldRow } from "~/components/ui/field";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { hasChanges } from "~/lib/form-values";
import { SaveConflict } from "~/components/admin/shared/save-errors";

const HANDLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** While typing a handle: lowercase, spaces become dashes, nothing else outside a-z, 0-9 and "-". */
const typedHandle = (text: string) => text.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");

/** Each field's control, which names it when two saves meet. */
const CONTROLS: Readonly<Record<string, string>> = {
  name: "attribute-name", slug: "attribute-handle", filterable: "attribute-filterable", groupId: "attribute-group", unit: "attribute-unit",
  facetDisplay: "attribute-display", keySpec: "attribute-key-spec", highlight: "attribute-highlight", options: "attribute-value",
};

interface AttributeDialogProps {
  open: boolean;
  /** Attribute to edit; omit to create one. */
  attribute?: AttributeDto;
  onOpenChange: (open: boolean) => void;
}

/**
 * Create or edit an attribute: name, handle, filter switch and preset values.
 * Fields are checked when the merchant leaves them or presses Save, never while typing.
 */
export function AttributeDialog({ open, attribute, onOpenChange }: AttributeDialogProps) {
  const onClose = () => onOpenChange(false);
  const t = useMessages(catalogMessages);
  const a = useMessages(attributeTypeMessages);
  const queryClient = useQueryClient();
  const key = open && attribute ? presenceKey("attribute", attribute.id) : null;
  const { data: groupData } = useQuery({ ...attributeGroupsQueryOptions(), enabled: open });
  // The attribute as last read: the type is changed and saved by its own dialog.
  const [record, setRecord] = useState(attribute ?? null);
  const latest = async () => (await apiData(getApiV1AdminAttributes({ query: { ids: attribute!.id, limit: 1 } }))).attributes[0];
  const { draft, setDraft, entry } = useRecordDraft(record, {
    toDraft: (from) => ({
      name: from?.name ?? "",
      slug: from?.slug ?? "",
      filterable: from?.filterable ?? true,
      valueType: from?.valueType ?? "text",
      groupId: from?.groupId ?? null,
      unit: from?.unit ?? "",
      facetDisplay: from?.facetDisplay ?? "checkbox",
      keySpec: from?.keySpec ?? false,
      highlight: from?.highlight ?? false,
      options: from?.options ?? [],
    }),
    revisionOf: (from) => from.revision,
    latest,
    send: async (next, from, changed) => {
      const body = ({ options, valueType: type, slug: handle, unit: typedUnit, ...fields }: typeof next) => ({
        ...fields,
        name: fields.name.trim(),
        slug: handle || undefined,
        unit: type === "number" ? typedUnit.trim() || null : null,
        ...((type === "text" || type === "enum") && (from || options.length > 0) ? { values: options } : {}),
      });
      if (!from) return apiData(postApiV1AdminResourcesAttributes({ body: { ...body(next), valueType: next.valueType } }));
      const changes = changed(body);
      if (hasChanges(changes)) await apiData(patchApiV1AdminResourcesAttributesById({ path: { id: from.id }, body: { ...changes, expectedRevision: from.revision } }));
    },
    fields: (path) => CONTROLS[path.split(".")[0]!],
    show: (path, value) => path === "groupId"
      ? groupData?.groups.find((group) => group.id === value)?.name ?? a("noGroup")
      : path === "facetDisplay" ? a(`display_${value as AttributeFacetDisplay}`) : undefined,
  });
  const { name, slug, filterable, valueType, groupId, unit, facetDisplay, keySpec, highlight, options } = draft;
  const change = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const [converting, setConverting] = useState(false);
  const hasPresets = valueType === "text" || valueType === "enum";
  const [draftValue, setDraftValue] = useState("");
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const [checked, setChecked] = useState({ name: false, slug: false });
  const [serverError, setServerError] = useState<{ field: "slug" | "form"; message: string } | null>(null);

  // A new attribute left without a handle gets one made from its name on the server.
  const madeHandle = useAutoHandle(name, "attribute");
  const autoHandle = attribute || slug ? undefined : madeHandle;
  const slugInvalid = autoHandle === undefined && (slug.length < 2 || !HANDLE.test(slug));
  const errors = {
    name: checked.name && !name.trim() ? t("nameRequired") : null,
    slug: serverError?.field === "slug"
      ? serverError.message
      : checked.slug && slugInvalid ? t("handleInvalid") : null,
  };

  const save = async () => {
    try {
      await entry.save();
      if (key) announceSave(key, null);
      toast.success(t("saved"));
      onClose();
    } catch (error) {
      if (error instanceof SaveConflict) return;
      if (!isAdminApiConflictError(error)) {
        setServerError({ field: "form", message: t("saveFailed") });
      } else {
        const inTrash = error instanceof Error && /deleted attribute/i.test(error.message);
        setServerError({ field: "slug", message: t(inTrash ? "attributeInTrash" : "attributeTaken") });
      }
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.attributes.all });
    }
  };

  const dirty = entry.dirty || draftValue.trim() !== "";
  // Esc, an outside click or Cancel with unsaved edits asks first.
  const { requestClose, discardDialog } = useDirtyDialogClose({ dirty, busy: entry.saving, onClose });

  const addValue = () => {
    const value = draftValue.trim();
    if (!value) return;
    const existing = options.find((option) => option.toLowerCase() === value.toLowerCase());
    if (existing) {
      setDuplicate(existing);
      return;
    }
    change({ options: [...options, value] });
    setDraftValue("");
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && requestClose()}>
        <DialogContent className="sm:max-w-lg" data-presence-root={key ?? undefined}>
          <DialogHeader>
            <div className="flex flex-wrap items-center gap-2"><DialogTitle className="min-w-0 flex-1">{attribute ? t("editAttribute") : t("addAttribute")}</DialogTitle><PresenceSlot presenceKey={key} dirty={dirty} /></div>
          </DialogHeader>
          <form
            id="attribute-form"
            method="post"
            noValidate
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              setChecked({ name: true, slug: true });
              setServerError(null);
              if (!name.trim() || slugInvalid) return;
              // One request at a time (the command drops a double click): the attribute is created once.
              void save();
            }}
          >
            {serverError?.field === "form" ? (
              <p role="alert" className="text-body text-destructive">{serverError.message}</p>
            ) : null}
            <FieldRow>
              <Field id="attribute-name" label={t("name")} error={errors.name ? errors.name : undefined}>
                <Input
                  id="attribute-name"
                  autoFocus
                  maxLength={100}
                  placeholder={t("namePlaceholder")}
                  value={name}
                  aria-invalid={Boolean(errors.name)}
                  aria-describedby={errors.name ? "attribute-name-error" : undefined}
                  onBlur={() => setChecked((current) => ({ ...current, name: true }))}
                  onChange={(event) => change({ name: event.target.value })}
                />
              </Field>
              <Field id="attribute-handle" label={t("handle")}>
                <Input
                  id="attribute-handle"
                  maxLength={100}
                  inputMode="url"
                  autoCapitalize="none"
                  placeholder={autoHandle || t("handlePlaceholder")}
                  value={slug}
                  aria-invalid={Boolean(errors.slug)}
                  aria-describedby="attribute-handle-help"
                  onBlur={() => setChecked((current) => ({ ...current, slug: true }))}
                  onChange={(event) => {
                    setServerError(null);
                    change({ slug: typedHandle(event.target.value) });
                  }}
                />
                <p id="attribute-handle-help" className={errors.slug ? "text-body text-destructive" : "text-body text-muted-foreground"}>
                  {errors.slug ?? t(autoHandle === undefined ? "handleHelp" : "handleAuto")}
                </p>
              </Field>
            </FieldRow>
            <FieldRow>
              <Field id="attribute-type" label={a("type")} help={<>{a(`typeHelp_${valueType}`)}</>}>
                {attribute ? (
                  <div className="flex items-center gap-2">
                    <p id="attribute-type" className="min-w-0 flex-1 text-body">{a(`type_${valueType}`)}</p>
                    <Button type="button" variant="outline" onClick={() => setConverting(true)}>{a("changeType")}</Button>
                  </div>
                ) : (
                  <SearchableSelect
                    id="attribute-type"
                    value={valueType}
                    onValueChange={(value) => {
                      const next = value as AttributeValueType;
                      change({ valueType: next, ...(isAttributeFacetDisplayAllowed(next, facetDisplay) ? {} : { facetDisplay: defaultAttributeFacetDisplay(next) }) });
                    }}
                    triggerClassName="w-full"
                    options={ATTRIBUTE_VALUE_TYPES.map((type) => ({ value: type, label: a(`type_${type}`) }))}
                  />
                )}
              </Field>
              {valueType === "number" ? (
                <Field id="attribute-unit" label={a("unit")}>
                  <Input
                    id="attribute-unit"
                    maxLength={ATTRIBUTE_UNIT_MAX_LENGTH}
                    placeholder={a("unitPlaceholder")}
                    value={unit}
                    onChange={(event) => change({ unit: event.target.value })}
                  />
                </Field>
              ) : null}
              <Field id="attribute-group" label={a("group")} help={a("groupHelp")}>
                <SearchableSelect
                  id="attribute-group" value={groupId ?? ""} onValueChange={(value) => change({ groupId: value || null })}
                  triggerClassName="w-full"
                  options={[
                    { value: "", label: a("noGroup") },
                    ...(groupData?.groups ?? []).map((group) => ({ value: group.id, label: group.name })),
                    ...(groupId && groupData && !groupData.groups.some((group) => group.id === groupId) ? [{ value: groupId, label: groupId }] : []),
                  ]}
                />
              </Field>
              <Field id="attribute-display" label={a("filterDisplay")}>
                <SearchableSelect
                  id="attribute-display" value={facetDisplay} onValueChange={(value) => change({ facetDisplay: value as AttributeFacetDisplay })}
                  triggerClassName="w-full"
                  options={ATTRIBUTE_FACET_DISPLAYS.filter((display) => isAttributeFacetDisplayAllowed(valueType, display)).map((display) => ({ value: display, label: a(`display_${display}`) }))}
                />
              </Field>
            </FieldRow>
            {hasPresets ? (
            <div className="flex flex-col gap-2">
            <Field id="attribute-value" label={t("presetValues")} help={duplicate ? t("valueAlreadyAdded", { value: duplicate }) : t("presetValuesHint")}>
              <div className="flex gap-2">
                <Input
                  id="attribute-value"
                  maxLength={100}
                  value={draftValue}
                  aria-describedby="attribute-value-help"
                  onChange={(event) => {
                    setDraftValue(event.target.value);
                    setDuplicate(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addValue();
                    }
                  }}
                />
                <Button type="button" variant="outline" onClick={addValue} disabled={!draftValue.trim()}>
                  {t("addValue")}
                </Button>
              </div>
            </Field>
              {options.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {options.map((option) => (
                    <Badge key={option} variant="secondary">
                      {option}
                      <button
                        type="button"
                        onClick={() => change({ options: options.filter((item) => item !== option) })}
                        aria-label={t("removeValue", { value: option })}
                        className="ms-1 rounded-full"
                      >
                        <X className="size-3" />
                      </button>
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>
            ) : null}
            <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
              <div>
                <Label htmlFor="attribute-key-spec">{a("keySpec")}</Label>
                <p className="text-body text-muted-foreground">{a("keySpecHelp")}</p>
              </div>
              <Switch id="attribute-key-spec" checked={keySpec} onCheckedChange={(checked) => change({ keySpec: checked })} />
            </div>
            <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
              <div>
                <Label htmlFor="attribute-highlight">{a("highlight")}</Label>
                <p className="text-body text-muted-foreground">{a("highlightHelp")}</p>
              </div>
              <Switch id="attribute-highlight" checked={highlight} onCheckedChange={(checked) => change({ highlight: checked })} />
            </div>
            <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
              <div>
                <Label htmlFor="attribute-filterable">{t("filterableYes")}</Label>
                <p className="text-body text-muted-foreground">{t("filterableHint")}</p>
              </div>
              <Switch id="attribute-filterable" checked={filterable} onCheckedChange={(checked) => change({ filterable: checked })} />
            </div>
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={requestClose} disabled={entry.saving}>
              {t("cancel")}
            </Button>
            <Button type="submit" form="attribute-form" loading={entry.saving}>
              {attribute ? t("save") : t("create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...discardDialog} />
      {attribute ? (
        <ConvertTypeDialog
          attribute={attribute}
          open={converting}
          onClose={() => setConverting(false)}
          onConverted={(next, convertedUnit) => {
            // The server switched the type (and its filter style): the dialog follows it, and saves from there.
            change({ valueType: next, facetDisplay: defaultAttributeFacetDisplay(next), unit: convertedUnit ?? "" });
            void latest().then((converted) => converted && setRecord(converted));
          }}
        />
      ) : null}
    </>
  );
}
