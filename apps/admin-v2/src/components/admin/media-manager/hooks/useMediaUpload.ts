import { useCallback, useEffect, useRef, useState } from "react";
import {
  MEDIA_MAX_FILES_PER_UPLOAD,
  MEDIA_MULTIPART_PART_SIZE_BYTES,
  MEDIA_SIGNATURE_READ_BYTES,
  getMediaPolicy,
  isHeicPhoto,
  normalizeMediaMimeType,
  validateMediaFileMetadata,
  validateMediaSignature,
} from "@scalius/shared/media-policy";
import { toast } from "~/lib/toast";
import { AdminApiResponseError, classifyAdminError } from "~/lib/admin-api-error";
import { mediaText as t } from "~/i18n/media";
import { isOnline } from "../../states/online-status";
import { MediaApiClient, type MediaUploadSession } from "../api";
import type { LibraryMediaFile, MediaCapability, UploadError, UploadQueueItem } from "../types";
import { readIntrinsicMediaMetadata } from "../utils/intrinsic-metadata";
import { preparePhoto } from "../utils/media-variants";
import { withoutPlace } from "../utils/without-place";

const MAX_CONCURRENT_FILES = 2;
/** A finished row stays long enough to read "Uploaded", then leaves the panel. */
export const DONE_ROW_MS = 2500;
/** How long after a break a request is sent again, before the merchant is asked. */
export const RETRY_AFTER_MS = [2_000, 6_000] as const;
/** Of the bar, what sending the file takes; the rest is the server putting it together. */
const SENDING_PERCENT = 95;
const ABORTABLE = new Set<UploadQueueItem["status"]>(["queued", "uploading"]);
const IN_FLIGHT = new Set<UploadQueueItem["status"]>(["queued", "uploading", "processing"]);
/** Server session states a retry continues instead of starting over. */
const RESUMABLE = new Set<MediaUploadSession["state"]>(["initiated", "uploading", "completing", "committed"]);

interface UseMediaUploadOptions {
  capability: MediaCapability;
  /** The open folder: files added now land there, whatever is opened while they wait. */
  folderId: string | null;
  onUploadComplete?: (files: LibraryMediaFile[]) => void;
}

