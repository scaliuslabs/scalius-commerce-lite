import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { StorefrontSampleRecords } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { AdminNavigationProgressView } from "~/components/admin/layout/AdminNavigationProgress";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";

export interface LibraryPreviewContext {
  origin: string | null;
  ready: boolean;
  path: string | null;
  revision: number;
  retry: () => void;
}

/** Documents alive at once: the one on show, the next, and two reached for. */
const FRAMES_MAX = 4;

/** The samples as the storefront's library page reads them (theme-preview-library.ts). */
export function librarySampleParams(samples: StorefrontSampleRecords): Array<[string, string]> {
  return ([
    ["lang", samples.language],
    ["images", samples.images.join(",")],
    ["categories", samples.categoryIds.join(",")],
    ["collections", samples.collectionIds.join(",")],
  ] as Array<[string, string]>).filter(([, value]) => value !== "");
}

/** How long the pointer rests on a section before its preview is drawn ahead of the choice. */
export const LIBRARY_REACH_MS = 120;
interface PreviewFrame { key: string; url: string; nonce: string; state: "loading" | "ready" | "empty" | "failed" }

/**
 * The chosen section as the store draws it: disposable documents, never the
 * editor's canvas or an editable draft. The last one stays until the next is
 * drawn, as on the canvas; one the pointer rests on is drawn behind it.
 */
export function SectionLibraryPreview({ selection, reached, name, samples, preview }: {
  selection: string;
  /** The section the pointer rests on. */
  reached: string | null;
  name: string;
  samples: StorefrontSampleRecords;
  preview: LibraryPreviewContext;
}) {
  const t = useMessages(themeEditorFull);
  const [attempt, setAttempt] = useState(0);
  const [frames, setFrames] = useState<PreviewFrame[]>([]);
  const elements = useRef(new Map<string, HTMLIFrameElement>());
  const available = preview.ready && !!preview.origin && !!preview.path
    && typeof window !== "undefined" && preview.origin !== window.location.origin;
  const from = JSON.stringify([samples, preview.origin, preview.path, preview.revision, attempt]);
  const keyOf = (section: string) => `${section} ${from}`;
  const chosen = keyOf(selection);
  const wanted = frames.find((each) => each.key === chosen);
  /** What is on show: the chosen one once it is drawn, else what was. */
  const [shownKey, setShownKey] = useState<string | null>(null);
  if (wanted?.state === "ready" && shownKey !== chosen) setShownKey(chosen);
  const shown = frames.find((each) => each.key === shownKey && each.state === "ready");
  const state = !available ? "unavailable" : wanted?.state ?? "loading";

  const draw = useEffectEvent((section: string) => {
    const key = keyOf(section);
    if (frames.some((each) => each.key === key)) return;
    const nonce = crypto.randomUUID();
    const url = new URL("/theme-preview/library", preview.origin!);
    url.searchParams.set("section", section);
    url.searchParams.set("page", preview.path!);
    url.searchParams.set("v", nonce);
    for (const [name, value] of librarySampleParams(samples)) url.searchParams.set(name, value);
    setFrames((current) => {
      const keep = current.filter((each) => each.key === shownKey || each.key === chosen);
      return [...keep, ...current.filter((each) => !keep.includes(each)).slice(-(FRAMES_MAX - keep.length - 1)), { key, url: url.href, nonce, state: "loading" }];
    });
  });
  useEffect(() => {
    if (available) draw(selection);
  }, [available, selection, from]);
  useEffect(() => {
    if (!available || !reached) return;
    const timer = window.setTimeout(() => draw(reached), LIBRARY_REACH_MS);
    return () => window.clearTimeout(timer);
  }, [available, reached, from]);

  const answer = useEffectEvent((nonce: string, next: PreviewFrame["state"]) => setFrames((current) => current.map((each) => (each.nonce === nonce ? { ...each, state: next } : each))));
  useEffect(() => {
    const message = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (event.origin !== preview.origin || !data || typeof data !== "object") return;
      const reply = data as Record<string, unknown>;
      if (reply.type !== "scalius:library-preview" || typeof reply.v !== "string" || event.source !== elements.current.get(reply.v)?.contentWindow) return;
      if (reply.state === "ready" || reply.state === "empty" || reply.state === "failed") answer(reply.v, reply.state);
    };
    window.addEventListener("message", message);
    return () => window.removeEventListener("message", message);
  }, [preview.origin]);
  useEffect(() => {
    if (wanted?.state !== "loading") return;
    const timer = window.setTimeout(() => answer(wanted.nonce, "failed"), 15_000);
    return () => window.clearTimeout(timer);
  }, [wanted?.nonce, wanted?.state]);

  return (
    <div className="relative min-h-64 flex-1 overflow-clip rounded-lg border bg-background" data-library-preview aria-busy={state === "loading"}>
      {frames.map((each) => (
        <iframe
          key={each.nonce}
          ref={(element) => {
            if (element) elements.current.set(each.nonce, element);
            else elements.current.delete(each.nonce);
          }}
          title={t("libraryPreviewTitle", { name })}
          src={each.url}
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="no-referrer"
          tabIndex={-1}
          aria-hidden={each === shown ? undefined : true}
          className={cn("absolute inset-0 size-full border-0", each === shown ? "z-10" : "z-0")}
        />
      ))}
      <AdminNavigationProgressView active={state === "loading"} />
      {state === "ready" || (state === "loading" && shown) ? null : (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background p-6 text-center text-body text-muted-foreground" role="status">
          {state === "loading" ? null : <p>{t(state === "unavailable" ? "libraryPreviewUnavailable" : state === "failed" ? "libraryPreviewFailed" : "libraryPreviewEmpty")}</p>}
          {state === "unavailable" || state === "failed" ? <Button type="button" variant="outline" size="sm" onClick={() => {
            setAttempt((value) => value + 1);
            preview.retry();
          }}>{t("retry")}</Button> : null}
        </div>
      )}
    </div>
  );
}
