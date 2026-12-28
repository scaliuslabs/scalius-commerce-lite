import React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { FileText, MoreHorizontal } from "lucide-react";
import {
  deleteApiV1AdminDigitalAssetsById,
  patchApiV1AdminDigitalAssetsById,
  postApiV1AdminProductsByIdDigitalAssets,
} from "@scalius/api-client/sdk";
import { DIGITAL_DOWNLOAD_LIMIT_DEFAULT, DIGITAL_MAX_FILE_BYTES } from "@scalius/shared/digital";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { statusBadgeVariant } from "@/components/admin/resource/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { NumberInput } from "@/components/ui/number-input";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDialog } from "@/components/admin/shared/ConfirmDialog";
import { AdminApiResponseError } from "@/lib/admin-api-error";
import { apiData, type ApiBody } from "@/lib/api";
import { getServerFnError } from "@/lib/api-helpers";
import { productQueryOptions, type ProductVariant } from "@/lib/api-query-options/products";
import { useMessages } from "~/i18n";
import { formatFileSize as formatBytes } from "../media-manager/utils/formatters";
import { digitalMessages, type DigitalMessageKey } from "~/i18n/digital";
import { resourceMessages } from "~/i18n/resource";
import {
  fileInput,
  resumeOrRestart,
  sendDigitalFile,
  startDigitalUpload,
  type DigitalAssetDto,
  type DigitalUploadSessionDto,
} from "./digital-upload";
import { KeyImportDialog, KeyRevokeDialog } from "./DigitalKeyDialogs";
import { digitalAssetsKey, digitalAssetsQueryOptions } from "./digital-stock";
import { Field, FieldRow } from "~/components/ui/field";
import { formMessages } from "~/i18n/forms";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { useRecordDialog } from "~/hooks/use-record-dialog";
import { useCommand } from "~/lib/use-command";

type T = (key: DigitalMessageKey, vars?: Record<string, string | number>) => string;

/** A known refusal in words; anything else as the server said it. */
function digitalErrorText(error: unknown, t: T): string {
  if (error instanceof AdminApiResponseError) {
    if (error.code === "digital_asset_changed") return t("changed");
    if (error.code === "digital_asset_in_use") return t("inUse");
  }
  return getServerFnError(error);
}

/** "Blue / Large", or null for a product without options. */
function variantLabel(variant: Pick<ProductVariant, "selectedOptions">): string | null {
  return variant.selectedOptions.map((option) => option.value).join(" / ") || null;
}

const STATUS: Record<DigitalAssetDto["status"], { key: DigitalMessageKey; variant: BadgeVariant }> = {
  draft: { key: "statusDraft", variant: statusBadgeVariant("draft") },
  ready: { key: "statusReady", variant: statusBadgeVariant("active") },
  archived: { key: "statusArchived", variant: statusBadgeVariant("archived") },
};

interface Upload {
  assetId: string;
  file: File;
  uploadId: string | null;
  sent: number;
  failed: string | null;
  controller: AbortController;
}

/** The files and licence-key pools of a saved digital product (the Digital delivery card's body). */
export function DigitalDeliveryPanel({ productId, readOnly }: { productId: string; readOnly: boolean }) {
  return <DigitalItems productId={productId} readOnly={readOnly} />;
}

