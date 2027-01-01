import { announceSave, PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { ChevronLeft, ChevronRight, Copy, ExternalLink, ImageOff, ImagePlus, Loader2 } from "lucide-react";
import { mediaImageSrcSet, mediaImageUrl, mediaOriginalUrl } from "@scalius/shared/media-variants";
import { cn } from "@scalius/shared/utils";
import { toast } from "~/lib/toast";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { VideoPlayer } from "~/components/ui/video-player";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useMessages } from "~/i18n";
import { mediaMessages } from "~/i18n/media";
import { resourceMessages } from "~/i18n/resource";
import { MediaManager } from "../LazyMediaManager";
import type { LibraryMediaFile, MediaFile, MediaFilePoint } from "../types";
import { formatDate, formatDuration, formatFileSize, formatFileType } from "../utils";
import { resolveSavedPoster } from "../utils/poster";
import { FocusPointField } from "./FocusPointField";
import { MediaUsage } from "./MediaUsage";
import { isMediaVersionConflict, mediaMetadata } from "../utils/metadata";
import { changedFields, sameFormValue } from "~/lib/form-values";
import { Field } from "~/components/ui/field";
import { copyText } from "~/lib/copy-text";

interface MediaPreviewProps {
  open: boolean;
  file: LibraryMediaFile | null;
  files: LibraryMediaFile[];
  onOpenChange: (open: boolean) => void;
  onNavigate: (direction: -1 | 1) => void;
  onUpdate: (file: LibraryMediaFile, updates: { filename?: string; altText?: string | null; caption?: string | null; posterMediaId?: string | null; focus?: MediaFilePoint | null }) => Promise<LibraryMediaFile>;
  onSelect?: (file: MediaFile) => void;
  canEdit: boolean;
  onReload: (id: string) => Promise<LibraryMediaFile | null>;
  onAdopt: (file: LibraryMediaFile) => void;
}

interface OriginalInspection {
  key: string;
  active: boolean;
  status: "loading" | "ready" | "error";
}

