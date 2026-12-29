// Settings › Custom data: the custom field definitions of
// one owner type at a time, in their display order. Add, edit, reorder and
// delete (deleting removes every value; the confirmation says how many). A
// plugin's fields are listed but only the plugin edits or deletes them; the
// fields of an app that is no longer installed read "From a removed app", and
// that app's data can be deleted from the card above the list.
import { Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { toast } from "~/lib/toast";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import {
  CUSTOM_FIELD_OWNER_TYPES,
  MERCHANT_CUSTOM_FIELD_WRITER,
  canWriteCustomFieldNamespace,
  customFieldItemType,
  isCustomFieldListType,
  type CustomFieldOwnerType,
} from "@scalius/shared/custom-fields";
import { AppOwnerBadge, useAppTexts } from "~/components/admin/apps/app-owner";
import { localizedCustomField } from "@scalius/shared/plugins/manifest-text";
import { RemovedAppDataCard } from "~/components/admin/apps/RemovedAppData";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useMessages } from "~/i18n";
import { customFieldMessages, type CustomFieldMessageKey } from "~/i18n/custom-fields";
import { getServerFnError } from "~/lib/api-helpers";
import { readAdminApiErrorCode } from "~/lib/admin-api-error";
import {
  customFieldDefinitionsQueryOptions,
  useDeleteCustomFieldDefinition,
  useReorderCustomFieldDefinitions,
  type CustomFieldDefinition,
  type CustomFieldDefinitionListItem,
} from "~/lib/api-query-options/custom-fields";
import { lazy } from "~/lib/lazy";
import { SettingsCard, SettingsCardLoading } from "../SettingsPage";
import { SettingsLoadFailure } from "../SettingsLoadFailure";
import { useOpenedOnce } from "~/hooks/use-opened-once";

/** Its fields of every type load with the first "Add field" or Edit. */
const CustomFieldDefinitionDialog = lazy(() => import("./CustomFieldDefinitionDialog").then((module) => ({ default: module.CustomFieldDefinitionDialog })));