function queueId(): string {
  return `upload_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function byId(items: UploadQueueItem[], id: string): UploadQueueItem | undefined {
  return items.find((item) => item.id === id);
}

function notSupported(capability: MediaCapability): UploadError {
  return capability === "image" ? "notImage" : capability === "video" ? "notVideo" : "notMedia";
}

/** Checks type, size and the file's real content before anything is sent. */
async function checkFile(file: File, capability: MediaCapability): Promise<UploadError | null> {
  const head = new Uint8Array(await file.slice(0, MEDIA_SIGNATURE_READ_BYTES).arrayBuffer());
  if (capability !== "video" && isHeicPhoto(head)) return "heic";
  const metadata = validateMediaFileMetadata({ filename: file.name, mimeType: file.type, size: file.size });
  if (!metadata.ok) {
    const mimeType = normalizeMediaMimeType(file.type);
    const policy = mimeType ? getMediaPolicy(mimeType) : null;
    if (policy && file.size > policy.maxBytes) return policy.kind === "video" ? "videoTooLarge" : "imageTooLarge";
    return notSupported(capability);
  }
  if (capability !== "both" && metadata.value.kind !== capability) return notSupported(capability);
  return validateMediaSignature(head, metadata.value.mimeType).ok ? null : notSupported(capability);
}

/** Server rejections become the same plain reasons as the client checks; never raw server text. */
function serverError(error: unknown, item: UploadQueueItem, capability: MediaCapability, rejectsContent: boolean): UploadError {
  if (!(error instanceof AdminApiResponseError)) return "failed";
  if (error.status === 413) return item.kind === "video" ? "videoTooLarge" : "imageTooLarge";
  if (rejectsContent && [400, 415, 422].includes(error.status)) return notSupported(capability);
  return "failed";
}

/** No answer came, or the server had a fault: the same request may work in a moment. */
const isBreak = (error: unknown) => ["network", "server"].includes(classifyAdminError(error));

/** Resolves after `ms` on a device that is online, and at once when the upload is stopped. */
function whenConnected(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const goOn = () => {
      if (isOnline()) resolve();
      else window.addEventListener("online", goOn, { once: true, signal });
    };
    const timer = setTimeout(goOn, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export function useMediaUpload({ capability, folderId, onUploadComplete }: UseMediaUploadOptions) {
  const [queue, setQueue] = useState<UploadQueueItem[]>([]);
  const [validating, setValidating] = useState(0);
  const queueRef = useRef<UploadQueueItem[]>([]);
  const activeCountRef = useRef(0);
  const controllersRef = useRef(new Map<string, AbortController>());
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const aliveRef = useRef(false);
  const onCompleteRef = useRef(onUploadComplete);
  onCompleteRef.current = onUploadComplete;
  const pumpRef = useRef<() => void>(() => undefined);

  // Set in the effect body (not at declaration) so StrictMode's replayed
  // mount turns it back on; a stale `false` here froze every row at "Waiting".
  useEffect(() => {
    aliveRef.current = true;
    const controllers = controllersRef.current;
    const timers = timersRef.current;
    return () => {
      aliveRef.current = false;
      controllers.forEach((controller) => controller.abort());
      for (const item of queueRef.current) {
        if (item.sessionId && ABORTABLE.has(item.status)) void MediaApiClient.abortUpload(item.sessionId).catch(() => undefined);
      }
      timers.forEach(clearTimeout);
    };
  }, []);

  const pendingCount = validating + queue.filter((item) => IN_FLIGHT.has(item.status)).length;
  const inFlight = pendingCount > 0;
  useEffect(() => {
    if (!inFlight) return;
    // A browser File can't be recovered after this document closes.
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [inFlight]);

  const commit = useCallback((next: UploadQueueItem[]) => {
    queueRef.current = next;
    if (aliveRef.current) setQueue(next);
  }, []);
  const mutate = useCallback((id: string, update: Partial<UploadQueueItem>) => {
    commit(queueRef.current.map((item) => item.id === id ? { ...item, ...update } : item));
  }, [commit]);
  const remove = useCallback((id: string) => {
    commit(queueRef.current.filter((item) => item.id !== id));
  }, [commit]);

  const runItem = useCallback(async (id: string) => {
    const item = byId(queueRef.current, id);
    if (!item?.kind) return;
    const stillWanted = () => aliveRef.current && byId(queueRef.current, id) !== undefined;
    const controller = new AbortController();
    const { signal } = controller;
    controllersRef.current.set(id, controller);
    /** Sends again after a break, never after a refusal. Every request it is given may be repeated. */
    const throughBreaks = async <T>(send: () => Promise<T>): Promise<T> => {
      for (let tries = 0; ;) {
        try {
          return await send();
        } catch (error) {
          const offline = !isOnline();
          if (signal.aborted || !isBreak(error) || (!offline && tries >= RETRY_AFTER_MS.length)) throw error;
          mutate(id, { waiting: true });
          // Time without a connection is no try: the device says when it is back.
          await whenConnected(offline ? 0 : RETRY_AFTER_MS[tries++]!, signal);
          if (signal.aborted) throw error;
          mutate(id, { waiting: false });
        }
      }
    };
    let rejectsContent = true;
    try {
      const file = await withoutPlace(item.file);
      // Renditions encode while the parts upload; null leaves the image pending
      // (original only) until the background pass in this or another tab.
      const prepared = item.kind === "image" ? preparePhoto(file) : Promise.resolve(null);
      // Retry continues the server session where it stopped.
      let session: MediaUploadSession | null = item.sessionId
        ? await throughBreaks(() => MediaApiClient.getUpload(item.sessionId!)).catch((error) => {
            if (isBreak(error)) throw error;
            return null;
          })
        : null;
      if (!session || !RESUMABLE.has(session.state)) {
        session = await throughBreaks(() => MediaApiClient.initiateUpload({
          filename: file.name,
          mimeType: file.type,
          size: file.size,
          folderId: item.folderId,
        }));
      }
      if (!stillWanted()) {
        // Removed while the session was being created: clean it up server-side.
        void MediaApiClient.abortUpload(session.id).catch(() => undefined);
        return;
      }
      const sessionId = session.id;
      mutate(id, { sessionId });

      const uploaded = new Set(session.uploadedParts?.map((part) => part.partNumber) ?? []);
      let sentBytes = 0;
      // Only ever forward: bytes sent a second time are no step back for the merchant.
      const advance = (bytes: number) => {
        const progress = Math.round((bytes / file.size) * SENDING_PERCENT);
        if (progress > (byId(queueRef.current, id)?.progress ?? SENDING_PERCENT)) mutate(id, { progress });
      };
      for (let partNumber = 1; partNumber <= session.expectedParts; partNumber += 1) {
        if (!stillWanted()) return;
        const start = (partNumber - 1) * MEDIA_MULTIPART_PART_SIZE_BYTES;
        const part = file.slice(start, start + MEDIA_MULTIPART_PART_SIZE_BYTES);
        if (!uploaded.has(partNumber)) {
          rejectsContent = partNumber === 1;
          await throughBreaks(() => MediaApiClient.uploadPart(sessionId, partNumber, part, { signal, onSent: (bytes) => advance(sentBytes + bytes) }));
        }
        sentBytes += part.size;
        advance(sentBytes);
      }
      rejectsContent = false;

      if (!stillWanted()) return;
      const variants = await prepared;
      if (!stillWanted()) return;
      if (variants === "broken") {
        void MediaApiClient.abortUpload(sessionId).catch(() => undefined);
        mutate(id, { status: "failed", error: "cannotOpen", sessionId: null });
        return;
      }
      // Completion has crossed the commit boundary; closing must not abort it.
      mutate(id, { status: "processing", progress: 100 });
      let result = await throughBreaks(() => MediaApiClient.completeUpload(sessionId));
      let warning: UploadQueueItem["warning"] = null;
      if (variants) {
        try {
          const { id: mediaId } = result;
          result = await throughBreaks(() => MediaApiClient.saveVariants(mediaId, variants));
        } catch {
          warning = "variantsNotSaved";
        }
      } else if (!(result.width && result.height)) {
        const metadata = await readIntrinsicMediaMetadata(file, item.kind);
        if (metadata) {
          try {
            result = await MediaApiClient.updateFile(result, metadata);
          } catch {
            warning = "metadataNotSaved";
          }
        }
      }
      if (!aliveRef.current) return;
      onCompleteRef.current?.([result]);
      if (!byId(queueRef.current, id)) return;
      mutate(id, { status: "done", result, warning });
      // Rows with a warning stay until the merchant dismisses them.
      if (!warning) {
        const timer = setTimeout(() => {
          timersRef.current.delete(timer);
          remove(id);
        }, DONE_ROW_MS);
        timersRef.current.add(timer);
      }
    } catch (error) {
      if (!stillWanted()) return;
      mutate(id, { status: "failed", error: serverError(error, item, capability, rejectsContent) });
    } finally {
      controllersRef.current.delete(id);
    }
  }, [capability, mutate, remove]);

  const pump = useCallback(() => {
    if (!aliveRef.current) return;
    while (activeCountRef.current < MAX_CONCURRENT_FILES) {
      const next = queueRef.current.find((item) => item.status === "queued");
      if (!next) break;
      activeCountRef.current += 1;
      mutate(next.id, { status: "uploading" });
      void runItem(next.id).finally(() => {
        activeCountRef.current -= 1;
        pumpRef.current();
      });
    }
  }, [mutate, runItem]);
  pumpRef.current = pump;

  const uploadFiles = useCallback(async (files: FileList | File[] | null) => {
    if (!files?.length) return;
    const incoming = Array.from(files);
    if (incoming.length > MEDIA_MAX_FILES_PER_UPLOAD) {
      toast.error(t("tooManyFiles", { count: MEDIA_MAX_FILES_PER_UPLOAD }));
      return;
    }
    setValidating((count) => count + 1);
    try {
      const items = await Promise.all(incoming.map(async (file): Promise<UploadQueueItem> => {
        const error = await checkFile(file, capability);
        return {
          id: queueId(),
          file,
          folderId,
          kind: error ? null : file.type.startsWith("video/") ? "video" : "image",
          status: error ? "failed" : "queued",
          progress: 0,
          waiting: false,
          sessionId: null,
          error,
          warning: null,
          result: null,
        };
      }));
      if (!aliveRef.current) return;
      commit([...queueRef.current, ...items]);
      pumpRef.current();
    } catch {
      if (aliveRef.current) toast.error(t("failed"));
    } finally {
      if (aliveRef.current) setValidating((count) => count - 1);
    }
  }, [capability, commit, folderId]);

  const retry = useCallback((id: string) => {
    if (byId(queueRef.current, id)?.error !== "failed") return;
    mutate(id, { status: "queued", error: null });
    pumpRef.current();
  }, [mutate]);

  /** Removes a row; an upload still in flight is stopped and its server session dropped. */
  const dismiss = useCallback((id: string) => {
    const item = byId(queueRef.current, id);
    if (!item) return;
    remove(id);
    controllersRef.current.get(id)?.abort();
    if (item.sessionId && ABORTABLE.has(item.status)) void MediaApiClient.abortUpload(item.sessionId).catch(() => undefined);
  }, [remove]);

  return { queue, pendingCount, isUploading: inFlight, uploadFiles, retry, dismiss };
}
