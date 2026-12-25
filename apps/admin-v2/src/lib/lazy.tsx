// eslint-disable-next-line no-restricted-syntax -- the one place that may: it is what the rule names
import { cloneElement, lazy as reactLazy, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type LazyExoticComponent, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { classifyFailure, retriesWhenOnline } from "~/components/admin/states/failure";
import { InlineError } from "~/components/admin/states/InlineError";
import { useRetryWhenOnline } from "~/components/admin/states/online-status";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as React's own `lazy` types it
type Any = ComponentType<any>;
/** A window says when it is open and hears that it was closed, by these two names: missing, it can say so and be opened again. */
type Speaks<T> = T extends ComponentType<infer Props>
  ? ("open" extends keyof Props ? ("onOpenChange" extends keyof Props ? unknown : { needs: "onOpenChange beside open" })
    : "onOpenChange" extends keyof Props ? { needs: "open beside onOpenChange" } : unknown)
  : unknown;
type Load<T> = () => Promise<{ default: T & Speaks<T> }>;

/**
 * React's `lazy`, for a part whose file may not come (a bad line, a new
 * version meanwhile). React keeps that failure for ever and throws it at the
 * page; here the part's place says so and asks again. Only a file that did not
 * come: a fault of the part itself goes to the page's boundary as before.
 */
export const lazy = <T extends Any>(load: Load<T>): LazyExoticComponent<T> => orStandIn<T>(load, false);

/** `lazy` for what nobody waits for (who else is here, a check in the background): missing, it draws nothing. */
export const lazyQuiet = <T extends Any>(load: Load<T>): LazyExoticComponent<T> => orStandIn<T>(load, true);

const orStandIn = <T extends Any>(load: () => Promise<{ default: T }>, quiet: boolean) =>
  reactLazy<T>(() => load().catch((error: unknown) => ({ default: standIn(load, error, quiet) as unknown as T })));

/** What a window (`open`, `onOpenChange`) or a menu (`trigger`) gets beside its own props; any other part has neither. */
interface OpenedProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactElement<{ onClick?: (event: MouseEvent) => void }>;
  defaultOpen?: boolean;
}

/** Stands where a part's file did not come, until it does: then every place draws the part. */
function standIn(load: () => Promise<{ default: Any }>, first: unknown, quiet: boolean): ComponentType<OpenedProps> {
  let Part: ComponentType<OpenedProps> | null = null;
  let error: unknown = first;
  let failed = true;
  let asking = false;
  /** Answers this place was given without the part, since somebody looks at it. */
  let tries = 1;
  let version = 0;
  const drawn = new Set<() => void>();
  /** The places somebody looks at: once none is left, the next one asks anew instead of telling an old failure. */
  const wantedBy = new Set<object>();
  const changed = () => { version += 1; for (const draw of drawn) draw(); };
  const subscribe = (draw: () => void) => { drawn.add(draw); return () => { drawn.delete(draw); }; };
  const ask = () => {
    if (asking) return;
    asking = true;
    tries += 1;
    changed();
    load().then((module) => { Part = module.default; }, (next: unknown) => { error = next; failed = true; })
      .finally(() => { asking = false; changed(); });
  };

  return function StandIn(props: OpenedProps) {
    useSyncExternalStore(subscribe, () => version);
    const { open, onOpenChange, trigger } = props;
    const [pressed, setPressed] = useState(props.defaultOpen === true);
    const wanted = open ?? (trigger ? pressed : true);
    const [place] = useState(() => ({}));
    useEffect(() => {
      if (wanted) {
        wantedBy.add(place);
        if (!Part && !failed) ask();
      }
      const left = () => {
        wantedBy.delete(place);
        if (wantedBy.size === 0) { failed = false; tries = 0; }
      };
      if (!wanted) left();
      return left;
    }, [wanted, place]);
    const kind = classifyFailure(error);
    // Asked twice and still not there: only the page's newest version has the file.
    const again = () => kind === "updated" && tries > 1 ? window.location.reload() : ask();
    const told = !Part && failed && wanted;
    useRetryWhenOnline(ask, told && !asking && retriesWhenOnline(kind));

    if (Part) return trigger && open === undefined ? <Part {...props} defaultOpen={pressed} /> : <Part {...props} />;
    const setWanted = (next: boolean) => open === undefined ? setPressed(next) : onOpenChange?.(next);
    const button = trigger ? cloneElement(trigger, {
      onClick: (event: MouseEvent) => { trigger.props.onClick?.(event); setWanted(true); },
    }) : null;
    if (!told || quiet) return button;
    const sentence = <InlineError error={error} onRetry={again} retrying={asking} />;
    if (open === undefined && !trigger) return sentence;
    return <>{button}<SmallWindow onClose={() => setWanted(false)}>{sentence}</SmallWindow></>;
  };
}

/** The browser's own window: with no line, the dashboard's cannot be fetched either. Focus, Escape and the way back are the browser's. */
function SmallWindow({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const t = useMessages(resourceMessages);
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => { box.current?.showModal(); }, []);
  return createPortal(
    // A press in it is not a press beside the window it may stand over.
    <dialog ref={box} onClose={onClose} onPointerDown={(event) => event.stopPropagation()} className="pointer-events-auto m-auto w-full max-w-96 space-y-3 rounded-2xl bg-card p-5 text-card-foreground shadow-modal backdrop:bg-overlay">
      {children}
      <div className="flex justify-end"><Button type="button" variant="ghost" onClick={() => box.current?.close()}>{t("close")}</Button></div>
    </dialog>,
    document.body,
  );
}
