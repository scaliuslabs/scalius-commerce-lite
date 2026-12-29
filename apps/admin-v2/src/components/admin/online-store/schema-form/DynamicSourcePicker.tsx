import { BindingContext, DynamicSourceResource } from "./binding-context";
import { useContext, useState } from "react";
import { Database } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { BindingSettingType } from "@scalius/shared/storefront-theme/bindings";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { Field } from "~/components/ui/field";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useMessages } from "~/i18n";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { dynamicSourceMessages } from "~/i18n/dynamic-sources";
import { apiClient, apiData } from "~/lib/api";
import { customFieldDefinitionsQueryOptions } from "~/lib/api-query-options/custom-fields";
import { objectTypesQueryOptions, type ObjectRecord } from "~/lib/api-query-options/objects";
import { dynamicSourceOptions, withSettingBinding, type DynamicSourceOption, type SourceResource } from "./dynamic-sources";

/**
 * A setting filled from the store's data instead of typed: a small button in
 * the setting's label row (its parent is `relative`), there only while the
 * store has something this setting could take, so the many settings nobody
 * connects cost no line of the panel.
 */
export function DynamicSourcePicker({ id, path, type, label }: { id: string; path: string; type: BindingSettingType | null; label: string }) {
  const scope = useContext(BindingContext);
  const resource = useContext(DynamicSourceResource);
  const t = useMessages(dynamicSourceMessages);
  const [open, setOpen] = useState(false);
  const sources = useSources(scope !== null && type !== null ? resource : undefined);
  if (!scope || !type) return null;
  path = scope.pathPrefix && path.startsWith(scope.pathPrefix) ? path.slice(scope.pathPrefix.length) : path;
  const source = scope.bindings?.[path]?.source;
  const full = !source && Object.keys(scope.bindings ?? {}).length >= 20;
  if (!source && !open && sources.options(type).length === 0) return null;
  return (
    <div className="space-y-2" data-setting-source={path}>
      <button
        type="button"
        className="absolute end-0 top-0 grid size-5 place-items-center rounded-md text-muted-foreground after:absolute after:-inset-3 after:content-[''] hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-expanded:bg-accent sm:pointer-fine:after:-inset-0.5"
        aria-label={t("connectSetting", { name: label })}
        title={t(open ? "close" : source ? "connected" : "connect")}
        aria-expanded={open}
        aria-controls={`${id}-sources`}
        disabled={full}
        onClick={() => setOpen((value) => !value)}
      >
        <Database className={cn("size-3.5", source && "text-link")} aria-hidden="true" />
      </button>
      {source ? (
        <p className="flex flex-wrap items-center gap-2 text-body">
          {t("connected")}
          <Button type="button" variant="ghost" size="sm" onClick={() => scope.onChange(withSettingBinding(scope.bindings, path, null))}>{t("disconnect")}</Button>
        </p>
      ) : null}
      {source ? <p className="break-words text-body text-muted-foreground"><code>{source}</code></p> : null}
      {source || open ? <p className="text-body text-muted-foreground">{t("fallback")}</p> : null}
      {full ? <p className="text-body text-muted-foreground">{t("limit")}</p> : null}
      {open ? <SourceChoices id={`${id}-sources`} type={type} source={source} onChange={(next) => {
        scope.onChange(withSettingBinding(scope.bindings, path, next));
        setOpen(false);
      }} /> : null}
    </div>
  );
}

/** What the store offers a setting: read once for every setting of a panel. `undefined`: nothing is asked for. */
function useSources(resource: SourceResource | null | undefined) {
  const fields = useQuery({ ...customFieldDefinitionsQueryOptions(), enabled: Boolean(resource) });
  const mayReadObjects = useHasPermission(ADMIN_PERMISSIONS.OBJECTS_VIEW);
  const objects = useQuery({ ...objectTypesQueryOptions(), enabled: resource !== undefined && mayReadObjects });
  return {
    options: (type: BindingSettingType) => dynamicSourceOptions(type, resource ?? null, fields.data?.definitions ?? [], objects.data ?? []),
    busy: (mayReadObjects && objects.isPending) || (Boolean(resource) && fields.isPending),
    failed: objects.isError || (Boolean(resource) && fields.isError),
    retry: () => {
      if (mayReadObjects) void objects.refetch();
      if (resource) void fields.refetch();
    },
  };
}

function SourceChoices({ id, type, source, onChange }: { id: string; type: BindingSettingType; source?: string; onChange: (source: string) => void }) {
  const t = useMessages(dynamicSourceMessages);
  const { options: optionsFor, busy, failed, retry } = useSources(useContext(DynamicSourceResource));
  const [pending, setPending] = useState<DynamicSourceOption | null>(null);
  const options = optionsFor(type);
  return (
    <div id={id} className="space-y-3">
      <Field id={`${id}-choice`} label={t("source")}>
        <SearchableSelect
          value={pending?.value ?? source ?? ""}
          selectedLabel={source}
          options={options.map((option) => ({ ...option, label: option.group === "resource" ? t(option.label as "title" | "description" | "image" | "url") : option.label, group: t(option.group) }))}
          placeholder={t("choose")}
          emptyMessage={t("empty")}
          busy={busy}
          maxVisibleOptions={100}
          triggerClassName="w-full"
          onValueChange={(value) => {
            const option = options.find((item) => item.value === value);
            if (option?.object) setPending(option);
            else if (option) onChange(option.value);
          }}
        />
      </Field>
      {failed ? <div role="alert" className="space-y-1"><p className="text-body text-destructive">{t("failed")}</p><Button type="button" variant="outline" size="sm" onClick={retry}>{t("retry")}</Button></div> : null}
      {pending?.object ? <ObjectRecordChoice key={pending.value} id={`${id}-record`} target={pending.object} onChange={onChange} /> : null}
    </div>
  );
}

function ObjectRecordChoice({ id, target, onChange }: { id: string; target: { type: string; field: string }; onChange: (source: string) => void }) {
  const t = useMessages(dynamicSourceMessages);
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const cursor = cursors.at(-1);
  const records = useQuery({
    queryKey: ["objects", "binding-records", target.type, cursor ?? ""],
    queryFn: () => apiData(apiClient.get<{ 200: { success: boolean; data: { records: ObjectRecord[]; nextCursor: string | null } } }>({
      url: `/api/v1/admin/objects/${encodeURIComponent(target.type)}`,
      query: { status: "published", limit: 25, ...(cursor ? { cursor } : {}) },
    })),
  });
  return (
    <div className="space-y-2">
      <Field id={id} label={t("record")}>
        <SearchableSelect value="" searchable={false} options={(records.data?.records ?? []).filter((record) => record.handle).map((record) => ({ value: record.handle!, label: record.displayName, description: record.handle! }))}
          placeholder={t("chooseRecord")} busy={records.isPending} triggerClassName="w-full"
          onValueChange={(handle) => onChange(`object.${target.type}.${handle}.${target.field}`)} />
      </Field>
      {records.isError ? <div role="alert"><p className="text-body text-destructive">{t("failed")}</p><Button type="button" variant="outline" size="sm" onClick={() => void records.refetch()}>{t("retry")}</Button></div> : null}
      {cursors.length > 1 || records.data?.nextCursor ? <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={cursors.length === 1 || records.isPending} onClick={() => setCursors((values) => values.slice(0, -1))}>{t("previous")}</Button>
        <Button type="button" variant="outline" size="sm" disabled={!records.data?.nextCursor || records.isPending} onClick={() => setCursors((values) => [...values, records.data!.nextCursor!])}>{t("next")}</Button>
      </div> : null}
    </div>
  );
}
