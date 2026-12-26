// What stands where a part's file did not come (lib/lazy.tsx).
import { cloneElement, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type MouseEvent, type ReactElement, type ReactNode, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { classifyFailure } from "~/components/admin/states/failure";
import { InlineError } from "~/components/admin/states/InlineError";
import { useRetryWhenOnline } from "~/components/admin/states/online-status";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { shellMessages } from "~/i18n/shell";
import { isRecoverableRouteLoadError } from "./recoverable-route-error";

/** What a window (`open`, `onOpenChange`) or a menu (`trigger`) gets beside its own props; any other part has neither. */
interface OpenedProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactElement<{ onClick?: (event: MouseEvent) => void; ref?: Ref<HTMLElement> }>;
  defaultOpen?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any part's own props, handed through untouched
type Part = ComponentType<any>;

/** How long a part nobody waits for stays away before it is asked for again; twice as long each time. */
const QUIET_WAIT_MS = 15_000;

/** Stands where a part's file did not come, until it does: then every place draws the part. */
export function standIn(load: () => Promise<{ default: Part }>, first: unknown, quiet: boolean): ComponentType<OpenedProps> {
  // The file came and failed as it ran: a fault of ours, which only the console tells.
  if (!isRecoverableRouteLoadError(first)) console.error(first);
  let Arrived: Part | null = null;
  let error: unknown = first;
  let failed = true;
  let asking = false;
  /** How often it was asked for, by whomever, and how often a press asked and got nothing, since somebody looks at it. */
  let asks = 0;
  let presses = 0;
  let version = 0;
  const drawn = new Set<() => void>();
  /** The places somebody looks at: once none is left, the next one asks anew instead of telling an old failure. */
  const wantedBy = new Set<object>();
  const changed = () => { version += 1; for (const draw of drawn) draw(); };
  const subscribe = (draw: () => void) => { drawn.add(draw); return () => { drawn.delete(draw); }; };
  const ask = (pressed = false) => {
    if (asking) return;
    asking = true;
    asks += 1;
    changed();
    load().then((module) => { Arrived = module.default; }, (next: unknown) => { error = next; failed = true; if (pressed) presses += 1; })
      .finally(() => { asking = false; changed(); });
  };

  return function StandIn(props: OpenedProps) {
    useSyncExternalStore(subscribe, () => version);
    const { open, onOpenChange, trigger } = props;
    const [pressed, setPressed] = useState(props.defaultOpen === true);
    const wanted = open ?? (trigger ? pressed : true);
    const [place] = useState(() => ({}));
    /** "Try again" was pressed in this place: the focus stays here when the button goes. */
    const [here, setHere] = useState(false);
    const opener = useRef<HTMLElement>(null);
    useEffect(() => {
      if (wanted) {
        wantedBy.add(place);
        if (!Arrived && !failed) ask();
      }
      const left = () => {
        wantedBy.delete(place);
        if (wantedBy.size === 0) { failed = false; presses = 0; }
      };
      if (!wanted) left();
      return left;
    }, [wanted, place]);
    // A file that does not come is a bad line first, whatever the browser says of it. Once a press got nothing either,
    // the page itself is asked for: a new version has replaced the file, or this browser keeps the first failure of a
    // file in memory and never asks the line again. Without that such a press does nothing.
    const cause = classifyFailure(error);
    const kind = cause === "updated" && presses === 0 ? "unreachable" : cause;
    const told = !Arrived && failed && wanted;
    useRetryWhenOnline(ask, told && !asking);
    const again = () => {
      if (kind === "updated") return reloadPage();
      setHere(true);
      ask(true);
    };
    // Nobody presses for a part that says nothing: it is asked for again by itself.
    const waits = quiet && told && !asking;
    useEffect(() => {
      if (!waits) return;
      const timer = setTimeout(ask, QUIET_WAIT_MS * 2 ** asks);
      return () => clearTimeout(timer);
    }, [waits]);

    if (Arrived) {
      if (trigger && open === undefined) return <Arrived {...props} defaultOpen={pressed} />;
      return <>{here && open === undefined ? <Here onLeave={() => setHere(false)} /> : null}<Arrived {...props} /></>;
    }
    const setWanted = (next: boolean) => open === undefined ? setPressed(next) : onOpenChange?.(next);
    const button = trigger ? cloneElement(trigger, {
      ref: opener,
      onClick: (event: MouseEvent) => { trigger.props.onClick?.(event); setWanted(true); },
    }) : null;
    if (!told || quiet) return button;
    const sentence = <InlineError error={error} kind={kind} onRetry={again} retrying={asking} />;
    if (open === undefined && !trigger) return sentence;
    return <>{button}<SmallWindow opener={opener} onClose={() => setWanted(false)}>{sentence}</SmallWindow></>;
  };
}

/** Loads the page anew. With text in one of its fields the browser asks first: a press on "Try again" must not lose it unasked. */
function reloadPage(): void {
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("textarea, input:not([type=checkbox], [type=radio], [type=hidden])");
  if ([...fields].some((field) => field.value.trim())) window.addEventListener("beforeunload", (event) => event.preventDefault(), { once: true });
  window.location.reload();
}

/** Holds the focus where the pressed button was, so that the next Tab goes into the part. */
function Here({ onLeave }: { onLeave: () => void }) {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => { mark.current?.focus(); }, []);
  return <span ref={mark} tabIndex={-1} className="sr-only" onBlur={onLeave} />;
}

/** The browser's own window: with no line, the dashboard's cannot be fetched either. Focus, Escape and the way back are the browser's. */
function SmallWindow({ opener, onClose, children }: { opener: RefObject<HTMLElement | null>; onClose: () => void; children: ReactNode }) {
  const t = useMessages(resourceMessages);
  const s = useMessages(shellMessages);
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    box.current?.showModal();
    // Escape closes this window alone: one of ours beneath it listens on the document, and would go with it.
    const keep = (event: KeyboardEvent) => { if (event.key === "Escape") event.stopPropagation(); };
    window.addEventListener("keydown", keep, true);
    return () => {
      window.removeEventListener("keydown", keep, true);
      // Back to where it was opened, and so is the part's own window that opens in its place. A menu's button may
      // stand for the one that was pressed: that one went while the file was asked for.
      const back = opener.current ?? before;
      if (back instanceof HTMLElement) back.focus();
    };
  }, [opener]);
  return createPortal(
    // A press in it is not a press beside the window it may stand over.
    <dialog ref={box} aria-label={s("sectionTitle")} onClose={onClose} onPointerDown={(event) => event.stopPropagation()} className="pointer-events-auto m-auto w-full max-w-96 space-y-3 rounded-2xl bg-card p-5 text-card-foreground shadow-modal backdrop:bg-overlay">
      {children}
      <div className="flex justify-end"><Button type="button" variant="ghost" onClick={() => box.current?.close()}>{t("close")}</Button></div>
    </dialog>,
    document.body,
  );
}