function DigitalItems({ productId, readOnly }: { productId: string; readOnly: boolean }) {
  const t = useMessages(digitalMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const key = digitalAssetsKey(productId);
  const assetsQuery = useQuery(digitalAssetsQueryOptions(productId));
  // The editor already holds the saved product; its variants say which SKUs are digital.
  const productQuery = useQuery({ ...productQueryOptions(productId), staleTime: Number.POSITIVE_INFINITY });
  const digitalVariants = (productQuery.data?.variants ?? [])
    .filter((variant) => !variant.deletedAt && variant.fulfillmentKind === "digital");
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: key }); };
  const putAsset = (asset: DigitalAssetDto) => queryClient.setQueryData<DigitalAssetDto[]>(key, (current = []) =>
    current.some((item) => item.id === asset.id) ? current.map((item) => (item.id === asset.id ? asset : item)) : [...current, asset]);

  const [target, setTarget] = React.useState("");
  const [upload, setUpload] = React.useState<Upload | null>(null);
  const uploadRef = React.useRef<Upload | null>(null);
  uploadRef.current = upload;
  React.useEffect(() => () => uploadRef.current?.controller.abort(), []);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const replaceFor = React.useRef<string | null>(null);
  const [editing, setEditing] = React.useState<DigitalAssetDto | null>(null);
  const [deleting, setDeleting] = React.useState<DigitalAssetDto | null>(null);
  const [importFor, setImportFor] = React.useState<{ variant: ProductVariant; pool: DigitalAssetDto | null } | null>(null);
  const [revokeFor, setRevokeFor] = React.useState<DigitalAssetDto | null>(null);
  const readOnlyRef = React.useRef(readOnly);
  readOnlyRef.current = readOnly;
  React.useEffect(() => {
    if (!readOnly) return;
    setEditing(null);
    setDeleting(null);
    setImportFor(null);
    setRevokeFor(null);
    replaceFor.current = null;
    uploadRef.current?.controller.abort();
  }, [readOnly]);

  /** Sends the file's parts (resuming a failed upload), then marks the item ready. */
  const send = async (assetId: string, file: File, session: DigitalUploadSessionDto | null, uploadId: string | null = null) => {
    if (readOnlyRef.current) return;
    const controller = new AbortController();
    setUpload({ assetId, file, uploadId: session?.id ?? uploadId, sent: 0, failed: null, controller });
    let current = session;
    try {
      current ??= await resumeOrRestart(assetId, uploadId, file);
      if (readOnlyRef.current) controller.abort();
      controller.signal.throwIfAborted();
      const started = current;
      setUpload((value) => (value?.controller === controller ? { ...value, uploadId: started.id } : value));
      const asset = await sendDigitalFile({
        assetId,
        session: current,
        file,
        signal: controller.signal,
        onProgress: (sent) => setUpload((value) => (value?.controller === controller ? { ...value, sent } : value)),
      });
      putAsset(asset);
      setUpload(null);
      toast.success(t("fileUploaded"));
    } catch (error) {
      if (controller.signal.aborted) {
        setUpload((value) => (value?.controller === controller ? null : value));
      } else {
        setUpload((value) => (value?.controller === controller ? { ...value, failed: getServerFnError(error) } : value));
      }
    } finally {
      refresh();
    }
  };

  const onFileChosen = async (file: File) => {
    if (readOnlyRef.current) return;
    if (file.size > DIGITAL_MAX_FILE_BYTES) {
      toast.error(t("tooBig"));
      return;
    }
    const assetId = replaceFor.current;
    try {
      if (assetId) {
        await send(assetId, file, await startDigitalUpload(assetId, file));
        return;
      }
      const created = await apiData(postApiV1AdminProductsByIdDigitalAssets({
        path: { id: productId },
        body: { kind: "file", variantId: target || null, ...fileInput(file) },
      }));
      putAsset(created.asset);
      await send(created.asset.id, file, created.upload);
    } catch (error) {
      toast.error(digitalErrorText(error, t));
    }
  };

  const pickFile = (assetId: string | null) => {
    if (readOnlyRef.current) return;
    replaceFor.current = assetId;
    fileRef.current?.click();
  };

  const setStatus = useCommand({
    subject: ({ asset }) => asset.id,
    mutationFn: ({ asset, status }: { asset: DigitalAssetDto; status: "ready" | "archived" }) =>
      apiData(patchApiV1AdminDigitalAssetsById({ path: { id: asset.id }, body: { version: asset.version, status } })),
    onSuccess: ({ asset }) => {
      putAsset(asset);
      toast.success(t(asset.status === "archived" ? "fileArchived" : "fileRestored"));
    },
    onError: (error) => toast.error(digitalErrorText(error, t)),
    onSettled: refresh,
  });
  const remove = useCommand({
    mutationFn: (asset: DigitalAssetDto) => apiData(deleteApiV1AdminDigitalAssetsById({ path: { id: asset.id } })),
    onSuccess: () => toast.success(t("fileDeleted")),
    onError: (error) => toast.error(digitalErrorText(error, t)),
    onSettled: refresh,
  });

  if (assetsQuery.isPending) {
    return (
      <div className="space-y-2" aria-busy="true">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  if (assetsQuery.isError) {
    return (
      <p role="alert" className="text-body text-destructive">
        {t("loadFailed")}{" "}
        <Button type="button" variant="link" onClick={() => void assetsQuery.refetch()}>{r("retry")}</Button>
      </p>
    );
  }

  const assets = assetsQuery.data;
  const files = assets.filter((asset) => asset.kind === "file");
  const labelOf = (variantId: string | null) => {
    const variant = variantId ? digitalVariants.find((item) => item.id === variantId) : null;
    return variant ? variantLabel(variant) : null;
  };
  const busy = upload !== null && upload.failed === null;

  return (
    <>
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-body font-medium">{t("files")}</h2>
          {readOnly ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {digitalVariants.length > 1 ? (
                <SearchableSelect
                  ariaLabel={t("deliverTo")}
                  value={target}
                  onValueChange={setTarget}
                  triggerClassName="w-full"
                  options={[{ value: "", label: t("everyDigitalVariant") }, ...digitalVariants.map((variant) => ({ value: variant.id, label: variantLabel(variant) ?? variant.sku }))]}
                />
              ) : null}
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => pickFile(null)}>{t("addFile")}</Button>
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            disabled={readOnly}
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void onFileChosen(file);
            }}
          />
        </div>
        {files.length === 0 ? (
          <p className="text-body text-muted-foreground">{t("filesEmpty")}</p>
        ) : (
          <ul className="divide-y">
            {files.map((asset) => {
              const mine = upload?.assetId === asset.id ? upload : null;
              const scope = labelOf(asset.variantId);
              const status = mine && !mine.failed ? { key: "statusUploading" as const, variant: "info" as const } : STATUS[asset.status];
              const facts = [
                asset.filename,
                asset.sizeBytes ? formatBytes(asset.sizeBytes) : null,
                scope ? t("onlyVariant", { variant: scope }) : null,
              ].filter(Boolean).join(" · ");
              const terms = [
                asset.downloadLimit === null ? t("unlimitedDownloads") : t("downloadLimit", { count: asset.downloadLimit }),
                asset.accessDays === null ? t("accessForever") : t("accessDays", { count: asset.accessDays }),
                asset.deliveredCount > 0 ? t("delivered", { count: asset.deliveredCount }) : null,
              ].filter(Boolean).join(" · ");
              return (
                <li key={asset.id} className="flex items-start gap-3 py-3 text-body first:pt-0 last:pb-0">
                  <span className="flex h-lh items-center"><FileText className="size-5 text-muted-foreground" aria-hidden="true" /></span>
                  <div className="min-w-0 flex-1 break-words">
                    <p className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{asset.displayName}</span>
                      <Badge variant={status.variant}>{t(status.key)}</Badge>
                    </p>
                    {facts ? <p className="text-muted-foreground">{facts}</p> : null}
                    <p className="text-muted-foreground">{terms}</p>
                    {mine && !readOnly ? (
                      <div className="mt-2 space-y-1">
                        <Progress value={Math.round((mine.sent / Math.max(mine.file.size, 1)) * 100)} aria-label={t("statusUploading")} />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-muted-foreground tabular-nums">
                            {t("uploadProgress", { sent: formatBytes(mine.sent), total: formatBytes(mine.file.size) })}
                          </span>
                          {mine.failed ? (
                            <span className="flex flex-wrap items-center gap-2">
                              <span role="alert" className="text-destructive">{t("uploadFailed", { reason: mine.failed })}</span>
                              <Button type="button" size="sm" variant="outline" onClick={() => void send(asset.id, mine.file, null, mine.uploadId)}>{r("retry")}</Button>
                              <Button type="button" size="sm" variant="ghost" onClick={() => setUpload(null)}>{r("cancel")}</Button>
                            </span>
                          ) : (
                            <Button type="button" size="sm" variant="ghost" onClick={() => mine.controller.abort()}>{t("cancelUpload")}</Button>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>
                  {readOnly ? null : (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("actionsFor", { name: asset.displayName })}>
                          <MoreHorizontal className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => setEditing(asset)}>{t("edit")}</DropdownMenuItem>
                        {asset.status !== "archived" ? (
                          <DropdownMenuItem disabled={busy} onSelect={() => pickFile(asset.id)}>
                            {t(asset.hasFile ? "replaceFile" : "uploadFile")}
                          </DropdownMenuItem>
                        ) : null}
                        {asset.status === "ready" ? (
                          <DropdownMenuItem onSelect={() => setStatus.mutate({ asset, status: "archived" })}>{t("archive")}</DropdownMenuItem>
                        ) : null}
                        {asset.status === "archived" && asset.hasFile ? (
                          <DropdownMenuItem onSelect={() => setStatus.mutate({ asset, status: "ready" })}>{t("restore")}</DropdownMenuItem>
                        ) : null}
                        {asset.deliveredCount === 0 && !mine ? (
                          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(asset)}>{t("delete")}</DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="space-y-2 border-t pt-4">
        <div className="space-y-1">
          <h2 className="text-body font-medium">{t("keys")}</h2>
          <p className="text-body text-muted-foreground">{t("keysHelp")}</p>
        </div>
        {digitalVariants.length === 0 ? (
          <p className="text-body text-muted-foreground">{t("keysNoVariant")}</p>
        ) : (
          <ul className="divide-y">
            {digitalVariants.map((variant) => {
              const pool = assets.find((asset) => asset.kind === "licence_keys" && asset.variantId === variant.id) ?? null;
              // Its first key pool turns tracking on (the keys are its stock), before the product is read again.
              const tracked = variant.trackInventory !== false || pool?.status === "ready";
              const label = variantLabel(variant);
              return (
                <li key={variant.id} className="flex flex-wrap items-start justify-between gap-2 py-3 text-body first:pt-0 last:pb-0">
                  <div className="min-w-0 break-words">
                    {label ? <p className="font-medium">{label}</p> : null}
                    <p className="text-muted-foreground tabular-nums">
                      {pool ? t("keysCounts", { available: pool.keys.available, assigned: pool.keys.assigned }) : t("keysNone")}
                    </p>
                    {tracked ? null : <p className="text-muted-foreground">{t("keysStartTracking")}</p>}
                    {tracked && pool && pool.status !== "archived" && pool.keys.available === 0 ? (
                      <p className="text-warning">{t("outOfKeys")}</p>
                    ) : null}
                  </div>
                  {readOnly ? null : (
                    <div className="flex flex-wrap gap-2">
                      {pool && pool.keys.available > 0 ? (
                        <Button type="button" variant="ghost" size="sm" onClick={() => setRevokeFor(pool)}>{t("revokeUnused")}</Button>
                      ) : null}
                      <Button type="button" variant="outline" size="sm" onClick={() => setImportFor({ variant, pool })}>{t("importKeys")}</Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {!readOnly ? <>
      <FileSettingsDialog asset={editing} onOpenChange={(open) => { if (!open) setEditing(null); }} onSaved={putAsset} onChanged={refresh} />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={t("deleteTitle", { name: deleting?.displayName ?? "" })}
        description={t("deleteBody")}
        confirmLabel={t("delete")}
        cancelLabel={r("cancel")}
        isLoading={remove.isPending}
        onConfirm={() => { if (deleting && !readOnlyRef.current) remove.mutate(deleting); }}
      />
      <KeyImportDialog
        productId={productId}
        target={importFor ? { variantId: importFor.variant.id, label: variantLabel(importFor.variant), poolId: importFor.pool?.id ?? null } : null}
        open={importFor !== null}
        onOpenChange={(open) => { if (!open) setImportFor(null); }}
        onChanged={refresh}
      />
      <KeyRevokeDialog
        productId={productId}
        poolId={revokeFor?.id ?? null}
        onOpenChange={(open) => { if (!open) setRevokeFor(null); }}
        onChanged={refresh}
      />
      </> : null}
    </>
  );
}

interface FileSettings {
  name: string;
  limited: boolean;
  limit: number | null;
  expires: boolean;
  days: number | null;
}

/** Name, downloads per purchase (Unlimited or 1–100) and access (Forever or 1–3650 days) of one file. */
function FileSettingsDialog({ asset, onOpenChange, onSaved, onChanged }: {
  asset: DigitalAssetDto | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (asset: DigitalAssetDto) => void;
  onChanged: () => void;
}) {
  const forms = useMessages(formMessages);
  const t = useMessages(digitalMessages);
  const r = useMessages(resourceMessages);
  const [checked, setChecked] = React.useState(false);
  const open = asset !== null;
  React.useEffect(() => { if (open) setChecked(false); }, [open]);
  const save = useCommand({
    mutationFn: (body: ApiBody<typeof patchApiV1AdminDigitalAssetsById>) =>
      apiData(patchApiV1AdminDigitalAssetsById({ path: { id: asset!.id }, body })),
    onSuccess: ({ asset: saved }) => onSaved(saved),
    onSettled: onChanged,
  });
  const queryClient = useQueryClient();
  const form = useRecordDialog<DigitalAssetDto, FileSettings>(asset, {
    open,
    onOpenChange,
    toDraft: (from) => ({
      name: from?.displayName ?? "",
      limited: from?.downloadLimit !== null,
      limit: from?.downloadLimit ?? DIGITAL_DOWNLOAD_LIMIT_DEFAULT,
      expires: (from?.accessDays ?? null) !== null,
      days: from?.accessDays ?? null,
    }),
    revisionOf: (from) => from.version,
    latest: async () => (await queryClient.fetchQuery({ ...digitalAssetsQueryOptions(asset!.productId), staleTime: 0 })).find(({ id }) => id === asset!.id),
    send: (_draft, from, changed) => save.mutateAsync({
      ...changed((draft) => ({ displayName: draft.name.trim(), downloadLimit: draft.limited ? draft.limit : null, accessDays: draft.expires ? draft.days : null })),
      version: from!.version,
    }),
    coupled: { limit: ["limited", "limit"], access: ["expires", "days"] },
    fields: (path) => ({ name: "digital-file-name", limited: "digital-file-limit", limit: "digital-file-limit", expires: "digital-file-access", days: "digital-file-access" })[path],
    onSaved: () => toast.success(t("fileSaved")),
  });
  const { requestClose, discardDialog } = useDirtyDialogClose(form);
  const { name, limited, limit, expires, days } = form.draft;
  const edit = (patch: Partial<typeof form.draft>) => form.setDraft((current) => ({ ...current, ...patch }));
  const whole = (value: number | null, max: number) => value !== null && Number.isInteger(value) && value >= 1 && value <= max;
  const nameIssue = name.trim() ? null : t("nameRequired");
  const limitIssue = limited && !whole(limit, 100) ? t("limitRange") : null;
  const daysIssue = expires && !whole(days, 3650) ? t("daysRange") : null;
  const submit = () => {
    setChecked(true);
    if (nameIssue || limitIssue || daysIssue) return;
    form.submit();
  };
  return (
    <>
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("editTitle", { name: asset?.displayName ?? "" })}</DialogTitle>
          <DialogDescription>{t("appliesToNew")}</DialogDescription>
        </DialogHeader>
        <form method="post"
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            submit();
          }}
        >
          <Field id="digital-file-name" label={t("nameLabel")} error={checked && nameIssue ? nameIssue : undefined}>
            <Input id="digital-file-name" value={name} maxLength={200} aria-invalid={checked && nameIssue ? true : undefined} onChange={(event) => edit({ name: event.target.value })} />
          </Field>
          <FieldRow>
            <Field id="digital-file-limit" label={t("downloadsLabel")} error={checked && limited && limitIssue ? limitIssue : undefined}>
              <div className="flex flex-col gap-2">
              <SearchableSelect
                id="digital-file-limit"
                value={limited ? "limited" : "unlimited"}
                onValueChange={(value) => edit({ limited: value === "limited" })}
                triggerClassName="w-full"
                options={[{ value: "limited", label: t("limited") }, { value: "unlimited", label: t("unlimited") }]}
              />
              {limited ? (
                <NumberInput id="digital-file-limit-count" integer aria-label={t("downloadCountLabel")} value={limit} onValueChange={(next) => edit({ limit: next })} />
              ) : null}
              </div>
            </Field>
            <Field id="digital-file-access" label={t("accessLabel")} error={checked && expires && daysIssue ? daysIssue : undefined}>
              <div className="flex flex-col gap-2">
              <SearchableSelect
                id="digital-file-access"
                value={expires ? "days" : "forever"}
                onValueChange={(value) => edit({ expires: value === "days" })}
                triggerClassName="w-full"
                options={[{ value: "forever", label: t("forever") }, { value: "days", label: t("limitedTime") }]}
              />
              {expires ? (
                <NumberInput id="digital-file-access-days" integer aria-label={t("daysLabel")} suffix={forms("daysUnit")} value={days} onValueChange={(next) => edit({ days: next })} />
              ) : null}
              </div>
            </Field>
          </FieldRow>
          {form.error ? <p role="alert" className="text-body text-destructive">{digitalErrorText(form.error, t)}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={form.busy} onClick={requestClose}>{r("cancel")}</Button>
            <Button type="submit" loading={form.busy}>{r("save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <ConfirmDialog {...discardDialog} />
    </>
  );
}
