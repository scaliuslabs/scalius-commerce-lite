/**
 * The merchant's own home page in a theme he has not chosen, as a phone shows
 * it: the storefront's own drawing of an unsaved theme document, small and
 * still (`/theme-preview/look`). Until it is there, and whenever the store
 * cannot draw it, the theme's sketch stands in its place, in the same box.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { THEME_EDITOR_SOURCE, THEME_PREVIEW_EMBED_PATH, isTrustedThemeEditorEvent, readThemePreviewMessage } from "@scalius/shared/theme-editor-bridge";
import type { StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { previewSession } from "./theme-editor/preview-session";

/** A phone's first screen, drawn at its true size and shown small. */
const PHONE = { width: 390, height: 664 } as const;
/** A picture not there by now stays the sketch, and the next one gets its turn. */
const DRAWN_WITHIN_MS = 12_000;

/** One picture at a time: a page of themes must not ask the store for six home pages at once. */
let turn: Promise<void> = Promise.resolve();
function takeTurn(): { mine: Promise<void>; done: () => void } {
  const before = turn;
  let done = () => {};
  turn = new Promise((resolve) => { done = resolve; });
  return { mine: before, done };
}

export function ShopPicture({ theme, draftRevision, sketch, name, className }: {
  theme: StorefrontThemeDocument;
  /** The saved draft whose preview session draws it. */
  draftRevision: number;
  sketch: ReactNode;
  /** What it is a picture of. */
  name: string;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [near, setNear] = useState(false);
  const [origin, setOrigin] = useState<string | null>(null);
  const [scale, setScale] = useState(0);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const element = box.current!;
    const size = new ResizeObserver(() => setScale(element.clientWidth / PHONE.width));
    const seen = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: "200px" });
    size.observe(element);
    seen.observe(element);
    return () => { size.disconnect(); seen.disconnect(); };
  }, []);

  useEffect(() => {
    if (!near || draftRevision < 1) return;
    let live = true;
    const { mine, done } = takeTurn();
    let timer = 0;
    let retried = false;
    const send = () => frame.current?.contentWindow?.postMessage({ source: THEME_EDITOR_SOURCE, type: "look", theme }, session!);
    let session: string | null = null;
    const open = async (fresh: boolean) => {
      session = (await previewSession(queryClient, { source: null, draftRevision, fresh })).origin;
      if (live) setOrigin(session);
    };
    const receive = (event: MessageEvent) => {
      if (!session || !isTrustedThemeEditorEvent(event, { origin: session, source: frame.current?.contentWindow ?? null })) return;
      const message = readThemePreviewMessage(event.data);
      if (message?.type === "embed") send();
      else if (message?.type === "picture") { setDrawn(true); done(); }
      else if (message?.type === "render-failed") done();
      else if (message?.type === "expired" && !retried) {
        retried = true;
        void open(true).then(send, done);
      }
    };
    window.addEventListener("message", receive);
    void mine.then(async () => {
      if (!live) return done();
      timer = window.setTimeout(done, DRAWN_WITHIN_MS);
      await open(false);
      // A frame that is already there has said so before: ask it again (another answer to "What do you sell?").
      send();
    }).catch(done);
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.removeEventListener("message", receive);
      done();
    };
  }, [near, theme, draftRevision, queryClient]);

  return (
    <div ref={box} data-shop-picture={drawn ? "drawn" : "sketch"} className={cn("relative aspect-390/664 w-full overflow-hidden rounded-lg border border-border bg-muted", className)}>
      <div aria-hidden="true" className={cn("absolute inset-0 transition-opacity duration-200 motion-reduce:transition-none", drawn && "opacity-0")}>{sketch}</div>
      {origin && near ? (
        <iframe
          ref={frame}
          title={name}
          aria-hidden="true"
          inert
          tabIndex={-1}
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="no-referrer"
          src={`${origin}${THEME_PREVIEW_EMBED_PATH}`}
          width={PHONE.width}
          height={PHONE.height}
          style={{ "--shop-scale": scale } as CSSProperties}
          className={cn("pointer-events-none absolute start-0 top-0 origin-top-left scale-(--shop-scale) border-0 rtl:origin-top-right", !drawn && "invisible")}
        />
      ) : null}
    </div>
  );
}
