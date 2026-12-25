import { useEffect, useId, useMemo, useState, useRef, type CSSProperties } from "react";
import { useEditor, EditorContent, type Editor } from "@tiptap/react";
import { cn } from "@scalius/shared/utils";
import {
  hasRenderableHtmlContent,
  sanitizeHtml,
} from "@scalius/shared/html-sanitize";
import { Minimize2 } from "lucide-react";
import { Button } from "../button";
import { TiptapMenuBar } from "./TiptapMenuBar";
import { TiptapToolbarSkeleton } from "./TiptapToolbarSkeleton";
import { createTiptapExtensions } from "./tiptap-extensions";
import { richTextOrEmpty } from "~/lib/rich-text-value";
import { innerHtml } from "~/lib/safe-html";
import { losesFormatting } from "./kept-formatting";
import { Alert, AlertDescription } from "../alert";
import { reconcileExternalTiptapContent } from "./tiptap-content-sync";
import {
  isolateRichTextFullscreenBackground,
  shouldExitRichTextFullscreen,
} from "./tiptap-fullscreen";
import { useMessages } from "~/i18n";
import { richTextMessages } from "~/i18n/rich-text";

/**
 * The text without the empty paragraphs at its end: the editor adds one after
 * a table, a list or an open and close part on the first click, so there is a
 * line to type on, and that is nobody's edit.
 */
function writtenHtml(editor: Editor): string {
  let html = editor.getHTML();
  while (html.endsWith("<p></p>")) html = html.slice(0, -"<p></p>".length);
  return html;
}

interface TiptapEditorProps {
  content: string;
  onChange: (content: string) => void;
  placeholder: string;
  className?: string;
  compact?: boolean;
  autoFocus?: boolean;
  ariaLabel: string;
}

