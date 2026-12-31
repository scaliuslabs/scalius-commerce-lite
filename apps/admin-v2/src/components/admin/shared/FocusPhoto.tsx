import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { mediaImageUrl, type MediaFocus } from "@scalius/shared/media-variants";
import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { focusPointMessages } from "~/i18n/focus-point";

const ARROWS: Record<string, MediaFocus> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

const percent = (value: number) => Math.max(0, Math.min(100, Math.round(value)));

interface FocusPhotoProps {
  /** The photo's URL (any size; a 960px copy is shown). */
  url: string;
  focus: MediaFocus;
  /** Left out, the dot only shows where the point is. */
  onChange?: (focus: MediaFocus) => void;
  /** The control's id, and what describes it. */
  id?: string;
  "aria-describedby"?: string;
  /** Classes of the photo: how high it may be. */
  className?: string;
}

/**
 * A photo with a dot on the part to keep in view. A press puts the dot there, a drag moves it, and the arrow keys move it
 * by one (ten with Shift). On a touch screen only the dot drags, so a swipe over the photo still scrolls the page.
 */
export function FocusPhoto({ url, focus, onChange, className, ...control }: FocusPhotoProps) {
  const t = useMessages(focusPointMessages);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const moveTo = (event: { clientX: number; clientY: number }) => {
    const bounds = surfaceRef.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    onChange?.({ x: percent(((event.clientX - bounds.left) / bounds.width) * 100), y: percent(((event.clientY - bounds.top) / bounds.height) * 100) });
  };
  const start = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    // The browser would drag the picture itself; it also gives no focus to what a drag starts on.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    surfaceRef.current?.focus({ preventScroll: true });
    moveTo(event);
  };
  const drag = (event: PointerEvent<HTMLElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) moveTo(event);
  };
  const press = (event: KeyboardEvent) => {
    const arrow = ARROWS[event.key];
    if (!arrow || !onChange) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    onChange({ x: percent(focus.x + arrow.x * step), y: percent(focus.y + arrow.y * step) });
  };
  const position = t("position", { x: focus.x, y: focus.y });
  const photo = <img src={mediaImageUrl(url, 960)} alt="" draggable={false} decoding="async" className={cn("block h-auto w-auto max-w-full select-none", className)} />;
  const at = { "--focus-x": `${focus.x}%`, "--focus-y": `${focus.y}%` } as CSSProperties;
  const dot = (
    <span className="relative block size-5 rounded-full bg-primary shadow-popover ring-2 ring-background">
      <span className="absolute top-1/2 left-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-background" />
    </span>
  );
  if (!onChange) {
    return (
      <div className="relative inline-block max-w-full" role="img" aria-label={`${t("title")}: ${position}`}>
        {photo}
        <span style={at} className="pointer-events-none absolute top-(--focus-y) left-(--focus-x) -translate-x-1/2 -translate-y-1/2">{dot}</span>
      </div>
    );
  }
  return (
    <div
      {...control}
      ref={surfaceRef}
      role="slider"
      tabIndex={0}
      aria-label={t("title")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={focus.y}
      aria-valuetext={position}
      className="relative inline-block max-w-full cursor-crosshair rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onKeyDown={press}
      onClick={moveTo}
      onPointerDown={(event) => { if (event.pointerType === "mouse") start(event); }}
      onPointerMove={drag}
    >
      {photo}
      <span
        style={at}
        className="absolute top-(--focus-y) left-(--focus-x) flex size-11 -translate-x-1/2 -translate-y-1/2 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
        onPointerDown={start}
        onPointerMove={drag}
      >
        {dot}
      </span>
    </div>
  );
}