/** File details: bounded preview, metadata, video cover and original access. */
export function MediaPreview({ open, file, files, onOpenChange, onNavigate, onUpdate, onSelect, canEdit, onReload, onAdopt }: MediaPreviewProps) {
  const t = useMessages(mediaMessages);
  const r = useMessages(resourceMessages);
  const [filename, setFilename] = useState("");
  const [description, setDescription] = useState("");
  const [focus, setFocus] = useState<MediaFilePoint | null>(null);
  const [poster, setPoster] = useState<MediaFile | null>(null);
  const [posterMediaId, setPosterMediaId] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingAction, setPendingAction] = useState<"close" | "select" | -1 | 1 | null>(null);
  const draftKeyRef = useRef("");
  const savingRef = useRef(false);
  const baseRef = useRef<LibraryMediaFile | null>(null);
  const [recovery, setRecovery] = useState<"merged" | "unavailable" | "failed" | null>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const recoveryFocus = useRef<"save" | "field" | null>(null);
  useLayoutEffect(() => {
    if (saving || !recoveryFocus.current) return;
    const target = recoveryFocus.current === "save" && !saveRef.current?.disabled
      ? saveRef.current : document.getElementById("media-filename");
    recoveryFocus.current = null;
    target?.focus();
  }, [saving]);
  const [inspection, setInspection] = useState<OriginalInspection | null>(null);
  const originalButtonRef = useRef<HTMLButtonElement>(null);
  const originalViewportRef = useRef<HTMLDivElement>(null);
  const previewKey = file ? `${file.id}:${file.url}` : "";
  const original = inspection?.key === previewKey ? inspection : null;

  useLayoutEffect(() => { setInspection(null); }, [previewKey, open]);
  useLayoutEffect(() => {
    if (original?.active && original.status === "ready" && document.activeElement === originalButtonRef.current) {
      originalViewportRef.current?.focus();
    }
  }, [original?.active, original?.status]);
  const showFit = () => {
    setInspection((current) => current ? { ...current, active: false } : current);
    if (originalViewportRef.current?.contains(document.activeElement)) originalButtonRef.current?.focus();
  };
  const inspectOriginal = () => setInspection((current) => current?.key === previewKey && current.status === "ready"
    ? { ...current, active: true }
    : { key: previewKey, active: true, status: "loading" });
  const finishOriginal = (status: "ready" | "error") => {
    if (status === "error" && originalViewportRef.current?.contains(document.activeElement)) originalButtonRef.current?.focus();
    setInspection((current) => current?.key === previewKey
      ? { ...current, status, active: status === "error" ? false : current.active }
      : current);
  };

  const resetDraft = (source: LibraryMediaFile | null) => {
    baseRef.current = source;
    setRecovery(null);
    setFilename(source?.filename ?? "");
    setDescription(source?.kind === "video" ? (source.caption ?? "") : (source?.altText ?? ""));
    setFocus(source?.focus ?? null);
    const savedPoster = resolveSavedPoster(source, files);
    setPoster(savedPoster.poster);
    setPosterMediaId(savedPoster.posterMediaId);
    setPosterUrl(savedPoster.posterUrl);
  };

  useLayoutEffect(() => {
    const draftKey = file ? `${file.id}:${file.version}` : "";
    if (draftKeyRef.current === draftKey) return;
    draftKeyRef.current = draftKey;
    resetDraft(file);
    setPendingAction(null);
    // Reset only when a different file or a newer saved version arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, files]);

  const shownPoster = canEdit ? { poster, posterMediaId, posterUrl } : resolveSavedPoster(file, files);
  useLayoutEffect(() => { if (!canEdit) setPendingAction(null); }, [canEdit]);
  const isVideo = file?.kind === "video";
  // Only a photo with its sizes is ever cut around a point: a GIF, and one still waiting for them, is shown as it is.
  const hasFocus = file?.kind === "image" && Boolean(file.variantWidth);
  const normalizedFilename = filename.trim();
  const normalizedDescription = description.trim() || null;
  const base = baseRef.current ?? file;
  const savedDescription = (isVideo ? base?.caption : base?.altText)?.trim() || null;
  const dirty = canEdit && Boolean(file) && (normalizedFilename !== base?.filename.trim() || normalizedDescription !== savedDescription || (isVideo && posterMediaId !== (base?.posterMediaId ?? null)) || (hasFocus && !sameFormValue(focus, base?.focus ?? null)));
  const index = file ? files.findIndex((item) => item.id === file.id) : -1;

  const requestClose = (nextOpen: boolean) => {
    if (savingRef.current) return;
    if (nextOpen) onOpenChange(true);
    else if (dirty) setPendingAction("close");
    else onOpenChange(false);
  };
  const requestNavigation = (direction: -1 | 1) => {
    if (savingRef.current) return;
    if (dirty) setPendingAction(direction);
    else onNavigate(direction);
  };
  const requestSelection = () => {
    if (savingRef.current || !file) return;
    if (dirty) setPendingAction("select");
    else onSelect?.(file);
  };
  const discardAndContinue = () => {
    if (savingRef.current) return;
    const action = pendingAction;
    setPendingAction(null);
    resetDraft(file);
    if (action === "close") onOpenChange(false);
    else if (action === "select") { if (file) onSelect?.(file); }
    else if (action) onNavigate(action);
  };
  const save = async () => {
    if (!file || !base || !canEdit || recovery === "unavailable" || savingRef.current || !normalizedFilename || !dirty) return;
    savingRef.current = true;
    setSaving(true);
    const savingKey = draftKeyRef.current;
    try {
      const body = (filename: string, text: string | null, cover: string | null, point: MediaFilePoint | null) =>
        ({ filename, ...(isVideo ? { caption: text, posterMediaId: cover } : { altText: text, focus: point }) });
      const updated = await onUpdate(base, changedFields(
        body(normalizedFilename, normalizedDescription, posterMediaId, focus),
        body(base.filename.trim(), savedDescription, base.posterMediaId ?? null, base.focus ?? null),
      ));
      announceSave(presenceKey("media", updated.id), updated.version);
      if (draftKeyRef.current === savingKey) resetDraft(updated);
    } catch (error) {
      if (isMediaVersionConflict(error)) {
        try {
          const latest = await onReload(file.id);
          if (baseRef.current?.id !== base.id) return;
          if (!latest || latest.status !== "ready") {
            setRecovery("unavailable");
            recoveryFocus.current = "field";
          } else {
            const { mergeSettingsDraft } = await import("~/lib/merge-document");
            const merged = await mergeSettingsDraft(mediaMetadata(base), mediaMetadata(latest), {
              filename: normalizedFilename, description: normalizedDescription, posterMediaId, focus,
            }, { coupled: { focus: ["focus"] }, fields: { filename: "media-filename", description: "media-description", posterMediaId: "media-cover", focus: "media-focus" } });
            if (baseRef.current?.id !== base.id) return;
            if (merged) {
              // Adopt only after the choice; suppress the incoming version's reset effect.
              draftKeyRef.current = `${latest.id}:${latest.version}`;
              baseRef.current = latest;
              setFilename(merged.filename);
              setDescription(merged.description ?? "");
              setPosterMediaId(merged.posterMediaId);
              setFocus(merged.focus ?? null);
              if (merged.posterMediaId === latest.posterMediaId) {
                const savedPoster = resolveSavedPoster(latest, files);
                setPoster(savedPoster.poster);
                setPosterUrl(savedPoster.posterUrl);
              }
              onAdopt(latest);
              setRecovery("merged");
              recoveryFocus.current = "save";
            } else recoveryFocus.current = "field";
          }
        } catch {
          setRecovery("failed");
          recoveryFocus.current = "field";
        }
      }
      // Other failures are shown by the owning hook; drafts remain unchanged.
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const sourceUrl = file ? (file.kind === "image" ? mediaOriginalUrl(file.url) : file.url) : "";
  const copyLink = async () => {
    try {
      await copyText(sourceUrl);
      toast.success(t("linkCopied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  };
  const meta = file
    ? [formatFileType(file.mimeType), formatFileSize(file.size), file.width && file.height ? `${file.width} × ${file.height}` : null, formatDuration(file.durationMs), formatDate(file.createdAt)]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <>
      <Dialog open={open && Boolean(file)} onOpenChange={requestClose}>
        <DialogContent data-presence-root={open && file ? presenceKey("media", file.id) : undefined} aria-busy={saving || undefined} onEscapeKeyDown={(event) => {
          if (original?.active) { event.preventDefault(); showFit(); }
        }} className="flex h-[calc(100svh-5rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:w-[94vw] sm:max-w-[100rem]">
          <div className="flex shrink-0 flex-col gap-1 border-b py-3 ps-4 pe-14">
            <DialogTitle className="line-clamp-2 break-words text-heading-sm">{file?.filename}</DialogTitle>
            <DialogDescription className="break-words">{meta}</DialogDescription>
            <PresenceSlot presenceKey={open && file ? presenceKey("media", file.id) : null} revision={file?.version ?? null} dirty={dirty} readOnly={!canEdit} />
          </div>
          {file ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto md:grid md:grid-cols-[minmax(0,1fr)_18rem] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
              <div className="relative h-[min(14rem,38svh)] max-h-full min-h-0 min-w-0 shrink-0 bg-muted md:h-auto">
                <div className="absolute inset-3 flex items-center justify-center">
                  <PreviewAsset key={previewKey} file={file} posterUrl={shownPoster.posterUrl} original={original} onOriginalStatus={finishOriginal} originalViewportRef={originalViewportRef} />
                </div>
                <Button type="button" variant="outline" size="icon" className="absolute inset-s-3 top-1/2 -translate-y-1/2" disabled={saving || index <= 0} onClick={() => requestNavigation(-1)} aria-label={t("previousFile")}>
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <Button type="button" variant="outline" size="icon" className="absolute inset-e-3 top-1/2 -translate-y-1/2" disabled={saving || index < 0 || index >= files.length - 1} onClick={() => requestNavigation(1)} aria-label={t("nextFile")}>
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
              <div className="flex min-h-0 min-w-0 shrink-0 flex-col gap-4 border-t p-4 md:overflow-y-auto md:border-s md:border-t-0">
                <Field id="media-filename" label={t("fileName")}>
                  <Input id="media-filename" maxLength={255} disabled={saving} readOnly={!canEdit} value={canEdit ? filename : file.filename} onChange={(event) => setFilename(event.target.value)} />
                </Field>
                <Field id="media-description" label={t(isVideo ? "videoDescription" : "altText")} help={t(isVideo ? "videoDescriptionHelp" : "altTextHelp")}>
                  <Textarea id="media-description" rows={4} maxLength={isVideo ? 2000 : 500} disabled={saving} readOnly={!canEdit} value={canEdit ? description : (isVideo ? file.caption : file.altText) ?? ""} onChange={(event) => setDescription(event.target.value)} />
                </Field>
                {hasFocus ? <FocusPointField file={file} focus={canEdit ? focus : file.focus ?? null} onChange={canEdit ? (next) => { if (!savingRef.current) setFocus(next); } : undefined} /> : null}
                {isVideo ? (
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="media-cover" className="text-body font-medium">{t("coverImage")}</label>
                    {shownPoster.posterUrl || shownPoster.posterMediaId ? (
                      <div className="flex items-center gap-2 rounded-lg border p-2">
                        {shownPoster.posterUrl ? <img src={mediaImageUrl(shownPoster.posterUrl, 160)} alt="" className="h-10 w-14 rounded-md bg-muted object-contain" /> : null}
                        <span className="min-w-0 flex-1 truncate text-body">{shownPoster.poster?.filename ?? t("coverImage")}</span>
                        {canEdit ? <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => { setPoster(null); setPosterMediaId(null); setPosterUrl(null); }}>
                          {t("remove")}
                        </Button> : null}
                      </div>
                    ) : (
                      <p className="text-body text-muted-foreground">{t("noCoverImage")}</p>
                    )}
                    {canEdit ? <MediaManager
                      capability="image"
                      onSelect={(image) => { setPoster(image); setPosterMediaId(image.id); setPosterUrl(image.url); }}
                      trigger={
                        <Button id="media-cover" type="button" variant="outline" disabled={saving}>
                          <ImagePlus aria-hidden="true" />
                          {t(posterMediaId ? "changeCoverImage" : "chooseCoverImage")}
                        </Button>
                      }
                    /> : null}
                  </div>
                ) : null}
                {/* The picker keeps the merchant in their editor; "Used in" links live on the Files page. */}
                {onSelect ? null : <MediaUsage file={file} />}
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" onClick={() => void copyLink()}>
                    <Copy aria-hidden="true" />
                    {t("copyLink")}
                  </Button>
                  <Button type="button" variant="outline" asChild>
                    <a href={sourceUrl} target="_blank" rel="noreferrer">
                      <ExternalLink aria-hidden="true" />
                      {t("openOriginal")}
                    </a>
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-3">
            {recovery ? <span className="w-full text-body text-muted-foreground" role="status">{t(recovery === "merged" ? "metadataReloaded" : recovery === "unavailable" ? "metadataUnavailable" : "metadataReloadFailed")}</span> : null}
            {dirty ? <span className="w-full text-body text-muted-foreground" aria-live="polite">{r("unsavedChanges")}</span> : null}
            {file?.kind === "image" ? <span className={original?.status === "error" ? "w-full text-body text-muted-foreground" : "sr-only"} role="status">{original?.status === "error" ? t("originalPreviewFailed") : null}</span> : null}
            {file?.kind === "image" ? (
              <Button ref={originalButtonRef} type="button" variant="outline" className="me-auto" aria-busy={original?.active && original.status === "loading" || undefined} onClick={original?.active ? showFit : inspectOriginal}>
                {/* eslint-disable-next-line no-restricted-syntax -- a press while it loads goes back to the fitted picture */}
                {original?.active && original.status === "loading" ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                {t(original?.active ? "fitPreview" : "originalSize")}
              </Button>
            ) : null}
            <div className="ms-auto flex items-center gap-2">
              {onSelect && file ? (
                <Button type="button" variant="outline" disabled={saving} onClick={requestSelection}>{t(isVideo ? "useVideo" : "useImage")}</Button>
              ) : null}
              {canEdit ? <Button ref={saveRef} type="button" loading={saving} aria-label={r("save")} disabled={!normalizedFilename || !dirty || recovery === "unavailable"} onClick={() => void save()}>{r("save")}</Button> : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(nextOpen) => !nextOpen && setPendingAction(null)}
        title={t("discardTitle")}
        description={t("discardBody")}
        confirmLabel={t("discardConfirm")}
        cancelLabel={t("keepEditing")}
        onConfirm={discardAndContinue}
      />
    </>
  );
}

/** Keyed per file; inspection never replaces the fitted image's source or load state. */
function PreviewAsset({ file, posterUrl, original, onOriginalStatus, originalViewportRef }: {
  file: LibraryMediaFile;
  posterUrl: string | null;
  original: OriginalInspection | null;
  onOriginalStatus: (status: "ready" | "error") => void;
  originalViewportRef: RefObject<HTMLDivElement | null>;
}) {
  const t = useMessages(mediaMessages);
  const r = useMessages(resourceMessages);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const frameRef = useRef<HTMLDivElement>(null);
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  const knownSize = file.kind === "image" && Boolean(file.width && file.height);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || !knownSize) return;
    const measure = () => {
      const { width, height } = frame.getBoundingClientRect();
      if (width > 0 && height > 0) setFitWidth(Math.min(width, height * file.width! / file.height!, file.width!));
    };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(frame);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [knownSize, file.width, file.height]);
  const originalUrl = file.kind === "image" ? mediaOriginalUrl(file.url) : file.url;
  const inspecting = original?.active && original.status === "ready";
  const decodeOriginal = async (image: HTMLImageElement) => {
    try {
      await image.decode();
      if (image.isConnected) onOriginalStatus("ready");
    } catch {
      if (image.isConnected) onOriginalStatus("error");
    }
  };
  return (
    <div ref={frameRef} className="relative flex size-full min-h-0 min-w-0 items-center justify-center">
      <div className={cn("absolute inset-0 flex items-center justify-center", inspecting && "invisible")} aria-hidden={inspecting || undefined}>
        {status === "error" ? (
          <div className="flex flex-col items-center gap-2 text-center" role="status">
            <ImageOff className="size-6 text-muted-foreground" aria-hidden="true" />
            <p className="text-body text-muted-foreground">{t("previewUnavailable")}</p>
            <Button type="button" variant="outline" asChild><a href={originalUrl} target="_blank" rel="noreferrer">{t("openOriginal")}</a></Button>
          </div>
        ) : (
          <>
            {status === "loading" ? <div className="absolute inset-0 flex items-center justify-center gap-2 text-body text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" aria-hidden="true" />{r("loading")}</div> : null}
            {file.kind === "image" ? (
              !knownSize || fitWidth !== null ? <img src={mediaImageUrl(file.url, 960)} srcSet={knownSize ? mediaImageSrcSet(file.url) || undefined : undefined} sizes={fitWidth === null ? undefined : `${fitWidth}px`} alt={file.altText || file.filename} style={file.width ? { "--media-original-width": `${file.width}px` } as CSSProperties : undefined} className={cn("h-auto max-h-full max-w-[min(100%,var(--media-original-width,100%))] object-contain", status !== "ready" && "invisible")} onLoad={() => setStatus("ready")} onError={() => setStatus("error")} /> : null
            ) : (
              <VideoPlayer src={file.url} poster={posterUrl ? mediaImageUrl(posterUrl, 960) : undefined} playsInline preload="metadata" className={cn("max-h-full max-w-full", status !== "ready" && "invisible")} aria-label={file.caption || file.filename} onLoadedMetadata={() => setStatus("ready")} onError={() => setStatus("error")} />
            )}
          </>
        )}
      </div>
      {file.kind === "image" && original && original.status !== "error" ? (
        <div ref={originalViewportRef} tabIndex={inspecting ? 0 : -1} role="region" aria-label={t("originalSizeHint")} aria-hidden={!inspecting || undefined} className={cn("absolute inset-0 flex overflow-auto rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", !inspecting && "invisible")}>
          <img src={originalUrl} alt={file.altText || file.filename} className="m-auto h-auto max-w-none shrink-0" onLoad={(event) => void decodeOriginal(event.currentTarget)} onError={() => onOriginalStatus("error")} />
        </div>
      ) : null}
    </div>
  );
}