export function TiptapEditor({
  content,
  onChange,
  placeholder,
  className,
  compact = false,
  autoFocus = false,
  ariaLabel,
}: TiptapEditorProps) {
  const t = useMessages(richTextMessages);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const fullscreenTitleId = useId();
  const hasAutoFocusedRef = useRef(false);
  const editorAreaRef = useRef<HTMLDivElement>(null);
  const contentWrapperRef = useRef<HTMLDivElement>(null);
  const lastExternalContentRef = useRef(content);
  const pendingLocalContentsRef = useRef<string[]>([]);
  /** The loaded text has formatting this editor would drop: it is shown as stored until the merchant says to edit it. */
  const [locked, setLocked] = useState(false);
  /** The author's own text, and how the editor wrote it on loading. */
  const loadedContentRef = useRef<{ html: string; written: string } | null>(null);
  /** What the form last heard from this editor (or was given), so empty-to-empty is silent. */
  const lastEmittedRef = useRef(richTextOrEmpty(content));
  const editorViewportHeight = compact ? "200px" : "300px";
  const hasInitialContent = hasRenderableHtmlContent(content);
  const sanitizedInitialContent = useMemo(() => sanitizeHtml(content), [content]);

  // Handle Escape key and body scroll lock for fullscreen
  useEffect(() => {
    const editorRoot = contentWrapperRef.current;
    if (!isFullscreen || !editorRoot) return;
    const previousBodyOverflow = document.body.style.overflow;
    const previousBodyPaddingRight = document.body.style.paddingRight;
    const previousHtmlOverflow = document.documentElement.style.overflow;
    const scrollbarWidth =
      window.innerWidth - document.documentElement.clientWidth;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (shouldExitRichTextFullscreen(e, editorRoot)) {
        setIsFullscreen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }

    document.body.classList.add("editor-fullscreen-active");
    const restoreBackground = isolateRichTextFullscreenBackground(editorRoot);

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousBodyOverflow;
      document.body.style.paddingRight = previousBodyPaddingRight;
      document.documentElement.style.overflow = previousHtmlOverflow;
      document.body.classList.remove("editor-fullscreen-active");
      restoreBackground();
      requestAnimationFrame(() => {
        editorRoot
          .querySelector<HTMLButtonElement>("[data-rich-text-fullscreen-toggle] button")
          ?.focus({ preventScroll: true });
      });
    };
  }, [isFullscreen]);

  // Break out of containing blocks via CSS overrides without unmounting
  useEffect(() => {
    if (!isFullscreen || !contentWrapperRef.current) return;

    const originalStyles = new Map<HTMLElement, string>();
    let el = contentWrapperRef.current.parentElement;

    // Traverse up to document body and strip any properties that create a containing block for fixed positioning
    while (el && el !== document.body && el !== document.documentElement) {
      const style = window.getComputedStyle(el);

      const hasContainingBlock =
        style.transform !== 'none' ||
        style.perspective !== 'none' ||
        style.filter !== 'none' ||
        (style.willChange && style.willChange !== 'auto' && style.willChange !== 'none') ||
        (style.contain && style.contain !== 'none') ||
        (style.backdropFilter && style.backdropFilter !== 'none') ||
        (style.viewTransitionName && style.viewTransitionName !== 'none');

      if (hasContainingBlock) {
        if (!originalStyles.has(el)) originalStyles.set(el, el.getAttribute('style') || '');
        el.style.setProperty('transform', 'none', 'important');
        el.style.setProperty('perspective', 'none', 'important');
        el.style.setProperty('filter', 'none', 'important');
        el.style.setProperty('will-change', 'auto', 'important');
        el.style.setProperty('contain', 'none', 'important');
        el.style.setProperty('backdrop-filter', 'none', 'important');
        el.style.setProperty('view-transition-name', 'none', 'important');
      }

      // Force z-index of all parents to ensure we sit on top of siblings like the sidebar
      const tzIndex = parseInt(style.zIndex);
      if (style.position !== 'static' || !isNaN(tzIndex) || style.isolation === 'isolate' || style.display === 'flex' || style.display === 'grid') {
        if (!originalStyles.has(el)) originalStyles.set(el, el.getAttribute('style') || '');
        el.style.setProperty('z-index', '45', 'important');
        el.style.setProperty('isolation', 'auto', 'important');
      }

      el = el.parentElement;
    }

    return () => {
      originalStyles.forEach((styleStr, element) => {
        if (styleStr === '') {
          element.removeAttribute('style');
        } else {
          element.setAttribute('style', styleStr);
        }
      });
    };
  }, [isFullscreen]);

  const extensions = useMemo(
    () => createTiptapExtensions(placeholder),
    [placeholder],
  );

  const editorInstance = useEditor({
    extensions,
    content: sanitizedInitialContent,
    onUpdate: ({ editor }) => {
      // An emptied editor is "" whatever its markup (<p></p>, two empty paragraphs), and
      // saying "still empty" again is no change.
      // Keep the author's representation when an edit returns to the loaded document.
      // Controlled keystroke echoes must not become a new baseline.
      const loadedContent = loadedContentRef.current;
      const written = writtenHtml(editor);
      const nextContent = richTextOrEmpty(written === loadedContent?.written ? loadedContent.html : written);
      if (nextContent === lastEmittedRef.current) return;
      lastEmittedRef.current = nextContent;
      const pendingLocalContents = pendingLocalContentsRef.current;
      if (pendingLocalContents.at(-1) !== nextContent) {
        pendingLocalContents.push(nextContent);
        if (pendingLocalContents.length > 50) pendingLocalContents.shift();
      }
      onChange(nextContent);
    },
    editorProps: {
      attributes: {
        class:
          "min-h-0 flex-1 max-w-none p-4 text-body-lg sm:text-body",
        role: "textbox",
        "aria-label": ariaLabel,
        "aria-multiline": "true",
      },
    },
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
  });

  useEffect(() => {
    if (!editorInstance) return;
    const reconciliation = reconcileExternalTiptapContent({
      incomingContent: content,
      lastExternalContent: lastExternalContentRef.current,
      editorContent: editorInstance.getHTML(),
      pendingLocalContents: pendingLocalContentsRef.current,
    });
    pendingLocalContentsRef.current = reconciliation.pendingLocalContents;
    if (reconciliation.shouldApply) {
      editorInstance.commands.setContent(sanitizeHtml(content), { emitUpdate: false });
    }
    if (!loadedContentRef.current || reconciliation.shouldApply) {
      loadedContentRef.current = { html: content, written: writtenHtml(editorInstance) };
      const loses = losesFormatting(sanitizeHtml(content), sanitizeHtml(editorInstance.getHTML()));
      editorInstance.setEditable(!loses, false);
      setLocked(loses);
    }
    lastExternalContentRef.current = content;
    lastEmittedRef.current = richTextOrEmpty(content);
  }, [content, editorInstance]);

  useEffect(() => {
    if (!autoFocus || !editorInstance || hasAutoFocusedRef.current) {
      return;
    }

    hasAutoFocusedRef.current = true;
    queueMicrotask(() => {
      editorInstance.commands.focus("end", { scrollIntoView: false });
    });
  }, [autoFocus, editorInstance]);

  const editorContent = (
    <div
      ref={contentWrapperRef}
      data-rich-text-editor
      data-fullscreen={isFullscreen || undefined}
      role={isFullscreen ? "dialog" : undefined}
      aria-modal={isFullscreen ? true : undefined}
      aria-labelledby={isFullscreen ? fullscreenTitleId : undefined}
      className={cn(
        "flex w-full min-w-0 flex-col bg-card",
        isFullscreen ? "fixed inset-0 z-[9999] h-dvh" : "overflow-hidden rounded-xl border border-input focus-within:border-ring focus-within:ring-1 focus-within:ring-ring",
        !isFullscreen && className,
      )}
    >
      {/* Fullscreen header */}
      {isFullscreen && (
        <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-2 sm:px-4">
          <span id={fullscreenTitleId} className="text-heading-sm">
            {t("editContent")}
          </span>
          <div className="flex items-center gap-3">
            <span className="hidden text-body text-muted-foreground sm:inline">
              {t("escToExit")}
            </span>
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsFullscreen(false)}
            >
              <Minimize2 />
              {t("exitFullscreen")}
            </Button>
          </div>
        </div>
      )}

      {/* Toolbar, or what editing would remove */}
      {editorInstance && locked ? (
        <div className="shrink-0 p-2" data-rich-text-locked>
          <Alert variant="warning"><AlertDescription>
            {t("lockedFormatting")}
            <span className="mt-2 flex">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  editorInstance.setEditable(true, false);
                  setLocked(false);
                  requestAnimationFrame(() => editorInstance.commands.focus("start"));
                }}
              >
                {t("lockedEdit")}
              </Button>
            </span>
          </AlertDescription></Alert>
        </div>
      ) : editorInstance ? (
        <TiptapMenuBar
          editor={editorInstance}
          toggleModal={() => {
            setIsFullscreen((prev) => {
              setTimeout(() => {
                editorInstance?.commands.focus();
              }, 50);
              return !prev;
            });
          }}
          compact={isFullscreen ? false : compact}
          isFullscreen={isFullscreen}
          ariaLabel={t("toolbarFor", { name: ariaLabel })}
        />
      ) : (
        <TiptapToolbarSkeleton
          compact={isFullscreen ? false : compact}
          isFullscreen={isFullscreen}
        />
      )}

      {/* Editor content -- always mounted, never unmounts */}
      <div
        ref={editorAreaRef}
        data-rich-text-scrollport
        className={cn("min-h-0 overflow-y-auto border-t", isFullscreen ? "flex-1" : "h-(--editor-height)")}
        style={{ "--editor-height": editorViewportHeight } as CSSProperties}
        onClick={() => {
          // Click-to-focus: when user clicks the editing area background, focus the editor
          if (isFullscreen && editorInstance && !editorInstance.isFocused) {
            editorInstance.commands.focus("end");
          }
        }}
      >
        <div
          data-rich-text-surface
          className={cn("flex min-h-full flex-col", isFullscreen && "mx-auto w-full max-w-2xl")}
        >
          {editorInstance && !locked ? (
            <EditorContent editor={editorInstance} className="flex min-h-full flex-1 flex-col" />
          ) : hasInitialContent ? (
            <div
              className="ProseMirror min-h-0 flex-1 max-w-none p-4 text-body-lg sm:text-body"
              dangerouslySetInnerHTML={innerHtml(sanitizedInitialContent)}
            />
          ) : (
            <div className="ProseMirror min-h-0 flex-1 max-w-none p-4 text-body-lg sm:text-body">
              <p className="is-editor-empty" data-placeholder={placeholder}>
                <br />
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return editorContent;
}