export function CustomDataSettings() {
  const t = useMessages(customFieldMessages);
  const canEdit = useHasPermission(PERMISSIONS.SETTINGS_GENERAL_EDIT);
  const [ownerType, setOwnerType] = useState<CustomFieldOwnerType>("product");
  const { data, isError, refetch } = useQuery(customFieldDefinitionsQueryOptions());
  const [editing, setEditing] = useState<{ definition: CustomFieldDefinition | null } | null>(null);
  const dialogUsed = useOpenedOnce(editing !== null);
  const [deleting, setDeleting] = useState<CustomFieldDefinitionListItem | null>(null);
  const remove = useDeleteCustomFieldDefinition();
  const reorder = useReorderCustomFieldDefinitions();
  const appText = useAppTexts();

  if (isError) return <SettingsLoadFailure title={t("loadFailed")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;

  // An app's fields read their names in the dashboard's language (its manifest's `translations`).
  const definitions = data.definitions.filter((definition) => definition.ownerType === ownerType)
    .map((definition) => localizedCustomField(definition, appText(definition.namespace)));
  const typeLabel = (definition: CustomFieldDefinition) => {
    const item = t(`type.${customFieldItemType(definition.type)}` as CustomFieldMessageKey);
    return isCustomFieldListType(definition.type) ? t("listOf", { type: item }) : item;
  };
  const move = (index: number, step: -1 | 1) => {
    const next = [...definitions];
    const [moved] = next.splice(index, 1);
    next.splice(index + step, 0, moved!);
    reorder.mutate(
      { ownerType, definitions: next.map((definition) => ({ id: definition.id, expectedRevision: definition.revision })) },
      {
        onSuccess: () => void toast.success(t("reordered")),
        onError: (error) => void toast.error(getServerFnError(error, t("reorderFailed"))),
      },
    );
  };

  return (
    <>
      <p className="text-body text-muted-foreground">{t("description")}</p>
      <RemovedAppDataCard show={(group) => group.customFields > 0} />
      <SettingsCard
        id="customData"
        header={
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-heading-sm">{t(`owner.${ownerType}` as CustomFieldMessageKey)}</h2>
            <p className="text-body text-muted-foreground">{t("fieldCount", { count: definitions.length })}</p>
          </div>
        }
        action={
          <>
            <SearchableSelect
              id="custom-data-owner"
              value={ownerType}
              ariaLabel={t("title")}
              onValueChange={(value) => {
                const next = CUSTOM_FIELD_OWNER_TYPES.find((owner) => owner === value);
                if (next) setOwnerType(next);
              }}
              options={CUSTOM_FIELD_OWNER_TYPES.map((owner) => ({ value: owner, label: t(`owner.${owner}` as CustomFieldMessageKey) }))}
            />
            {canEdit ? <Button type="button" onClick={() => setEditing({ definition: null })}>{t("addField")}</Button> : null}
          </>
        }
        rows={definitions.length === 0 ? (
          <div className="space-y-1 px-4 py-6 text-center">
            <p className="text-body font-medium">{t("noFields")}</p>
            <p className="text-body text-muted-foreground">{t("noFieldsBody")}</p>
          </div>
        ) : (
          <ul>
            {definitions.map((definition, index) => {
              const own = canWriteCustomFieldNamespace(MERCHANT_CUSTOM_FIELD_WRITER, definition.namespace);
              // The row opens the field to edit it; reordering and deleting are in its menu.
              const Row = canEdit && own ? "button" : "div";
              return (
                <li key={definition.id} className="flex items-start gap-2 border-b border-border px-4 py-2 last:border-b-0">
                  <Row
                    {...(Row === "button" ? { type: "button" as const, onClick: () => setEditing({ definition }) } : {})}
                    className="min-w-0 flex-1 rounded-md py-1 text-start enabled:hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="break-words text-body font-medium">{definition.name}</span>
                      {definition.storefrontVisible ? <Badge variant="info">{t("storefront")}</Badge> : null}
                      {own ? null : <AppOwnerBadge namespace={definition.namespace} managedVariant="secondary" managedLabel={(name) => t("managedBy", { namespace: name })} />}
                    </span>
                    <span className="block break-words text-body text-muted-foreground">
                      <code>{definition.namespace}.{definition.key}</code> · {typeLabel(definition)} · {t("valueCount", { count: definition.valueCount })}
                    </span>
                    {definition.description ? <span className="block break-words text-body text-muted-foreground">{definition.description}</span> : null}
                  </Row>
                  {canEdit ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("actionsFor", { name: definition.name })}>
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {own ? (
                          <DropdownMenuItem onSelect={() => setEditing({ definition })}>
                            <Pencil aria-hidden="true" className="me-2 h-3.5 w-3.5" />
                            {t("edit")}
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuItem disabled={index === 0 || reorder.isPending} onSelect={() => move(index, -1)}>
                          <ArrowUp aria-hidden="true" className="me-2 h-3.5 w-3.5" />
                          {t("moveUp")}
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={index === definitions.length - 1 || reorder.isPending} onSelect={() => move(index, 1)}>
                          <ArrowDown aria-hidden="true" className="me-2 h-3.5 w-3.5" />
                          {t("moveDown")}
                        </DropdownMenuItem>
                        {own ? (
                          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(definition)}>
                            <Trash2 aria-hidden="true" className="me-2 h-3.5 w-3.5" />
                            {t("delete")}
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      />
      {dialogUsed ? (
        <Suspense fallback={null}>
          <CustomFieldDefinitionDialog
            ownerType={editing?.definition?.ownerType ?? ownerType}
            definition={editing?.definition ?? null}
            open={editing !== null}
            onOpenChange={(open) => (open ? undefined : setEditing(null))}
          />
        </Suspense>
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => (open ? undefined : setDeleting(null))}
        title={t("deleteTitle", { name: deleting?.name ?? "" })}
        description={deleting && deleting.valueCount > 0 ? t("deleteBody", { count: deleting.valueCount }) : t("deleteBodyEmpty")}
        confirmLabel={t("delete")}
        isLoading={remove.isPending}
        onConfirm={() => {
          if (!deleting) return;
          remove.mutate({ id: deleting.id, expectedRevision: deleting.revision }, {
            onSuccess: () => {
              toast.success(t("deleted"));
              setDeleting(null);
            },
            onError: (error) => void toast.error(readAdminApiErrorCode(error) === "custom_field_in_theme" ? t("inTheme") : getServerFnError(error, t("deleteFailed"))),
          });
        }}
      />
    </>
  );
}
